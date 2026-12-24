const CACHE_NAME = 'trurange-shell-v5';
const SHELL = ['/', '/index.html', '/mobile.html', '/style.css', '/app.js', '/manifest.json'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE_NAME).then(c => Promise.allSettled(SHELL.map(u => c.add(u)))));
  self.skipWaiting();
});

// Purge every older cache version on activate
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Manual purge: navigator.serviceWorker.controller.postMessage('purge')
self.addEventListener('message', e => {
  if (e.data === 'purge') caches.keys().then(keys => keys.forEach(k => caches.delete(k)));
});

self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  // Bypass the Modal API, map tiles, weather, geocoding and any other cross-origin request; never touch non-GET
  if (r.method !== 'GET' || u.origin !== self.location.origin) return;
  // Network-first for same-origin shell files, cache only as offline fallback
  e.respondWith(
    fetch(r)
      .then(res => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE_NAME).then(c => c.put(r, copy)); }
        return res;
      })
      .catch(() => caches.match(r).then(m => m || (r.mode === 'navigate' ? caches.match('/index.html') : Response.error())))
  );
});