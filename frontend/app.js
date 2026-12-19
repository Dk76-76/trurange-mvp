const API_BASE = "https://dk76-76--trurange-api-fastapi-app.us-east.modal.run";
let allCars = [];
let routeLayer = null;
const markersLayer = L.layerGroup();

const LAST_TRIP_KEY = "trurange_last_trip";
let lastTripContext = null;

// Initialize Map
const map = L.map("map").setView([22.5, 75.5], 5);
L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  attribution: "&copy; OpenStreetMap contributors",
  maxZoom: 19,
}).addTo(map);
markersLayer.addTo(map);

// Slider UI listeners
document.getElementById("currentPct").addEventListener("input", (e) => {
  document.getElementById("pctVal").innerText = `${e.target.value}%`;
});
document.getElementById("avgSpeed").addEventListener("input", (e) => {
  document.getElementById("speedVal").innerText = `${e.target.value} km/h`;
});
document.getElementById("planBtn").addEventListener("click", calculateTrip);

// Load 111 Cars
async function loadCars() {
  try {
    const res = await fetch(`${API_BASE}/cars`);
    const data = await res.json();
    allCars = data.cars;

    const select = document.getElementById("carSelect");
    select.innerHTML = "";

    ["EV", "Hybrid", "Petrol", "Diesel"].forEach((type) => {
      const groupCars = allCars.filter((c) => c.powertrain_type === type);
      if (groupCars.length > 0) {
        const optgroup = document.createElement("optgroup");
        optgroup.label = `${type} (${groupCars.length})`;
        groupCars.forEach((car) => {
          const opt = document.createElement("option");
          opt.value = car.car_id;
          opt.textContent = `${car.brand} ${car.model} — ${car.variant}`;
          if (car.car_id === "EV02") opt.selected = true;
          optgroup.appendChild(opt);
        });
        select.appendChild(optgroup);
      }
    });

    updateCarBadge();
    select.addEventListener("change", updateCarBadge);
  } catch (err) {
    document.getElementById("carSelect").innerHTML = `<option>Backend Offline — Check API</option>`;
  }
}

function updateCarBadge() {
  const car = allCars.find((c) => c.car_id === document.getElementById("carSelect").value);
  if (car) {
    const cap = car.powertrain_type === "EV" ? `${car.battery_kwh} kWh` : `${car.fuel_tank_litres}L`;
    document.getElementById("carSpecsBadge").innerText =
      `${car.powertrain_type} | ${cap} | Claimed: ${car.total_claimed_range_km} km`;
  }
}

// Plan Trip & Render Multi-Stops
async function calculateTrip() {
  const btn = document.getElementById("planBtn");
  const errorBox = document.getElementById("errorBox");
  errorBox.classList.add("hidden");

  const payload = {
    car_id: document.getElementById("carSelect").value,
    source_city: document.getElementById("sourceCity").value.trim(),
    destination_city: document.getElementById("destCity").value.trim(),
    current_pct: parseFloat(document.getElementById("currentPct").value),
    avg_speed_kmh: parseFloat(document.getElementById("avgSpeed").value),
    ac_on: parseInt(document.getElementById("acOn").value),
    payload_kg: parseFloat(document.getElementById("payloadKg").value),
  };

  if (!payload.source_city || !payload.destination_city) {
    errorBox.innerText = "Please enter both Start City and Destination City.";
    errorBox.classList.remove("hidden");
    return;
  }

  btn.disabled = true;
  btn.innerText = "Calculating...";

  try {
    const res = await fetch(`${API_BASE}/plan-trip`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Failed to plan trip.");

    renderResults(data);
    lastTripContext = {
      car_id: payload.car_id,
      source_city: payload.source_city,
      destination_city: payload.destination_city,
      predicted_km: data.range_analysis.expected_km,
      start_pct: payload.current_pct,
      avg_speed_kmh: payload.avg_speed_kmh,
      ac_on: Boolean(payload.ac_on),
    };
    saveLastTrip(data, lastTripContext);
  } catch (err) {
    errorBox.innerText = err.message;
    errorBox.classList.remove("hidden");
  } finally {
    btn.disabled = false;
    btn.innerText = "Calculate TruRange & Route";
  }
}

function renderResults(data) {
  const { route, range_analysis: ra, pitstop_plan: pp } = data;
  document.getElementById("resultsPanel").classList.remove("hidden");

  // Metrics
  document.getElementById("resDist").innerText = `${route.distance_km} km`;
  document.getElementById("resTime").innerText =
    `${route.total_duration_with_stops_hrs} hrs (Drive: ${route.driving_duration_hrs}h)`;
  document.getElementById("resBand").innerText =
    `${ra.range_band_km.conservative}–${ra.range_band_km.optimistic} km`;
  document.getElementById("resExpected").innerText = `Expected: ${ra.expected_km} km`;
  document.getElementById("resStops").innerText = pp.needs_pitstop
    ? `${pp.total_stops} ${pp.total_stops === 1 ? "Stop" : "Stops"}`
    : "Direct";
  document.getElementById("resStopTime").innerText = `${pp.total_stop_time_min} min charging/fuel`;
  document.getElementById("resTemp").innerText = `${route.live_weather_temp_c} °C`;

  const imp = ra.impact_breakdown_km;
  const userSpeed = document.getElementById("avgSpeed").value;
  document.getElementById("impactBox").innerHTML = `
    <span>AC Impact: <b>${imp.ac_usage} km</b></span>
    <span>Speed (${userSpeed} vs 75 km/h): <b>${imp.speed_vs_75kmh} km</b></span>
    <span>Weather vs 25°C: <b>${imp.weather_vs_25c} km</b></span>
  `;

  // Map Rendering
  if (routeLayer) map.removeLayer(routeLayer);
  markersLayer.clearLayers();

  routeLayer = L.polyline(route.path_coordinates, {
    color: "#38BDF8",
    weight: 4,
    opacity: 0.9,
  }).addTo(map);

  L.circleMarker(route.start_coord, {
    radius: 8, fillColor: "#4ADE80", color: "#111827", weight: 2, fillOpacity: 1,
  }).bindPopup(`<b>Start:</b> ${route.source}`).addTo(markersLayer);

  L.circleMarker(route.end_coord, {
    radius: 8, fillColor: "#F87171", color: "#111827", weight: 2, fillOpacity: 1,
  }).bindPopup(`<b>Destination:</b> ${route.destination}`).addTo(markersLayer);

  // Pitstops List & Markers
  const container = document.getElementById("pitstopsContainer");
  container.innerHTML = "";

  if (!pp.needs_pitstop) {
    container.innerHTML = `
      <div class="rounded-lg p-3 border border-green-700/50 bg-green-950/30 text-green-300 text-xs sm:text-sm">
        ✅ Direct trip possible! You can reach <b>${route.destination}</b> without stopping.
      </div>`;
  } else {
    pp.stops.forEach((stop) => {
      const st = stop.primary_station;
      if (st) {
        L.circleMarker([st.lat, st.lon], {
          radius: 9, fillColor: "#FBBF24", color: "#111827", weight: 2, fillOpacity: 1,
        })
          .bindPopup(`<b>Stop ${stop.stop_number} (${stop.at_km} km):</b><br>${st.name}<br>Est. ${stop.estimated_stop_min} min`)
          .addTo(markersLayer);
      }

      const card = document.createElement("div");
      card.className = "rounded-lg p-3 border border-gray-800 bg-gray-950 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs";
      card.innerHTML = `
        <div>
          <span class="mono font-bold text-amber-400">Stop ${stop.stop_number} · ${stop.at_km} km</span>
          <p class="font-semibold text-white mt-0.5">${st ? st.name : "Highway Pitstop"}</p>
          <p class="text-gray-400">Arrive: ${stop.arrival_pct}% → Charge to ${stop.refill_to_pct}% (~${stop.estimated_stop_min} min) · ${st ? st.status : ""}</p>
        </div>
        ${st ? `<a href="${st.google_maps_url}" target="_blank" class="px-3 py-1.5 rounded bg-amber-400 text-gray-950 font-bold text-center shrink-0 hover:bg-amber-300">Maps ↗</a>` : ""}
      `;
      container.appendChild(card);
    });
  }

  map.fitBounds(routeLayer.getBounds(), { padding: [40, 40] });
}

loadCars();

// --- PWA Service Worker Registration ---
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("./sw.js")
      .then(() => console.log("TruRange Service Worker registered"))
      .catch((err) => console.log("SW registration failed:", err));
  });
}

// --- Offline Last-Trip Save & Auto-Restore ---
function saveLastTrip(data, context = null) {
  try {
    localStorage.setItem(LAST_TRIP_KEY, JSON.stringify({
      savedAt: new Date().toLocaleString(),
      trip: data,
      context,
    }));
  } catch (e) {
    console.warn("Could not save trip offline:", e);
  }
}

function restoreLastTripIfAvailable() {
  try {
    const raw = localStorage.getItem(LAST_TRIP_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.trip) {
      renderResults(parsed.trip);
      if (parsed.context) lastTripContext = parsed.context;
      console.log("Restored last planned trip from offline cache:", parsed.savedAt);
    }
  } catch (e) {
    console.warn("Failed to restore offline trip:", e);
  }
}

// Auto-restore last planned trip on page load
restoreLastTripIfAvailable();

// --- Real-World Feedback Submission ---
document.getElementById("fbSubmitBtn").addEventListener("click", async () => {
  const statusEl = document.getElementById("fbStatus");
  const btn = document.getElementById("fbSubmitBtn");
  const actualKm = parseFloat(document.getElementById("fbActualKm").value);
  const endPct = parseFloat(document.getElementById("fbEndPct").value);

  statusEl.classList.remove("hidden", "text-green-400", "text-red-400", "text-amber-400");

  if (!lastTripContext) {
    statusEl.innerText = "Calculate a trip first.";
    statusEl.classList.add("text-red-400");
    return;
  }
  if (isNaN(actualKm) || actualKm <= 0 || isNaN(endPct) || endPct < 0 || endPct >= lastTripContext.start_pct) {
    statusEl.innerText = "Enter valid actual km and an End % lower than Start %.";
    statusEl.classList.add("text-red-400");
    return;
  }

  btn.disabled = true;
  btn.innerText = "Saving...";

  try {
    const res = await fetch(`${API_BASE}/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...lastTripContext,
        ac_on: Boolean(lastTripContext.ac_on),
        actual_distance_km: actualKm,
        end_pct: endPct,
        notes: "",
      }),
    });
    const out = await res.json();
    if (!res.ok) throw new Error(out.detail || "Failed to save feedback.");

    if (out.supabase_saved) {
      statusEl.innerText = `Saved to cloud! Est. full range: ${out.estimated_full_actual_km} km`;
      statusEl.classList.add("text-green-400");
    } else {
      statusEl.innerText = `Saved locally (cloud sync pending). Est. full range: ${out.estimated_full_actual_km} km`;
      statusEl.classList.add("text-amber-400");
    }
    document.getElementById("fbActualKm").value = "";
    document.getElementById("fbEndPct").value = "";
  } catch (err) {
    statusEl.innerText = err.message;
    statusEl.classList.add("text-red-400");
  } finally {
    btn.disabled = false;
    btn.innerText = "Submit";
  }
});