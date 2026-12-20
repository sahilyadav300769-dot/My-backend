/* NEXORA AI service worker - offline app shell only.
 * - Caches ONLY the app shell (page, manifest, icons). Never /api/* , never chat text, never keys.
 * - Page loads: network first (so a new version shows up right away); if the network is slow (3s) or offline, the saved copy opens.
 * - Bump VERSION to force-refresh the saved shell. */
const VERSION = 'nexora-shell-v10-2';
const PAGE = '/index.html';
const CODE = ['/app.js', '/style.css'];                      // the app's own code: network first like the page, saved copy when offline
const ASSETS = ['/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png', '/apple-touch-icon.png'];
const SLOW_MS = 3000;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    const r = await fetch(PAGE, { cache: 'reload' });          // the page is required: if it fails, install fails and is retried later
    if (!r.ok) throw new Error('page ' + r.status);
    await cache.put(PAGE, r);
    await Promise.all(CODE.map(async (u) => { const x = await fetch(u, { cache: 'reload' }); if (!x.ok) throw new Error(u + ' ' + x.status); await cache.put(u, x); }));   // required too: without them the saved page cannot run
    await Promise.all(ASSETS.map((u) => fetch(u, { cache: 'reload' }).then((x) => { if (x.ok) return cache.put(u, x); }).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('nexora-shell-') && k !== VERSION) await caches.delete(k);
    await self.clients.claim();
  })());
});

async function netFirst(event, key) {
  const cache = await caches.open(VERSION);
  const cached = await cache.match(key);
  const fresh = fetch(event.request).then(async (r) => {
    if (r.ok && r.type === 'basic') await cache.put(key, r.clone());
    return r;
  });
  event.waitUntil(fresh.catch(() => {}));                       // keep updating the saved copy even after we answered from cache
  if (!cached) return fresh;
  const slow = new Promise((res) => setTimeout(() => res(cached), SLOW_MS));
  const safe = fresh.then((r) => (r.ok ? r : cached), () => cached);
  return Promise.race([safe, slow]);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;               // other sites: untouched
  if (url.pathname.startsWith('/api/')) return;                 // chat API: always straight to the network, never stored
  if (req.mode === 'navigate') { event.respondWith(netFirst(event, PAGE)); return; }
  if (CODE.includes(url.pathname)) { event.respondWith(netFirst(event, url.pathname)); return; }
  if (ASSETS.includes(url.pathname)) {
    event.respondWith(caches.match(url.pathname).then((hit) => hit || fetch(req)));
  }
});
