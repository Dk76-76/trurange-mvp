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
    reserve_pct = max(5.0, min(40.0, float(reserve_pct)))

    reserve_factor = max(0.65, min(1.10, (100.0 - reserve_pct) / 85.0))
    effective_initial_range_km = round(initial_safe_range_km * reserve_factor, 1)

    if total_distance_km <= effective_initial_range_km or not full_coords:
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
    max_stops = 8

    for stop_num in range(1, max_stops + 1):
        remaining_km = total_distance_km - traveled_km
        if remaining_km <= current_safe_range_km:
            break

        leg_distance_km = round(current_safe_range_km * 0.98, 1)
        traveled_km = round(traveled_km + leg_distance_km, 1)
        if traveled_km >= total_distance_km:
            break

        ratio = min(0.95, traveled_km / total_distance_km)
        coord_idx = min(len(full_coords) - 1, int(len(full_coords) * ratio))
        stop_coord = full_coords[coord_idx]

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

        current_pct = target_refill_pct
        current_safe_range_km = round(full_safe_range_km * (target_refill_pct / 100.0) * reserve_factor, 1)

    return {
        "needs_pitstop": len(stops) > 0,
        "total_stops": len(stops),
        "total_stop_time_min": total_stop_time_min,
        "reserve_pct": reserve_pct,
        "stops": stops,
    }


def enrich_trip_intelligence(
    car,
    distance_km: float,
    expected_range_km: float,
    reserve_pct: float,
    pitstop_plan: dict,
    max_temp_c: float = 30.0,
    expressway_pct: float = 0.0,
    tariff_per_kwh: float = 18.0,
    fuel_price_inr: float = 102.0,
) -> dict:
    powertrain = str(car["powertrain_type"])
    battery_kwh = float(car.get("battery_kwh", 0) or 0)
    tank_l = float(car.get("fuel_tank_litres", 0) or 0)

    usable_factor = max(0.35, 1.0 - (float(reserve_pct) / 100.0))
    safe_leg_km = round(float(expected_range_km) * usable_factor, 1)

    stops = pitstop_plan.get("stops", [])
    enriched_stops = []
    gap_alerts = []
    prev_km = 0.0
    total_energy_cost = 0.0
    total_fast_80_min = 0
    total_topup_min = 0
    verified_stops = 0

    for idx, stop in enumerate(stops, start=1):
        at_km = float(stop.get("at_km", 0.0))
        leg_km = round(max(0.0, at_km - prev_km), 1)
        prev_km = at_km

        arr_pct = float(stop.get("arrival_pct", 15.0))
        refill_pct = float(stop.get("refill_to_pct", 80.0))
        delta_pct = max(0.0, refill_pct - arr_pct)

        if powertrain == "EV":
            kwh_added = battery_kwh * (delta_pct / 100.0)
            stop_cost = round(kwh_added * tariff_per_kwh)
            fast_pct = max(0.0, min(refill_pct, 80.0) - min(arr_pct, 80.0))
            topup_pct = max(0.0, refill_pct - max(arr_pct, 80.0))
            fast_min = int(round((fast_pct / 100.0) * 45))
            topup_min = int(round((topup_pct / 100.0) * 90))
        else:
            litres_added = max(25.0, tank_l) * (delta_pct / 100.0)
            stop_cost = round(litres_added * fuel_price_inr)
            fast_min = int(stop.get("estimated_stop_min", 10))
            topup_min = 0

        primary = stop.get("primary_station") or {}
        confidence = primary.get("confidence") or (
            "verified_osm" if "Fallback" not in str(primary.get("operator", "")) else "fallback_estimate"
        )
        if confidence == "verified_osm":
            verified_stops += 1

        total_energy_cost += stop_cost
        total_fast_80_min += fast_min
        total_topup_min += topup_min

        gap_risk = leg_km > safe_leg_km
        if gap_risk:
            gap_alerts.append({
                "stop_number": idx,
                "leg_km": leg_km,
                "safe_leg_km": safe_leg_km,
                "message": f"Leg {idx} ({leg_km} km) is above safe reserve limit ({safe_leg_km} km).",
            })

        enriched_stops.append({
            **stop,
            "leg_distance_km": leg_km,
            "estimated_cost_inr": int(stop_cost),
            "station_confidence": confidence,
            "charging_curve": {
                "fast_0_to_80_min": fast_min,
                "topup_80_to_100_min": topup_min,
            },
            "gap_risk": gap_risk,
        })

    final_leg_km = round(max(0.0, float(distance_km) - prev_km), 1)
    if final_leg_km > safe_leg_km:
        gap_alerts.append({
            "stop_number": len(stops) + 1,
            "leg_km": final_leg_km,
            "safe_leg_km": safe_leg_km,
            "message": f"Final stretch ({final_leg_km} km) is above safe reserve limit ({safe_leg_km} km).",
        })

    if powertrain == "EV":
        if len(gap_alerts) >= 2 or (expressway_pct >= 65 and max_temp_c >= 40):
            verdict = "Tight Stops"
        elif len(gap_alerts) == 1:
            verdict = "Plan Carefully"
        else:
            verdict = "EV Friendly"
    else:
        verdict = "Fuel/Diesel Recommended" if expressway_pct >= 60 else "Flexible"

    is_local_short_route = float(distance_km) < 15.0 and float(expressway_pct) == 0.0
    toll_est_inr = 0 if is_local_short_route else int(round(float(distance_km) * (1.8 if expressway_pct >= 50 else 1.1)))

    return {
        "stops": enriched_stops,
        "pitstop_quality": {
            "total_stops": len(enriched_stops),
            "verified_osm_stops": verified_stops,
            "fallback_stops": max(0, len(enriched_stops) - verified_stops),
        },
        "gap_radar": {
            "safe_leg_km": safe_leg_km,
            "alerts_count": len(gap_alerts),
            "alerts": gap_alerts,
        },
        "cost_summary": {
            "energy_or_fuel_inr": int(round(total_energy_cost)),
            "estimated_toll_inr": toll_est_inr,
            "is_local_short_route": is_local_short_route,
            "total_estimated_inr": int(round(total_energy_cost + toll_est_inr)),
        },
        "charging_breakdown_min": {
            "fast_0_to_80_min": total_fast_80_min,
            "topup_80_to_100_min": total_topup_min,
        },
        "powertrain_verdict": verdict,
    }