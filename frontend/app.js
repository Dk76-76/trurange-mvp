const API_BASE = "https://dk76-76--trurange-api-fastapi-app.us-east.modal.run";
let allCars = [];
let routeLayer = null;
let altRouteLayers = [];
let currentRouteOptions = [];
let activeRouteIndex = 0;
let currentWeatherSegments = [];
let latestTripData = null;
let activeDrawerCoord = null;
let isCockpitMode = false;
const markersLayer = L.layerGroup();

const selectedLocationCoords = {
  sourceCity: null,
  destCity: null,
};

// Real GPS Live Tracking state
let gpsWatchId = null;
let liveUserMarker = null;
let lastGpsPoint = null;
let isUserDriving = false;

const LAST_TRIP_KEY = "trurange_last_trip";
const INCIDENTS_CACHE_KEY = "trurange_incidents_cache";
let lastTripContext = null;

const INCIDENT_META = {
  charger_down: { label: "Charger Down", emoji: "⚡", color: "#ef4444" },
  roadblock: { label: "Roadblock", emoji: "🚧", color: "#f59e0b" },
  hazard: { label: "Road Hazard", emoji: "⚠️", color: "#eab308" },
};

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
  let bestDiff = Math.abs(Number(nearest.progress_pct) - pct);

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
  syncCockpitOverlay();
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
markersLayer.addTo(map);

const routeIncidentsLayer = L.layerGroup().addTo(map);

// --- Base Map Layers (Street / Satellite / Terrain) & Overlay Toggles ---
const baseLayers = {
  street: L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "&copy; OpenStreetMap contributors",
    maxZoom: 19,
  }),
  satellite: L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    { attribution: "Tiles &copy; Esri", maxZoom: 19 }
  ),
  terrain: L.tileLayer("https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", {
    attribution: "&copy; OpenTopoMap",
    maxZoom: 17,
  }),
};

let activeBaseLayerKey = "street";
const poiMarkersLayer = L.layerGroup().addTo(map);
let activePoiFilter = "all"; // "all" | "ev" | "fuel" | "alerts"

function setBaseMapLayer(key = "street") {
  const nextKey = baseLayers[key] ? key : "street";
  Object.entries(baseLayers).forEach(([k, layer]) => {
    if (k !== nextKey && map.hasLayer(layer)) {
      map.removeLayer(layer);
    }
  });
  if (!map.hasLayer(baseLayers[nextKey])) {
    baseLayers[nextKey].addTo(map);
  }
  activeBaseLayerKey = nextKey;

  document.querySelectorAll("[data-map-layer]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-map-layer") === nextKey);
  });
}

setBaseMapLayer("street");
setTimeout(() => map.invalidateSize(), 200);

function applyMapOverlayFilter(filter = "all") {
  activePoiFilter = filter;
  const showAlerts = filter === "all" || filter === "alerts";
  if (showAlerts && !map.hasLayer(routeIncidentsLayer)) {
    routeIncidentsLayer.addTo(map);
  } else if (!showAlerts && map.hasLayer(routeIncidentsLayer)) {
    map.removeLayer(routeIncidentsLayer);
  }

  poiMarkersLayer.clearLayers();
  const stops = latestTripData?.pitstop_plan?.stops || [];
  stops.forEach((stop) => {
    const st = stop.primary_station;
    if (!st || typeof st.lat !== "number" || typeof st.lon !== "number") return;
    const isEv = String(latestTripData?.powertrain_type || "").toUpperCase() === "EV";
    if (filter === "ev" && !isEv) return;
    if (filter === "fuel" && isEv) return;

    L.circleMarker([st.lat, st.lon], {
      radius: 7,
      color: "#ffffff",
      weight: 2,
      fillColor: isEv ? "#059669" : "#d97706",
      fillOpacity: 0.95,
    })
      .bindPopup(`<b>${escapeHtml(st.name || "Station")}</b>`)
      .addTo(poiMarkersLayer);
  });

  document.querySelectorAll("[data-poi-filter]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-poi-filter") === filter);
  });
}

function mountMapLayerDock() {
  if (document.getElementById("trurangeLayerDock")) return;
  const dock = document.createElement("div");
  dock.id = "trurangeLayerDock";
  dock.className = "layer-dock";
  dock.innerHTML = `
    <div class="layer-dock-row">
      <button type="button" class="layer-btn active" data-map-layer="street">Street</button>
      <button type="button" class="layer-btn" data-map-layer="satellite">Satellite</button>
      <button type="button" class="layer-btn" data-map-layer="terrain">Terrain</button>
    </div>
    <div class="layer-dock-row">
      <button type="button" class="layer-chip active" data-poi-filter="all">All</button>
      <button type="button" class="layer-chip ev" data-poi-filter="ev">EV Chargers</button>
      <button type="button" class="layer-chip fuel" data-poi-filter="fuel">Fuel Pumps</button>
      <button type="button" class="layer-chip alert" data-poi-filter="alerts">Alerts</button>
    </div>
  `;
  document.body.appendChild(dock);

  dock.querySelectorAll("[data-map-layer]").forEach((btn) => {
    btn.addEventListener("click", () => setBaseMapLayer(btn.getAttribute("data-map-layer")));
  });
  dock.querySelectorAll("[data-poi-filter]").forEach((btn) => {
    btn.addEventListener("click", () => applyMapOverlayFilter(btn.getAttribute("data-poi-filter")));
  });
}

if (document.readyState === "loading") {
  window.addEventListener("DOMContentLoaded", mountMapLayerDock, { once: true });
} else {
  mountMapLayerDock();
}

// Slider UI listeners
document.getElementById("currentPct")?.addEventListener("input", (e) => {
  const el = document.getElementById("pctVal");
  if (el) el.innerText = `${e.target.value}%`;
});
const reserveSlider = document.getElementById("reservePct");
const reserveVal = document.getElementById("reserveVal");
if (reserveSlider && reserveVal) {
  reserveSlider.addEventListener("input", () => {
    reserveVal.textContent = `${reserveSlider.value}%`;
  });
}
document.getElementById("avgSpeed")?.addEventListener("input", (e) => {
  const el = document.getElementById("speedVal");
  if (el) el.innerText = `${e.target.value} km/h`;
});
document.getElementById("planBtn")?.addEventListener("click", calculateTrip);

// Safe text helper for HTML templates
function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatApiError(err, fallback = "Failed to plan trip.") {
  if (!err) return fallback;
  if (typeof err === "string") return err;
  if (Array.isArray(err)) {
    return err
      .map((item) => {
        if (typeof item === "string") return item;
        const loc = Array.isArray(item?.loc) ? item.loc.slice(1).join(".") : "";
        const msg = item?.msg || JSON.stringify(item);
        return loc ? `${loc}: ${msg}` : msg;
      })
      .join(" · ");
  }
  if (typeof err === "object") {
    if (err.detail !== undefined) return formatApiError(err.detail, fallback);
    if (err.message) return String(err.message);
    try {
      return JSON.stringify(err);
    } catch {
      return fallback;
    }
  }
  return String(err);
}

function formatElevationBadge(tripData) {
  const elev = tripData?.elevation_analysis;
  if (!elev || !elev.available) return "";

  const warn = elev.steep_climb_warning
    ? ` <span class="text-amber-400 font-bold">⚠ Steep Ghat (+${escapeHtml(elev.recommended_extra_reserve_pct || 7)}% reserve advised)</span>`
    : "";

  return `<span>Ghat/Elev: <b>${escapeHtml(elev.impact_km)} km</b> (+${escapeHtml(elev.elevation_gain_m)}m)</span>${warn}`;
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
  syncCockpitOverlay();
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
      updateLiveTripProgress(lat, lon, speedKmh);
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

// --- Brand-Sorted Single-Dropdown Car Combobox ---
function compareCarsBrandSorted(a, b) {
  const brandCmp = String(a.brand || "").localeCompare(String(b.brand || ""), undefined, {
    sensitivity: "base",
  });
  if (brandCmp !== 0) return brandCmp;

  const modelCmp = String(a.model || "").localeCompare(String(b.model || ""), undefined, {
    sensitivity: "base",
  });
  if (modelCmp !== 0) return modelCmp;

  return String(a.variant || "").localeCompare(String(b.variant || ""), undefined, {
    sensitivity: "base",
  });
}

function setCarMenuOpen(open) {
  const menu = document.getElementById("carDropdownMenu");
  const searchInput = document.getElementById("carSearchInput");
  if (!menu) return;
  menu.classList.toggle("hidden", !open);
  if (open && searchInput) {
    setTimeout(() => searchInput.focus(), 40);
  }
}

function selectCarById(carId, closeMenu = true) {
  const hiddenInput = document.getElementById("carSelect");
  const labelEl = document.getElementById("carDropdownLabel");
  const car = allCars.find((c) => c.car_id === carId) || allCars[0];
  if (!car) return;

  const resolvedId = car.car_id || "EV01";
  if (hiddenInput) {
    hiddenInput.value = resolvedId;
    hiddenInput.setAttribute("value", resolvedId);
  }
  if (labelEl) labelEl.textContent = `${car.brand} ${car.model} — ${car.variant}`;

  const fbEndLabel = document.getElementById("fbEndLabel");
  if (fbEndLabel) {
    fbEndLabel.textContent =
      car.powertrain_type === "EV" ? "Ended with % (SOC)" : "Litres Filled / DTE Left";
  }

  updateCarBadge();
  if (closeMenu) setCarMenuOpen(false);
}

function renderCarDropdownList(query = "") {
  const listEl = document.getElementById("carOptionsList");
  const selectedId = document.getElementById("carSelect")?.value || "EV02";
  if (!listEl) return;

  const q = String(query || "").trim().toLowerCase();
  const filtered = allCars.filter((car) => {
    if (!q) return true;
    const hay = `${car.brand || ""} ${car.model || ""} ${car.variant || ""} ${car.powertrain_type || ""}`.toLowerCase();
    return hay.includes(q);
  });

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="px-3 py-3 text-xs text-slate-400">No vehicles found for "${escapeHtml(query)}"</div>`;
    return;
  }

  let html = "";
  ["EV", "Hybrid", "Petrol", "Diesel"].forEach((type) => {
    const groupCars = filtered
      .filter((c) => c.powertrain_type === type)
      .sort(compareCarsBrandSorted);

    if (groupCars.length === 0) return;

    html += `<div class="px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-cyan-400 bg-slate-900/90 sticky top-0">${type} (${groupCars.length})</div>`;
    groupCars.forEach((car) => {
      const isActive = car.car_id === selectedId;
      html += `
        <button type="button" data-car-id="${escapeHtml(car.car_id)}"
          class="w-full text-left px-3 py-2 text-xs flex items-center justify-between gap-2 hover:bg-slate-900 cursor-pointer ${
            isActive ? "bg-cyan-500/15 text-cyan-200 font-semibold" : "text-slate-200"
          }">
          <span class="truncate">${escapeHtml(car.brand)} ${escapeHtml(car.model)} — ${escapeHtml(car.variant)}</span>
          <span class="text-[10px] text-slate-400 mono shrink-0">${escapeHtml(car.total_claimed_range_km)} km</span>
        </button>
      `;
    });
  });

  listEl.innerHTML = html;
  listEl.querySelectorAll("[data-car-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectCarById(btn.getAttribute("data-car-id"), true);
    });
  });
}

async function loadCars() {
  const labelEl = document.getElementById("carDropdownLabel");
  try {
    const res = await fetch(`${API_BASE}/cars`);
    const data = await res.json();
    allCars = Array.isArray(data.cars) ? [...data.cars].sort(compareCarsBrandSorted) : [];

    const venueDiesel = allCars.find((c) => /venue/i.test(c.model) && /diesel/i.test(c.powertrain_type) && /\bMT\b/i.test(c.variant || ""));
    const initialId = venueDiesel?.car_id || (allCars.some((c) => c.car_id === "EV02") ? "EV02" : allCars[0]?.car_id);
    if (initialId) selectCarById(initialId, false);
    renderCarDropdownList("");

    document.getElementById("carDropdownBtn")?.addEventListener("click", () => {
      const isHidden = document.getElementById("carDropdownMenu")?.classList.contains("hidden");
      setCarMenuOpen(Boolean(isHidden));
    });

    document.getElementById("carSearchInput")?.addEventListener("input", (e) => {
      renderCarDropdownList(e.target.value);
    });

    document.addEventListener("click", (e) => {
      const wrapper = document.getElementById("carDropdownWrapper");
      if (wrapper && !wrapper.contains(e.target)) {
        setCarMenuOpen(false);
      }
    });
  } catch (err) {
    if (labelEl) labelEl.textContent = "Backend Offline — Check API";
  }
}

function updateCarBadge() {
  const selectedId = document.getElementById("carSelect")?.value;
  const car = allCars.find((c) => c.car_id === selectedId);
  const badge = document.getElementById("carSpecsBadge");
  if (car && badge) {
    const cap = car.powertrain_type === "EV" ? `${car.battery_kwh} kWh` : `${car.fuel_tank_litres}L`;
    badge.innerText = `${car.powertrain_type} | ${cap} | Claimed: ${car.total_claimed_range_km} km`;
  }
}

// --- Smart City / Village Autocomplete & Disambiguation ---
const locationSearchTimers = new Map();

function formatLocationCandidate(item) {
  const addr = item.address || {};
  const primary =
    addr.village ||
    addr.hamlet ||
    addr.town ||
    addr.city ||
    addr.suburb ||
    (item.display_name || "").split(",")[0]?.trim() ||
    "Location";

  const district = addr.state_district || addr.county || "";
  const state = addr.state || "";
  const parts = [primary, district, state].filter(
    (v, idx, arr) => v && arr.findIndex((x) => x.toLowerCase() === v.toLowerCase()) === idx
  );

  return {
    lat: Number(item.lat),
    lon: Number(item.lon),
    label: parts.join(", "),
    sub: [addr.postcode ? `PIN ${addr.postcode}` : "", item.type || ""].filter(Boolean).join(" · "),
  };
}

function hideLocationSuggestions(boxId) {
  const box = document.getElementById(boxId);
  if (box) box.classList.add("hidden");
}

function renderLocationSuggestions(inputId, boxId, candidates) {
  const input = document.getElementById(inputId);
  const box = document.getElementById(boxId);
  if (!input || !box) return;

  if (!Array.isArray(candidates) || candidates.length === 0) {
    hideLocationSuggestions(boxId);
    return;
  }

  box.innerHTML = candidates
    .map(
      (c, i) => `
      <button type="button" data-loc-idx="${i}"
        class="w-full text-left px-3 py-2 hover:bg-slate-900 transition flex flex-col gap-0.5 cursor-pointer">
        <span class="text-xs font-semibold text-white">${escapeHtml(c.label)}</span>
        <span class="text-[10px] text-slate-400 mono">${escapeHtml(c.sub || `${c.lat.toFixed(3)}, ${c.lon.toFixed(3)}`)}</span>
      </button>
    `
    )
    .join("");

  box.querySelectorAll("[data-loc-idx]").forEach((btn) => {
    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const picked = candidates[Number(btn.getAttribute("data-loc-idx"))];
      if (!picked) return;
      input.value = picked.label;
      if (Number.isFinite(picked.lat) && Number.isFinite(picked.lon)) {
        selectedLocationCoords[inputId] = [picked.lat, picked.lon];
      }
      hideLocationSuggestions(boxId);
    });
  });

  box.classList.remove("hidden");
}

async function fetchLocationSuggestions(query) {
  const raw = String(query || "").trim();
  if (raw.length < 2) return [];
  if (/^\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*$/.test(raw)) return [];

  const q = raw.toLowerCase().includes("india") ? raw : `${raw}, India`;
  const url =
    `https://nominatim.openstreetmap.org/search?format=json&accept-language=en&countrycodes=in&addressdetails=1&limit=6&q=` +
    encodeURIComponent(q);

  try {
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data)) return [];

    const seen = new Set();
    return data
      .map(formatLocationCandidate)
      .filter((c) => Number.isFinite(c.lat) && Number.isFinite(c.lon))
      .filter((c) => {
        const key = `${c.label.toLowerCase()}|${c.lat.toFixed(2)}|${c.lon.toFixed(2)}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  } catch {
    return [];
  }
}

function attachLocationAutocomplete(inputId, boxId) {
  const input = document.getElementById(inputId);
  if (!input) return;

  const triggerSearch = () => {
    clearTimeout(locationSearchTimers.get(inputId));
    const timer = setTimeout(async () => {
      const results = await fetchLocationSuggestions(input.value);
      renderLocationSuggestions(inputId, boxId, results);
    }, 280);
    locationSearchTimers.set(inputId, timer);
  };

  input.addEventListener("input", () => {
    selectedLocationCoords[inputId] = null;
    triggerSearch();
  });
  input.addEventListener("focus", () => {
    if (input.value.trim().length >= 2) triggerSearch();
  });
  input.addEventListener("blur", () => {
    setTimeout(() => hideLocationSuggestions(boxId), 160);
  });
}

attachLocationAutocomplete("sourceCity", "sourceSuggestions");
attachLocationAutocomplete("destCity", "destSuggestions");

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

async function calculateTrip() {
  const btn = document.getElementById("planBtn");
  const errorBox = document.getElementById("errorBox");
  errorBox.classList.add("hidden");

  const carId =
    document.getElementById("carSelect")?.value?.trim() ||
    allCars[0]?.car_id ||
    "EV01";

  const payload = {
    car_id: carId,
    source_city: document.getElementById("sourceCity").value.trim(),
    destination_city: document.getElementById("destCity").value.trim(),
    source_coord: selectedLocationCoords.sourceCity,
    dest_coord: selectedLocationCoords.destCity,
    current_pct: parseFloat(document.getElementById("currentPct").value),
    reserve_pct: Number(document.getElementById("reservePct")?.value || 15),
    avg_speed_kmh: parseFloat(document.getElementById("avgSpeed").value),
    ac_on: document.getElementById("acOn")?.type === "checkbox"
      ? (document.getElementById("acOn").checked ? 1 : 0)
      : parseInt(document.getElementById("acOn").value, 10),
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
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(formatApiError(data.detail ?? data, `Request failed (${res.status})`));
    }

    renderResults(data);
    const activeCar = allCars.find((c) => c.car_id === payload.car_id);
    lastTripContext = {
      car_id: payload.car_id,
      powertrain_type: activeCar?.powertrain_type || data.powertrain_type || "EV",
      source_city: payload.source_city,
      destination_city: payload.destination_city,
      gps_distance_km: Number(data.route?.distance_km || 0),
      predicted_km: data.range_analysis.expected_km,
      start_pct: payload.current_pct,
      avg_speed_kmh: payload.avg_speed_kmh,
      ac_on: Boolean(payload.ac_on),
    };
    saveLastTrip(data, lastTripContext);
  } catch (err) {
    errorBox.innerText = formatApiError(err);
    errorBox.classList.remove("hidden");
  } finally {
    btn.disabled = false;
    btn.innerText = "Calculate TruRange & Route";
  }
}

function syncRouteCostSummary(selected, tripData) {
  const baseCost = tripData?.cost_summary;
  const baseDist = Number(tripData?.route?.distance_km || 0);
  if (!baseCost || !baseDist || !selected) return;

  const distRatio = Number(selected.distance_km || baseDist) / baseDist;
  const baseExp = Number(tripData?.route?.expressway_pct || 0);
  const selExp = Number(selected.expressway_pct ?? baseExp);
  const expRatio = baseExp > 0 ? selExp / baseExp : 1;

  const energyEst = Math.round(Number(baseCost.energy_or_fuel_inr || 0) * distRatio);
  const tollEst = Math.round(
    Number(baseCost.estimated_toll_inr || 0) * distRatio * Math.max(0.4, Math.min(1.6, expRatio))
  );
  const totalEst = energyEst + tollEst;

  const impactBox = document.getElementById("impactBox");
  if (!impactBox || !tripData?.range_analysis?.impact_breakdown_km) return;

  const imp = tripData.range_analysis.impact_breakdown_km;
  const userSpeed = document.getElementById("avgSpeed")?.value || 85;
  const verdictText = tripData.powertrain_verdict
    ? ` · Verdict: <b>${escapeHtml(tripData.powertrain_verdict)}</b>`
    : "";
  const elevBadge = formatElevationBadge(tripData);

  impactBox.innerHTML = `
    <span>AC Impact: <b>${escapeHtml(imp.ac_usage)} km</b></span>
    <span>Speed (${escapeHtml(userSpeed)} vs 75 km/h): <b>${escapeHtml(imp.speed_vs_75kmh)} km</b></span>
    <span>Weather vs 25°C: <b>${escapeHtml(imp.weather_vs_25c)} km</b></span>
    ${elevBadge ? ` · ${elevBadge}` : ""}
    ${verdictText}
    <span>Energy/Fuel: <b>₹${escapeHtml(energyEst)}</b></span>
    <span>Toll: <b>₹${escapeHtml(tollEst)}</b></span>
    <span>Total: <b>₹${escapeHtml(totalEst)}</b></span>
  `;
}

function rebuildRouteEndpointMarkers(tripData) {
  markersLayer.clearLayers();
  const route = tripData?.route;
  if (!route) return;

  if (route.start_coord) {
    L.circleMarker(route.start_coord, {
      radius: 8,
      fillColor: "#4ADE80",
      color: "#111827",
      weight: 2,
      fillOpacity: 1,
    })
      .bindPopup(`<b>Start:</b> ${escapeHtml(route.source)}`)
      .addTo(markersLayer);
  }

  if (route.end_coord) {
    L.circleMarker(route.end_coord, {
      radius: 8,
      fillColor: "#F87171",
      color: "#111827",
      weight: 2,
      fillOpacity: 1,
    })
      .bindPopup(`<b>Destination:</b> ${escapeHtml(route.destination)}`)
      .addTo(markersLayer);
  }
}

function openPitstopDrawer(stop, station, reserveApplied, isEstimated) {
  const drawer = document.getElementById("pitstopDrawer");
  if (!drawer) return;

  const badgeEl = document.getElementById("drawerStopBadge");
  const nameEl = document.getElementById("drawerStationName");
  const metaEl = document.getElementById("drawerStationMeta");
  const altsEl = document.getElementById("drawerAltsList");
  const mapsLink = document.getElementById("drawerMapsLink");

  if (badgeEl) {
    badgeEl.textContent = `Stop ${stop.stop_number} · ${stop.at_km} km · Reserve ${reserveApplied}%${
      isEstimated ? " · Est. Corridor Pin" : ""
    }`;
  }
  if (nameEl) nameEl.textContent = station?.name || "Highway Pitstop";
  if (metaEl) {
    metaEl.textContent = `Arrive: ${stop.arrival_pct}% → Charge to ${stop.refill_to_pct}% (~${stop.estimated_stop_min} min) · ${station?.status || "Status N/A"}`;
  }

  const alts = Array.isArray(stop.alternatives) ? stop.alternatives : [];
  if (altsEl) {
    altsEl.innerHTML = alts.length
      ? `<p class="text-[11px] uppercase tracking-wider text-slate-400">Backup Stations</p>` +
        alts
          .map(
            (alt) => `
          <div class="flex items-center justify-between gap-2 rounded-lg bg-slate-900/90 border border-slate-800 px-3 py-2">
            <span>${escapeHtml(alt.name)} · ${escapeHtml(alt.distance_km ?? alt.detour_km ?? "-")} km</span>
            ${
              alt.google_maps_url
                ? `<a href="${escapeHtml(alt.google_maps_url)}" target="_blank" rel="noopener noreferrer" class="text-amber-300 hover:underline shrink-0">Maps ↗</a>`
                : ""
            }
          </div>
        `
          )
          .join("")
      : `<p class="text-[11px] text-slate-500">No extra backup stations returned for this stop.</p>`;
  }

  if (mapsLink) {
    if (station?.google_maps_url) {
      mapsLink.href = station.google_maps_url;
      mapsLink.classList.remove("pointer-events-none", "opacity-50");
    } else {
      mapsLink.href = "#";
      mapsLink.classList.add("pointer-events-none", "opacity-50");
    }
  }

  activeDrawerCoord =
    station && typeof station.lat === "number" && typeof station.lon === "number"
      ? [station.lat, station.lon]
      : null;

  drawer.classList.remove("hidden");
}

function closePitstopDrawer() {
  const drawer = document.getElementById("pitstopDrawer");
  if (drawer) drawer.classList.add("hidden");
}

document.getElementById("closePitstopDrawerBtn")?.addEventListener("click", closePitstopDrawer);
document.getElementById("drawerFocusMapBtn")?.addEventListener("click", () => {
  if (activeDrawerCoord && map) {
    map.setView(activeDrawerCoord, Math.max(map.getZoom(), 12), { animate: true });
  }
});

function syncCockpitOverlay(tripData = latestTripData) {
  const hud = document.getElementById("cockpitHud");
  if (!hud) return;

  const route = tripData?.route;
  const ra = tripData?.range_analysis;
  const pp = tripData?.pitstop_plan;
  const selectedOpt = currentRouteOptions[activeRouteIndex];

  const titleEl = document.getElementById("cockpitRouteTitle");
  if (titleEl) {
    titleEl.textContent = route
      ? `${route.source} → ${route.destination} (${selectedOpt?.distance_km ?? route.distance_km} km)`
      : "Ready to Drive";
  }

  const bandEl = document.getElementById("cockpitRangeBand");
  const expEl = document.getElementById("cockpitExpected");
  if (bandEl) bandEl.textContent = ra ? `${ra.range_band_km.conservative}–${ra.range_band_km.optimistic} km` : "-- km";
  if (expEl) expEl.textContent = ra ? `Expected: ${ra.expected_km} km` : "Expected: -- km";

  const nextStopEl = document.getElementById("cockpitNextStop");
  const nextMetaEl = document.getElementById("cockpitNextStopMeta");
  const firstStop = pp?.stops?.[0];
  if (nextStopEl && nextMetaEl) {
    if (pp?.needs_pitstop && firstStop) {
      const st = firstStop.primary_station;
      nextStopEl.textContent = st?.name || `Stop ${firstStop.stop_number}`;
      nextMetaEl.textContent = `At ${firstStop.at_km} km · Arrive ${firstStop.arrival_pct}% → ${firstStop.refill_to_pct}% (~${firstStop.estimated_stop_min} min)`;
    } else {
      nextStopEl.textContent = "Direct Trip";
      nextMetaEl.textContent = "No charging stop required";
    }
  }

  const tempEl = document.getElementById("cockpitTemp");
  const gpsEl = document.getElementById("cockpitGps");
  const domTemp = document.getElementById("resTemp")?.innerText;
  const domGps = document.getElementById("gpsStatus")?.innerText;
  if (tempEl) tempEl.textContent = domTemp || (route ? `${route.live_weather_temp_c} °C` : "-- °C");
  if (gpsEl) gpsEl.textContent = domGps || "GPS Off";

  const costEl = document.getElementById("cockpitCost");
  const reserveEl = document.getElementById("cockpitReserve");
  const totalCost = tripData?.cost_summary?.total_estimated_inr;
  if (costEl) costEl.textContent = totalCost != null ? `Est. Total: ₹${totalCost}` : "Est. Total: --";
  if (reserveEl) {
    const resVal = pp?.reserve_pct ?? document.getElementById("reservePct")?.value ?? 15;
    reserveEl.textContent = `Reserve: ${resVal}%`;
  }
}

function setCockpitMode(enabled) {
  isCockpitMode = enabled;
  const btn = document.getElementById("toggleCockpitBtn");
  const hud = document.getElementById("cockpitHud");
  const resultsPanel = document.getElementById("resultsPanel");
  const routeOptsPanel = document.getElementById("route-options-panel");

  document.body.classList.toggle("cockpit", isCockpitMode);

  if (isCockpitMode) {
    resultsPanel?.classList.add("hidden");
    if (routeOptsPanel) routeOptsPanel.style.display = "none";
    hud?.classList.remove("hidden");
    syncCockpitOverlay();
    if (btn) btn.textContent = "Exit Cockpit (OFF)";
  } else {
    if (latestTripData) resultsPanel?.classList.remove("hidden");
    if (routeOptsPanel) {
      routeOptsPanel.style.display = currentRouteOptions.length > 0 ? "block" : "none";
    }
    hud?.classList.add("hidden");
    if (btn) btn.textContent = "Cockpit Mode";
  }

  setTimeout(() => {
    if (map) {
      map.invalidateSize();
      if (routeLayer) map.fitBounds(routeLayer.getBounds(), { padding: [40, 40] });
    }
  }, 150);
}

document.getElementById("toggleCockpitBtn")?.addEventListener("click", () => {
  setCockpitMode(!isCockpitMode);
});

function renderPitstopCardsAndMarkers(stops, tripData, isEstimated = false) {
  const container = document.getElementById("pitstopsContainer");
  if (!container) return;

  rebuildRouteEndpointMarkers(tripData);
  container.innerHTML = "";

  const pp = tripData?.pitstop_plan || {};
  const route = tripData?.route || {};

  if (!Array.isArray(stops) || stops.length === 0) {
    container.innerHTML = `
      <div class="rounded-lg p-3 border border-green-700/50 bg-green-950/30 text-green-300 text-xs sm:text-sm">
        Direct trip possible! You can reach <b>${escapeHtml(route.destination || "destination")}</b> without stopping.
      </div>`;
    return;
  }

  stops.forEach((stop) => {
    const best = getBestStation(stop);
    const st = best ? best.station : stop.primary_station;
    const reserveApplied = pp.reserve_pct ?? Number(document.getElementById("reservePct")?.value || 15);
    const alts = Array.isArray(stop.alternatives)
      ? stop.alternatives.filter((a) => !st || a.name !== st.name)
      : [];

    if (st && typeof st.lat === "number" && typeof st.lon === "number") {
      L.circleMarker([st.lat, st.lon], {
        radius: 9,
        fillColor: isEstimated ? "#38BDF8" : "#FBBF24",
        color: "#111827",
        weight: 2,
        fillOpacity: 1,
      })
        .bindPopup(
          `<b>Stop ${escapeHtml(stop.stop_number)} (${escapeHtml(stop.at_km)} km)${
            isEstimated ? " · Est. Corridor Pin" : " · Best Pick"
          }:</b><br>${escapeHtml(st.name)}<br>Est. ${escapeHtml(stop.estimated_stop_min)} min`
        )
        .addTo(markersLayer);
    }

    const altHtml = alts.length
      ? `<details class="mt-2">
          <summary class="cursor-pointer text-[11px] text-sky-300 hover:text-sky-200 select-none">
            View ${alts.length} backup station${alts.length > 1 ? "s" : ""}
          </summary>
          <div class="mt-1.5 space-y-1 pl-2 border-l border-gray-800">
            ${alts
              .map(
                (alt) => `
              <div class="flex items-center justify-between gap-2 text-[11px] text-gray-300">
                <span>${escapeHtml(alt.name)} · ${escapeHtml(alt.distance_km ?? alt.detour_km ?? "-")} km</span>
                ${
                  alt.google_maps_url
                    ? `<a href="${escapeHtml(alt.google_maps_url)}" target="_blank" rel="noopener noreferrer" class="text-amber-300 hover:underline shrink-0">Maps ↗</a>`
                    : ""
                }
              </div>
            `
              )
              .join("")}
          </div>
        </details>`
      : "";

    const card = document.createElement("div");
    card.className =
      "rounded-lg p-3 border border-gray-800 bg-gray-950 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs cursor-pointer hover:border-cyan-500/50";
    card.innerHTML = `
      <div>
        <div class="flex items-center gap-2 flex-wrap">
          <span class="mono font-bold text-amber-400">Stop ${escapeHtml(stop.stop_number)} · ${escapeHtml(stop.at_km)} km</span>
          <span class="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30 text-[10px] mono">Reserve: ${escapeHtml(reserveApplied)}%</span>
          ${
            isEstimated
              ? `<span class="px-2 py-0.5 rounded bg-sky-500/20 text-sky-300 border border-sky-500/40 text-[10px] font-semibold">Est. Route Pin</span>`
              : st
              ? `<span class="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 text-[10px] font-semibold">Best Pick</span>`
              : ""
          }
          ${!isEstimated && best ? `<span class="text-[10px] text-gray-500">${escapeHtml(best.reasonText)}</span>` : ""}
        </div>
        <p class="font-semibold text-white mt-0.5">${st ? escapeHtml(st.name) : "Highway Pitstop"}</p>
        <p class="text-gray-400">Arrive: ${escapeHtml(stop.arrival_pct)}% → Charge to ${escapeHtml(stop.refill_to_pct)}% (~${escapeHtml(stop.estimated_stop_min)} min) · ${st ? escapeHtml(st.status) : ""}</p>
        ${altHtml}
      </div>
      ${
        st && st.google_maps_url
          ? `<a href="${escapeHtml(st.google_maps_url)}" target="_blank" rel="noopener noreferrer" class="px-3 py-1.5 rounded bg-amber-400 text-gray-950 font-bold text-center shrink-0 hover:bg-amber-300">Maps ↗</a>`
          : ""
      }
    `;
    card.addEventListener("click", (e) => {
      if (e.target.closest("a")) return;
      openPitstopDrawer(stop, st, reserveApplied, isEstimated);
    });
    container.appendChild(card);
  });
}

function syncPitstopsForRoute(idx, selected, tripData) {
  const container = document.getElementById("pitstopsContainer");
  if (!container) return;

  if (Array.isArray(selected.stops) && selected.stops.length > 0) {
    renderPitstopCardsAndMarkers(selected.stops, tripData, false);
    return;
  }

  if (idx === 0 && tripData?.pitstop_plan?.stops) {
    renderPitstopCardsAndMarkers(tripData.pitstop_plan.stops, tripData, !tripData.pitstop_plan.needs_pitstop);
    return;
  }

  const coords = Array.isArray(selected.path_coordinates) ? selected.path_coordinates : [];
  const baseStops = tripData?.pitstop_plan?.stops || [];
  if (!baseStops.length || coords.length < 4) {
    rebuildRouteEndpointMarkers(tripData);
    return;
  }

  const estimatedStops = baseStops.map((stop, i) => {
    const ratio = (i + 1) / (baseStops.length + 1);
    const pt = coords[Math.min(coords.length - 1, Math.floor(coords.length * ratio))];
    const atKm = Number(((selected.distance_km || 0) * ratio).toFixed(1));
    return {
      ...stop,
      at_km: atKm,
      search_coord: pt,
      primary_station: {
        ...(stop.primary_station || {}),
        name: `${selected.label} — Est. Stop ${i + 1}`,
        status: "Estimated Corridor Pin (Verify Live Chargers)",
        lat: pt[0],
        lon: pt[1],
        google_maps_url: `https://www.google.com/maps/search/EV+charging+station/@${pt[0]},${pt[1]},13z`,
      },
      alternatives: [],
    };
  });

  renderPitstopCardsAndMarkers(estimatedStops, tripData, true);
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

    layer.on("click", () => selectRouteOption(idx, data, true));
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
  syncRouteCostSummary(selected, tripData);
  syncPitstopsForRoute(idx, selected, tripData);
  syncCockpitOverlay(tripData);

  const panel = document.getElementById("route-options-panel");
  const countEl = document.getElementById("route-options-count");
  const bar = document.getElementById("route-options-bar");
  if (!bar) return;

  if (panel) {
    panel.style.display = isCockpitMode ? "none" : "block";
  }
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
  latestTripData = data;
  currentWeatherSegments = Array.isArray(route.weather_segments) ? route.weather_segments : [];
  if (!isCockpitMode) {
    document.getElementById("resultsPanel").classList.remove("hidden");
  }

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
  const elevBadge = formatElevationBadge(data);
  const verdictText = data.powertrain_verdict
    ? ` · Verdict: <b>${escapeHtml(data.powertrain_verdict)}</b>`
    : "";
  const costText = data.cost_summary
    ? ` · Est. Total: <b>₹${escapeHtml(data.cost_summary.total_estimated_inr)}</b>`
    : "";
  document.getElementById("impactBox").innerHTML = `
    <span>AC Impact: <b>${imp.ac_usage} km</b></span>
    <span>Speed (${userSpeed} vs 75 km/h): <b>${imp.speed_vs_75kmh} km</b></span>
    <span>Weather vs 25°C: <b>${imp.weather_vs_25c} km</b></span>
    ${elevBadge ? ` · ${elevBadge}` : ""}
    ${verdictText}${costText}
  `;

  if (routeLayer && map.hasLayer(routeLayer)) map.removeLayer(routeLayer);
  markersLayer.clearLayers();

  renderRouteOptions(data);

  const activeOpt = currentRouteOptions[activeRouteIndex] || {
    label: "Primary Route",
    distance_km: route.distance_km,
    duration_hrs: route.driving_duration_hrs,
    path_coordinates: route.path_coordinates,
  };
  syncPitstopsForRoute(activeRouteIndex, activeOpt, data);
  syncCockpitOverlay(data);
  syncRouteIncidents(data);

  if (routeLayer) {
    map.fitBounds(routeLayer.getBounds(), { padding: [40, 40] });
    startRouteArrowAnimation(true);
  }
}

// --- Offline Last-Trip Save & Auto-Restore ---
function saveLastTrip(data, context = null) {
  try {
    localStorage.setItem(
      LAST_TRIP_KEY,
      JSON.stringify({
        savedAt: new Date().toLocaleString(),
        trip: data,
        context,
      })
    );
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

loadCars();
restoreLastTripIfAvailable();

// Start live GPS tracking on load & clean up on unload
window.addEventListener("load", startLiveLocation);
window.addEventListener("beforeunload", stopLiveLocation);

document.getElementById("fbSubmitBtn")?.addEventListener("click", async () => {
  const statusEl = document.getElementById("fbStatus");
  const btn = document.getElementById("fbSubmitBtn");

  const odoStart = parseFloat(document.getElementById("fbOdoStart")?.value);
  const odoEnd = parseFloat(document.getElementById("fbOdoEnd")?.value);
  const manualKm = parseFloat(document.getElementById("fbActualKm")?.value);
  const endPct = parseFloat(document.getElementById("fbEndPct")?.value);
  const fuelCost = parseFloat(document.getElementById("fbFuelCost")?.value || 0);
  const tollCost = parseFloat(document.getElementById("fbTollCost")?.value || 0);

  const hasOdo = !isNaN(odoStart) && !isNaN(odoEnd) && odoEnd > odoStart;
  const odometerDeltaKm = hasOdo ? Number((odoEnd - odoStart).toFixed(2)) : null;
  const actualKm = !isNaN(manualKm) && manualKm > 0 ? manualKm : odometerDeltaKm;

  statusEl.classList.remove("hidden", "text-green-400", "text-red-400", "text-amber-400");

  if (!lastTripContext) {
    statusEl.innerText = "Calculate a trip first.";
    statusEl.classList.add("text-red-400");
    return;
  }
  if (!actualKm || actualKm <= 0) {
    statusEl.innerText = "Enter Odometer Start/End OR Actual km driven.";
    statusEl.classList.add("text-red-400");
    return;
  }
  if (isNaN(endPct) || endPct < 0) {
    statusEl.innerText = "Enter a valid End % or Litres/DTE value.";
    statusEl.classList.add("text-red-400");
    return;
  }

  const gpsKm = Number(lastTripContext.gps_distance_km || 0);
  const driftPct =
    gpsKm > 0 && odometerDeltaKm !== null
      ? Number((((gpsKm - odometerDeltaKm) / odometerDeltaKm) * 100).toFixed(2))
      : null;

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
        odometer_start_km: hasOdo ? odoStart : null,
        odometer_end_km: hasOdo ? odoEnd : null,
        odometer_delta_km: odometerDeltaKm,
        drift_pct: driftPct,
        fuel_cost_inr: isNaN(fuelCost) ? 0 : fuelCost,
        toll_cost_inr: isNaN(tollCost) ? 0 : tollCost,
        verified: false,
        notes: "",
      }),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(formatApiError(out.detail ?? out, "Failed to save feedback."));
    }

    const driftMsg = driftPct !== null ? ` · GPS Drift: ${driftPct}%` : "";
    if (out.supabase_saved) {
      statusEl.innerText = `Saved! Actual: ${actualKm} km${driftMsg} · Fuel: ₹${fuelCost} · Toll: ₹${tollCost}`;
      statusEl.classList.add("text-green-400");
    } else {
      statusEl.innerText = `Saved locally! Actual: ${actualKm} km${driftMsg} · Fuel: ₹${fuelCost} · Toll: ₹${tollCost}`;
      statusEl.classList.add("text-amber-400");
    }
    ["fbOdoStart", "fbOdoEnd", "fbActualKm", "fbEndPct", "fbFuelCost", "fbTollCost"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.value = "";
    });
  } catch (err) {
    statusEl.innerText = formatApiError(err);
    statusEl.classList.add("text-red-400");
  } finally {
    btn.disabled = false;
    btn.innerText = "Send feedback";
  }
});

// --- Incident Reporting Pins (Charger Down / Roadblock / Hazard) ---
let mapPickTarget = null; // "sourceCity" | "destCity" | null
let incidentMode = false;

function renderIncidentPin(inc) {
  const meta = INCIDENT_META[inc.type] || INCIDENT_META.hazard;
  const icon = L.divIcon({
    className: "trurange-incident-pin",
    html: `<div style="width:24px;height:24px;border-radius:9999px;background:${meta.color};color:#0b1120;font-size:12px;display:flex;align-items:center;justify-content:center;border:2px solid #fff;box-shadow:0 0 10px ${meta.color};">${meta.emoji}</div>`,
    iconSize: [24, 24],
    iconAnchor: [12, 12],
  });

  L.marker([inc.lat, inc.lon], { icon, zIndexOffset: 950 })
    .bindPopup(
      `<b>${escapeHtml(inc.title || meta.label)}</b>` +
        (inc.note ? `<br>${escapeHtml(inc.note)}` : "") +
        (inc.city ? `<br><span style="opacity:.8">${escapeHtml(inc.city)}</span>` : "") +
        (inc.timestamp ? `<br><span style="font-size:10px;opacity:.65">${escapeHtml(inc.timestamp)}</span>` : "")
    )
    .addTo(routeIncidentsLayer);
}

function pointToRouteDistanceKm(lat, lon, coords) {
  if (!Array.isArray(coords) || coords.length === 0) return 0;
  let minKm = Infinity;
  const step = Math.max(1, Math.floor(coords.length / 80));
  for (let i = 0; i < coords.length; i += step) {
    const pt = coords[i];
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const d = distanceMeters(lat, lon, pt[0], pt[1]) / 1000;
    if (d < minKm) minKm = d;
  }
  return minKm;
}

async function syncRouteIncidents(tripData) {
  routeIncidentsLayer.clearLayers();
  const coords = tripData?.route?.path_coordinates || [];

  const autoList = Array.isArray(tripData?.corridor_incidents) ? tripData.corridor_incidents : [];
  autoList.forEach((inc) => {
    if (typeof inc.lat !== "number" || typeof inc.lon !== "number") return;
    renderIncidentPin({ ...inc, timestamp: "Auto Route Alert" });
  });

  let saved = [];
  try {
    const res = await fetch(`${API_BASE}/incidents`);
    if (res.ok) {
      const data = await res.json();
      saved = Array.isArray(data.incidents) ? data.incidents : [];
      localStorage.setItem(INCIDENTS_CACHE_KEY, JSON.stringify(saved));
    }
  } catch {
    try {
      saved = JSON.parse(localStorage.getItem(INCIDENTS_CACHE_KEY) || "[]");
    } catch {
      saved = [];
    }
  }

  const nowMs = Date.now();
  const nearRoute = coords.length
    ? saved.filter((inc) => {
        if (inc.status === "resolved") return false;
        if (inc.expires_at && Date.parse(inc.expires_at) <= nowMs) return false;
        return pointToRouteDistanceKm(inc.lat, inc.lon, coords) <= 8;
      })
    : saved;

  nearRoute.forEach(renderIncidentPin);
}

function resetMapPickButtons() {
  const startBtn = document.getElementById("pickStartMapBtn");
  const destBtn = document.getElementById("pickDestMapBtn");
  if (startBtn) startBtn.textContent = "📍";
  if (destBtn) destBtn.textContent = "📍";
}

function startMapPick(target) {
  incidentMode = false;
  mapPickTarget = target;
  resetMapPickButtons();

  const incBtn = document.getElementById("reportIncidentBtn");
  if (incBtn) {
    incBtn.textContent = "Report Incident";
    incBtn.classList.remove("bg-amber-500", "text-slate-950");
  }

  if (map) map.getContainer().style.cursor = "crosshair";
  const activeBtn = document.getElementById(
    target === "sourceCity" ? "pickStartMapBtn" : "pickDestMapBtn"
  );
  if (activeBtn) activeBtn.textContent = "…";
}

document.getElementById("pickStartMapBtn")?.addEventListener("click", () => startMapPick("sourceCity"));
document.getElementById("pickDestMapBtn")?.addEventListener("click", () => startMapPick("destCity"));

function setIncidentMode(active) {
  incidentMode = active;
  if (active) {
    mapPickTarget = null;
    resetMapPickButtons();
  }
  const btn = document.getElementById("reportIncidentBtn");
  if (btn) {
    btn.textContent = active ? "Tap Map to Drop Pin (Cancel)" : "Report Incident";
    btn.classList.toggle("bg-amber-500", active);
    btn.classList.toggle("text-slate-950", active);
  }
  if (map) {
    map.getContainer().style.cursor = active ? "crosshair" : "";
  }
}

document.getElementById("reportIncidentBtn")?.addEventListener("click", () => {
  setIncidentMode(!incidentMode);
});

map.on("click", async (e) => {
  if (mapPickTarget) {
    const lat = Number(e.latlng.lat.toFixed(5));
    const lon = Number(e.latlng.lng.toFixed(5));
    const input = document.getElementById(mapPickTarget);
    if (input) input.value = `${lat}, ${lon}`;
    selectedLocationCoords[mapPickTarget] = [lat, lon];

    const label = mapPickTarget === "sourceCity" ? "Start Pin" : "Destination Pin";
    L.circleMarker([lat, lon], {
      radius: 7,
      fillColor: mapPickTarget === "sourceCity" ? "#4ADE80" : "#F87171",
      color: "#111827",
      weight: 2,
      fillOpacity: 1,
    })
      .bindPopup(`<b>${label}</b><br>${lat}, ${lon}`)
      .addTo(markersLayer);

    mapPickTarget = null;
    resetMapPickButtons();
    if (map) map.getContainer().style.cursor = "";
    return;
  }

  if (!incidentMode) return;
  setIncidentMode(false);

  const type = (
    prompt("Type:\n1 = charger_down\n2 = roadblock\n3 = hazard", "1") || "1"
  ).trim();
  const typeMap = { "1": "charger_down", "2": "roadblock", "3": "hazard" };
  const resolvedType = typeMap[type] || (INCIDENT_META[type] ? type : "hazard");
  const note = (prompt("Short note (optional, e.g., Tata charger offline):") || "").trim();

  const payload = {
    type: resolvedType,
    lat: Number(e.latlng.lat.toFixed(5)),
    lon: Number(e.latlng.lng.toFixed(5)),
    note,
    city: document.getElementById("destCity")?.value?.trim() || "",
  };

  const savedEntry = { ...payload, timestamp: new Date().toISOString().slice(0, 19) };
  renderIncidentPin(savedEntry);

  try {
    const cached = JSON.parse(localStorage.getItem(INCIDENTS_CACHE_KEY) || "[]");
    cached.push(savedEntry);
    localStorage.setItem(INCIDENTS_CACHE_KEY, JSON.stringify(cached));

    await fetch(`${API_BASE}/incidents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.warn("Incident saved locally (API offline):", err);
  }
});

// --- Live GPS Remaining Distance & ETA ---
let lastRemainingKm = null;

function computeRemainingDistanceKm(userLat, userLon) {
  const activeOpt = currentRouteOptions[activeRouteIndex];
  const coords = activeOpt?.path_coordinates || latestTripData?.route?.path_coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return null;

  let nearestIdx = 0;
  let nearestDistM = Infinity;
  for (let i = 0; i < coords.length; i++) {
    const pt = coords[i];
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const d = distanceMeters(userLat, userLon, pt[0], pt[1]);
    if (d < nearestDistM) {
      nearestDistM = d;
      nearestIdx = i;
    }
  }

  let remM = 0;
  for (let i = nearestIdx; i < coords.length - 1; i++) {
    remM += distanceMeters(coords[i][0], coords[i][1], coords[i + 1][0], coords[i + 1][1]);
  }
  return remM / 1000;
}

const recentSpeeds = [];

function getSmoothedSpeedKmh(liveSpeedKmh) {
  const sliderSpeed = Math.max(20, Number(document.getElementById("avgSpeed")?.value || 60));

  if (!Number.isFinite(liveSpeedKmh) || liveSpeedKmh <= 5) {
    return recentSpeeds.length
      ? recentSpeeds.reduce((a, b) => a + b, 0) / recentSpeeds.length
      : sliderSpeed;
  }

  const clamped = Math.min(Math.max(liveSpeedKmh, 5), 160);
  recentSpeeds.push(clamped);
  if (recentSpeeds.length > 6) recentSpeeds.shift();

  return recentSpeeds.reduce((a, b) => a + b, 0) / recentSpeeds.length;
}

function updateLiveTripProgress(userLat, userLon, liveSpeedKmh) {
  if (!latestTripData) return;
  const remKm = computeRemainingDistanceKm(userLat, userLon);
  if (remKm === null) return;

  lastRemainingKm = remKm;
  const roundedKm = Math.max(0, remKm).toFixed(1);

  const effectiveSpeed = getSmoothedSpeedKmh(liveSpeedKmh);
  const remHrs = remKm / effectiveSpeed;
  const remMin = Math.round(remHrs * 60);

  const resDistEl = document.getElementById("resDist");
  const resTimeEl = document.getElementById("resTime");
  if (resDistEl) resDistEl.innerText = `${roundedKm} km left`;
  if (resTimeEl) {
    resTimeEl.innerText = remMin < 60 ? `${remMin} min left` : `${remHrs.toFixed(1)} hrs left`;
  }

  const cockpitTitle = document.getElementById("cockpitRouteTitle");
  if (cockpitTitle && latestTripData?.route) {
    cockpitTitle.textContent = `${latestTripData.route.source} → ${latestTripData.route.destination} (${roundedKm} km left)`;
  }
}

// --- Re-center to Live GPS ---
document.getElementById("recenterGpsBtn")?.addEventListener("click", () => {
  if (lastGpsPoint && map) {
    map.setView([lastGpsPoint.lat, lastGpsPoint.lon], 16, { animate: true });
  } else {
    startLiveLocation();
  }
});

// --- Screen Wake Lock (Keep mobile screen ON while driving) ---
let wakeLockSentinel = null;

async function requestScreenWakeLock() {
  try {
    if ("wakeLock" in navigator && !wakeLockSentinel) {
      wakeLockSentinel = await navigator.wakeLock.request("screen");
      wakeLockSentinel.addEventListener("release", () => {
        wakeLockSentinel = null;
      });
    }
  } catch (err) {
    console.warn("Wake Lock not available:", err);
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && isCockpitMode) {
    requestScreenWakeLock();
  }
});

document.getElementById("toggleCockpitBtn")?.addEventListener("click", () => {
  if (isCockpitMode) {
    requestScreenWakeLock();
  } else if (wakeLockSentinel) {
    wakeLockSentinel.release().catch(() => {});
    wakeLockSentinel = null;
  }
});

// Global delegated listener so ANY [data-map-layer] or [data-poi-filter] button works on Web & Mobile
document.addEventListener("click", (e) => {
  const layerBtn = e.target.closest("[data-map-layer]");
  if (layerBtn) {
    const key = layerBtn.getAttribute("data-map-layer");
    setBaseMapLayer(key);
    const wrap = document.getElementById("gmRightLayers");
    if (wrap) wrap.classList.remove("open");
    return;
  }

  const filterBtn = e.target.closest("[data-poi-filter]");
  if (filterBtn) {
    applyMapOverlayFilter(filterBtn.getAttribute("data-poi-filter"));
    return;
  }

  const toggleBtn = e.target.closest("#gmLayersToggleBtn");
  if (toggleBtn) {
    const wrap = document.getElementById("gmRightLayers");
    if (wrap) wrap.classList.toggle("open");
    return;
  }

  // Close layers tray when clicking outside
  const wrap = document.getElementById("gmRightLayers");
  if (wrap && !wrap.contains(e.target)) {
    wrap.classList.remove("open");
  }
});