from pydantic import BaseModel, Field


class RangeRequest(BaseModel):
    car_id: str
    current_pct: float = Field(default=100.0, ge=5.0, le=100.0)
    avg_speed_kmh: float = Field(default=80.0, ge=30.0, le=140.0)
    ac_on: int = Field(default=1, ge=0, le=1)
    ambient_temp_c: float = Field(default=30.0, ge=-5.0, le=55.0)
    payload_kg: float = Field(default=150.0, ge=50.0, le=600.0)
    elevation_gain_m_per_km: float = Field(default=0.0, ge=-30.0, le=40.0)


class TripPlanRequest(BaseModel):
    car_id: str
    source_city: str = Field(..., min_length=2, max_length=100)
    destination_city: str = Field(..., min_length=2, max_length=100)
    current_pct: float = Field(default=100.0, ge=5.0, le=100.0)
    avg_speed_kmh: float = Field(default=80.0, ge=30.0, le=140.0)
    ac_on: int = Field(default=1, ge=0, le=1)
    payload_kg: float = Field(default=150.0, ge=50.0, le=600.0)
    reserve_pct: float = Field(default=15.0, ge=5.0, le=40.0)
    include_alternatives: bool = True
    source_coord: list[float] | None = None
    dest_coord: list[float] | None = None

class FeedbackRequest(BaseModel):
    car_id: str
    source_city: str
    destination_city: str
    predicted_km: float = Field(..., gt=0)
    actual_distance_km: float = Field(..., gt=0)
    start_pct: float = Field(..., ge=5.0, le=100.0)
    end_pct: float = Field(..., ge=0.0, le=95.0)
    avg_speed_kmh: float = Field(default=80.0, ge=30.0, le=140.0)
    ac_on: int = Field(default=1, ge=0, le=1)
    notes: str = Field(default="", max_length=250)

class IncidentReportRequest(BaseModel):
    type: str = Field(..., pattern="^(charger_down|roadblock|hazard)$")
    lat: float = Field(..., ge=-90.0, le=90.0)
    lon: float = Field(..., ge=-180.0, le=180.0)
    note: str = Field(default="", max_length=200)
    city: str = Field(default="", max_length=100)