import math
import os
import re
import time
import requests
from fastapi import HTTPException

WEATHER_API_KEY = os.getenv("WEATHER_API_KEY", "").strip()
SUPABASE_URL = os.getenv("SUPABASE_URL", "").strip()
SUPABASE_KEY = os.getenv("SUPABASE_KEY", "").strip()

_CACHE = {}
CACHE_TTL_SECONDS = {
    "geocode": 86400,
    "weather": 1800,
    "pitstops": 43200,
}

NOMINATIM_HEADERS = {
    "User-Agent": "TruRange-Navigator/2.0 (support@trurange.in)",
    "Accept": "application/json",
}


def _get_cache(key: str):
    entry = _CACHE.get(key)
    if entry and entry["expires_at"] > time.time():
        return entry["value"]
    return None


def _set_cache(key: str, value, category: str):
    ttl = CACHE_TTL_SECONDS.get(category, 3600)
    _CACHE[key] = {"value": value, "expires_at": time.time() + ttl}


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return round(2 * r * math.asin(math.sqrt(a)), 1)


def _parse_lat_lon_query(city_name: str):
    match = re.match(r"^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$", city_name or "")
    if not match:
        return None
    lat, lon = float(match.group(1)), float(match.group(2))
    if -90 <= lat <= 90 and -180 <= lon <= 180:
        return (lat, lon)
    return None


def _normalize_city_queries(city_name: str) -> list[str]:
    cleaned = " ".join(str(city_name or "").strip().split())
    if not cleaned:
        return []
    parts = [p.strip() for p in cleaned.split(",") if p.strip()]
    candidates = [cleaned]
    if len(parts) >= 2:
        candidates.append(f"{parts[0]}, {parts[-1]}")
        candidates.append(parts[0])
    if "india" not in cleaned.lower() and parts:
        candidates.append(f"{parts[0]}, India")

    seen = set()
    out = []
    for q in candidates:
        key = q.lower()
        if key not in seen:
            seen.add(key)
            out.append(q)
    return out


def _geocode_single_query(query_text: str):
    cache_key = f"geocode:{query_text.lower()}"
    cached = _get_cache(cache_key)
    if cached is not None:
        return cached

    raw = query_text.strip()
    has_region_hint = "," in raw
    q = raw if "india" in raw.lower() else f"{raw}, India"
    tokens = [
        t.strip().lower()
        for t in re.split(r"[,\s]+", raw)
        if len(t.strip()) >= 3 and t.strip().lower() != "india"
    ]

    try:
        resp = requests.get(
            "https://nominatim.openstreetmap.org/search",
            params={
                "q": q,
                "format": "json",
                "accept-language": "en",
                "countrycodes": "in",
                "limit": 6,
                "addressdetails": 1,
            },
            headers=NOMINATIM_HEADERS,
            timeout=10,
        )
        resp.raise_for_status()
        data = resp.json() or []
    except Exception:
        data = []

    candidates = []
    for item in data:
        try:
            lat = float(item["lat"])
            lon = float(item["lon"])
        except (KeyError, TypeError, ValueError):
            continue

        display = str(item.get("display_name", "")).lower()
        addr = item.get("address") or {}
        addr_blob = " ".join(str(v).lower() for v in addr.values())
        blob = f"{display} {addr_blob}"

        score = float(item.get("importance") or 0.0)
        if has_region_hint:
            matched = sum(1 for tok in tokens[1:] if tok in blob)
            score += matched * 2.5
            if matched == 0 and len(tokens) > 1:
                score -= 2.0

        osm_type = str(item.get("type") or "").lower()
        if osm_type in {"village", "town", "city", "hamlet", "suburb"}:
            score += 0.4

        label = item.get("display_name") or query_text
        candidates.append((score, lat, lon, label))

    if not candidates:
        return None

    candidates.sort(key=lambda x: x[0], reverse=True)
    _, best_lat, best_lon, best_label = candidates[0]
    result = (best_lat, best_lon, best_label)
    _set_cache(cache_key, result, "geocode")
    return result


def get_city_coordinates(city_name: str):
    raw = (city_name or "").strip()
    if not raw:
        raise ValueError("City name cannot be empty.")

    direct = _parse_lat_lon_query(raw)
    if direct:
        return (direct[0], direct[1], raw)

    for candidate_q in _normalize_city_queries(raw):
        resolved = _geocode_single_query(candidate_q)
        if resolved is not None:
            return resolved

    raise ValueError(f"Could not resolve location: {city_name}")


def resolve_location(city_name: str, coord=None):
    if isinstance(coord, (list, tuple)) and len(coord) == 2:
        try:
            lat = float(coord[0])
            lon = float(coord[1])
            if -90 <= lat <= 90 and -180 <= lon <= 180:
                label = (city_name or "").strip() or f"{lat:.4f}, {lon:.4f}"
                return (lat, lon, label)
        except (TypeError, ValueError):
            pass

    return get_city_coordinates(city_name)


def _classify_road_type(combined_text: str) -> str:
    text = (combined_text or "").lower()
    exp_keywords = (
        "expressway",
        "expwy",
        "ne-",
        "trans-haryana",
        "delhi-mumbai",
        "amritsar",
        "jamnagar",
    )
    if any(k in text for k in exp_keywords):
        return "Expressway"
    if re.search(r"\bnh[-\s]?\d+\b", text) or "national highway" in text:
        return "NH"
    if re.search(r"\bsh[-\s]?\d+\b", text) or "state highway" in text:
        return "SH"
    return "Local / Arterial"


def extract_road_segments(route_obj: dict) -> list[dict]:
    """Aggregates OSRM step metadata into concise road/highway segments."""
    segments = []
    for leg in route_obj.get("legs", []):
        for step in leg.get("steps", []):
            dist_km = round(float(step.get("distance", 0.0)) / 1000.0, 2)
            if dist_km < 0.3:
                continue
            name = str(step.get("name") or "").strip()
            ref = str(step.get("ref") or "").strip()
            label = ref or name or "Connecting Road"
            road_type = _classify_road_type(f"{ref} {name}")

            if segments and segments[-1]["label"] == label and segments[-1]["type"] == road_type:
                segments[-1]["distance_km"] = round(segments[-1]["distance_km"] + dist_km, 2)
            else:
                segments.append({
                    "label": label,
                    "type": road_type,
                    "distance_km": dist_km,
                })
    return segments[:12]


def _estimate_expressway_pct(route_obj: dict, distance_km: float, duration_hrs: float) -> float:
    total_dist = 0.0
    exp_dist = 0.0

    for leg in route_obj.get("legs", []):
        for step in leg.get("steps", []):
            step_km = float(step.get("distance", 0.0)) / 1000.0
            total_dist += step_km
            name = str(step.get("name", "")).lower()
            ref = str(step.get("ref", "")).lower()
            if _classify_road_type(f"{ref} {name}") == "Expressway":
                exp_dist += step_km

    if total_dist > 0:
        return round(min(100.0, max(0.0, (exp_dist / total_dist) * 100.0)), 1)

    avg_speed = distance_km / max(0.1, duration_hrs)
    if avg_speed >= 82:
        return 70.0
    if avg_speed >= 68:
        return 45.0
    return 20.0


def get_osrm_route(start_lat: float, start_lon: float, end_lat: float, end_lon: float):
    url = f"http://router.project-osrm.org/route/v1/driving/{start_lon},{start_lat};{end_lon},{end_lat}"
    params = {
        "overview": "full",
        "geometries": "geojson",
        "alternatives": "true",
        "steps": "true",
    }
    try:
        resp = requests.get(url, params=params, timeout=12)
        data = resp.json()
    except Exception:
        raise HTTPException(status_code=503, detail="Routing service temporarily unavailable.")

    if data.get("code") != "Ok" or not data.get("routes"):
        raise HTTPException(status_code=400, detail="Could not calculate driving route between these locations.")

    routes_out = []
    for idx, r in enumerate(data["routes"][:3]):
        dist_km = round(float(r["distance"]) / 1000.0, 1)
        dur_hrs = round(float(r["duration"]) / 3600.0, 2)
        coords = [[coord[1], coord[0]] for coord in r["geometry"]["coordinates"]]
        exp_pct = _estimate_expressway_pct(r, dist_km, dur_hrs)
        road_segments = extract_road_segments(r)

        step = max(1, len(coords) // 250)
        slim_coords = coords[::step]
        if slim_coords[-1] != coords[-1]:
            slim_coords.append(coords[-1])

        routes_out.append({
            "id": f"route_{idx + 1}",
            "label": "Fastest Expressway" if idx == 0 else f"Alternate Corridor {idx}",
            "distance_km": dist_km,
            "duration_hrs": dur_hrs,
            "expressway_pct": exp_pct,
            "road_segments": road_segments,
            "full_coords": coords,
            "path_coordinates": slim_coords,
        })

    primary = routes_out[0]
    return (
        primary["distance_km"],
        primary["duration_hrs"],
        primary["full_coords"],
        primary["expressway_pct"],
        routes_out,
    )


def get_route_weather_segments(coords: list, max_points: int = 7) -> list:
    if not coords:
        return []

    total_pts = len(coords)
    count = min(max_points, total_pts)
    indices = sorted(set(int(round(i * (total_pts - 1) / max(1, count - 1))) for i in range(count)))

    segments = []
    for pos, idx in enumerate(indices):
        lat, lon = float(coords[idx][0]), float(coords[idx][1])
        temp_c = get_live_temperature(lat, lon)
        progress_pct = round((idx / max(1, total_pts - 1)) * 100.0, 1)

        if temp_c >= 42:
            heat_level = "extreme_heat"
            heat_alert = f"Extreme heat ({temp_c} C) - high AC & derating risk"
        elif temp_c >= 37:
            heat_level = "high_heat"
            heat_alert = f"Hot stretch ({temp_c} C) - monitor EV range"
        else:
            heat_level = "normal"
            heat_alert = f"Normal temp ({temp_c} C)"

        segments.append({
            "segment_index": pos,
            "progress_pct": progress_pct,
            "coord": [lat, lon],
            "temp_c": temp_c,
            "heat_level": heat_level,
            "heat_alert": heat_alert,
        })

    return segments


def get_live_temperature(lat: float, lon: float) -> float:
    """Fetches live temp via WeatherAPI.com (30-min cache), falling back to Open-Meteo then 30.0 C."""
    cache_key = f"weather:{round(lat, 1)}:{round(lon, 1)}"
    cached = _get_cache(cache_key)
    if cached is not None:
        return cached

    if WEATHER_API_KEY:
        try:
            url = "https://api.weatherapi.com/v1/current.json"
            params = {"key": WEATHER_API_KEY, "q": f"{lat},{lon}", "aqi": "no"}
            resp = requests.get(url, params=params, timeout=6)
            resp.raise_for_status()
            temp = float(resp.json()["current"]["temp_c"])
            _set_cache(cache_key, temp, "weather")
            return temp
        except Exception as e:
            print(f"[Weather] WeatherAPI failed: {e}")

    try:
        url = "https://api.open-meteo.com/v1/forecast"
        params = {"latitude": lat, "longitude": lon, "current_weather": "true"}
        resp = requests.get(url, params=params, timeout=6)
        temp = float(resp.json()["current_weather"]["temperature"])
        _set_cache(cache_key, temp, "weather")
        return temp
    except Exception:
        return 30.0


def _get_nearest_town_name(lat: float, lon: float) -> str:
    try:
        rev_url = "https://nominatim.openstreetmap.org/reverse"
        rev_params = {"lat": lat, "lon": lon, "format": "json"}
        rev_data = requests.get(rev_url, params=rev_params, headers=NOMINATIM_HEADERS, timeout=6).json()
        addr = rev_data.get("address", {})
        return (
            addr.get("town")
            or addr.get("city")
            or addr.get("county")
            or addr.get("state_district")
            or "Highway Junction"
        )
    except Exception:
        return "Highway Junction"


def _query_overpass(lat: float, lon: float, amenity: str, default_label: str, radius_m: int):
    overpass_query = f"""
    [out:json][timeout:10];
    (
      node["amenity"="{amenity}"](around:{radius_m},{lat},{lon});
      way["amenity"="{amenity}"](around:{radius_m},{lat},{lon});
    );
    out center 8;
    """
    stations = []
    seen_coords = set()

    try:
        url = "https://overpass-api.de/api/interpreter"
        resp = requests.post(url, data={"data": overpass_query}, timeout=10)
        elements = resp.json().get("elements", [])

        for el in elements:
            tags = el.get("tags", {})
            s_lat = el.get("lat") or el.get("center", {}).get("lat")
            s_lon = el.get("lon") or el.get("center", {}).get("lon")
            if not (s_lat and s_lon):
                continue

            s_lat, s_lon = round(float(s_lat), 6), round(float(s_lon), 6)
            dedup_key = (round(s_lat, 3), round(s_lon, 3))
            if dedup_key in seen_coords:
                continue
            seen_coords.add(dedup_key)

            dist_km = _haversine_km(lat, lon, s_lat, s_lon)
            name = tags.get("name") or tags.get("operator") or tags.get("brand") or default_label
            stations.append({
                "name": name,
                "operator": tags.get("operator", "OpenStreetMap Directory"),
                "status": "OSM Listed (Verify Live Availability)",
                "confidence": "verified_osm",
                "distance_km": dist_km,
                "detour_km": dist_km,
                "lat": s_lat,
                "lon": s_lon,
                "google_maps_url": f"https://www.google.com/maps/search/?api=1&query={s_lat},{s_lon}",
            })
            if len(stations) >= 5:
                break
    except Exception:
        pass

    return stations


def find_nearby_pitstops(lat: float, lon: float, powertrain_type: str, radius_m: int = 20000):
    cache_key = f"poi:{powertrain_type}:{round(lat, 2)}:{round(lon, 2)}"
    cached = _get_cache(cache_key)
    if cached:
        return cached

    amenity = "charging_station" if powertrain_type == "EV" else "fuel"
    default_label = "EV Fast Charging Hub" if powertrain_type == "EV" else "Highway Fuel Station"
    maps_query = "EV+charging+station" if powertrain_type == "EV" else "petrol+pump"

    stations = _query_overpass(lat, lon, amenity, default_label, radius_m)
    if not stations and radius_m < 50000:
        stations = _query_overpass(lat, lon, amenity, default_label, 50000)

    if not stations:
        town = _get_nearest_town_name(lat, lon)
        stations = [
            {
                "name": f"{default_label} - Near {town}",
                "operator": "TruRange Highway Zone Fallback",
                "status": "Unverified (Search Nearby on Maps)",
                "confidence": "fallback_estimate",
                "distance_km": 0.0,
                "detour_km": 0.0,
                "lat": round(lat, 6),
                "lon": round(lon, 6),
                "google_maps_url": f"https://www.google.com/maps/search/{maps_query}/@{lat},{lon},13z",
            },
            {
                "name": f"Backup Corridor Stop - {town} Bypass",
                "operator": "TruRange Corridor Fallback",
                "status": "Unverified (Check Live App)",
                "confidence": "fallback_estimate",
                "distance_km": 5.0,
                "detour_km": 5.0,
                "lat": round(lat + 0.02, 6),
                "lon": round(lon + 0.02, 6),
                "google_maps_url": f"https://www.google.com/maps/search/{maps_query}/@{lat + 0.02},{lon + 0.02},13z",
            },
        ]

    _set_cache(cache_key, stations, "pitstops")
    return stations