const CACHE_NAME = "trurange-pwa-v3";
const STATIC_ASSETS = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./manifest.json",
  "./logo.png"
];

// Install: Cache core app files & activate immediately
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS))
  );
  self.skipWaiting();
});

// Activate: Delete all old caches and take control immediately
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

// Fetch: Bypass API/tiles; Network-first for app shell; Cache fallback offline
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = req.url;

  // Never intercept live backend API or map tile requests
  if (
    url.includes("modal.run") ||
    url.includes("127.0.0.1:8000") ||
    url.includes("tile.openstreetmap.org") ||
    url.includes("basemaps.cartocdn.com")
  ) {
    return;
  }

  const reqUrl = new URL(url);
  const isSameOrigin = reqUrl.origin === self.location.origin;

  const isAppShell =
    isSameOrigin &&
    (req.mode === "navigate" ||
      req.destination === "document" ||
      req.destination === "script" ||
      req.destination === "style" ||
      reqUrl.pathname.endsWith(".html") ||
      reqUrl.pathname.endsWith(".js") ||
      reqUrl.pathname.endsWith(".css") ||
      reqUrl.pathname.endsWith(".json"));

  if (isAppShell) {
    event.respondWith(
      fetch(req)
        .then((networkRes) => {
          if (networkRes && networkRes.ok) {
            const copy = networkRes.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return networkRes;
        })
        .catch(async () => {
          const cached = await caches.match(req);
          if (cached) return cached;
          if (req.mode === "navigate") {
            return caches.match("./index.html");
          }
          return new Response("Offline", { status: 503, statusText: "Offline" });
        })
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((networkRes) => {
        if (networkRes && networkRes.ok && isSameOrigin) {
          const copy = networkRes.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        }
        return networkRes;
      });
    })
  );
});