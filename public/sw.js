/* KIE service worker: makes the app installable and lets it open with no internet.
   Your chats are not here: they live in the app's on-device database (IndexedDB). */
const CACHE = 'kie-app-v1';
const SHELL = ['/', '/manifest.webmanifest', '/logo.png', '/favicon.ico', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

// Removes the caches of the old KIE app version too.
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname.endsWith('.exe')) return;

  // The page: newest from the network, or the saved copy when offline.
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req)
      .then((r) => { const copy = r.clone(); caches.open(CACHE).then((c) => c.put('/', copy)); return r; })
      .catch(() => caches.match('/')));
    return;
  }
  // Everything else (scripts, styles, icons): saved copy first, refreshed in the background.
  e.respondWith(caches.match(req).then((hit) => {
    const net = fetch(req).then((r) => {
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return r;
    });
    return hit || net;
  }));
});
