// Offline support. App files: fresh from the computer when it answers within 4 s, else the cached copy.
// Downloaded chapters ('chapters' cache, filled by app.js): served from the cache first.
const SHELL = 'shell';
const SHELL_FILES = ['/', '/app.js', '/style.css', '/manifest.webmanifest', '/icon.svg', '/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname === '/api/chapter') {
    e.respondWith(savedChapter(e));
  } else if (url.pathname === '/api/library') {
    e.respondWith(networkFirst(e.request, 'library'));
  } else if (!url.pathname.startsWith('/api/')) {
    // Every page (/?read=…, /?novel=…) is the same index.html.
    e.respondWith(networkFirst(e.request, SHELL, e.request.mode === 'navigate' ? '/' : e.request));
  }
});

const within = (promise, ms = 4000) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

// A saved chapter opens from the cache, so it works even when the computer is asleep. Only the
// latest one (saved with no Next yet) asks the computer whether a Next has appeared. If the computer is
// slow, the saved copy shows now and the fresh one replaces it for next time.
async function savedChapter(e) {
  const hit = await caches.match(e.request, { cacheName: 'chapters' });
  if (!hit) return fetch(e.request);
  if ((await hit.clone().json().catch(() => ({}))).next) return hit;
  const update = fetch(e.request).then(async (res) => {
    if (res.ok) await (await caches.open('chapters')).put(e.request, res.clone());
    return res;
  });
  e.waitUntil(update.catch(() => {}));
  try {
    const res = await within(update);
    return res.ok ? res : hit;
  } catch {
    return hit;
  }
}

async function networkFirst(request, cacheName, key = request) {
  const cache = await caches.open(cacheName);
  try {
    const res = await within(fetch(request));
    if (res.ok) await cache.put(key, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(key);
    if (hit) return hit;
    throw err;
  }
}
