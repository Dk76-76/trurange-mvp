const V = 'trurange-shell-v2';
const SHELL = ['/', '/index.html', '/mobile.html', '/style.css', '/app.js', '/manifest.json'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(V).then(c => Promise.allSettled(SHELL.map(u => c.add(u)))));
  self.skipWaiting();
});

// Purge every older cache on activate
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== V).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Manual purge: navigator.serviceWorker.controller.postMessage('purge')
self.addEventListener('message', e => {
  if (e.data === 'purge') caches.keys().then(keys => keys.forEach(k => caches.delete(k)));
});

self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  // Bypass API (Modal), map tiles, weather, geocoding and anything cross-origin; never cache non-GET
  if (r.method !== 'GET' || u.origin !== self.location.origin) return;
  // Network-first for the app shell, cache as offline fallback
  e.respondWith(
    fetch(r)
      .then(res => {
        if (res.ok) { const copy = res.clone(); caches.open(V).then(c => c.put(r, copy)); }
        return res;
      })
      .catch(() => caches.match(r).then(m => m || caches.match(r.mode === 'navigate' ? '/index.html' : r)))
  );
});
