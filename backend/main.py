import csv
import os
from datetime import datetime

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
from backend.schemas import FeedbackRequest, RangeRequest, TripPlanRequest
from backend.supabase_client import insert_row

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
    """Plans a full highway trip with live weather, ML range band, and sequential multi-stop pitstops."""
    car = get_car_by_id(req.car_id)
    if car is None:
        raise HTTPException(status_code=404, detail="Car ID not found.")

    # 1. Resolve start & destination using selected coords (if provided) + cached geocoder fallback
    source_coord = getattr(req, "source_coord", None)
    dest_coord = getattr(req, "dest_coord", None)
    try:
        start_lat, start_lon, start_full = resolve_location(req.source_city, source_coord)
        end_lat, end_lon, end_full = resolve_location(req.destination_city, dest_coord)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    # 2. Fetch real highway routes (primary + alternatives) from OSRM
    distance_km, drive_hrs, full_coords, expressway_pct, route_options = get_osrm_route(
        start_lat, start_lon, end_lat, end_lon
    )

    # 3. Fetch live midpoint + segment-wise weather along route (cached)
    mid_lat, mid_lon = (start_lat + end_lat) / 2.0, (start_lon + end_lon) / 2.0
    live_temp_c = get_live_temperature(mid_lat, mid_lon)
    weather_segments = get_route_weather_segments(full_coords, max_points=7)
    max_route_temp_c = max([seg["temp_c"] for seg in weather_segments] + [live_temp_c])

    # 4. Predict range for current charge/fuel AND full 100% (used for post-pitstop legs)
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

    # 5. Run sequential multi-stop pitstop engine
    pitstop_plan = plan_sequential_pitstops(
        car=car,
        total_distance_km=distance_km,
        full_coords=full_coords,
        initial_safe_range_km=current_insights["safe_usable_range_km"],
        full_safe_range_km=full_insights["safe_usable_range_km"],
        initial_pct=req.current_pct,
        reserve_pct=req.reserve_pct,
    )

    # Downsample route geometry for fast frontend rendering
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
        "gap_radar": intel["gap_radar"],
        "cost_summary": intel["cost_summary"],
        "charging_breakdown_min": intel["charging_breakdown_min"],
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