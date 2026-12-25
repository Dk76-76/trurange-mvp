const API_BASE = window.TRURANGE_API || "https://dk76-76--trurange-api-fastapi-app.us-east.modal.run";
let allCars = [];
let activePowertrainFilter = "Diesel";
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
window.map = map;
markersLayer.addTo(map);

const routeIncidentsLayer = L.layerGroup().addTo(map);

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
let activePoiFilter = "all";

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
  baseLayers[nextKey].bringToBack();
  activeBaseLayerKey = nextKey;

  document.querySelectorAll("[data-map-layer]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-map-layer") === nextKey);
  });
  setTimeout(() => map.invalidateSize(), 120);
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
let smoothedSpeedKmh = 0;

// Inside watchPosition callback:
const acc = typeof accuracy === "number" && accuracy > 0 ? accuracy : 999;
let rawSpeedKmh = 0;

if (typeof speed === "number" && !Number.isNaN(speed) && speed >= 0) {
  rawSpeedKmh = speed * 3.6;
} else if (lastGpsPoint && acc <= 150) {
  const distM = distanceMeters(lastGpsPoint.lat, lastGpsPoint.lon, lat, lon);
  const dtSec = (now - lastGpsPoint.time) / 1000;
  if (dtSec >= 1.5 && distM >= 8) {
    const calcKmh = (distM / dtSec) * 3.6;
    if (calcKmh <= 220) rawSpeedKmh = calcKmh;
  }
}

if (rawSpeedKmh < 4 || acc > 500) {
  rawSpeedKmh = 0;
}

smoothedSpeedKmh = rawSpeedKmh === 0
  ? 0
  : Number((smoothedSpeedKmh * 0.65 + rawSpeedKmh * 0.35).toFixed(1));

const speedKmh = smoothedSpeedKmh;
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
    { enableHighAccuracy: true, maximumAge: 2000, timeout: 15000 }
  );
}

function stopLiveLocation() {
  if (gpsWatchId !== null) {
    navigator.geolocation.clearWatch(gpsWatchId);
    gpsWatchId = null;
  }
  updateLiveStatusUI("GPS Off", false);
}

function compareCarsBrandSorted(a, b) {
  const brandCmp = String(a.brand || "").localeCompare(String(b.brand || ""), undefined, { sensitivity: "base" });
  if (brandCmp !== 0) return brandCmp;
  const modelCmp = String(a.model || "").localeCompare(String(b.model || ""), undefined, { sensitivity: "base" });
  if (modelCmp !== 0) return modelCmp;
  return String(a.variant || "").localeCompare(String(b.variant || ""), undefined, { sensitivity: "base" });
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

function applyPowertrainTheme() {
  const activeCar = allCars.find((c) => c.car_id === document.getElementById("carSelect")?.value);
  const pt = String(activeCar?.powertrain_type || lastTripContext?.powertrain_type || activePowertrainFilter || "EV").toUpperCase();
  const isEv = pt === "EV";
  document.body.classList.toggle("pt-ev", isEv);
  document.body.classList.toggle("pt-fuel", !isEv);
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
  applyPowertrainTheme();
  if (closeMenu) setCarMenuOpen(false);
}

function setPowertrainFilter(vtype, autoSelectFirst = true) {
  activePowertrainFilter = vtype || "ALL";
  document.querySelectorAll("[data-vtype]").forEach((btn) => {
    btn.classList.toggle(
      "active",
      String(btn.getAttribute("data-vtype") || "").toLowerCase() === activePowertrainFilter.toLowerCase()
    );
  });

  renderCarDropdownList(document.getElementById("carSearchInput")?.value || "");

  if (autoSelectFirst) {
    const matching = allCars
      .filter(
        (c) =>
          activePowertrainFilter === "ALL" ||
          String(c.powertrain_type || "").toLowerCase() === activePowertrainFilter.toLowerCase()
      )
      .sort(compareCarsBrandSorted);

    if (matching.length > 0) {
      const venueMatch = matching.find((c) => /venue/i.test(c.model || ""));
      selectCarById((venueMatch || matching[0]).car_id, false);
    }
  }
}

function renderCarDropdownList(query = "") {
  const listEl = document.getElementById("carOptionsList");
  const selectedId = document.getElementById("carSelect")?.value || "";
  if (!listEl) return;

  const q = String(query || "").trim().toLowerCase();
  const filtered = allCars.filter((car) => {
    if (
      activePowertrainFilter &&
      activePowertrainFilter !== "ALL" &&
      String(car.powertrain_type || "").toLowerCase() !== activePowertrainFilter.toLowerCase()
    ) {
      return false;
    }
    if (!q) return true;
    const hay = `${car.brand || ""} ${car.model || ""} ${car.variant || ""} ${car.powertrain_type || ""}`.toLowerCase();
    return hay.includes(q);
  });

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="px-3 py-3 text-xs text-slate-400">No ${escapeHtml(activePowertrainFilter)} vehicles found</div>`;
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

    setPowertrainFilter("Diesel", true);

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
      if (kw > 0) { score += Math.min(kw, 180) * 0.4; reasons.push(`${kw} kW`); }
      if (detour > 0) { score -= detour * 3; reasons.push(`${detour} km detour`); }
      if (status.includes("active") || status.includes("online") || status.includes("avail")) { score += 25; reasons.push("available"); }
      if (st.is_recommended) { score += 20; reasons.push("recommended"); }
      return { station: st, score, reasonText: reasons.length ? reasons.join(" · ") : "closest match" };
    })
    .sort((a, b) => b.score - a.score);

  return ranked[0];
}

async function calculateTrip() {
  const btn = document.getElementById("planBtn");
  const errorBox = document.getElementById("errorBox");
  errorBox.classList.add("hidden");

  const carId = document.getElementById("carSelect")?.value?.trim() || allCars[0]?.car_id || "EV01";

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
      powertrain_type: activeCar?.powertrain_type || data.powertrain_type || "Diesel",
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
    btn.innerText = "Plan Route";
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
  const tollEst = Math.round(Number(baseCost.estimated_toll_inr || 0) * distRatio * Math.max(0.4, Math.min(1.6, expRatio)));
  const totalEst = energyEst + tollEst;

  const impactBox = document.getElementById("impactBox");
  if (!impactBox || !tripData?.range_analysis?.impact_breakdown_km) return;

  const imp = tripData.range_analysis.impact_breakdown_km;
  const userSpeed = document.getElementById("avgSpeed")?.value || 85;
  const verdictText = tripData.powertrain_verdict ? ` · Verdict: <b>${escapeHtml(tripData.powertrain_verdict)}</b>` : "";
  const elevBadge = formatElevationBadge(tripData);

  impactBox.innerHTML = `
    <span>AC Impact: <b>${escapeHtml(imp.ac_usage)} km</b></span>
    <span>Speed (${escapeHtml(userSpeed)} vs 75 km/h): <b>${escapeHtml(imp.speed_vs_75kmh)} km</b></span>
    <span>Weather vs 25°C: <b>${escapeHtml(imp.weather_vs_25c)} km</b></span>
    ${elevBadge ? ` · ${elevBadge}` : ""}
    ${verdictText}
    <span>Fuel: <b>₹${escapeHtml(energyEst)}</b></span>
    <span>Toll: <b>₹${escapeHtml(tollEst)}</b></span>
    <span>Total: <b>₹${escapeHtml(totalEst)}</b></span>
  `;
}

function rebuildRouteEndpointMarkers(tripData) {
  markersLayer.clearLayers();
  const route = tripData?.route;
  if (!route) return;

  if (route.start_coord) {
    L.circleMarker(route.start_coord, { radius: 8, fillColor: "#4ADE80", color: "#111827", weight: 2, fillOpacity: 1 })
      .bindPopup(`<b>Start:</b> ${escapeHtml(route.source)}`).addTo(markersLayer);
  }
  if (route.end_coord) {
    L.circleMarker(route.end_coord, { radius: 8, fillColor: "#F87171", color: "#111827", weight: 2, fillOpacity: 1 })
      .bindPopup(`<b>Destination:</b> ${escapeHtml(route.destination)}`).addTo(markersLayer);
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

  if (badgeEl) badgeEl.textContent = `Stop ${stop.stop_number} · ${stop.at_km} km · Reserve ${reserveApplied}%${isEstimated ? " · Est. Pin" : ""}`;
  if (nameEl) nameEl.textContent = station?.name || "Highway Pitstop";
  if (metaEl) metaEl.textContent = `Arrive: ${stop.arrival_pct}% → Refill ${stop.refill_to_pct}% (~${stop.estimated_stop_min} min)`;

  const alts = Array.isArray(stop.alternatives) ? stop.alternatives : [];
  if (altsEl) {
    altsEl.innerHTML = alts.length
      ? alts.map((alt) => `<div><span>${escapeHtml(alt.name)}</span></div>`).join("")
      : `<div class="sub">No backup stations listed.</div>`;
  }
  if (mapsLink) {
    mapsLink.href = station?.google_maps_url || "#";
    mapsLink.classList.toggle("pointer-events-none", !station?.google_maps_url);
  }
  activeDrawerCoord = station && typeof station.lat === "number" && typeof station.lon === "number" ? [station.lat, station.lon] : null;
  drawer.classList.remove("hidden");
}

function closePitstopDrawer() {
  document.getElementById("pitstopDrawer")?.classList.add("hidden");
}
document.getElementById("closePitstopDrawerBtn")?.addEventListener("click", closePitstopDrawer);
document.getElementById("drawerFocusMapBtn")?.addEventListener("click", () => {
  if (activeDrawerCoord && map) map.setView(activeDrawerCoord, Math.max(map.getZoom(), 12), { animate: true });
});

function syncCockpitOverlay(tripData = latestTripData) {
  const hud = document.getElementById("cockpitHud");
  if (!hud) return;
  applyPowertrainTheme();

  const route = tripData?.route;
  const ra = tripData?.range_analysis;
  const pp = tripData?.pitstop_plan;
  const selectedOpt = currentRouteOptions[activeRouteIndex];
  const isEv = document.body.classList.contains("pt-ev");

  const titleEl = document.getElementById("cockpitRouteTitle");
  if (titleEl) {
    const tag = isEv ? "EV" : "FUEL";
    titleEl.textContent = route ? `[${tag}] ${route.source} → ${route.destination} (${selectedOpt?.distance_km ?? route.distance_km} km)` : `[${tag}] Ready`;
  }
  const bandEl = document.getElementById("cockpitRangeBand");
  const expEl = document.getElementById("cockpitExpected");
  if (bandEl) bandEl.textContent = ra ? `${ra.range_band_km.conservative}–${ra.range_band_km.optimistic} km` : "--";
  if (expEl) expEl.textContent = ra ? `${ra.expected_km} km` : "--";

  const nextStopEl = document.getElementById("cockpitNextStop");
  const nextMetaEl = document.getElementById("cockpitNextStopMeta");
  const firstStop = pp?.stops?.[0];
  if (nextStopEl && nextMetaEl) {
    if (pp?.needs_pitstop && firstStop) {
      nextStopEl.textContent = firstStop.primary_station?.name || `Stop ${firstStop.stop_number}`;
      nextMetaEl.textContent = `${firstStop.at_km} km · ~${firstStop.estimated_stop_min} min`;
    } else {
      nextStopEl.textContent = "Direct";
      nextMetaEl.textContent = isEv ? "No charger stop needed" : "No fuel stop needed";
    }
  }

  const tempEl = document.getElementById("cockpitTemp");
  const gpsEl = document.getElementById("cockpitGps");
  if (tempEl) tempEl.textContent = document.getElementById("resTemp")?.innerText || "--";
  if (gpsEl) gpsEl.textContent = document.getElementById("gpsStatus")?.innerText || "GPS Off";

  const costEl = document.getElementById("cockpitCost");
  const reserveEl = document.getElementById("cockpitReserve");
  const totalCost = tripData?.cost_summary?.total_estimated_inr;
  if (costEl) costEl.textContent = totalCost != null ? `₹${totalCost}` : "--";
  if (reserveEl) reserveEl.textContent = `${pp?.reserve_pct ?? document.getElementById("reservePct")?.value ?? 15}%`;
}

function setCockpitMode(enabled) {
  isCockpitMode = enabled;
  applyPowertrainTheme();
  const btn = document.getElementById("toggleCockpitBtn");
  const hud = document.getElementById("cockpitHud");
  const resultsPanel = document.getElementById("resultsPanel");
  const routeOptsPanel = document.getElementById("route-options-panel");

  document.body.classList.toggle("cockpit", isCockpitMode);
  if (isCockpitMode) {
    document.getElementById("webSidebar")?.classList.remove("hidden");
    resultsPanel?.classList.add("hidden");
    if (routeOptsPanel) routeOptsPanel.style.display = "none";
    hud?.classList.remove("hidden");
    syncCockpitOverlay();
    if (btn) btn.textContent = "Exit Cockpit";
  } else {
    if (latestTripData) resultsPanel?.classList.remove("hidden");
    if (routeOptsPanel) routeOptsPanel.style.display = currentRouteOptions.length > 0 ? "block" : "none";
    hud?.classList.add("hidden");
    if (btn) btn.textContent = "Cockpit";
  }
  setTimeout(() => map?.invalidateSize(), 150);
}
document.getElementById("toggleCockpitBtn")?.addEventListener("click", () => setCockpitMode(!isCockpitMode));

function renderPitstopCardsAndMarkers(stops, tripData, isEstimated = false) {
  const container = document.getElementById("pitstopsContainer");
  if (!container) return;
  rebuildRouteEndpointMarkers(tripData);
  container.innerHTML = "";
  const pp = tripData?.pitstop_plan || {};
  const route = tripData?.route || {};

  if (!Array.isArray(stops) || stops.length === 0) {
    container.innerHTML = `<div class="rounded-lg p-3 border text-xs">Direct trip possible to <b>${escapeHtml(route.destination || "destination")}</b>.</div>`;
    return;
  }

  stops.forEach((stop) => {
    const best = getBestStation(stop);
    const st = best ? best.station : stop.primary_station;
    const reserveApplied = pp.reserve_pct ?? Number(document.getElementById("reservePct")?.value || 15);
    if (st && typeof st.lat === "number" && typeof st.lon === "number") {
      L.circleMarker([st.lat, st.lon], { radius: 8, fillColor: "#FBBF24", color: "#111827", weight: 2, fillOpacity: 1 })
        .bindPopup(`<b>Stop ${escapeHtml(stop.stop_number)}</b><br>${escapeHtml(st.name)}`).addTo(markersLayer);
    }
    const card = document.createElement("div");
    card.className = "rounded-lg p-3 border text-xs cursor-pointer";
    card.innerHTML = `<b>Stop ${escapeHtml(stop.stop_number)} · ${escapeHtml(stop.at_km)} km</b><div>${escapeHtml(st?.name || "Pitstop")}</div>`;
    card.addEventListener("click", () => openPitstopDrawer(stop, st, reserveApplied, isEstimated));
    container.appendChild(card);
  });
}

function syncPitstopsForRoute(idx, selected, tripData) {
  if (Array.isArray(selected.stops) && selected.stops.length > 0) {
    renderPitstopCardsAndMarkers(selected.stops, tripData, false);
    return;
  }
  if (idx === 0 && tripData?.pitstop_plan?.stops) {
    renderPitstopCardsAndMarkers(tripData.pitstop_plan.stops, tripData, !tripData.pitstop_plan.needs_pitstop);
    return;
  }
  rebuildRouteEndpointMarkers(tripData);
}

function renderRouteOptions(data) {
  altRouteLayers.forEach((layer) => map?.hasLayer(layer) && map.removeLayer(layer));
  altRouteLayers = [];
  const options = Array.isArray(data.route_options) && data.route_options.length > 0
    ? data.route_options
    : [{ id: "route_1", label: "Primary Route", distance_km: data.route.distance_km, duration_hrs: data.route.driving_duration_hrs, expressway_pct: data.route.expressway_pct ?? 0, path_coordinates: data.route.path_coordinates }];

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
    layer.setStyle({ color: isActive ? "#00e5ff" : "#64748b", weight: isActive ? 5 : 4, opacity: isActive ? 0.95 : 0.55, dashArray: isActive ? null : "8, 8" });
    if (isActive) layer.bringToFront();
  });

  routeLayer = altRouteLayers[idx] || routeLayer;
  if (routeLayer) {
    map.fitBounds(routeLayer.getBounds(), { padding: [40, 40] });
    if (restartArrow) startRouteArrowAnimation(true);
  }

  document.getElementById("resDist").innerText = `${selected.distance_km} km`;
  document.getElementById("resTime").innerText = `${tripData.route.total_duration_with_stops_hrs} hrs`;
  syncRouteCostSummary(selected, tripData);
  syncPitstopsForRoute(idx, selected, tripData);
  syncCockpitOverlay(tripData);

  const panel = document.getElementById("route-options-panel");
  const countEl = document.getElementById("route-options-count");
  const bar = document.getElementById("route-options-bar");
  if (!bar) return;
  if (panel) panel.style.display = isCockpitMode ? "none" : "block";
  if (countEl) countEl.textContent = `${currentRouteOptions.length} options`;

  bar.innerHTML = currentRouteOptions.map((opt, i) => `
    <button type="button" class="route-opt-btn ${i === idx ? "active" : ""}" data-route-idx="${i}">
      <div class="route-opt-title"><span>${escapeHtml(opt.label)}</span><span class="route-opt-badge">${escapeHtml(opt.expressway_pct)}% Exp</span></div>
      <div class="route-opt-meta"><span>${escapeHtml(opt.distance_km)} km</span><span>•</span><span>${escapeHtml(opt.duration_hrs)} hrs</span></div>
    </button>
  `).join("");

  bar.querySelectorAll(".route-opt-btn").forEach((btn) => {
    btn.addEventListener("click", () => selectRouteOption(Number(btn.getAttribute("data-route-idx")), tripData, true));
  });
}

function renderResults(data) {
  const { route, range_analysis: ra, pitstop_plan: pp } = data;
  latestTripData = data;
  currentWeatherSegments = Array.isArray(route.weather_segments) ? route.weather_segments : [];
  if (!isCockpitMode) {
    document.getElementById("webSidebar")?.classList.remove("hidden");
    document.getElementById("resultsPanel")?.classList.remove("hidden");
  }

  document.getElementById("resDist").innerText = `${route.distance_km} km`;
  document.getElementById("resTime").innerText = `${route.total_duration_with_stops_hrs} hrs`;
  document.getElementById("resBand").innerText = `${ra.range_band_km.conservative}–${ra.range_band_km.optimistic} km`;
  document.getElementById("resExpected").innerText = `${ra.expected_km} km`;
  document.getElementById("resStops").innerText = pp.needs_pitstop ? `${pp.total_stops}` : "Direct";
  document.getElementById("resStopTime").innerText = `${pp.total_stop_time_min} min`;
  document.getElementById("resTemp").innerText = `${route.live_weather_temp_c} °C`;

  renderRouteOptions(data);
  syncCockpitOverlay(data);
  syncRouteIncidents(data);
}

function saveLastTrip(data, context = null) {
  try {
    localStorage.setItem(LAST_TRIP_KEY, JSON.stringify({ savedAt: new Date().toLocaleString(), trip: data, context }));
  } catch {}
}

loadCars();
window.addEventListener("load", startLiveLocation);
window.addEventListener("beforeunload", stopLiveLocation);

// Feedback submit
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
  const actualKm = !isNaN(manualKm) && manualKm > 0 ? manualKm : (hasOdo ? Number((odoEnd - odoStart).toFixed(2)) : null);

  if (!lastTripContext || !actualKm || isNaN(endPct)) {
    if (statusEl) statusEl.innerText = "Plan a trip and enter valid odometer / end values.";
    return;
  }

  btn.disabled = true;
  try {
    const res = await fetch(`${API_BASE}/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...lastTripContext,
        actual_distance_km: actualKm,
        end_pct: endPct,
        fuel_cost_inr: fuelCost,
        toll_cost_inr: tollCost,
      }),
    });
    if (statusEl) statusEl.innerText = res.ok ? "Saved!" : "Saved locally.";
  } catch {
    if (statusEl) statusEl.innerText = "Saved locally.";
  } finally {
    btn.disabled = false;
  }
});

// Incidents with Resolve / Remove
let mapPickTarget = null;
let incidentMode = false;

window.trurangeResolveIncident = function (lat, lon) {
  try {
    const cached = JSON.parse(localStorage.getItem(INCIDENTS_CACHE_KEY) || "[]");
    const next = cached.filter(
      (x) => !(Math.abs(Number(x.lat) - Number(lat)) < 0.0002 && Math.abs(Number(x.lon) - Number(lon)) < 0.0002)
    );
    localStorage.setItem(INCIDENTS_CACHE_KEY, JSON.stringify(next));
  } catch {}
  syncRouteIncidents(latestTripData);
};

function renderIncidentPin(inc) {
  const meta = INCIDENT_META[inc.type] || INCIDENT_META.hazard;
  const icon = L.divIcon({
    className: "trurange-incident-pin",
    html: `<div style="width:24px;height:24px;border-radius:9999px;background:${meta.color};color:#0b1120;font-size:12px;display:flex;align-items:center;justify-content:center;border:2px solid #fff;">${meta.emoji}</div>`,
    iconSize: [24, 24],
    iconAnchor: [12, 12],
  });

  const popupHtml =
    `<b>${escapeHtml(inc.title || meta.label)}</b>` +
    (inc.note ? `<br>${escapeHtml(inc.note)}` : "") +
    (inc.timestamp ? `<br><span style="font-size:10px;opacity:.65">${escapeHtml(inc.timestamp)}</span>` : "") +
    `<br><button type="button" onclick="window.trurangeResolveIncident(${Number(inc.lat)}, ${Number(inc.lon)})" ` +
    `style="margin-top:6px;padding:4px 10px;border-radius:8px;border:1px solid #cfd6e0;background:#fff;color:#0b1220;font-size:11px;font-weight:700;cursor:pointer;">Resolve / Remove</button>`;

  L.marker([inc.lat, inc.lon], { icon, zIndexOffset: 950 }).bindPopup(popupHtml).addTo(routeIncidentsLayer);
}

async function syncRouteIncidents(tripData) {
  routeIncidentsLayer.clearLayers();
  let saved = [];
  try {
    saved = JSON.parse(localStorage.getItem(INCIDENTS_CACHE_KEY) || "[]");
  } catch {}
  saved.forEach(renderIncidentPin);
}

document.getElementById("pickStartMapBtn")?.addEventListener("click", () => { mapPickTarget = "sourceCity"; map.getContainer().style.cursor = "crosshair"; });
document.getElementById("pickDestMapBtn")?.addEventListener("click", () => { mapPickTarget = "destCity"; map.getContainer().style.cursor = "crosshair"; });
document.getElementById("reportIncidentBtn")?.addEventListener("click", () => {
  incidentMode = !incidentMode;
  map.getContainer().style.cursor = incidentMode ? "crosshair" : "";
});

map.on("click", async (e) => {
  if (mapPickTarget) {
    const lat = Number(e.latlng.lat.toFixed(5));
    const lon = Number(e.latlng.lng.toFixed(5));
    const input = document.getElementById(mapPickTarget);
    if (input) input.value = `${lat}, ${lon}`;
    selectedLocationCoords[mapPickTarget] = [lat, lon];
    mapPickTarget = null;
    map.getContainer().style.cursor = "";
    return;
  }
  if (!incidentMode) return;
  incidentMode = false;
  map.getContainer().style.cursor = "";

  const entry = {
    type: "hazard",
    lat: Number(e.latlng.lat.toFixed(5)),
    lon: Number(e.latlng.lng.toFixed(5)),
    note: "Reported on route",
    timestamp: new Date().toISOString().slice(0, 19),
  };
  try {
    const cached = JSON.parse(localStorage.getItem(INCIDENTS_CACHE_KEY) || "[]");
    cached.push(entry);
    localStorage.setItem(INCIDENTS_CACHE_KEY, JSON.stringify(cached));
  } catch {}
  renderIncidentPin(entry);
});

function computeRemainingDistanceKm(userLat, userLon) {
  const coords = currentRouteOptions[activeRouteIndex]?.path_coordinates || latestTripData?.route?.path_coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return null;
  let nearestIdx = 0;
  let nearestDistM = Infinity;
  for (let i = 0; i < coords.length; i++) {
    const d = distanceMeters(userLat, userLon, coords[i][0], coords[i][1]);
    if (d < nearestDistM) { nearestDistM = d; nearestIdx = i; }
  }
  let remM = 0;
  for (let i = nearestIdx; i < coords.length - 1; i++) {
    remM += distanceMeters(coords[i][0], coords[i][1], coords[i + 1][0], coords[i + 1][1]);
  }
  return remM / 1000;
}

function updateLiveTripProgress(userLat, userLon, liveSpeedKmh) {
  if (!latestTripData) return;
  const remKm = computeRemainingDistanceKm(userLat, userLon);
  if (remKm === null) return;
  const roundedKm = Math.max(0, remKm).toFixed(1);
  const speed = Math.max(25, Number(liveSpeedKmh || document.getElementById("avgSpeed")?.value || 60));
  const remMin = Math.round((remKm / speed) * 60);
  const resDistEl = document.getElementById("resDist");
  const resTimeEl = document.getElementById("resTime");
  if (resDistEl) resDistEl.innerText = `${roundedKm} km left`;
  if (resTimeEl) resTimeEl.innerText = `${remMin} min left`;
}

document.getElementById("recenterGpsBtn")?.addEventListener("click", () => {
  if (lastGpsPoint && map) map.setView([lastGpsPoint.lat, lastGpsPoint.lon], 15, { animate: true });
  else startLiveLocation();
});

// Global delegated clicks for Web & Mobile
document.addEventListener("click", (e) => {
  const vtypeBtn = e.target.closest("[data-vtype]");
  if (vtypeBtn) {
    setPowertrainFilter(vtypeBtn.getAttribute("data-vtype"), true);
    document.getElementById("webSidebar")?.classList.remove("hidden");
    return;
  }

  const layerBtn = e.target.closest("[data-map-layer]");
  if (layerBtn) {
    setBaseMapLayer(layerBtn.getAttribute("data-map-layer"));
    document.getElementById("gmRightLayers")?.classList.remove("open");
    return;
  }

  const filterBtn = e.target.closest("[data-poi-filter]");
  if (filterBtn) {
    applyMapOverlayFilter(filterBtn.getAttribute("data-poi-filter"));
    return;
  }

  const toggleBtn = e.target.closest("#gmLayersToggleBtn");
  if (toggleBtn) {
    document.getElementById("gmRightLayers")?.classList.toggle("open");
    return;
  }

  const wrap = document.getElementById("gmRightLayers");
  if (wrap && !wrap.contains(e.target)) {
    wrap.classList.remove("open");
  }
});
let navFollowMode = false;
let navWakeLock = null;

async function setNavWakeLock(on) {
  try {
    if (on && "wakeLock" in navigator) {
      navWakeLock = await navigator.wakeLock.request("screen");
    } else if (navWakeLock) {
      await navWakeLock.release();
      navWakeLock = null;
    }
  } catch {}
}

function enterFullscreenNav() {
  navFollowMode = true;
  applyPowertrainTheme();
  document.body.classList.add("cockpit-nav");
  document.getElementById("navHud")?.classList.remove("hidden");
  setNavWakeLock(true);

  if (lastGpsPoint && map) {
    map.setView([lastGpsPoint.lat, lastGpsPoint.lon], 16, { animate: true });
  } else if (routeLayer && map) {
    const start = routeLayer.getLatLngs()?.[0];
    if (start) map.setView(start, 15, { animate: true });
  }
  startLiveLocation();
  setTimeout(() => map?.invalidateSize(), 200);
}

(() => {
  const $ = (id) => document.getElementById(id);
  const origEnter = window.enterFullscreenNav;

  window.enterFullscreenNav = function enterFullscreenNavClean() {
    document.body.classList.remove("cockpit");
    document.getElementById("cockpitHud")?.classList.add("hidden");
    document.getElementById("pitstopDrawer")?.classList.add("hidden");

    if (typeof origEnter === "function") {
      origEnter();
    } else {
      navFollowMode = true;
      document.body.classList.add("cockpit-nav");
      document.getElementById("navHud")?.classList.remove("hidden");
    }

    const plannedDist = Number(
      currentRouteOptions[activeRouteIndex]?.distance_km ??
      latestTripData?.route?.distance_km ??
      0
    );
    const plannedHrs = Number(
      currentRouteOptions[activeRouteIndex]?.duration_hrs ??
      latestTripData?.route?.total_duration_with_stops_hrs ??
      latestTripData?.route?.driving_duration_hrs ??
      0
    );
    const speed = lastGpsPoint && isUserDriving ? 0 : 0;
    const remKm = lastGpsPoint && typeof computeRemainingDistanceKm === "function"
      ? computeRemainingDistanceKm(lastGpsPoint.lat, lastGpsPoint.lon)
      : plannedDist;

    if (typeof syncNavHud === "function") {
      syncNavHud(speed, remKm && remKm > 0.2 ? remKm : plannedDist);
    }
    if (!plannedHrs && latestTripData?.route?.distance_km) {
      $("navDistLeft").textContent = Number(latestTripData.route.distance_km).toFixed(1);
    }
    setTimeout(() => window.map?.invalidateSize(), 180);
  };
})();

function exitFullscreenNav() {
  navFollowMode = false;
  document.body.classList.remove("cockpit-nav");
  document.getElementById("navHud")?.classList.add("hidden");
  setNavWakeLock(false);
  setTimeout(() => map?.invalidateSize(), 200);
}

function syncNavHud(speedKmh, remKm) {
  const hud = document.getElementById("navHud");
  if (!hud || hud.classList.contains("hidden")) return;

  const sp = Math.max(0, Math.round(Number(speedKmh || 0)));
  const km = remKm != null ? Math.max(0, remKm) : Number(latestTripData?.route?.distance_km || 0);
  const avgSpd = Math.max(25, sp > 10 ? sp : Number(document.getElementById("avgSpeed")?.value || 60));
  const mins = Math.round((km / avgSpd) * 60);
  const etaDate = new Date(Date.now() + mins * 60000);
  const etaStr = etaDate.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  const elSpeed = document.getElementById("navSpeedVal");
  const elDist = document.getElementById("navDistLeft");
  const elTime = document.getElementById("navTimeLeft");
  const elEta = document.getElementById("navEtaVal");
  const elNext = document.getElementById("navNextTitle");
  const elSub = document.getElementById("navNextSub");

  if (elSpeed) elSpeed.textContent = sp;
  if (elDist) elDist.textContent = km.toFixed(1);
  if (elTime) elTime.textContent = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
  if (elEta) elEta.textContent = etaStr;

  const stop = latestTripData?.pitstop_plan?.stops?.[0];
  if (stop) {
    if (elNext) elNext.textContent = stop.primary_station?.name || `Stop ${stop.stop_number}`;
    if (elSub) elSub.textContent = `At ${stop.at_km} km · ~${stop.estimated_stop_min} min stop`;
  } else {
    if (elNext) elNext.textContent = latestTripData?.route?.destination || "Continue on route";
    if (elSub) elSub.textContent = document.body.classList.contains("pt-ev") ? "Direct EV drive" : "Direct fuel drive";
  }
}

document.getElementById("toggleCockpitBtn")?.addEventListener("click", () => {
  enterFullscreenNav();
});
document.getElementById("navExitBtn")?.addEventListener("click", exitFullscreenNav);
document.getElementById("navRecenterBtn")?.addEventListener("click", () => {
  navFollowMode = true;
  if (lastGpsPoint && map) map.setView([lastGpsPoint.lat, lastGpsPoint.lon], 16, { animate: true });
});

// If user drags map manually, pause auto-follow until they tap recenter
map.on("dragstart", () => { navFollowMode = false; });

// Hook live GPS updates into camera follow + minimal HUD
const _origUpdateLive = updateLiveTripProgress;
updateLiveTripProgress = function (userLat, userLon, liveSpeedKmh) {
  _origUpdateLive(userLat, userLon, liveSpeedKmh);
  const remKm = computeRemainingDistanceKm(userLat, userLon);
  syncNavHud(liveSpeedKmh, remKm);
  if (navFollowMode && document.body.classList.contains("cockpit-nav")) {
    map.panTo([userLat, userLon], { animate: true, duration: 0.45 });
  }
};
(() => {
  const $ = (id) => document.getElementById(id);

  function formatDurationClean(hours) {
    const h = Number(hours);
    if (!Number.isFinite(h) || h <= 0) return "--";
    const totalMin = Math.round(h * 60);
    if (totalMin < 60) return `${totalMin} min`;
    const hrs = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    return mins ? `${hrs}h ${mins}m` : `${hrs}h`;
  }

  function formatRoadBadge(opt, fallbackRoute) {
    const exp = Number(opt?.expressway_pct ?? fallbackRoute?.expressway_pct ?? 0);
    if (exp >= 25) return { label: "Expressway Route", tag: `${Math.round(exp)}% Exp` };
    return { label: "National / State Highway", tag: "NH / SH" };
  }

  function cleanPlaceLabel(val, fallback = "Destination") {
    const s = String(val || "").trim();
    if (!s || /^-?\d+\.\d{3,},\s*-?\d+\.\d{3,}$/.test(s)) return fallback;
    return s;
  }

  // 1. Add Start Navigation button inside resultsPanel once
  function ensureStartNavButton() {
    const panel = $("resultsPanel");
    if (!panel || $("startNavBtn")) return;
    const btn = document.createElement("button");
    btn.id = "startNavBtn";
    btn.type = "button";
    btn.className = "btn";
    btn.textContent = "Start Navigation";
    btn.addEventListener("click", () => {
      if (typeof enterFullscreenNav === "function") enterFullscreenNav();
    });
    const openReview = $("openReviewBtn");
    if (openReview && openReview.parentElement === panel) {
      panel.insertBefore(btn, openReview);
    } else {
      panel.prepend(btn);
    }
  }

  // 2. Fix Cockpit Exit so only ONE state remains (no double Exit Cockpit + HUD inside sidebar)
  window.exitFullscreenNav = function exitFullscreenNavFixed() {
    navFollowMode = false;
    isCockpitMode = false;
    document.body.classList.remove("cockpit-nav", "cockpit");
    $("navHud")?.classList.add("hidden");
    $("cockpitHud")?.classList.add("hidden");
    const toggleBtn = $("toggleCockpitBtn");
    if (toggleBtn) toggleBtn.textContent = "Cockpit";
    if (latestTripData) {
      $("resultsPanel")?.classList.remove("hidden");
      const opts = $("route-options-panel");
      if (opts && currentRouteOptions.length > 0) opts.style.display = "block";
    }
    if (typeof setNavWakeLock === "function") setNavWakeLock(false);
    setTimeout(() => window.map?.invalidateSize(), 200);
  };

  $("navExitBtn")?.addEventListener("click", (e) => {
    e.stopImmediatePropagation();
    window.exitFullscreenNav();
  });

  // 3. Fix HUD values: planned km/time fallback when GPS has no route projection, and clean road/stop banner
  window.syncNavHud = function syncNavHudFixed(speedKmh, remKm) {
    const hud = $("navHud");
    if (!hud || hud.classList.contains("hidden")) return;

    const plannedDist = Number(
      currentRouteOptions[activeRouteIndex]?.distance_km ??
      latestTripData?.route?.distance_km ??
      0
    );
    const plannedHrs = Number(
      currentRouteOptions[activeRouteIndex]?.duration_hrs ??
      latestTripData?.route?.total_duration_with_stops_hrs ??
      latestTripData?.route?.driving_duration_hrs ??
      0
    );

    const sp = Math.max(0, Math.round(Number(speedKmh || 0)));
    const hasValidRem = typeof remKm === "number" && Number.isFinite(remKm) && remKm > 0.2;
    const kmLeft = hasValidRem ? remKm : plannedDist;

    const minsLeft = hasValidRem
      ? Math.round((kmLeft / Math.max(35, sp > 12 ? sp : Number($("avgSpeed")?.value || 65))) * 60)
      : Math.max(1, Math.round(plannedHrs * 60));

    const durationLabel = minsLeft >= 60
      ? `${Math.floor(minsLeft / 60)}h ${minsLeft % 60}m`
      : `${minsLeft} min`;

    const arrivalClock = new Date(Date.now() + minsLeft * 60000).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });

    if ($("navSpeedVal")) $("navSpeedVal").textContent = sp;
    if ($("navDistLeft")) $("navDistLeft").textContent = kmLeft > 0 ? kmLeft.toFixed(1) : "--";
    if ($("navTimeLeft")) $("navTimeLeft").textContent = durationLabel;
    if ($("navEtaVal")) $("navEtaVal").textContent = arrivalClock;

    const stop = latestTripData?.pitstop_plan?.stops?.[0];
    const destLabel = cleanPlaceLabel(
      $("destCity")?.value || latestTripData?.route?.destination,
      "Destination"
    );
    const roadInfo = formatRoadBadge(currentRouteOptions[activeRouteIndex], latestTripData?.route);

    if ($("navNextTitle")) {
      $("navNextTitle").textContent = stop
        ? `${stop.primary_station?.name || `Stop ${stop.stop_number}`} · ${stop.at_km} km`
        : `${roadInfo.label} → ${destLabel}`;
    }
    if ($("navNextSub")) {
      $("navNextSub").textContent = stop
        ? `Refill ~${stop.estimated_stop_min} min · Trip time ${durationLabel}`
        : `Trip time ${durationLabel} · ${roadInfo.tag}`;
    }
  };

  // 4. Patch renderResults for clean time, road labels, Start button, and route cards
  const origRenderResults = window.renderResults;
  if (typeof origRenderResults === "function") {
    window.renderResults = function patchedRenderResults(data) {
      origRenderResults(data);
      ensureStartNavButton();

      const route = data?.route || {};
      const timeEl = $("resTime");
      if (timeEl) timeEl.innerText = formatDurationClean(route.total_duration_with_stops_hrs ?? route.driving_duration_hrs);

      const arrowBtn = $("toggleArrowBtn");
      if (arrowBtn) arrowBtn.textContent = "Preview Route";

      const bar = $("route-options-bar");
      if (bar && Array.isArray(currentRouteOptions)) {
        bar.querySelectorAll(".route-opt-btn").forEach((btn, i) => {
          const opt = currentRouteOptions[i];
          const info = formatRoadBadge(opt, route);
          const titleSpan = btn.querySelector(".route-opt-title span:first-child");
          const badgeSpan = btn.querySelector(".route-opt-badge");
          const metaDiv = btn.querySelector(".route-opt-meta");
          if (titleSpan) titleSpan.textContent = info.label;
          if (badgeSpan) badgeSpan.textContent = info.tag;
          if (metaDiv && opt) {
            metaDiv.innerHTML = `<span>${opt.distance_km} km</span><span>•</span><span>${formatDurationClean(opt.duration_hrs)}</span>`;
          }
        });
      }
    };
  }
})();