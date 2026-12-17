import time
import requests
from fastapi import HTTPException

# Simple in-memory TTL cache (₹0 cost, protects Nominatim/Overpass from rate limits)
_CACHE = {}
CACHE_TTL_SECONDS = {
    "geocode": 86400,   # 24 hours
    "weather": 1800,    # 30 minutes
    "pitstops": 43200,  # 12 hours
}


def _get_cache(key: str):
    entry = _CACHE.get(key)
    if entry and entry["expires_at"] > time.time():
        return entry["value"]
    return None


def _set_cache(key: str, value, category: str):
    ttl = CACHE_TTL_SECONDS.get(category, 3600)
    _CACHE[key] = {"value": value, "expires_at": time.time() + ttl}


def get_city_coordinates(city_name: str):
    """Converts city/place name to (lat, lon, display_name) with 24h cache + Open-Meteo fallback."""
    cache_key = f"geo:{city_name.strip().lower()}"
    cached = _get_cache(cache_key)
    if cached:
        return cached

    # Layer 1: Try OpenStreetMap Nominatim
    try:
        url = "https://nominatim.openstreetmap.org/search"
        params = {"q": f"{city_name}, India", "format": "json", "limit": 1}
        headers = {"User-Agent": "TruRangeApp/1.0 (https://trurange.in)"}
        resp = requests.get(url, params=params, headers=headers, timeout=10)
        resp.raise_for_status()
        data = resp.json()
        if data:
            result = (float(data[0]["lat"]), float(data[0]["lon"]), data[0]["display_name"])
            _set_cache(cache_key, result, "geocode")
            return result
    except Exception as e:
        print(f"[Geocoding] Nominatim failed for '{city_name}': {e}")

    # Layer 2: Automatic Fallback to Open-Meteo Geocoding API (Free, no key, fast)
    try:
        om_url = "https://geocoding-api.open-meteo.com/v1/search"
        om_params = {"name": city_name, "count": 5, "language": "en", "format": "json"}
        om_resp = requests.get(om_url, params=om_params, timeout=10)
        om_resp.raise_for_status()
        om_results = om_resp.json().get("results", [])

        if om_results:
            # Prefer match inside India
            match = next(
                (r for r in om_results if r.get("country_code") == "IN"),
                om_results[0]
            )
            display_name = f"{match['name']}, {match.get('admin1', '')}, India".strip(", ")
            result = (float(match["latitude"]), float(match["longitude"]), display_name)
            _set_cache(cache_key, result, "geocode")
            return result
    except Exception as e:
        print(f"[Geocoding] Open-Meteo fallback failed for '{city_name}': {e}")

    raise HTTPException(
        status_code=503,
        detail=f"Geocoding service temporarily unavailable for '{city_name}'."
    )


def get_osrm_route(start_lat: float, start_lon: float, end_lat: float, end_lon: float):
    """Fetches real highway distance, duration, and route coordinates from OSRM."""
    url = f"http://router.project-osrm.org/route/v1/driving/{start_lon},{start_lat};{end_lon},{end_lat}"
    params = {"overview": "full", "geometries": "geojson"}
    try:
        resp = requests.get(url, params=params, timeout=12)
        data = resp.json()
    except Exception:
        raise HTTPException(status_code=503, detail="Routing service temporarily unavailable.")

    if data.get("code") != "Ok" or not data.get("routes"):
        raise HTTPException(status_code=400, detail="Could not calculate driving route between these locations.")

    route = data["routes"][0]
    distance_km = round(route["distance"] / 1000.0, 1)
    duration_hrs = round(route["duration"] / 3600.0, 2)
    full_coords = [[coord[1], coord[0]] for coord in route["geometry"]["coordinates"]]
    return distance_km, duration_hrs, full_coords


def get_live_temperature(lat: float, lon: float) -> float:
    """Fetches live ambient temperature from Open-Meteo with 30-min rounded-coord caching."""
    cache_key = f"weather:{round(lat, 1)}:{round(lon, 1)}"
    cached = _get_cache(cache_key)
    if cached is not None:
        return cached

    try:
        url = "https://api.open-meteo.com/v1/forecast"
        params = {"latitude": lat, "longitude": lon, "current_weather": "true"}
        resp = requests.get(url, params=params, timeout=6)
        temp = float(resp.json()["current_weather"]["temperature"])
        _set_cache(cache_key, temp, "weather")
        return temp
    except Exception:
        return 30.0  # Safe Indian average fallback


def _get_nearest_town_name(lat: float, lon: float) -> str:
    try:
        rev_url = "https://nominatim.openstreetmap.org/reverse"
        rev_params = {"lat": lat, "lon": lon, "format": "json"}
        headers = {"User-Agent": "TruRangeApp/1.0 (contact@trurange.in)"}
        rev_data = requests.get(rev_url, params=rev_params, headers=headers, timeout=6).json()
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


def find_nearby_pitstops(lat: float, lon: float, powertrain_type: str, radius_m: int = 20000):
    """Finds real EV chargers or fuel pumps within radius_m with caching & deduplication."""
    cache_key = f"poi:{powertrain_type}:{round(lat, 2)}:{round(lon, 2)}"
    cached = _get_cache(cache_key)
    if cached:
        return cached

    amenity = "charging_station" if powertrain_type == "EV" else "fuel"
    default_label = "EV Fast Charging Hub" if powertrain_type == "EV" else "Highway Fuel Station"
    maps_query = "EV+charging+station" if powertrain_type == "EV" else "petrol+pump"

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

            name = tags.get("name") or tags.get("operator") or tags.get("brand") or default_label
            stations.append({
                "name": name,
                "operator": tags.get("operator", "OpenStreetMap Directory"),
                "status": "OSM Listed (Verify Live Availability)",
                "lat": s_lat,
                "lon": s_lon,
                "google_maps_url": f"https://www.google.com/maps/search/?api=1&query={s_lat},{s_lon}"
            })
            if len(stations) >= 5:
                break
    except Exception:
        pass

    if not stations:
        town = _get_nearest_town_name(lat, lon)
        stations.append({
            "name": f"{default_label} — Near {town}",
            "operator": "TruRange Highway Zone Fallback",
            "status": "Unverified (Search Nearby on Maps)",
            "lat": round(lat, 6),
            "lon": round(lon, 6),
            "google_maps_url": f"https://www.google.com/maps/search/{maps_query}/@{lat},{lon},13z"
        })

    _set_cache(cache_key, stations, "pitstops")
    return stations