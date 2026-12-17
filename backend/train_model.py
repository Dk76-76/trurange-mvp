import os
import joblib
import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.metrics import mean_absolute_error, r2_score
from sklearn.model_selection import train_test_split

# 1. Load the verified 56-car Indian master dataset
BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_PATH = os.path.join(BASE_DIR, "dataset", "cars_dataset.csv")
MODEL_OUTPUT_PATH = os.path.join(BASE_DIR, "backend", "trurange_model.pkl")

cars_df = pd.read_csv(DATA_PATH)
print(f"Loaded {len(cars_df)} cars from dataset.")

# Map powertrain_type to numeric code for ML
powertrain_map = {"EV": 0, "Hybrid": 1, "Petrol": 2, "Diesel": 3, "PHEV": 4}
cars_df["powertrain_code"] = cars_df["powertrain_type"].map(powertrain_map)

# 2. Generate 1,12,000 realistic Indian highway trip scenarios (2,000 per car)
np.random.seed(42)
samples_per_car = 2000
records = []

for _, car in cars_df.iterrows():
    claimed_range = car["total_claimed_range_km"]
    kerb_weight = car["kerb_weight_kg"]
    p_code = car["powertrain_code"]
    p_type = car["powertrain_type"]

    for _ in range(samples_per_car):
        current_charge_or_fuel_pct = np.random.uniform(10.0, 100.0)
        avg_speed_kmh = np.random.uniform(40.0, 125.0)
        ac_on = np.random.choice([0, 1], p=[0.25, 0.75])
        ambient_temp_c = np.random.uniform(6.0, 47.0)
        payload_kg = np.random.uniform(65.0, 450.0)
        elevation_gain_m_per_km = np.random.uniform(-15.0, 25.0)

        # Base real-world efficiency
        if p_type == "EV":
            base_eff = 0.82
        elif p_type == "Hybrid":
            base_eff = 0.86
        elif p_type == "Diesel":
            base_eff = 0.85
        else:
            base_eff = 0.83

        # Speed penalty
        if avg_speed_kmh > 80:
            speed_penalty = ((avg_speed_kmh - 80) / 45.0) * (0.19 if p_type == "EV" else 0.13)
        elif avg_speed_kmh < 60:
            speed_penalty = 0.03 if p_type != "EV" else -0.02
        else:
            speed_penalty = 0.0

        # AC penalty
        ac_penalty = 0.07 if (ac_on == 1 and p_type == "EV") else (0.05 if ac_on == 1 else 0.0)

        # Temperature penalty
        if ambient_temp_c > 35:
            temp_penalty = ((ambient_temp_c - 35) / 12.0) * (0.08 if p_type == "EV" else 0.04)
        elif ambient_temp_c < 15:
            temp_penalty = ((15 - ambient_temp_c) / 10.0) * (0.10 if p_type == "EV" else 0.03)
        else:
            temp_penalty = 0.0

        # Passenger + Luggage weight impact
        weight_ratio = payload_kg / kerb_weight
        weight_penalty = weight_ratio * 0.25

        # Elevation / Slope impact
        if elevation_gain_m_per_km > 0:
            slope_penalty = (elevation_gain_m_per_km / 25.0) * 0.16
        else:
            regen_factor = 0.08 if p_type in ["EV", "Hybrid"] else 0.04
            slope_penalty = (elevation_gain_m_per_km / 15.0) * regen_factor

        effective_multiplier = base_eff - speed_penalty - ac_penalty - temp_penalty - weight_penalty - slope_penalty
        effective_multiplier = np.clip(effective_multiplier, 0.40, 0.96)

        noise = np.random.normal(1.0, 0.015)
        real_range_km = claimed_range * (current_charge_or_fuel_pct / 100.0) * effective_multiplier * noise
        real_range_km = max(5.0, round(real_range_km, 2))

        records.append({
            "powertrain_code": p_code,
            "claimed_range_km": claimed_range,
            "kerb_weight_kg": kerb_weight,
            "current_pct": round(current_charge_or_fuel_pct, 1),
            "avg_speed_kmh": round(avg_speed_kmh, 1),
            "ac_on": ac_on,
            "ambient_temp_c": round(ambient_temp_c, 1),
            "payload_kg": round(payload_kg, 1),
            "elevation_gain_m_per_km": round(elevation_gain_m_per_km, 2),
            "real_range_km": real_range_km
        })

train_df = pd.DataFrame(records)
print(f"Generated {len(train_df)} realistic highway trip scenarios.")

# 3. Train lightweight & high-accuracy HistGradientBoostingRegressor
feature_cols = [
    "powertrain_code",
    "claimed_range_km",
    "kerb_weight_kg",
    "current_pct",
    "avg_speed_kmh",
    "ac_on",
    "ambient_temp_c",
    "payload_kg",
    "elevation_gain_m_per_km"
]

X = train_df[feature_cols]
y = train_df["real_range_km"]

X_train, X_test, y_train, y_test = train_test_split(X, y, test_size=0.2, random_state=42)

print("Training HistGradientBoostingRegressor...")
model = HistGradientBoostingRegressor(
    max_iter=300,
    max_depth=10,
    learning_rate=0.08,
    random_state=42
)
model.fit(X_train, y_train)

# 4. Evaluate accuracy
preds = model.predict(X_test)
mae = mean_absolute_error(y_test, preds)
r2 = r2_score(y_test, preds)

print(f"Model Evaluation -> MAE: {mae:.2f} km | R2 Score: {r2:.4f}")

# 5. Save compressed model artifact
model_bundle = {
    "model": model,
    "feature_cols": feature_cols,
    "powertrain_map": powertrain_map
}
joblib.dump(model_bundle, MODEL_OUTPUT_PATH, compress=3)
size_mb = os.path.getsize(MODEL_OUTPUT_PATH) / (1024 * 1024)
print(f"Saved lightweight ML model ({size_mb:.2f} MB) to: {MODEL_OUTPUT_PATH}")