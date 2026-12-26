import csv
import math
import os
from datetime import datetime

import requests
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware

from backend.ml_predictor import cars_df, get_car_by_id, predict_with_insights
from backend.pitstop_engine import enrich_trip_intelligence, plan_sequential_pitstops
from backend.routing_service import (
    get_city_coordinates,
    get_live_temperature,
    get_osrm_route,
    get_route_weather_segments,
    resolve_location,
)
from backend.schemas import FeedbackRequest, IncidentReportRequest, RangeRequest, TripPlanRequest
from backend.supabase_client import insert_row

ELEVATION_API = "https://api.open-meteo.com/v1/elevation"

app = FastAPI(
    title="TruRange API",
    description="Modular Real-World EV & Fuel Range Intelligence Engine",
    version="2.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _sample_coords(coords: list, max_points: int = 80) -> list:
    if not coords or len(coords) <= max_points:
        return list(coords or [])
    step = (len(coords) - 1) / (max_points - 1)
    return [coords[int(round(i * step))] for i in range(max_points)]


def _haversine_km_local(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def _find_sustained_ghat_window(
    distances_km: list[float],
    elevations_m: list[float],
    coords: list,
) -> dict | None:
    n = min(len(distances_km), len(elevations_m), len(coords))
    if n < 3:
        return None

    start_idx = None
    end_idx = None
    window_span_km = 6.0

    for i in range(n - 1):
        j = i
        while j + 1 < n and (distances_km[j + 1] - distances_km[i]) <= window_span_km:
            j += 1

        seg_dist_km = distances_km[j] - distances_km[i]
        if seg_dist_km < 2.5:
            continue

        gain_m = elevations_m[j] - elevations_m[i]
        grade_pct = (gain_m / (seg_dist_km * 1000.0)) * 100.0

        if gain_m >= 50.0 and grade_pct >= 1.5:
            start_idx = i
            end_idx = j
            break

    if start_idx is None or end_idx is None:
        return None

    # Snap start_idx back to the valley floor / trough before the climb
    trough_idx = start_idx
    min_alt = elevations_m[start_idx]
    lookback = max(0, start_idx - 8)
    for k in range(start_idx - 1, lookback - 1, -1):
        if elevations_m[k] <= min_alt + 8.0:
            min_alt = elevations_m[k]
            trough_idx = k
        elif elevations_m[k] > min_alt + 35.0:
            break
    start_idx = trough_idx

    peak_idx = end_idx
    peak_alt = elevations_m[end_idx]
    for k in range(end_idx, n):
        if elevations_m[k] >= peak_alt - 10.0:
            peak_alt = max(peak_alt, elevations_m[k])
            peak_idx = k

    return {
        "climb_start_km": round(distances_km[start_idx], 1),
        "climb_end_km": round(distances_km[peak_idx], 1),
        "climb_start_coord": [round(float(coords[start_idx][0]), 5), round(float(coords[start_idx][1]), 5)],
        "climb_end_coord": [round(float(coords[peak_idx][0]), 5), round(float(coords[peak_idx][1]), 5)],
        "ghat_gain_m": round(max(0.0, peak_alt - elevations_m[start_idx]), 1),
        "is_summit_finish": peak_idx >= n - 2,
    }


def analyze_route_elevation(
    path_coordinates: list,
    vehicle_weight_kg: float,
    powertrain_type: str,
    base_expected_km: float,
) -> dict:
    sampled = _sample_coords(path_coordinates, max_points=80)
    empty_result = {
        "available": False,
        "elevation_gain_m": 0.0,
        "elevation_loss_m": 0.0,
        "max_altitude_m": 0.0,
        "impact_km": 0.0,
        "steep_climb_warning": False,
        "recommended_extra_reserve_pct": 0,
        "climb_start_km": None,
        "climb_end_km": None,
        "climb_start_coord": None,
        "climb_end_coord": None,
        "ghat_gain_m": 0.0,
        "is_summit_finish": False,
        "profile": [],
    }
    if len(sampled) < 2:
        return empty_result

    lats = ",".join(f"{float(pt[0]):.5f}" for pt in sampled)
    lons = ",".join(f"{float(pt[1]):.5f}" for pt in sampled)

    elevations = []
    try:
        resp = requests.get(
            ELEVATION_API,
            params={"latitude": lats, "longitude": lons},
            timeout=8,
        )
        resp.raise_for_status()
        raw_elev = (resp.json() or {}).get("elevation") or []
        elevations = [float(x) for x in raw_elev if x is not None]
    except Exception:
        elevations = []

    if len(elevations) != len(sampled):
        return empty_result

    cum_km = [0.0]
    for i in range(1, len(sampled)):
        d = _haversine_km_local(
            float(sampled[i - 1][0]), float(sampled[i - 1][1]),
            float(sampled[i][0]), float(sampled[i][1]),
        )
        cum_km.append(cum_km[-1] + d)

    gain_m = 0.0
    loss_m = 0.0
    for i in range(1, len(elevations)):
        diff = elevations[i] - elevations[i - 1]
        if diff > 0:
            gain_m += diff
        else:
            loss_m += abs(diff)

    ghat_win = _find_sustained_ghat_window(cum_km, elevations, sampled)

    g = 9.81
    climb_energy_kwh = (vehicle_weight_kg * g * gain_m) / 3_600_000.0
    pt = str(powertrain_type or "").upper()
    regen_factor = 0.35 if pt == "EV" else (0.12 if pt == "HYBRID" else 0.0)
    descent_recovery_kwh = ((vehicle_weight_kg * g * loss_m) / 3_600_000.0) * regen_factor
    net_extra_kwh = max(0.0, climb_energy_kwh - descent_recovery_kwh)

    km_per_kwh = 5.2 if pt == "EV" else 11.0
    raw_loss_km = net_extra_kwh * km_per_kwh
    impact_km = -round(min(raw_loss_km, max(10.0, base_expected_km * 0.35)), 1)

    max_alt = round(max(elevations), 1)
    ghat_gain_m = ghat_win["ghat_gain_m"] if ghat_win else 0.0
    steep_warning = bool(ghat_win) or gain_m >= 500.0 or abs(impact_km) >= 18.0
    extra_reserve = 12 if gain_m >= 900.0 else (7 if steep_warning else 0)

    profile = [
        {
            "lat": round(float(sampled[i][0]), 5),
            "lon": round(float(sampled[i][1]), 5),
            "elevation_m": round(elevations[i], 1),
        }
        for i in range(len(elevations))
    ]

    return {
        "available": True,
        "elevation_gain_m": round(gain_m, 1),
        "elevation_loss_m": round(loss_m, 1),
        "max_altitude_m": max_alt,
        "impact_km": impact_km,
        "steep_climb_warning": steep_warning,
        "recommended_extra_reserve_pct": extra_reserve,
        "climb_start_km": ghat_win["climb_start_km"] if ghat_win else None,
        "climb_end_km": ghat_win["climb_end_km"] if ghat_win else None,
        "climb_start_coord": ghat_win["climb_start_coord"] if ghat_win else None,
        "climb_end_coord": ghat_win["climb_end_coord"] if ghat_win else None,
        "ghat_gain_m": ghat_gain_m,
        "is_summit_finish": ghat_win["is_summit_finish"] if ghat_win else False,
        "profile": profile,
    }


@app.get("/")
def home():
    return {
        "status": "online",
        "app": "TruRange Engine v2.0 (Modular)",
        "cars_loaded": len(cars_df),
    }


@app.get("/cars")
def get_all_cars():
    """Returns all Indian vehicles in the dataset for the frontend dropdown."""
    return {"total": len(cars_df), "cars": cars_df.to_dict(orient="records")}


@app.post("/predict-range")
def predict_range(req: RangeRequest):
    """Predicts real-world range with confidence band and factor-by-factor breakdown."""
    car = get_car_by_id(req.car_id)
    if car is None:
        raise HTTPException(status_code=404, detail="Car ID not found.")

    insights = predict_with_insights(
        car=car,
        current_pct=req.current_pct,
        avg_speed_kmh=req.avg_speed_kmh,
        ac_on=req.ac_on,
        ambient_temp_c=req.ambient_temp_c,
        payload_kg=req.payload_kg,
        elevation_gain_m_per_km=req.elevation_gain_m_per_km,
    )

    claimed_for_pct = round(float(car["total_claimed_range_km"] * (req.current_pct / 100.0)), 1)

    return {
        "car": f"{car['brand']} {car['model']} ({car['variant']})",
        "powertrain_type": car["powertrain_type"],
        "claimed_range_for_pct_km": claimed_for_pct,
        **insights,
    }


@app.post("/plan-trip")
def plan_trip(req: TripPlanRequest):
    """Plans a full highway trip with live weather, ML range band, elevation impact, and sequential multi-stop pitstops."""
    car = get_car_by_id(req.car_id)
    if car is None:
        raise HTTPException(status_code=404, detail="Car ID not found.")

    source_coord = getattr(req, "source_coord", None)
    dest_coord = getattr(req, "dest_coord", None)
    try:
        start_lat, start_lon, start_full = resolve_location(req.source_city, source_coord)
        end_lat, end_lon, end_full = resolve_location(req.destination_city, dest_coord)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    distance_km, drive_hrs, full_coords, expressway_pct, route_options = get_osrm_route(
        start_lat, start_lon, end_lat, end_lon
    )

    mid_lat, mid_lon = (start_lat + end_lat) / 2.0, (start_lon + end_lon) / 2.0
    live_temp_c = get_live_temperature(mid_lat, mid_lon)
    weather_segments = get_route_weather_segments(full_coords, max_points=7)
    max_route_temp_c = max([seg["temp_c"] for seg in weather_segments] + [live_temp_c])

    current_insights = predict_with_insights(
        car=car,
        current_pct=req.current_pct,
        avg_speed_kmh=req.avg_speed_kmh,
        ac_on=req.ac_on,
        ambient_temp_c=max_route_temp_c,
        payload_kg=req.payload_kg,
        elevation_gain_m_per_km=1.5,
    )
    full_insights = predict_with_insights(
        car=car,
        current_pct=100.0,
        avg_speed_kmh=req.avg_speed_kmh,
        ac_on=req.ac_on,
        ambient_temp_c=max_route_temp_c,
        payload_kg=req.payload_kg,
        elevation_gain_m_per_km=1.5,
    )

    try:
        curb_weight_kg = float(car.get("curb_weight_kg", 1550) if hasattr(car, "get") else 1550)
        if not math.isfinite(curb_weight_kg) or curb_weight_kg <= 0:
            curb_weight_kg = 1550.0
        elevation_info = analyze_route_elevation(
            path_coordinates=full_coords,
            vehicle_weight_kg=curb_weight_kg + float(req.payload_kg),
            powertrain_type=car["powertrain_type"],
            base_expected_km=current_insights["expected_km"],
        )
    except Exception:
        elevation_info = {
            "available": False,
            "elevation_gain_m": 0.0,
            "elevation_loss_m": 0.0,
            "max_altitude_m": 0.0,
            "impact_km": 0.0,
            "steep_climb_warning": False,
            "recommended_extra_reserve_pct": 0,
            "climb_start_km": None,
            "climb_end_km": None,
            "climb_start_coord": None,
            "climb_end_coord": None,
            "ghat_gain_m": 0.0,
            "is_summit_finish": False,
            "profile": [],
        }

    if elevation_info["available"]:
        breakdown = current_insights.setdefault("impact_breakdown_km", {})
        breakdown["elevation_ghat"] = elevation_info["impact_km"]
        current_insights["expected_km"] = max(
            40.0,
            round(float(current_insights["expected_km"]) + float(elevation_info["impact_km"]), 1),
        )
        band = current_insights.get("range_band_km") or {}
        spread = max(
            15.0,
            (
                float(band.get("optimistic", current_insights["expected_km"] + 20))
                - float(band.get("conservative", current_insights["expected_km"] - 20))
            )
            / 2.0,
        )
        band["conservative"] = round(current_insights["expected_km"] - spread, 1)
        band["optimistic"] = round(current_insights["expected_km"] + spread, 1)
        current_insights["range_band_km"] = band

        usable = float(current_insights.get("safe_usable_range_km", current_insights["expected_km"]))
        current_insights["safe_usable_range_km"] = max(
            30.0, round(usable + float(elevation_info["impact_km"]), 1)
        )

    pitstop_plan = plan_sequential_pitstops(
        car=car,
        total_distance_km=distance_km,
        full_coords=full_coords,
        initial_safe_range_km=current_insights["safe_usable_range_km"],
        full_safe_range_km=full_insights["safe_usable_range_km"],
        initial_pct=req.current_pct,
        reserve_pct=req.reserve_pct,
    )

    step = max(1, len(full_coords) // 250)
    slim_coords = full_coords[::step]
    if slim_coords[-1] != full_coords[-1]:
        slim_coords.append(full_coords[-1])

    total_trip_hrs = round(drive_hrs + (pitstop_plan["total_stop_time_min"] / 60.0), 2)

    intel = enrich_trip_intelligence(
        car=car,
        distance_km=distance_km,
        expected_range_km=current_insights["expected_km"],
        reserve_pct=req.reserve_pct,
        pitstop_plan=pitstop_plan,
        max_temp_c=max_route_temp_c,
        expressway_pct=expressway_pct,
    )
    pitstop_plan["stops"] = intel["stops"]

    options_for_response = (
        [
            {
                "id": opt["id"],
                "label": opt["label"],
                "distance_km": opt["distance_km"],
                "duration_hrs": opt["duration_hrs"],
                "expressway_pct": opt["expressway_pct"],
                "road_segments": opt.get("road_segments", []),
                "path_coordinates": opt["path_coordinates"],
            }
            for opt in route_options
        ]
        if req.include_alternatives
        else []
    )

    return {
        "car": f"{car['brand']} {car['model']} ({car['variant']})",
        "powertrain_type": car["powertrain_type"],
        "fast_charge_kw": int(car["fast_charge_kw"]),
        "powertrain_verdict": intel["powertrain_verdict"],
        "pitstop_quality": intel.get("pitstop_quality"),
        "gap_radar": intel["gap_radar"],
        "cost_summary": intel["cost_summary"],
        "charging_breakdown_min": intel["charging_breakdown_min"],
        "elevation_analysis": elevation_info,
        "corridor_incidents": [
            {
                "type": "roadblock" if elevation_info.get("steep_climb_warning") else "hazard",
                "title": "Steep Ghat / Climb Advisory" if elevation_info.get("steep_climb_warning") else "Highway Corridor Watch",
                "lat": elevation_info["profile"][len(elevation_info["profile"]) // 2]["lat"],
                "lon": elevation_info["profile"][len(elevation_info["profile"]) // 2]["lon"],
                "note": f"Gain +{elevation_info.get('elevation_gain_m', 0)}m · Extra reserve +{elevation_info.get('recommended_extra_reserve_pct', 0)}%",
                "auto": True,
            }
        ] if elevation_info.get("available") and elevation_info.get("profile") else [],
        "route_options": options_for_response,
        "route": {
            "source": start_full.split(",")[0],
            "destination": end_full.split(",")[0],
            "distance_km": distance_km,
            "driving_duration_hrs": drive_hrs,
            "total_duration_with_stops_hrs": total_trip_hrs,
            "expressway_pct": expressway_pct,
            "live_weather_temp_c": live_temp_c,
            "max_route_temp_c": max_route_temp_c,
            "weather_segments": weather_segments,
            "start_coord": [start_lat, start_lon],
            "end_coord": [end_lat, end_lon],
            "path_coordinates": slim_coords,
        },
        "range_analysis": current_insights,
        "pitstop_plan": pitstop_plan,
    }


FEEDBACK_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "feedback_logs.csv")


@app.post("/feedback")
def submit_feedback(req: FeedbackRequest):
    """Saves real-world Predicted vs Actual range feedback for future ML retraining."""
    file_exists = os.path.isfile(FEEDBACK_FILE)
    pct_used = round(req.start_pct - req.end_pct, 1)
    estimated_full_actual = round((req.actual_distance_km / max(1.0, pct_used)) * 100.0, 1)

    with open(FEEDBACK_FILE, mode="a", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        if not file_exists:
            writer.writerow([
                "timestamp",
                "car_id",
                "source_city",
                "destination_city",
                "predicted_km",
                "actual_distance_km",
                "start_pct",
                "end_pct",
                "pct_used",
                "estimated_full_actual_km",
                "avg_speed_kmh",
                "ac_on",
                "notes",
            ])
        writer.writerow([
            datetime.now().isoformat(timespec="seconds"),
            req.car_id,
            req.source_city,
            req.destination_city,
            req.predicted_km,
            req.actual_distance_km,
            req.start_pct,
            req.end_pct,
            pct_used,
            estimated_full_actual,
            req.avg_speed_kmh,
            req.ac_on,
            req.notes,
        ])

    supabase_saved = insert_row(
        "feedback_logs",
        {
            "timestamp": datetime.now().isoformat(timespec="seconds"),
            "car_id": req.car_id,
            "source_city": req.source_city,
            "destination_city": req.destination_city,
            "predicted_km": float(req.predicted_km),
            "actual_distance_km": float(req.actual_distance_km),
            "start_pct": float(req.start_pct),
            "end_pct": float(req.end_pct),
            "pct_used": float(pct_used),
            "estimated_full_actual_km": float(estimated_full_actual),
            "avg_speed_kmh": float(req.avg_speed_kmh),
            "ac_on": bool(req.ac_on),
            "notes": req.notes or "",
        },
    )

    return {
        "status": "saved",
        "supabase_saved": supabase_saved,
        "message": "Thank you! Real-world feedback recorded for TruRange model training.",
        "estimated_full_actual_km": estimated_full_actual,
    }


INCIDENTS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "incidents.csv")


@app.get("/incidents")
def list_incidents():
    """Returns reported highway incidents (latest 100 from local CSV)."""
    if not os.path.isfile(INCIDENTS_FILE):
        return {"incidents": []}

    rows = []
    with open(INCIDENTS_FILE, mode="r", newline="", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for row in reader:
            try:
                rows.append({
                    "timestamp": row.get("timestamp", ""),
                    "type": row.get("type", "hazard"),
                    "lat": float(row["lat"]),
                    "lon": float(row["lon"]),
                    "note": row.get("note", ""),
                    "city": row.get("city", ""),
                })
            except Exception:
                continue
    return {"incidents": rows[-100:]}


@app.post("/incidents")
def report_incident(req: IncidentReportRequest):
    """Saves a community-reported incident (charger down, roadblock, hazard)."""
    file_exists = os.path.isfile(INCIDENTS_FILE)
    ts = datetime.now().isoformat(timespec="seconds")

    with open(INCIDENTS_FILE, mode="a", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        if not file_exists:
            writer.writerow(["timestamp", "type", "lat", "lon", "note", "city"])
        writer.writerow([ts, req.type, req.lat, req.lon, req.note, req.city])

    supabase_saved = insert_row(
        "incidents",
        {
            "timestamp": ts,
            "type": req.type,
            "lat": float(req.lat),
            "lon": float(req.lon),
            "note": req.note or "",
            "city": req.city or "",
        },
    )

    return {
        "status": "saved",
        "supabase_saved": supabase_saved,
        "incident": {
            "timestamp": ts,
            "type": req.type,
            "lat": req.lat,
            "lon": req.lon,
            "note": req.note,
            "city": req.city,
        },
    }