const API_BASE = "https://dk76-76--trurange-api-fastapi-app.us-east.modal.run";
let allCars = [];
let routeLayer = null;
let altRouteLayers = [];
let currentRouteOptions = [];
let activeRouteIndex = 0;
let currentWeatherSegments = [];
const markersLayer = L.layerGroup();

// Real GPS Live Tracking state
let gpsWatchId = null;
let liveUserMarker = null;
let lastGpsPoint = null;
let isUserDriving = false;

const LAST_TRIP_KEY = "trurange_last_trip";
let lastTripContext = null;

// Route arrow animation state
let routeAnimPlaying = false;
let routeAnimFrameId = null;
let routeAnimMarker = null;
let routeAnimProgress = 0;

function stopRouteArrowAnimation() {
  routeAnimPlaying = false;
  if (routeAnimFrameId !== null) {
    cancelAnimationFrame(routeAnimFrameId);
    routeAnimFrameId = null;
  }
  const btn = document.getElementById("toggleArrowBtn");
  if (btn) btn.innerText = "Play Arrow";
}

function syncWeatherToProgress(progressRatio) {
  if (!Array.isArray(currentWeatherSegments) || currentWeatherSegments.length === 0) return;
  const pct = Math.max(0, Math.min(100, progressRatio * 100));
  let nearest = currentWeatherSegments[0];
  let bestDiff = Math.abs(nearest.progress_pct - pct);

  for (const seg of currentWeatherSegments) {
    const diff = Math.abs(Number(seg.progress_pct) - pct);
    if (diff < bestDiff) {
      bestDiff = diff;
      nearest = seg;
    }
  }

  const tempEl = document.getElementById("resTemp");
  if (tempEl && typeof nearest.temp_c === "number") {
    tempEl.innerText = `${nearest.temp_c} °C`;
  }
}

function startRouteArrowAnimation(reset = false) {
  if (!routeLayer) return;
  const coords = routeLayer.getLatLngs();
  if (!Array.isArray(coords) || coords.length < 2) return;

  if (reset) routeAnimProgress = 0;
  stopRouteArrowAnimation();
  routeAnimPlaying = true;

  const btn = document.getElementById("toggleArrowBtn");
  if (btn) btn.innerText = "Pause Arrow";

  if (!routeAnimMarker) {
    const arrowIcon = L.divIcon({
      className: "trurange-route-arrow",
      html: `<div style="width:14px;height:14px;border-radius:9999px;background:#38bdf8;border:2px solid #ffffff;box-shadow:0 0 10px rgba(56,189,248,0.9);"></div>`,
      iconSize: [14, 14],
      iconAnchor: [7, 7],
    });
    routeAnimMarker = L.marker(coords[0], { icon: arrowIcon, zIndexOffset: 900 }).addTo(map);
  } else {
    routeAnimMarker.setLatLng(coords[0]);
  }

  let lastTs = null;
  const speedIdxPerSec = Math.max(18, coords.length / 10);

  function tick(ts) {
    if (!routeAnimPlaying) return;
    if (lastTs !== null) {
      const dt = (ts - lastTs) / 1000;
      const maxSpan = coords.length - 1;
      routeAnimProgress = (routeAnimProgress + dt * speedIdxPerSec) % maxSpan;
      const i = Math.floor(routeAnimProgress);
      const frac = routeAnimProgress - i;
      const a = coords[i];
      const b = coords[i + 1];
      const lat = a.lat + (b.lat - a.lat) * frac;
      const lng = a.lng + (b.lng - a.lng) * frac;
      routeAnimMarker.setLatLng([lat, lng]);
      syncWeatherToProgress(routeAnimProgress / maxSpan);
    }
    lastTs = ts;
    routeAnimFrameId = requestAnimationFrame(tick);
  }

  routeAnimFrameId = requestAnimationFrame(tick);
}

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
const reserveSlider = document.getElementById("reservePct");
const reserveVal = document.getElementById("reserveVal");
if (reserveSlider && reserveVal) {
  reserveSlider.addEventListener("input", () => {
    reserveVal.textContent = `${reserveSlider.value}%`;
  });
}
document.getElementById("avgSpeed").addEventListener("input", (e) => {
  document.getElementById("speedVal").innerText = `${e.target.value} km/h`;
});
document.getElementById("planBtn").addEventListener("click", calculateTrip);

// Safe text helper for HTML templates
function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// --- Real GPS Helpers ---
function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function distanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function bearingDeg(lat1, lon1, lat2, lon2) {
  const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function getLiveArrowIcon(driving) {
  return L.divIcon({
    className: "trurange-live-gps",
    html: `<div style="
      width: 26px; height: 26px; border-radius: 9999px;
      background: ${driving ? "#22c55e" : "#38bdf8"};
      color: #030712; font-weight: 900; font-size: 14px;
      display: flex; align-items: center; justify-content: center;
      border: 2.5px solid #ffffff;
      box-shadow: 0 0 14px ${driving ? "rgba(34,197,94,0.9)" : "rgba(56,189,248,0.8)"};
    ">${driving ? "➤" : "•"}</div>`,
    iconSize: [26, 26],
    iconAnchor: [13, 13],
  });
}

function formatAccuracyHint(accuracyMeters) {
  if (typeof accuracyMeters !== "number" || Number.isNaN(accuracyMeters) || accuracyMeters <= 0) {
    return "";
  }
  if (accuracyMeters > 1000) {
    const km = Math.round(accuracyMeters / 1000);
    return `Approx. location (Wi-Fi/ISP · ~${km} km)`;
  }
  return `±${Math.round(accuracyMeters)} m`;
}

function updateLiveStatusUI(text, driving) {
  const el = document.getElementById("gpsStatus");
  if (!el) return;
  el.innerText = text;
  el.className = driving
    ? "text-xs font-semibold text-emerald-400"
    : "text-xs font-semibold text-sky-300";
}

function startLiveLocation() {
  if (!("geolocation" in navigator)) {
    updateLiveStatusUI("GPS not supported on this device", false);
    return;
  }
  if (gpsWatchId !== null) return;

  updateLiveStatusUI("Requesting GPS permission...", false);

  gpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      const { latitude: lat, longitude: lon, speed, heading, accuracy } = pos.coords;
      const now = pos.timestamp || Date.now();

      let speedKmh = 0;
      let calculatedHeading = null;

      if (typeof speed === "number" && !Number.isNaN(speed) && speed >= 0) {
        speedKmh = speed * 3.6;
      } else if (lastGpsPoint) {
        const distM = distanceMeters(lastGpsPoint.lat, lastGpsPoint.lon, lat, lon);
        const dtSec = Math.max((now - lastGpsPoint.time) / 1000, 1);
        if (distM > 3) {
          speedKmh = (distM / dtSec) * 3.6;
          calculatedHeading = bearingDeg(lastGpsPoint.lat, lastGpsPoint.lon, lat, lon);
        }
      }

      isUserDriving = speedKmh > 5;
      const angle =
        typeof heading === "number" && !Number.isNaN(heading)
          ? heading
          : calculatedHeading ?? 0;

      const icon = getLiveArrowIcon(isUserDriving);

      if (!liveUserMarker) {
        liveUserMarker = L.marker([lat, lon], { icon, zIndexOffset: 1200 }).addTo(map);
      } else {
        liveUserMarker.setLatLng([lat, lon]);
        liveUserMarker.setIcon(icon);
      }

      const arrowEl = liveUserMarker.getElement()?.firstElementChild;
      if (arrowEl) {
        arrowEl.style.transform = isUserDriving ? `rotate(${angle - 90}deg)` : "rotate(0deg)";
      }

      const accHint = formatAccuracyHint(accuracy);
      const stateLabel = isUserDriving ? "Driving" : "Stopped / Parked";

      liveUserMarker.bindPopup(
        `<b>${escapeHtml(stateLabel)}</b><br>Speed: ${speedKmh.toFixed(1)} km/h${
          accHint ? `<br><span style="opacity:0.8">${escapeHtml(accHint)}</span>` : ""
        }`
      );

      updateLiveStatusUI(
        accHint ? `${stateLabel} · ${speedKmh.toFixed(1)} km/h · ${accHint}` : `${stateLabel} · ${speedKmh.toFixed(1)} km/h`,
        isUserDriving
      );

      lastGpsPoint = { lat, lon, time: now };
    },
    (err) => {
      const msg =
        err.code === 1
          ? "Location permission denied"
          : err.code === 2
          ? "GPS signal unavailable"
          : "GPS timeout";
      updateLiveStatusUI(msg, false);
    },
    {
      enableHighAccuracy: true,
      maximumAge: 2000,
      timeout: 15000,
    }
  );
}

function stopLiveLocation() {
  if (gpsWatchId !== null) {
    navigator.geolocation.clearWatch(gpsWatchId);
    gpsWatchId = null;
  }
  updateLiveStatusUI("GPS Off", false);
}

// Load Cars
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

// Score & pick best station among primary + alternatives if provided
function getBestStation(stop) {
  const candidates = [];
  if (stop.primary_station) candidates.push(stop.primary_station);
  if (Array.isArray(stop.alternatives)) candidates.push(...stop.alternatives);
  if (Array.isArray(stop.stations)) candidates.push(...stop.stations);
  if (!candidates.length) return null;

  const ranked = candidates
    .map((st) => {
      let score = 0;
      const kw = Number(st.power_kw || st.kw || 0);
      const detour = Number(st.detour_km ?? st.distance_km ?? 0);
      const status = String(st.status || "").toLowerCase();
      const reasons = [];

      if (kw > 0) {
        score += Math.min(kw, 180) * 0.4;
        reasons.push(`${kw} kW`);
      }
      if (detour > 0) {
        score -= detour * 3;
        reasons.push(`${detour} km detour`);
      }
      if (status.includes("active") || status.includes("online") || status.includes("avail")) {
        score += 25;
        reasons.push("available");
      }
      if (st.is_recommended) {
        score += 20;
        reasons.push("recommended");
      }

      return {
        station: st,
        score,
        reasonText: reasons.length ? reasons.join(" · ") : "closest match",
      };
    })
    .sort((a, b) => b.score - a.score);

  return ranked[0];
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
    reserve_pct: Number(document.getElementById("reservePct")?.value || 15),
    avg_speed_kmh: parseFloat(document.getElementById("avgSpeed").value),
    ac_on: parseInt(document.getElementById("acOn").value),
    payload_kg: parseFloat(document.getElementById("payloadKg").value),
    include_alternatives: true,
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

function renderRouteOptions(data) {
  altRouteLayers.forEach((layer) => {
    if (map && map.hasLayer(layer)) map.removeLayer(layer);
  });
  altRouteLayers = [];

  const options =
    Array.isArray(data.route_options) && data.route_options.length > 0
      ? data.route_options
      : [
          {
            id: "route_1",
            label: "Primary Route",
            distance_km: data.route.distance_km,
            duration_hrs: data.route.driving_duration_hrs,
            expressway_pct: data.route.expressway_pct ?? 0,
            path_coordinates: data.route.path_coordinates,
          },
        ];

  currentRouteOptions = options;
  activeRouteIndex = 0;

  options.forEach((opt, idx) => {
    const isActive = idx === 0;
    const layer = L.polyline(opt.path_coordinates, {
      color: isActive ? "#00e5ff" : "#64748b",
      weight: isActive ? 5 : 4,
      opacity: isActive ? 0.95 : 0.6,
      dashArray: isActive ? null : "8, 8",
    }).addTo(map);

    layer.on("click", () => selectRouteOption(idx, data));
    altRouteLayers.push(layer);
  });

  selectRouteOption(0, data, false);
}

function selectRouteOption(idx, tripData, restartArrow = true) {
  activeRouteIndex = idx;
  const selected = currentRouteOptions[idx];
  if (!selected) return;

  altRouteLayers.forEach((layer, i) => {
    const isActive = i === idx;
    layer.setStyle({
      color: isActive ? "#00e5ff" : "#64748b",
      weight: isActive ? 5 : 4,
      opacity: isActive ? 0.95 : 0.55,
      dashArray: isActive ? null : "8, 8",
    });
    if (isActive) layer.bringToFront();
  });

  routeLayer = altRouteLayers[idx] || routeLayer;

  if (routeLayer) {
    map.fitBounds(routeLayer.getBounds(), { padding: [40, 40] });
    if (restartArrow) startRouteArrowAnimation(true);
  }

  document.getElementById("resDist").innerText = `${selected.distance_km} km`;
  document.getElementById("resTime").innerText =
    `${tripData.route.total_duration_with_stops_hrs} hrs (Drive: ${selected.duration_hrs}h)`;

  const panel = document.getElementById("route-options-panel");
  const countEl = document.getElementById("route-options-count");
  const bar = document.getElementById("route-options-bar");
  if (!bar) return;

  if (panel) panel.style.display = "block";
  if (countEl) {
    countEl.textContent = `${currentRouteOptions.length} option${currentRouteOptions.length > 1 ? "s" : ""}`;
  }

  bar.innerHTML = currentRouteOptions
    .map(
      (opt, i) => `
      <button type="button" class="route-opt-btn ${i === idx ? "active" : ""}" data-route-idx="${i}">
        <div class="route-opt-title">
          <span>${escapeHtml(opt.label)}</span>
          <span class="route-opt-badge">${escapeHtml(opt.expressway_pct)}% Exp</span>
        </div>
        <div class="route-opt-meta">
          <span>${escapeHtml(opt.distance_km)} km</span>
          <span>•</span>
          <span>${escapeHtml(opt.duration_hrs)} hrs drive</span>
        </div>
      </button>
    `
    )
    .join("");

  bar.querySelectorAll(".route-opt-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetIdx = Number(btn.getAttribute("data-route-idx"));
      selectRouteOption(targetIdx, tripData, true);
    });
  });
}

function renderResults(data) {
  const { route, range_analysis: ra, pitstop_plan: pp } = data;
  currentWeatherSegments = Array.isArray(route.weather_segments) ? route.weather_segments : [];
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
  const verdictText = data.powertrain_verdict ? ` · Verdict: <b>${escapeHtml(data.powertrain_verdict)}</b>` : "";
  const costText = data.cost_summary ? ` · Est. Total: <b>₹${escapeHtml(data.cost_summary.total_estimated_inr)}</b>` : "";
  document.getElementById("impactBox").innerHTML = `
    <span>AC Impact: <b>${imp.ac_usage} km</b></span>
    <span>Speed (${userSpeed} vs 75 km/h): <b>${imp.speed_vs_75kmh} km</b></span>
    <span>Weather vs 25°C: <b>${imp.weather_vs_25c} km</b></span>
    ${verdictText}${costText}
  `;

  if (routeLayer && map.hasLayer(routeLayer)) map.removeLayer(routeLayer);
  markersLayer.clearLayers();

  renderRouteOptions(data);

  L.circleMarker(route.start_coord, {
    radius: 8, fillColor: "#4ADE80", color: "#111827", weight: 2, fillOpacity: 1,
  }).bindPopup(`<b>Start:</b> ${escapeHtml(route.source)}`).addTo(markersLayer);

  L.circleMarker(route.end_coord, {
    radius: 8, fillColor: "#F87171", color: "#111827", weight: 2, fillOpacity: 1,
  }).bindPopup(`<b>Destination:</b> ${escapeHtml(route.destination)}`).addTo(markersLayer);

  // Pitstops List & Markers
  const container = document.getElementById("pitstopsContainer");
  container.innerHTML = "";

  if (!pp.needs_pitstop) {
    container.innerHTML = `
      <div class="rounded-lg p-3 border border-green-700/50 bg-green-950/30 text-green-300 text-xs sm:text-sm">
        Direct trip possible! You can reach <b>${escapeHtml(route.destination)}</b> without stopping.
      </div>`;
  } else {
    pp.stops.forEach((stop) => {
      const best = getBestStation(stop);
      const st = best ? best.station : stop.primary_station;
      const reserveApplied = pp.reserve_pct ?? Number(document.getElementById("reservePct")?.value || 15);
      const alts = Array.isArray(stop.alternatives)
        ? stop.alternatives.filter((a) => !st || a.name !== st.name)
        : [];

      if (st) {
        L.circleMarker([st.lat, st.lon], {
          radius: 9, fillColor: "#FBBF24", color: "#111827", weight: 2, fillOpacity: 1,
        })
          .bindPopup(
            `<b>Stop ${stop.stop_number} (${stop.at_km} km) · Best Pick:</b><br>${escapeHtml(st.name)}<br>Est. ${stop.estimated_stop_min} min`
          )
          .addTo(markersLayer);
      }

      const altHtml = alts.length
        ? `<details class="mt-2">
            <summary class="cursor-pointer text-[11px] text-sky-300 hover:text-sky-200 select-none">
              View ${alts.length} backup station${alts.length > 1 ? "s" : ""}
            </summary>
            <div class="mt-1.5 space-y-1 pl-2 border-l border-gray-800">
              ${alts.map((alt) => `
                <div class="flex items-center justify-between gap-2 text-[11px] text-gray-300">
                  <span>${escapeHtml(alt.name)} · ${escapeHtml(alt.distance_km ?? alt.detour_km ?? "-")} km</span>
                  ${alt.google_maps_url ? `<a href="${escapeHtml(alt.google_maps_url)}" target="_blank" rel="noopener noreferrer" class="text-amber-300 hover:underline shrink-0">Maps ↗</a>` : ""}
                </div>
              `).join("")}
            </div>
          </details>`
        : "";

      const card = document.createElement("div");
      card.className = "rounded-lg p-3 border border-gray-800 bg-gray-950 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs";
      card.innerHTML = `
        <div>
          <div class="flex items-center gap-2 flex-wrap">
            <span class="mono font-bold text-amber-400">Stop ${stop.stop_number} · ${stop.at_km} km</span>
            <span class="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30 text-[10px] mono">Reserve: ${escapeHtml(reserveApplied)}%</span>
            ${st ? `<span class="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 text-[10px] font-semibold">Best Pick</span>` : ""}
            ${best ? `<span class="text-[10px] text-gray-500">${escapeHtml(best.reasonText)}</span>` : ""}
          </div>
          <p class="font-semibold text-white mt-0.5">${st ? escapeHtml(st.name) : "Highway Pitstop"}</p>
          <p class="text-gray-400">Arrive: ${stop.arrival_pct}% → Charge to ${stop.refill_to_pct}% (~${stop.estimated_stop_min} min) · ${st ? escapeHtml(st.status) : ""}</p>
          ${altHtml}
        </div>
        ${st ? `<a href="${escapeHtml(st.google_maps_url)}" target="_blank" rel="noopener noreferrer" class="px-3 py-1.5 rounded bg-amber-400 text-gray-950 font-bold text-center shrink-0 hover:bg-amber-300">Maps ↗</a>` : ""}
      `;
      container.appendChild(card);
    });
  }

  if (routeLayer) {
    map.fitBounds(routeLayer.getBounds(), { padding: [40, 40] });
    startRouteArrowAnimation(true);
  }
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

// Start live GPS tracking on load & clean up on unload
window.addEventListener("load", startLiveLocation);
window.addEventListener("beforeunload", stopLiveLocation);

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