const CACHE_NAME = "trurange-pwa-v5";
const STATIC_ASSETS = [
  "./",
  "./index.html",
  "./mobile.html",
  "./style.css",
  "./app.js",
  "./manifest.json",
  "./logo.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = req.url;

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
      /\.(html|js|css|json)$/i.test(reqUrl.pathname));

  if (isAppShell) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(async () => (await caches.match(req)) || caches.match("./index.html"))
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res && res.ok && isSameOrigin) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy));
        }
        return res;
      });
    })
  );
});