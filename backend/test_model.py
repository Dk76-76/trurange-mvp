import os
import joblib
import pandas as pd

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODEL_PATH = os.path.join(BASE_DIR, "backend", "trurange_model.pkl")
DATA_PATH = os.path.join(BASE_DIR, "dataset", "cars_dataset.csv")

# Check model file size in MB
size_mb = os.path.getsize(MODEL_PATH) / (1024 * 1024)
print(f"Model file size: {size_mb:.2f} MB\n")

# Load model and dataset
bundle = joblib.load(MODEL_PATH)
model = bundle["model"]
feature_cols = bundle["feature_cols"]
powertrain_map = bundle["powertrain_map"]
cars_df = pd.read_csv(DATA_PATH)

def predict_test_trip(car_id, current_pct, speed, ac_on, temp, payload, slope):
    car = cars_df[cars_df["car_id"] == car_id].iloc[0]
    input_data = pd.DataFrame([{
        "powertrain_code": powertrain_map[car["powertrain_type"]],
        "claimed_range_km": car["total_claimed_range_km"],
        "kerb_weight_kg": car["kerb_weight_kg"],
        "current_pct": current_pct,
        "avg_speed_kmh": speed,
        "ac_on": ac_on,
        "ambient_temp_c": temp,
        "payload_kg": payload,
        "elevation_gain_m_per_km": slope
    }])[feature_cols]
    
    pred_km = model.predict(input_data)[0]
    print(f"Car: {car['brand']} {car['model']} ({car['variant']}) | Claimed Full: {car['total_claimed_range_km']} km")
    print(f"Scenario: {current_pct}% charge/fuel, {speed} km/h, AC={'ON' if ac_on else 'OFF'}, {temp}°C, Load={payload}kg, Slope={slope}m/km")
    print(f"--> TruRange Predicted: {pred_km:.1f} km\n" + "-"*60)

# Test 1: Tata Nexon EV 45 (Normal highway cruise)
predict_test_trip("EV02", current_pct=90, speed=80, ac_on=1, temp=30, payload=150, slope=0)

# Test 2: Tata Nexon EV 45 (Heavy summer + high speed + uphill + 4 people)
predict_test_trip("EV02", current_pct=90, speed=110, ac_on=1, temp=43, payload=350, slope=15)

# Test 3: Hyundai Venue 1.2 Petrol (Highway trip)
predict_test_trip("ICE01", current_pct=100, speed=85, ac_on=1, temp=32, payload=200, slope=2)