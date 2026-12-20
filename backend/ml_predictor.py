import os
import joblib
import pandas as pd

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_PATH = os.path.join(BASE_DIR, "dataset", "cars_dataset.csv")
MODEL_PATH = os.path.join(BASE_DIR, "backend", "trurange_model.pkl")

# Load once when backend starts (Fast & RAM-efficient)
cars_df = pd.read_csv(DATA_PATH)
bundle = joblib.load(MODEL_PATH)
ml_model = bundle["model"]
feature_cols = bundle["feature_cols"]
powertrain_map = bundle["powertrain_map"]


def get_car_by_id(car_id: str):
    row = cars_df[cars_df["car_id"] == car_id]
    if row.empty:
        return None
    return row.iloc[0]


def _raw_predict(car, current_pct, avg_speed_kmh, ac_on, ambient_temp_c, payload_kg, elevation_gain_m_per_km) -> float:
    p_code = powertrain_map.get(car["powertrain_type"], 2)
    input_df = pd.DataFrame([{
        "powertrain_code": p_code,
        "claimed_range_km": car["total_claimed_range_km"],
        "kerb_weight_kg": car["kerb_weight_kg"],
        "current_pct": current_pct,
        "avg_speed_kmh": avg_speed_kmh,
        "ac_on": ac_on,
        "ambient_temp_c": ambient_temp_c,
        "payload_kg": payload_kg,
        "elevation_gain_m_per_km": elevation_gain_m_per_km
    }])[feature_cols]
    return float(ml_model.predict(input_df)[0])


def predict_with_insights(
    car,
    current_pct: float,
    avg_speed_kmh: float,
    ac_on: int,
    ambient_temp_c: float,
    payload_kg: float,
    elevation_gain_m_per_km: float = 1.5
) -> dict:
    """Returns predicted range, conservative/optimistic band, and factor-by-factor impact."""
    expected_km = _raw_predict(
        car, current_pct, avg_speed_kmh, ac_on, ambient_temp_c, payload_kg, elevation_gain_m_per_km
    )

    # Explainability: compare against ideal/neutral baselines
    no_ac_km = _raw_predict(car, current_pct, avg_speed_kmh, 0, ambient_temp_c, payload_kg, elevation_gain_m_per_km)
    ideal_speed_km = _raw_predict(car, current_pct, 75.0, ac_on, ambient_temp_c, payload_kg, elevation_gain_m_per_km)
    ideal_temp_km = _raw_predict(car, current_pct, avg_speed_kmh, ac_on, 25.0, payload_kg, elevation_gain_m_per_km)

    ac_impact_km = round(expected_km - no_ac_km, 1) if ac_on == 1 else 0.0
    speed_impact_km = round(expected_km - ideal_speed_km, 1)
    weather_impact_km = round(expected_km - ideal_temp_km, 1)

    # Practical uncertainty band (for real Indian highway variability)
    conservative_km = round(expected_km * 0.85, 1)  # 15% safety buffer
    optimistic_km = round(expected_km * 1.05, 1)

    return {
        "expected_km": round(expected_km, 1),
        "safe_usable_range_km": conservative_km,
        "range_band_km": {
            "conservative": conservative_km,
            "expected": round(expected_km, 1),
            "optimistic": optimistic_km
        },
        "confidence": "High (ML v1.0 + 15% Buffer)",
        "impact_breakdown_km": {
            "ac_usage": ac_impact_km,
            "speed_vs_75kmh": speed_impact_km,
            "weather_vs_25c": weather_impact_km
        }
    }