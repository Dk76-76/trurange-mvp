const API_BASE =
  window.TRURANGE_API ||
  "https://dk76-76--trurange-api-fastapi-app.us-east.modal.run";

let allCars = [];
let activePowertrainFilter = "Diesel";
let routeLayer = null;
let drivenRouteLayer = null;
let altRouteLayers = [];
let altHitLayers = [];
let currentRouteOptions = [];
let activeRouteIndex = 0;
let currentWeatherSegments = [];
let latestTripData = null;
let activeDrawerCoord = null;
let isCockpitMode = false;
let navFollowMode = false;
let navWakeLock = null;

const markersLayer = L.layerGroup();
const pickMarkersLayer = L.layerGroup();
const routeIncidentsLayer = L.layerGroup();
const poiMarkersLayer = L.layerGroup();
const ghatMarkersLayer = L.layerGroup();

const selectedLocationCoords = {
  sourceCity: null,
  destCity: null,
};

// Real GPS Live Tracking state
const GPS_MAX_JUMP_KM = 3.0;
const GPS_STALE_MS = 1800;
let gpsWatchId = null;
let liveUserMarker = null;
let lastGpsPoint = null;
let isUserDriving = false;
let smoothedSpeedKmh = 0;
let gpsZeroTimer = null;

// Phone auto-rotate / compass state
let autoRotateEnabled = true;
let smoothHeadingDeg = 0;
let compassBound = false;

// Ghat section tracking state
let activeGhatWindow = null; // { startKm, endKm, startCoord, endCoord, gainM, reservePct }
let lastGhatState = "outside"; // "outside" | "inside"
let ghatBannerTimer = null;

const LAST_TRIP_KEY = "trurange_last_trip";
const INCIDENTS_CACHE_KEY = "trurange_incidents_cache";
let lastTripContext = null;

const INCIDENT_META = {
  charger_down: { label: "Charger Down", emoji: "⚡", color: "#ef4444" },
  roadblock: { label: "Roadblock", emoji: "🚧", color: "#f59e0b" },
  hazard: { label: "Road Hazard", emoji: "⚠️", color: "#eab308" },
};

// Route arrow preview state
let routeAnimPlaying = false;
let routeAnimFrameId = null;
let routeAnimMarker = null;
let routeAnimProgress = 0;

// Map action state
let mapPickTarget = null;
let incidentMode = false;

const $ = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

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

// Initialize Map with high maxZoom over-zoom scaling (never goes blank)
const map = L.map("map", { minZoom: 3, maxZoom: 22, preferCanvas: true }).setView([22.5, 75.5], 5);
window.map = map;
markersLayer.addTo(map);
pickMarkersLayer.addTo(map);
routeIncidentsLayer.addTo(map);
poiMarkersLayer.addTo(map);
ghatMarkersLayer.addTo(map);

const baseLayers = {
  street: L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "&copy; OpenStreetMap contributors",
    minZoom: 3,
    maxZoom: 22,
    maxNativeZoom: 19,
    keepBuffer: 4,
    updateWhenIdle: false,
  }),
  satellite: L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    {
      attribution: "Tiles &copy; Esri",
      minZoom: 3,
      maxZoom: 22,
      maxNativeZoom: 18,
      keepBuffer: 4,
      updateWhenIdle: false,
    }
  ),
  terrain: L.tileLayer("https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", {
    attribution: "&copy; OpenTopoMap",
    minZoom: 3,
    maxZoom: 22,
    maxNativeZoom: 17,
    keepBuffer: 4,
    updateWhenIdle: false,
  }),
};

let activeBaseLayerKey = "street";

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

// ---- GPS Turn-On Prompt Banner ----
function ensureLocationPromptBanner() {
  let el = $("gpsPromptBanner");
  if (el) return el;
  el = document.createElement("div");
  el.id = "gpsPromptBanner";
  el.className = "hidden";
  el.innerHTML = `
    <span>Turn on Location for live speed &amp; route tracking</span>
    <button id="gpsEnableBtn" type="button">Enable</button>
  `;
  document.body.appendChild(el);
  el.querySelector("#gpsEnableBtn")?.addEventListener("click", () => {
    el.classList.add("hidden");
    startLiveLocation();
  });
  return el;
}

function showLocationPrompt(show = true) {
  ensureLocationPromptBanner().classList.toggle("hidden", !show);
}

// ---- Phone Auto-Rotate / Compass Heading (iOS + Android) ----
function normalizeAngle(deg) {
  return ((deg % 360) + 360) % 360;
}

function applyMapRotation(headingDeg) {
  const pane = map?.getPane?.("mapPane") || map?.getContainer?.();
  if (!pane) return;
  if (!autoRotateEnabled) {
    pane.style.transformOrigin = "";
    return;
  }
  if (liveUserMarker) {
    const arrowEl = liveUserMarker.getElement()?.firstElementChild;
    if (arrowEl) {
      arrowEl.style.transform = isUserDriving
        ? `rotate(${headingDeg - 90}deg)`
        : "rotate(0deg)";
    }
  }
}

function handleDeviceOrientation(e) {
  if (!autoRotateEnabled) return;
  let heading = null;
  if (typeof e.webkitCompassHeading === "number" && !Number.isNaN(e.webkitCompassHeading)) {
    heading = e.webkitCompassHeading;
  } else if (e.absolute && typeof e.alpha === "number") {
    heading = (360 - e.alpha) % 360;
  } else if (typeof e.alpha === "number") {
    heading = (360 - e.alpha) % 360;
  }
  if (heading === null) return;

  const diff = ((heading - smoothHeadingDeg + 540) % 360) - 180;
  smoothHeadingDeg = normalizeAngle(smoothHeadingDeg + diff * 0.25);
  applyMapRotation(smoothHeadingDeg);
}

async function enableAutoRotateFromGesture() {
  autoRotateEnabled = true;
  if (
    typeof DeviceOrientationEvent !== "undefined" &&
    typeof DeviceOrientationEvent.requestPermission === "function"
  ) {
    try {
      const res = await DeviceOrientationEvent.requestPermission();
      if (res !== "granted") return;
    } catch {
      return;
    }
  }
  if (compassBound) return;
  compassBound = true;
  if ("ondeviceorientationabsolute" in window) {
    window.addEventListener("deviceorientationabsolute", handleDeviceOrientation, true);
  } else if ("ondeviceorientation" in window) {
    window.addEventListener("deviceorientation", handleDeviceOrientation, true);
  }
}

window.addEventListener("orientationchange", () => {
  setTimeout(() => map?.invalidateSize(), 250);
});
if (screen?.orientation?.addEventListener) {
  screen.orientation.addEventListener("change", () => {
    setTimeout(() => map?.invalidateSize(), 250);
  });
}

// ---- Ghat Section Start / End Detection & Banners ----
function ensureGhatAlertBanner() {
  let el = $("ghatAlertBanner");
  if (el) return el;
  el = document.createElement("div");
  el.id = "ghatAlertBanner";
  el.className = "hidden";
  el.style.cssText = [
    "position:fixed",
    "top:calc(62px + env(safe-area-inset-top, 0px))",
    "left:50%",
    "transform:translateX(-50%)",
    "z-index:1150",
    "padding:9px 16px",
    "border-radius:999px",
    "background:#2c1a05",
    "color:#fef3c7",
    "border:1px solid #f59e0b",
    "font-size:12px",
    "font-weight:700",
    "box-shadow:0 8px 24px rgba(0,0,0,0.28)",
    "white-space:nowrap",
  ].join(";");
  document.body.appendChild(el);
  return el;
}

function showGhatBanner(message, tone = "start") {
  const el = ensureGhatAlertBanner();
  el.textContent = message;
  if (tone === "end") {
    el.style.background = "#062c20";
    el.style.color = "#d1fae5";
    el.style.borderColor = "#10b981";
  } else {
    el.style.background = "#2c1a05";
    el.style.color = "#fef3c7";
    el.style.borderColor = "#f59e0b";
  }
  el.classList.remove("hidden");
  clearTimeout(ghatBannerTimer);
  ghatBannerTimer = setTimeout(() => el.classList.add("hidden"), 6500);
}

function findCoordAtDistanceKm(coords, targetKm) {
  if (!Array.isArray(coords) || coords.length < 2) return null;
  let accKm = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i];
    const b = coords[i + 1];
    const segKm = distanceMeters(a[0], a[1], b[0], b[1]) / 1000;
    if (accKm + segKm >= targetKm) {
      const ratio = segKm > 0 ? (targetKm - accKm) / segKm : 0;
      return [a[0] + (b[0] - a[0]) * ratio, a[1] + (b[1] - a[1]) * ratio];
    }
    accKm += segKm;
  }
  return coords[coords.length - 1];
}

function computePolylineDistanceKm(coords) {
  if (!Array.isArray(coords) || coords.length < 2) return 0;
  let totalM = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    totalM += distanceMeters(coords[i][0], coords[i][1], coords[i + 1][0], coords[i + 1][1]);
  }
  return totalM / 1000;
}

function syncGhatSection(tripData, selectedOpt) {
  ghatMarkersLayer.clearLayers();
  activeGhatWindow = null;
  lastGhatState = "outside";

  const elev = tripData?.elevation_analysis;
  const coords = selectedOpt?.path_coordinates || tripData?.route?.path_coordinates;
  if (!elev || !elev.available || !Array.isArray(coords) || coords.length < 2) return;

  const gainM = Number(elev.ghat_gain_m ?? elev.elevation_gain_m ?? 0);
  const hasExplicitWindow =
    typeof elev.climb_start_km === "number" && typeof elev.climb_end_km === "number";
  const isGhat = Boolean(elev.steep_climb_warning) && (hasExplicitWindow || gainM >= 180);
  if (!isGhat) return;

  const totalKm = Number(
    selectedOpt?.distance_km ?? tripData?.route?.distance_km ?? computePolylineDistanceKm(coords)
  );
  const startKm = hasExplicitWindow
    ? Math.max(0, Math.min(totalKm, Number(elev.climb_start_km)))
    : Math.max(0, totalKm * 0.65);
  const endKm = hasExplicitWindow
    ? Math.max(startKm, Math.min(totalKm, Number(elev.climb_end_km)))
    : totalKm;

  if (endKm - startKm < 2.0) return;

  const startCoord = elev.climb_start_coord || findCoordAtDistanceKm(coords, startKm);
  const endCoord = elev.climb_end_coord || findCoordAtDistanceKm(coords, endKm);

  activeGhatWindow = {
    startKm: Number(startKm.toFixed(1)),
    endKm: Number(endKm.toFixed(1)),
    startCoord,
    endCoord,
    gainM: Math.round(gainM),
    reservePct: Number(elev.recommended_extra_reserve_pct || 7),
    isSummitFinish: Boolean(elev.is_summit_finish),
  };

  if (startCoord) {
    L.circleMarker(startCoord, {
      radius: 8,
      fillColor: "#f59e0b",
      color: "#111827",
      weight: 2,
      fillOpacity: 1,
    })
      .bindPopup(`<b>Ghat Start</b> · ${activeGhatWindow.startKm} km (+${activeGhatWindow.gainM}m)`)
      .addTo(ghatMarkersLayer);
  }

  if (endCoord && !activeGhatWindow.isSummitFinish) {
    L.circleMarker(endCoord, {
      radius: 8,
      fillColor: "#10b981",
      color: "#111827",
      weight: 2,
      fillOpacity: 1,
    })
      .bindPopup(`<b>Ghat Summit / Exit</b> · ${activeGhatWindow.endKm} km`)
      .addTo(ghatMarkersLayer);
  }
}

function formatElevationBadge(tripData) {
  const elev = tripData?.elevation_analysis;
  if (!elev || !elev.available) return "";
  const gainM = Number(elev.elevation_gain_m || 0);
  if (!elev.steep_climb_warning && gainM < 120) return "";

  const reservePct = Number(elev.recommended_extra_reserve_pct || 7);
  const windowText = activeGhatWindow
    ? ` · Zone: <b>${activeGhatWindow.startKm}–${activeGhatWindow.endKm} km</b>`
    : "";
  const warn = elev.steep_climb_warning
    ? ` <span style="color:#b45309;font-weight:700;">⚠ Steep Ghat (+${escapeHtml(reservePct)}% reserve)</span>`
    : "";

  return `<span>Ghat/Elev: <b>${escapeHtml(elev.impact_km ?? "--")} km</b> (+${escapeHtml(gainM)}m)</span>${windowText}${warn}`;
}

function checkLiveGhatTransition(userLat, userLon) {
  if (!activeGhatWindow) return;
  const { startCoord, endCoord, startKm, endKm, reservePct } = activeGhatWindow;
  if (!startCoord || !endCoord) return;

  const dStartM = distanceMeters(userLat, userLon, startCoord[0], startCoord[1]);
  const dEndM = distanceMeters(userLat, userLon, endCoord[0], endCoord[1]);

  if (lastGhatState === "outside" && dStartM <= 650) {
    lastGhatState = "inside";
    showGhatBanner(`⚠ Ghat Section Started (${startKm} km) · +${reservePct}% reserve advised`, "start");
    if ($("navNextTitle") && document.body.classList.contains("cockpit-nav")) {
      $("navNextTitle").textContent = `⚠ Ghat Climb Started → Exit at ${endKm} km`;
    }
  } else if (lastGhatState === "inside" && dEndM <= 650) {
    lastGhatState = "outside";
    showGhatBanner(`✓ Ghat Section Cleared (${endKm} km) · Normal highway`, "end");
  }
}

// ---- Map Pick Pin Helpers ----
function setPickedPin(targetId, lat, lon) {
  const isStart = targetId === "sourceCity";
  const icon = L.divIcon({
    className: "trurange-pick-pin",
    html: `<div style="
      width:28px;height:28px;border-radius:9999px;
      background:${isStart ? "#16a34a" : "#dc2626"};
      color:#fff;font-size:14px;font-weight:700;
      display:flex;align-items:center;justify-content:center;
      border:2.5px solid #fff;box-shadow:0 4px 12px rgba(0,0,0,0.35);
    ">📍</div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 26],
  });

  pickMarkersLayer.eachLayer((layer) => {
    if (layer.options?.pickTarget === targetId) {
      pickMarkersLayer.removeLayer(layer);
    }
  });

  L.marker([lat, lon], { icon, pickTarget: targetId, zIndexOffset: 1100 })
    .bindPopup(`<b>${isStart ? "Picked Start" : "Picked Destination"}</b><br>${lat}, ${lon}`)
    .addTo(pickMarkersLayer);
}

// ---- Map Overlay Filters ----
function applyMapOverlayFilter(filter = "all") {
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

// Route arrow preview (non-cockpit)
function stopRouteArrowAnimation() {
  routeAnimPlaying = false;
  if (routeAnimFrameId !== null) {
    cancelAnimationFrame(routeAnimFrameId);
    routeAnimFrameId = null;
  }
  const btn = $("toggleArrowBtn");
  if (btn) btn.innerText = "Preview Route";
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

  const tempEl = $("resTemp");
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

  const btn = $("toggleArrowBtn");
  if (btn) btn.innerText = "Stop Preview";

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
      routeAnimMarker.setLatLng([
        a.lat + (b.lat - a.lat) * frac,
        a.lng + (b.lng - a.lng) * frac,
      ]);
      syncWeatherToProgress(routeAnimProgress / maxSpan);
    }
    lastTs = ts;
    routeAnimFrameId = requestAnimationFrame(tick);
  }

  routeAnimFrameId = requestAnimationFrame(tick);
}

$("toggleArrowBtn")?.addEventListener("click", () => {
  if (routeAnimPlaying) stopRouteArrowAnimation();
  else startRouteArrowAnimation(true);
});

// Slider UI listeners
$("currentPct")?.addEventListener("input", (e) => {
  const el = $("pctVal");
  if (el) el.innerText = `${e.target.value}%`;
});
$("reservePct")?.addEventListener("input", (e) => {
  const el = $("reserveVal");
  if (el) el.textContent = `${e.target.value}%`;
});
$("avgSpeed")?.addEventListener("input", (e) => {
  const el = $("speedVal");
  if (el) el.innerText = `${e.target.value} km/h`;
});
$("planBtn")?.addEventListener("click", calculateTrip);

// Live GPS Tracking (Smooth speed + 3 km jump guard + fast 0 km/h decay)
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
    return `Approx. location (~${Math.round(accuracyMeters / 1000)} km)`;
  }
  return `±${Math.round(accuracyMeters)} m`;
}

function updateLiveStatusUI(text, driving) {
  const el = $("gpsStatus");
  if (el) {
    el.innerText = text;
    el.className = driving
      ? "text-xs font-semibold text-emerald-400"
      : "text-xs font-semibold text-sky-300";
  }
  syncCockpitOverlay();
}

function scheduleGpsZeroSnap() {
  clearTimeout(gpsZeroTimer);
  gpsZeroTimer = setTimeout(() => {
    smoothedSpeedKmh = 0;
    isUserDriving = false;
    updateLiveStatusUI("Stopped / Parked · 0.0 km/h", false);
    if (lastGpsPoint) {
      updateLiveTripProgress(lastGpsPoint.lat, lastGpsPoint.lon, 0);
    }
  }, GPS_STALE_MS);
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
      showLocationPrompt(false);
      const { latitude: lat, longitude: lon, speed, heading, accuracy } = pos.coords;
      const now = pos.timestamp || Date.now();
      const acc = typeof accuracy === "number" && accuracy > 0 ? accuracy : 999;

      if (acc > 60 && lastGpsPoint) return;

      let rawSpeedKmh = 0;
      let calculatedHeading = null;

      if (lastGpsPoint) {
        const distM = distanceMeters(lastGpsPoint.lat, lastGpsPoint.lon, lat, lon);
        const jumpKm = distM / 1000;
        const dtSec = Math.max(0.25, (now - lastGpsPoint.time) / 1000);

        if (jumpKm > GPS_MAX_JUMP_KM) {
          updateLiveStatusUI(`GPS jump ignored (${jumpKm.toFixed(1)} km)`, false);
          return;
        }

        if (typeof speed === "number" && !Number.isNaN(speed) && speed >= 0) {
          rawSpeedKmh = speed * 3.6;
        } else if (dtSec <= 5 && distM >= 3) {
          const calcKmh = (distM / dtSec) * 3.6;
          if (calcKmh <= 220) {
            rawSpeedKmh = calcKmh;
            calculatedHeading = bearingDeg(lastGpsPoint.lat, lastGpsPoint.lon, lat, lon);
          }
        }
      } else if (typeof speed === "number" && !Number.isNaN(speed) && speed >= 0) {
        rawSpeedKmh = speed * 3.6;
      }

      if (rawSpeedKmh < 1.5 || (acc > 25 && rawSpeedKmh < 5)) {
        rawSpeedKmh = 0;
      }

      smoothedSpeedKmh =
        rawSpeedKmh === 0
          ? 0
          : Number((smoothedSpeedKmh * 0.65 + rawSpeedKmh * 0.35).toFixed(1));

      const speedKmh = smoothedSpeedKmh;
      isUserDriving = speedKmh > 3;

      const angle =
        typeof heading === "number" && !Number.isNaN(heading)
          ? heading
          : calculatedHeading ?? smoothHeadingDeg ?? 0;

      const icon = getLiveArrowIcon(isUserDriving);
      if (!liveUserMarker) {
        liveUserMarker = L.marker([lat, lon], { icon, zIndexOffset: 1200 }).addTo(map);
      } else {
        liveUserMarker.setLatLng([lat, lon]);
        liveUserMarker.setIcon(icon);
      }

      const arrowEl = liveUserMarker.getElement()?.firstElementChild;
      if (arrowEl) {
        arrowEl.style.transform = isUserDriving
          ? `rotate(${angle - 90}deg)`
          : "rotate(0deg)";
      }

      const accHint = formatAccuracyHint(accuracy);
      const stateLabel = isUserDriving ? "Driving" : "Stopped / Parked";
      liveUserMarker.bindPopup(
        `<b>${escapeHtml(stateLabel)}</b><br>Speed: ${speedKmh.toFixed(1)} km/h`
      );

      updateLiveStatusUI(
        accHint
          ? `${stateLabel} · ${speedKmh.toFixed(1)} km/h · ${accHint}`
          : `${stateLabel} · ${speedKmh.toFixed(1)} km/h`,
        isUserDriving
      );

      updateLiveTripProgress(lat, lon, speedKmh);
      if (acc <= 500) lastGpsPoint = { lat, lon, time: now };
      scheduleGpsZeroSnap();
    },
    (err) => {
      const msg =
        err.code === 1
          ? "Location permission denied"
          : err.code === 2
          ? "GPS signal unavailable"
          : "GPS timeout";
      updateLiveStatusUI(msg, false);
      if (err.code === 1 || err.code === 2) {
        showLocationPrompt(true);
      }
    },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 5000 }
  );
}

function stopLiveLocation() {
  clearTimeout(gpsZeroTimer);
  if (gpsWatchId !== null) {
    navigator.geolocation.clearWatch(gpsWatchId);
    gpsWatchId = null;
  }
  updateLiveStatusUI("GPS Off", false);
}

// Vehicle selector & powertrain filter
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
  const menu = $("carDropdownMenu");
  const searchInput = $("carSearchInput");
  if (!menu) return;
  menu.classList.toggle("hidden", !open);
  if (open && searchInput) setTimeout(() => searchInput.focus(), 40);
}

function applyPowertrainTheme() {
  const activeCar = allCars.find((c) => c.car_id === $("carSelect")?.value);
  const pt = String(
    activeCar?.powertrain_type ||
      lastTripContext?.powertrain_type ||
      activePowertrainFilter ||
      "Diesel"
  ).toUpperCase();
  const isEv = pt === "EV";
  document.body.classList.toggle("pt-ev", isEv);
  document.body.classList.toggle("pt-fuel", !isEv);
}

function updateCarBadge() {
  const selectedId = $("carSelect")?.value;
  const car = allCars.find((c) => c.car_id === selectedId);
  const badge = $("carSpecsBadge");
  if (car && badge) {
    const cap =
      car.powertrain_type === "EV"
        ? `${car.battery_kwh} kWh`
        : `${car.fuel_tank_litres}L`;
    badge.innerText = `${car.powertrain_type} | ${cap} | Claimed: ${car.total_claimed_range_km} km`;
  }
}

function selectCarById(carId, closeMenu = true) {
  const hiddenInput = $("carSelect");
  const labelEl = $("carDropdownLabel");
  const car = allCars.find((c) => c.car_id === carId) || allCars[0];
  if (!car) return;

  const resolvedId = car.car_id || "DSL01";
  if (hiddenInput) {
    hiddenInput.value = resolvedId;
    hiddenInput.setAttribute("value", resolvedId);
  }
  if (labelEl) labelEl.textContent = `${car.brand} ${car.model} — ${car.variant}`;

  const fbEndLabel = $("fbEndLabel");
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
      String(btn.getAttribute("data-vtype") || "").toLowerCase() ===
        activePowertrainFilter.toLowerCase()
    );
  });

  renderCarDropdownList($("carSearchInput")?.value || "");

  if (autoSelectFirst) {
    const matching = allCars
      .filter(
        (c) =>
          activePowertrainFilter === "ALL" ||
          String(c.powertrain_type || "").toLowerCase() ===
            activePowertrainFilter.toLowerCase()
      )
      .sort(compareCarsBrandSorted);

    if (matching.length > 0) {
      const venueMatch = matching.find((c) => /venue/i.test(c.model || ""));
      selectCarById((venueMatch || matching[0]).car_id, false);
    }
  }
}

function renderCarDropdownList(query = "") {
  const listEl = $("carOptionsList");
  const selectedId = $("carSelect")?.value || "";
  if (!listEl) return;

  const q = String(query || "").trim().toLowerCase();
  const filtered = allCars.filter((car) => {
    if (
      activePowertrainFilter &&
      activePowertrainFilter !== "ALL" &&
      String(car.powertrain_type || "").toLowerCase() !==
        activePowertrainFilter.toLowerCase()
    ) {
      return false;
    }
    if (!q) return true;
    return `${car.brand || ""} ${car.model || ""} ${car.variant || ""} ${
      car.powertrain_type || ""
    }`
      .toLowerCase()
      .includes(q);
  });

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="px-3 py-3 text-xs text-slate-400">No ${escapeHtml(
      activePowertrainFilter
    )} vehicles found</div>`;
    return;
  }

  let html = "";
  ["EV", "Hybrid", "Petrol", "Diesel"].forEach((type) => {
    const groupCars = filtered
      .filter((c) => c.powertrain_type === type)
      .sort(compareCarsBrandSorted);
    if (groupCars.length === 0) return;

    html += `<div class="px-3 py-1.5 text-[10px] font-bold uppercase tracking-wider text-cyan-400 bg-slate-900 sticky top-0">${type} (${groupCars.length})</div>`;
    groupCars.forEach((car) => {
      const isActive = car.car_id === selectedId;
      html += `
        <button type="button" data-car-id="${escapeHtml(car.car_id)}"
          class="w-full text-left px-3 py-2 text-xs flex items-center justify-between gap-2 hover:bg-slate-900 cursor-pointer ${
            isActive ? "bg-cyan-500/15 text-cyan-200 font-semibold" : "text-slate-200"
          }">
          <span class="truncate">${escapeHtml(car.brand)} ${escapeHtml(car.model)} — ${escapeHtml(
        car.variant
      )}</span>
          <span class="text-[10px] text-slate-400 mono shrink-0">${escapeHtml(
            car.total_claimed_range_km
          )} km</span>
        </button>
      `;
    });
  });

  listEl.innerHTML = html;
  listEl.querySelectorAll("[data-car-id]").forEach((btn) => {
    btn.addEventListener("click", () => selectCarById(btn.getAttribute("data-car-id"), true));
  });
}

async function loadCars() {
  const labelEl = $("carDropdownLabel");
  try {
    const res = await fetch(`${API_BASE}/cars`);
    const data = await res.json();
    allCars = Array.isArray(data.cars) ? [...data.cars].sort(compareCarsBrandSorted) : [];
    setPowertrainFilter("Diesel", true);

    $("carDropdownBtn")?.addEventListener("click", () => {
      const isHidden = $("carDropdownMenu")?.classList.contains("hidden");
      setCarMenuOpen(Boolean(isHidden));
    });
    $("carSearchInput")?.addEventListener("input", (e) => renderCarDropdownList(e.target.value));
    document.addEventListener("click", (e) => {
      const wrapper = $("carDropdownWrapper");
      if (wrapper && !wrapper.contains(e.target)) setCarMenuOpen(false);
    });
  } catch {
    if (labelEl) labelEl.textContent = "Backend Offline — Check API";
  }
}

// Smart Location Autocomplete
const locationSearchTimers = new Map();

function formatLocationCandidate(item) {
  const addr = item.address || {};
  const named = item.name || (item.display_name || "").split(",")[0]?.trim() || "";
  const isPoi = ["aeroway", "amenity", "tourism", "railway"].includes(item.class);
  const primary =
    isPoi && named
      ? named
      : addr.aerodrome ||
        addr.village ||
        addr.hamlet ||
        addr.town ||
        addr.city ||
        addr.suburb ||
        named ||
        "Location";
  const city = addr.city || addr.town || addr.state_district || addr.county || "";
  const state = addr.state || "";
  const parts = [primary, city, state].filter(
    (v, idx, arr) => v && arr.findIndex((x) => x.toLowerCase() === v.toLowerCase()) === idx
  );
  return {
    lat: Number(item.lat),
    lon: Number(item.lon),
    label: parts.join(", "),
    sub: [addr.postcode ? `PIN ${addr.postcode}` : "", item.type || ""].filter(Boolean).join(" · "),
    rank: isPoi ? 2 : 0,
  };
}

function hideLocationSuggestions(boxId) {
  $(boxId)?.classList.add("hidden");
}

function renderLocationSuggestions(inputId, boxId, candidates) {
  const input = $(inputId);
  const box = $(boxId);
  if (!input || !box) return;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    hideLocationSuggestions(boxId);
    return;
  }
  box.innerHTML = candidates
    .map(
      (c, i) => `
      <button type="button" data-loc-idx="${i}"
        class="w-full text-left px-3 py-2 hover:bg-slate-900 flex flex-col gap-0.5 cursor-pointer">
        <span class="text-xs font-semibold text-white">${escapeHtml(c.label)}</span>
        <span class="text-[10px] text-slate-400 mono">${escapeHtml(
          c.sub || `${c.lat.toFixed(3)}, ${c.lon.toFixed(3)}`
        )}</span>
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
  if (raw.length < 2 || /^\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*$/.test(raw)) return [];
  const q = raw.toLowerCase().includes("india") ? raw : `${raw}, India`;
  const url =
    `https://nominatim.openstreetmap.org/search?format=json&accept-language=en&countrycodes=in&addressdetails=1&namedetails=1&limit=8&q=` +
    encodeURIComponent(q);
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    const qLower = raw.toLowerCase();
    const seen = new Set();
    return data
      .map(formatLocationCandidate)
      .filter((c) => Number.isFinite(c.lat) && Number.isFinite(c.lon))
      .sort((a, b) => {
        const aExact = a.label.toLowerCase().includes(qLower) ? 1 : 0;
        const bExact = b.label.toLowerCase().includes(qLower) ? 1 : 0;
        return b.rank + bExact - (a.rank + aExact);
      })
      .filter((c) => {
        const key = `${c.label.toLowerCase()}|${c.lat.toFixed(2)}|${c.lon.toFixed(2)}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, 6);
  } catch {
    return [];
  }
}

function attachLocationAutocomplete(inputId, boxId) {
  const input = $(inputId);
  if (!input) return;
  const triggerSearch = () => {
    clearTimeout(locationSearchTimers.get(inputId));
    const timer = setTimeout(async () => {
      renderLocationSuggestions(inputId, boxId, await fetchLocationSuggestions(input.value));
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
  input.addEventListener("blur", () => setTimeout(() => hideLocationSuggestions(boxId), 160));
}

attachLocationAutocomplete("sourceCity", "sourceSuggestions");
attachLocationAutocomplete("destCity", "destSuggestions");

// Trip planning & rendering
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
      if (kw > 0) score += Math.min(kw, 180) * 0.4;
      if (detour > 0) score -= detour * 3;
      if (status.includes("active") || status.includes("online") || status.includes("avail")) score += 25;
      if (st.is_recommended) score += 20;
      return { station: st, score };
    })
    .sort((a, b) => b.score - a.score);

  return ranked[0];
}

async function calculateTrip() {
  const btn = $("planBtn");
  const errorBox = $("errorBox");
  errorBox?.classList.add("hidden");

  const carId = $("carSelect")?.value?.trim() || allCars[0]?.car_id || "DSL01";
  const payload = {
    car_id: carId,
    source_city: $("sourceCity")?.value.trim() || "",
    destination_city: $("destCity")?.value.trim() || "",
    source_coord: selectedLocationCoords.sourceCity,
    dest_coord: selectedLocationCoords.destCity,
    current_pct: parseFloat($("currentPct")?.value || 80),
    reserve_pct: Number($("reservePct")?.value || 10),
    avg_speed_kmh: parseFloat($("avgSpeed")?.value || 90),
    ac_on:
      $("acOn")?.type === "checkbox"
        ? $("acOn").checked ? 1 : 0
        : parseInt($("acOn")?.value || 1, 10),
    payload_kg: parseFloat($("payloadKg")?.value || 150),
    include_alternatives: true,
  };

  if (!payload.source_city || !payload.destination_city) {
    if (errorBox) {
      errorBox.innerText = "Please enter both Start City and Destination City.";
      errorBox.classList.remove("hidden");
    }
    return;
  }

  if (btn) {
    btn.disabled = true;
    btn.innerText = "Calculating...";
  }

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
    if (errorBox) {
      errorBox.innerText = formatApiError(err);
      errorBox.classList.remove("hidden");
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerText = "Plan Route";
    }
  }
}

function syncRouteCostSummary(selected, tripData) {
  const baseCost = tripData?.cost_summary;
  const baseDist = Number(tripData?.route?.distance_km || 0);
  const impactBox = $("impactBox");
  if (
    !baseCost ||
    !baseDist ||
    !selected ||
    !impactBox ||
    !tripData?.range_analysis?.impact_breakdown_km
  ) {
    return;
  }

  const distRatio = Number(selected.distance_km || baseDist) / baseDist;
  const baseExp = Number(tripData?.route?.expressway_pct || 0);
  const selExp = Number(selected.expressway_pct ?? baseExp);
  const expRatio = baseExp > 0 ? selExp / baseExp : 1;

  const rawFuel =
    baseCost.energy_or_fuel_inr ??
    baseCost.fuel_cost_inr ??
    baseCost.energy_cost_inr ??
    0;
  const energyEst = Math.round(Number(rawFuel || 0) * distRatio);

  const isLocalShort = Number(selected.distance_km || 0) < 15 && selExp === 0;
  const tollEst = isLocalShort
    ? 0
    : Math.round(
        Number(baseCost.estimated_toll_inr || 0) *
          distRatio *
          Math.max(0.4, Math.min(1.6, expRatio))
      );
  const totalEst = energyEst + tollEst;

  const imp = tripData.range_analysis.impact_breakdown_km;
  const userSpeed = $("avgSpeed")?.value || 85;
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
    <span>Fuel: <b>₹${escapeHtml(energyEst)}</b></span>
    <span>Toll: <b>${isLocalShort ? "₹0 (Local)" : `₹${escapeHtml(tollEst)}`}</b></span>
    <span>Total: <b>₹${escapeHtml(totalEst)}</b></span>
  `;

  const hasGhat = Boolean(activeGhatWindow);
  impactBox.style.borderColor = hasGhat ? "#f59e0b" : "";
  impactBox.style.background = hasGhat ? "#fffbeb" : "";
}

function rebuildRouteEndpointMarkers(tripData) {
  markersLayer.clearLayers();
  pickMarkersLayer.clearLayers();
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
  const drawer = $("pitstopDrawer");
  if (!drawer) return;

  if ($("drawerStopBadge")) {
    $("drawerStopBadge").textContent = `Stop ${stop.stop_number} · ${stop.at_km} km · Reserve ${reserveApplied}%${
      isEstimated ? " · Est. Pin" : ""
    }`;
  }
  if ($("drawerStationName")) $("drawerStationName").textContent = station?.name || "Highway Pitstop";
  if ($("drawerStationMeta")) {
    $("drawerStationMeta").textContent = `Arrive: ${stop.arrival_pct}% → Refill ${stop.refill_to_pct}% (~${stop.estimated_stop_min} min)`;
  }

  const alts = Array.isArray(stop.alternatives) ? stop.alternatives : [];
  if ($("drawerAltsList")) {
    $("drawerAltsList").innerHTML = alts.length
      ? alts.map((alt) => `<div><span>${escapeHtml(alt.name)}</span></div>`).join("")
      : `<div class="sub">No backup stations listed.</div>`;
  }

  const mapsLink = $("drawerMapsLink");
  if (mapsLink) {
    mapsLink.href = station?.google_maps_url || "#";
    mapsLink.classList.toggle("pointer-events-none", !station?.google_maps_url);
  }
  activeDrawerCoord =
    station && typeof station.lat === "number" && typeof station.lon === "number"
      ? [station.lat, station.lon]
      : null;
  drawer.classList.remove("hidden");
}

function closePitstopDrawer() {
  $("pitstopDrawer")?.classList.add("hidden");
}
$("closePitstopDrawerBtn")?.addEventListener("click", closePitstopDrawer);
$("drawerFocusMapBtn")?.addEventListener("click", () => {
  if (activeDrawerCoord && map) {
    map.setView(activeDrawerCoord, Math.max(map.getZoom(), 12), { animate: true });
  }
});

function syncCockpitOverlay(tripData = latestTripData) {
  const hud = $("cockpitHud");
  if (!hud) return;
  applyPowertrainTheme();

  const route = tripData?.route;
  const ra = tripData?.range_analysis;
  const pp = tripData?.pitstop_plan;
  const selectedOpt = currentRouteOptions[activeRouteIndex];
  const isEv = document.body.classList.contains("pt-ev");

  if ($("cockpitRouteTitle")) {
    const tag = isEv ? "EV" : "FUEL";
    $("cockpitRouteTitle").textContent = route
      ? `[${tag}] ${route.source} → ${route.destination} (${selectedOpt?.distance_km ?? route.distance_km} km)`
      : `[${tag}] Ready`;
  }
  if ($("cockpitRangeBand")) {
    $("cockpitRangeBand").textContent = ra
      ? `${ra.range_band_km.conservative}–${ra.range_band_km.optimistic} km`
      : "--";
  }
  if ($("cockpitExpected")) $("cockpitExpected").textContent = ra ? `${ra.expected_km} km` : "--";

  const firstStop = pp?.stops?.[0];
  if ($("cockpitNextStop") && $("cockpitNextStopMeta")) {
    if (pp?.needs_pitstop && firstStop) {
      $("cockpitNextStop").textContent = firstStop.primary_station?.name || `Stop ${firstStop.stop_number}`;
      $("cockpitNextStopMeta").textContent = `${firstStop.at_km} km · ~${firstStop.estimated_stop_min} min`;
    } else {
      $("cockpitNextStop").textContent = "Direct";
      $("cockpitNextStopMeta").textContent = isEv ? "No charger stop needed" : "No fuel stop needed";
    }
  }

  if ($("cockpitTemp")) $("cockpitTemp").textContent = $("resTemp")?.innerText || "--";
  if ($("cockpitGps")) $("cockpitGps").textContent = $("gpsStatus")?.innerText || "GPS Off";
  if ($("cockpitCost")) {
    const totalCost = tripData?.cost_summary?.total_estimated_inr;
    $("cockpitCost").textContent = totalCost != null ? `₹${totalCost}` : "--";
  }
  if ($("cockpitReserve")) {
    $("cockpitReserve").textContent = `${pp?.reserve_pct ?? $("reservePct")?.value ?? 10}%`;
  }
}

function renderPitstopCardsAndMarkers(stops, tripData, isEstimated = false) {
  const container = $("pitstopsContainer");
  if (!container) return;
  rebuildRouteEndpointMarkers(tripData);
  container.innerHTML = "";
  const pp = tripData?.pitstop_plan || {};
  const route = tripData?.route || {};

  if (!Array.isArray(stops) || stops.length === 0) {
    container.innerHTML = `<div class="rounded-lg p-3 border text-xs">Direct trip possible to <b>${escapeHtml(
      cleanPlaceLabel(route.destination, "destination")
    )}</b>.</div>`;
    return;
  }

  stops.forEach((stop) => {
    const best = getBestStation(stop);
    const st = best ? best.station : stop.primary_station;
    const reserveApplied = pp.reserve_pct ?? Number($("reservePct")?.value || 10);
    if (st && typeof st.lat === "number" && typeof st.lon === "number") {
      L.circleMarker([st.lat, st.lon], {
        radius: 8,
        fillColor: "#FBBF24",
        color: "#111827",
        weight: 2,
        fillOpacity: 1,
      })
        .bindPopup(`<b>Stop ${escapeHtml(stop.stop_number)}</b><br>${escapeHtml(st.name)}`)
        .addTo(markersLayer);
    }
    const card = document.createElement("div");
    card.className = "rounded-lg p-3 border text-xs cursor-pointer";
    card.innerHTML = `<b>Stop ${escapeHtml(stop.stop_number)} · ${escapeHtml(
      stop.at_km
    )} km</b><div>${escapeHtml(st?.name || "Pitstop")}</div>`;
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
    renderPitstopCardsAndMarkers(
      tripData.pitstop_plan.stops,
      tripData,
      !tripData.pitstop_plan.needs_pitstop
    );
    return;
  }
  rebuildRouteEndpointMarkers(tripData);
}

function renderRouteOptions(data) {
  altRouteLayers.forEach((layer) => map?.hasLayer(layer) && map.removeLayer(layer));
  altHitLayers.forEach((layer) => map?.hasLayer(layer) && map.removeLayer(layer));
  if (drivenRouteLayer && map?.hasLayer(drivenRouteLayer)) map.removeLayer(drivenRouteLayer);
  altRouteLayers = [];
  altHitLayers = [];
  drivenRouteLayer = null;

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

    // Thick invisible touch target so mobile users can tap alternate routes easily
    const hitLayer = L.polyline(opt.path_coordinates, {
      color: "#000000",
      weight: 22,
      opacity: 0,
    }).addTo(map);

    layer.on("click", () => selectRouteOption(idx, data, false));
    hitLayer.on("click", () => selectRouteOption(idx, data, false));
    altRouteLayers.push(layer);
    altHitLayers.push(hitLayer);
  });

  selectRouteOption(0, data, false);
}

function selectRouteOption(idx, tripData, restartArrow = false) {
  activeRouteIndex = idx;
  const selected = currentRouteOptions[idx];
  if (!selected) return;

  if (drivenRouteLayer && map?.hasLayer(drivenRouteLayer)) {
    map.removeLayer(drivenRouteLayer);
    drivenRouteLayer = null;
  }

  altRouteLayers.forEach((layer, i) => {
    const isActive = i === idx;
    const optCoords = currentRouteOptions[i]?.path_coordinates;
    if (Array.isArray(optCoords) && optCoords.length >= 2) {
      layer.setLatLngs(optCoords);
    }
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
    map.fitBounds(routeLayer.getBounds(), { padding: [40, 40], maxZoom: 17 });
    if (restartArrow) startRouteArrowAnimation(true);
  }

  syncGhatSection(tripData, selected);

  if ($("resDist")) $("resDist").innerText = `${selected.distance_km} km`;
  if ($("resTime")) {
    $("resTime").innerText = formatDurationClean(
      tripData.route.total_duration_with_stops_hrs ?? tripData.route.driving_duration_hrs
    );
  }
  syncRouteCostSummary(selected, tripData);
  syncPitstopsForRoute(idx, selected, tripData);
  syncCockpitOverlay(tripData);

  const panel = $("route-options-panel");
  const countEl = $("route-options-count");
  const bar = $("route-options-bar");
  if (!bar) return;
  if (panel) panel.style.display = isCockpitMode ? "none" : "block";
  if (countEl) countEl.textContent = `${currentRouteOptions.length} options`;

  bar.innerHTML = currentRouteOptions
    .map((opt, i) => {
      const road = formatRoadBadge(opt, tripData.route);
      return `
      <button type="button" class="route-opt-btn ${i === idx ? "active" : ""}" data-route-idx="${i}">
        <div class="route-opt-title">
          <span>${escapeHtml(road.label)}</span>
          <span class="route-opt-badge">${escapeHtml(road.tag)}</span>
        </div>
        <div class="route-opt-meta">
          <span>${escapeHtml(opt.distance_km)} km</span>
          <span>•</span>
          <span>${escapeHtml(formatDurationClean(opt.duration_hrs))}</span>
        </div>
      </button>
    `;
    })
    .join("");

  bar.querySelectorAll(".route-opt-btn").forEach((btn) => {
    btn.addEventListener("click", () =>
      selectRouteOption(Number(btn.getAttribute("data-route-idx")), tripData, false)
    );
  });
}

function ensureStartNavButton() {
  const panel = $("resultsPanel");
  if (!panel || $("startNavBtn")) return;
  const btn = document.createElement("button");
  btn.id = "startNavBtn";
  btn.type = "button";
  btn.className = "btn";
  btn.textContent = "Start Navigation";
  btn.addEventListener("click", enterFullscreenNav);
  const openReview = $("openReviewBtn");
  if (openReview && openReview.parentElement === panel) panel.insertBefore(btn, openReview);
  else panel.prepend(btn);
}

function renderResults(data) {
  const { route, range_analysis: ra, pitstop_plan: pp } = data;
  latestTripData = data;
  currentWeatherSegments = Array.isArray(route.weather_segments) ? route.weather_segments : [];

  if (!isCockpitMode) {
    $("webSidebar")?.classList.remove("hidden");
    $("resultsPanel")?.classList.remove("hidden");
  }

  ensureStartNavButton();

  if ($("resDist")) $("resDist").innerText = `${route.distance_km} km`;
  if ($("resTime")) {
    $("resTime").innerText = formatDurationClean(
      route.total_duration_with_stops_hrs ?? route.driving_duration_hrs
    );
  }
  if ($("resBand")) {
    $("resBand").innerText = `${ra.range_band_km.conservative}–${ra.range_band_km.optimistic} km`;
  }
  if ($("resExpected")) $("resExpected").innerText = `${ra.expected_km} km`;
  if ($("resStops")) $("resStops").innerText = pp.needs_pitstop ? `${pp.total_stops}` : "Direct";
  if ($("resStopTime")) $("resStopTime").innerText = `${pp.total_stop_time_min} min`;
  if ($("resTemp")) $("resTemp").innerText = `${route.live_weather_temp_c} °C`;

  renderRouteOptions(data);
  syncCockpitOverlay(data);
  syncRouteIncidents(data);
}

function saveLastTrip(data, context = null) {
  try {
    localStorage.setItem(
      LAST_TRIP_KEY,
      JSON.stringify({ savedAt: new Date().toLocaleString(), trip: data, context })
    );
  } catch {}
}

// Full-screen Cockpit Navigation (Portrait + Landscape)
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

function syncNavHud(speedKmh, remKm) {
  const hud = $("navHud");
  if (!hud || hud.classList.contains("hidden")) return;

  const plannedDist = Number(
    currentRouteOptions[activeRouteIndex]?.distance_km ?? latestTripData?.route?.distance_km ?? 0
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

  const durationLabel =
    minsLeft >= 60 ? `${Math.floor(minsLeft / 60)}h ${minsLeft % 60}m` : `${minsLeft} min`;

  const arrivalClock = new Date(Date.now() + minsLeft * 60000).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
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
    $("navNextSub").textContent = activeGhatWindow
      ? `Ghat zone ${activeGhatWindow.startKm}–${activeGhatWindow.endKm} km · Trip time ${durationLabel}`
      : stop
      ? `Refill ~${stop.estimated_stop_min} min · Trip time ${durationLabel}`
      : `Trip time ${durationLabel} · ${roadInfo.tag}`;
  }
}

function enterFullscreenNav() {
  stopRouteArrowAnimation();
  navFollowMode = true;
  isCockpitMode = true;
  applyPowertrainTheme();

  document.body.classList.remove("cockpit");
  document.body.classList.add("cockpit-nav");
  $("cockpitHud")?.classList.add("hidden");
  $("pitstopDrawer")?.classList.add("hidden");

  const hud = $("navHud");
  if (hud) {
    hud.classList.remove("hidden");
    hud.style.display = "flex";
  }

  enableAutoRotateFromGesture();
  setNavWakeLock(true);
  startLiveLocation();

  const plannedDist = Number(
    currentRouteOptions[activeRouteIndex]?.distance_km ?? latestTripData?.route?.distance_km ?? 0
  );
  const remKm = lastGpsPoint
    ? computeRemainingDistanceKm(lastGpsPoint.lat, lastGpsPoint.lon)
    : plannedDist;

  syncNavHud(smoothedSpeedKmh, remKm && remKm > 0.2 ? remKm : plannedDist);

  const startCoord =
    latestTripData?.route?.start_coord ||
    (routeLayer ? [routeLayer.getLatLngs()?.[0]?.lat, routeLayer.getLatLngs()?.[0]?.lng] : null);

  if (startCoord && Number.isFinite(startCoord[0]) && Number.isFinite(startCoord[1]) && map) {
    map.setView([startCoord[0], startCoord[1]], document.body.classList.contains("mob") ? 17 : 16, {
      animate: true,
    });
  } else if (lastGpsPoint && map) {
    map.setView([lastGpsPoint.lat, lastGpsPoint.lon], 16, { animate: true });
  }
  setTimeout(() => map?.invalidateSize(), 200);
}

function exitFullscreenNav() {
  navFollowMode = false;
  isCockpitMode = false;
  document.body.classList.remove("cockpit-nav", "cockpit");
  const hud = $("navHud");
  if (hud) {
    hud.classList.add("hidden");
    hud.style.display = "";
  }
  $("cockpitHud")?.classList.add("hidden");

  const toggleBtn = $("toggleCockpitBtn");
  if (toggleBtn) toggleBtn.textContent = "Cockpit";

  if (latestTripData) {
    $("webSidebar")?.classList.remove("hidden");
    $("resultsPanel")?.classList.remove("hidden");
    const opts = $("route-options-panel");
    if (opts && currentRouteOptions.length > 0) opts.style.display = "block";
  }

  setNavWakeLock(false);
  setTimeout(() => map?.invalidateSize(), 200);
}

$("toggleCockpitBtn")?.addEventListener("click", enterFullscreenNav);
$("navExitBtn")?.addEventListener("click", exitFullscreenNav);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && document.body.classList.contains("cockpit-nav")) exitFullscreenNav();
});

map.on("dragstart", () => {
  navFollowMode = false;
});

function computeRemainingDistanceKm(userLat, userLon) {
  const coords =
    currentRouteOptions[activeRouteIndex]?.path_coordinates ||
    latestTripData?.route?.path_coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return null;
  let nearestIdx = 0;
  let nearestDistM = Infinity;
  for (let i = 0; i < coords.length; i++) {
    const d = distanceMeters(userLat, userLon, coords[i][0], coords[i][1]);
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

// Live blue route line trim (driven part turns grey, reverse restores cyan)
function trimActiveRouteLine(userLat, userLon) {
  const opt = currentRouteOptions[activeRouteIndex];
  const coords = opt?.path_coordinates || latestTripData?.route?.path_coordinates;
  if (!routeLayer || !Array.isArray(coords) || coords.length < 2) return;

  let nearestIdx = 0;
  let nearestDistM = Infinity;
  for (let i = 0; i < coords.length; i++) {
    const d = distanceMeters(userLat, userLon, coords[i][0], coords[i][1]);
    if (d < nearestDistM) {
      nearestDistM = d;
      nearestIdx = i;
    }
  }

  const drivenCoords = coords.slice(0, nearestIdx + 1);
  const remainingCoords = coords.slice(nearestIdx);

  if (remainingCoords.length >= 2) {
    routeLayer.setLatLngs(remainingCoords);
  }
  if (!drivenRouteLayer) {
    drivenRouteLayer = L.polyline(drivenCoords, {
      color: "#94a3b8",
      weight: 4,
      opacity: 0.45,
    }).addTo(map);
  } else {
    drivenRouteLayer.setLatLngs(drivenCoords);
  }
}

function updateLiveTripProgress(userLat, userLon, liveSpeedKmh) {
  const remKm = computeRemainingDistanceKm(userLat, userLon);

  if (latestTripData && typeof remKm === "number" && Number.isFinite(remKm) && remKm > 0.05) {
    const roundedKm = remKm.toFixed(1);
    if ($("resDist")) $("resDist").innerText = `${roundedKm} km`;

    if ($("resTime")) {
      const selectedOpt = currentRouteOptions[activeRouteIndex];
      const baseDist = Number(selectedOpt?.distance_km ?? latestTripData?.route?.distance_km ?? 0);
      const baseHrs = Number(
        selectedOpt?.duration_hrs ??
          latestTripData?.route?.total_duration_with_stops_hrs ??
          latestTripData?.route?.driving_duration_hrs ??
          0
      );

      if (baseDist > 0 && baseHrs > 0) {
        const scaledHrs = (remKm / baseDist) * baseHrs;
        $("resTime").innerText = formatDurationClean(scaledHrs);
      } else {
        const speedForEta =
          Number.isFinite(liveSpeedKmh) && liveSpeedKmh >= 15
            ? liveSpeedKmh
            : Math.max(35, Number($("avgSpeed")?.value || 65));
        $("resTime").innerText = formatDurationClean(remKm / speedForEta);
      }
    }
  }

  trimActiveRouteLine(userLat, userLon);
  checkLiveGhatTransition(userLat, userLon);
  syncNavHud(liveSpeedKmh, remKm);

  if (navFollowMode && document.body.classList.contains("cockpit-nav")) {
    map.panTo([userLat, userLon], { animate: true, duration: 0.45 });
  }
}

window.trurangeResolveIncident = function (lat, lon) {
  try {
    const cached = JSON.parse(localStorage.getItem(INCIDENTS_CACHE_KEY) || "[]");
    const next = cached.filter(
      (inc) => !(Math.abs(Number(inc.lat) - Number(lat)) < 1e-4 && Math.abs(Number(inc.lon) - Number(lon)) < 1e-4)
    );
    localStorage.setItem(INCIDENTS_CACHE_KEY, JSON.stringify(next));
  } catch {}
  syncRouteIncidents();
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
    `<br><button type="button" onclick="window.trurangeResolveIncident(${Number(inc.lat)}, ${Number(
      inc.lon
    )})" ` +
    `style="margin-top:6px;padding:4px 10px;border-radius:8px;border:1px solid #cfd6e0;background:#fff;color:#0b1220;font-size:11px;font-weight:700;cursor:pointer;">Resolve / Remove</button>`;

  L.marker([inc.lat, inc.lon], { icon, zIndexOffset: 950 })
    .bindPopup(popupHtml)
    .addTo(routeIncidentsLayer);
}

async function syncRouteIncidents() {
  routeIncidentsLayer.clearLayers();
  let saved = [];
  try {
    saved = JSON.parse(localStorage.getItem(INCIDENTS_CACHE_KEY) || "[]");
  } catch {}
  saved.forEach(renderIncidentPin);
}

// Floating Cancel Banner for Map Pick & Report Incident
function ensureActionBanner() {
  let banner = $("mapActionBanner");
  if (banner) return banner;
  banner = document.createElement("div");
  banner.id = "mapActionBanner";
  banner.className = "hidden";
  banner.innerHTML = `<span id="mapActionText">Tap on map</span><button id="mapActionCancelBtn" type="button">Cancel</button>`;
  document.body.appendChild(banner);
  banner.querySelector("#mapActionCancelBtn")?.addEventListener("click", () => {
    mapPickTarget = null;
    incidentMode = false;
    map.getContainer().style.cursor = "";
    banner.classList.add("hidden");
  });
  return banner;
}

function showActionBanner(msg) {
  const banner = ensureActionBanner();
  const txt = banner.querySelector("#mapActionText");
  if (txt) txt.textContent = msg;
  banner.classList.remove("hidden");
}

function hideActionBanner() {
  $("mapActionBanner")?.classList.add("hidden");
}

$("pickStartMapBtn")?.addEventListener("click", () => {
  mapPickTarget = "sourceCity";
  map.getContainer().style.cursor = "crosshair";
  showActionBanner("Tap map to set Start location");
});
$("pickDestMapBtn")?.addEventListener("click", () => {
  mapPickTarget = "destCity";
  map.getContainer().style.cursor = "crosshair";
  showActionBanner("Tap map to set Destination");
});
$("reportIncidentBtn")?.addEventListener("click", () => {
  incidentMode = !incidentMode;
  map.getContainer().style.cursor = incidentMode ? "crosshair" : "";
  if (incidentMode) showActionBanner("Tap map to report hazard / roadblock");
  else hideActionBanner();
});

map.on("click", (e) => {
  hideActionBanner();
  if (mapPickTarget) {
    const lat = Number(e.latlng.lat.toFixed(5));
    const lon = Number(e.latlng.lng.toFixed(5));
    const input = $(mapPickTarget);
    if (input) input.value = `${lat}, ${lon}`;
    selectedLocationCoords[mapPickTarget] = [lat, lon];
    setPickedPin(mapPickTarget, lat, lon);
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

$("recenterGpsBtn")?.addEventListener("click", () => {
  if (lastGpsPoint && map) map.setView([lastGpsPoint.lat, lastGpsPoint.lon], 15, { animate: true });
  else startLiveLocation();
});

// Screen Wake Lock auto-reacquire on tab return while in Cockpit mode
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && document.body.classList.contains("cockpit-nav")) {
    setNavWakeLock(true);
  }
});

// Global delegated clicks for Web & Mobile
document.addEventListener("click", (e) => {
  const vtypeBtn = e.target.closest("[data-vtype]");
  if (vtypeBtn) {
    setPowertrainFilter(vtypeBtn.getAttribute("data-vtype"), true);
    $("webSidebar")?.classList.remove("hidden");
    return;
  }
  const layerBtn = e.target.closest("[data-map-layer]");
  if (layerBtn) {
    setBaseMapLayer(layerBtn.getAttribute("data-map-layer"));
    $("gmRightLayers")?.classList.remove("open");
    return;
  }
  const filterBtn = e.target.closest("[data-poi-filter]");
  if (filterBtn) {
    applyMapOverlayFilter(filterBtn.getAttribute("data-poi-filter"));
    return;
  }
  const toggleBtn = e.target.closest("#gmLayersToggleBtn");
  if (toggleBtn) {
    $("gmRightLayers")?.classList.toggle("open");
    return;
  }
  const wrap = $("gmRightLayers");
  if (wrap && !wrap.contains(e.target)) wrap.classList.remove("open");
});

// Startup
loadCars();
syncRouteIncidents();
window.addEventListener("load", startLiveLocation);
window.addEventListener("beforeunload", stopLiveLocation);