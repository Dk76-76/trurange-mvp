from backend.routing_service import find_nearby_pitstops


def estimate_stop_duration_min(car, arrival_pct: float, target_pct: float = 80.0) -> int:
    """Estimates realistic charging time for EVs (20-80% fast curve) or refueling time for ICE/Hybrid."""
    if car["powertrain_type"] != "EV":
        return 10  # Standard fuel refill + quick highway break

    battery_kwh = float(car.get("battery_kwh", 0) or 0)
    fast_charge_kw = float(car.get("fast_charge_kw", 0) or 0)
    if battery_kwh <= 0 or fast_charge_kw <= 0:
        return 45

    pct_to_add = max(0.0, target_pct - arrival_pct)
    energy_needed_kwh = battery_kwh * (pct_to_add / 100.0)
    # Use 80% of peak DC charge rate to account for thermal throttling / charging curve taper
    effective_kw = fast_charge_kw * 0.80
    hours = energy_needed_kwh / effective_kw
    return max(10, int(round(hours * 60)))


def plan_sequential_pitstops(
    car,
    total_distance_km: float,
    full_coords: list,
    initial_safe_range_km: float,
    full_safe_range_km: float,
    initial_pct: float,
    reserve_pct: float = 15.0,
) -> dict:
    """
    Plans 0, 1, or multiple sequential highway pitstops until the destination is safely reachable.
    EVs recharge to 80% at each stop (optimal fast-charge curve); Fuel/Hybrids refill to 100%.
    """
    powertrain = car["powertrain_type"]
    target_refill_pct = 80.0 if powertrain == "EV" else 100.0
    reserve_pct = max(5.0, min(40.0, float(reserve_pct)))  # Minimum safe arrival reserve buffer

    # Scale usable leg range slightly by reserve buffer (15% baseline = 1.0x)
    reserve_factor = max(0.65, min(1.10, (100.0 - reserve_pct) / 85.0))
    effective_initial_range_km = round(initial_safe_range_km * reserve_factor, 1)

    if total_distance_km <= effective_initial_range_km:
        return {
            "needs_pitstop": False,
            "total_stops": 0,
            "total_stop_time_min": 0,
            "reserve_pct": reserve_pct,
            "stops": [],
        }

    stops = []
    traveled_km = 0.0
    current_safe_range_km = effective_initial_range_km
    current_pct = initial_pct
    total_stop_time_min = 0
    max_stops = 8  # Safety guard against infinite loops

    for stop_num in range(1, max_stops + 1):
        remaining_km = total_distance_km - traveled_km
        if remaining_km <= current_safe_range_km:
            break

        # Stop slightly before safe_range runs out
        leg_distance_km = round(current_safe_range_km * 0.98, 1)
        traveled_km = round(traveled_km + leg_distance_km, 1)

        if traveled_km >= total_distance_km:
            break

        # Map traveled_km to route coordinate
        ratio = min(0.95, traveled_km / total_distance_km)
        coord_idx = min(len(full_coords) - 1, int(len(full_coords) * ratio))
        stop_coord = full_coords[coord_idx]

        # Estimate arrival % and charging/refuel time
        pct_used = (leg_distance_km / max(1.0, current_safe_range_km)) * max(1.0, current_pct - reserve_pct)
        arrival_pct = round(max(reserve_pct, current_pct - pct_used), 1)
        stop_duration_min = estimate_stop_duration_min(car, arrival_pct, target_refill_pct)
        total_stop_time_min += stop_duration_min

        nearby_stations = find_nearby_pitstops(stop_coord[0], stop_coord[1], powertrain)
        stops.append({
            "stop_number": stop_num,
            "at_km": traveled_km,
            "arrival_pct": arrival_pct,
            "refill_to_pct": target_refill_pct,
            "estimated_stop_min": stop_duration_min,
            "search_coord": stop_coord,
            "primary_station": nearby_stations[0] if nearby_stations else None,
            "alternatives": nearby_stations[1:] if len(nearby_stations) > 1 else [],
        })

        # Update available range for next leg after charging/refueling
        current_pct = target_refill_pct
        current_safe_range_km = round(full_safe_range_km * (target_refill_pct / 100.0) * reserve_factor, 1)

    return {
        "needs_pitstop": len(stops) > 0,
        "total_stops": len(stops),
        "total_stop_time_min": total_stop_time_min,
        "reserve_pct": reserve_pct,
        "stops": stops,
    }