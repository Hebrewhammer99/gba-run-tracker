/* Service worker: offline app shell + cross-origin isolation.
 *
 * mGBA's WASM core uses threads (SharedArrayBuffer), which browsers only allow
 * on cross-origin-isolated pages. GitHub Pages can't send COOP/COEP headers, so
 * this worker adds them to every same-origin response (same idea as
 * coi-serviceworker). It also precaches the app shell and core for offline use.
 *
 * ROMs and saves never pass through here: they live only in IndexedDB.
 * tools/build_site.py fills in the version and precache list. */
const CACHE = 'gba-shell-__CACHE_VERSION__';
const PRECACHE = [/*__PRECACHE__*/];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('gba-shell-') && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

function withIsolationHeaders(response) {
  if (!response || response.status === 0 || response.type === 'opaqueredirect') return response;
  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // Cross-origin requests (AI APIs, GitHub API, SDK CDN) are CORS requests and
  // pass COEP on their own; leave them alone and never cache them.
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const fresh = await fetch(request);
        return withIsolationHeaders(fresh);
      } catch {
        const cache = await caches.open(CACHE);
        const cached = (await cache.match(request, { ignoreSearch: true })) || (await cache.match('./'));
        return withIsolationHeaders(cached || Response.error());
      }
    })());
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(request, { ignoreSearch: true });
    if (cached) return withIsolationHeaders(cached);
    const fresh = await fetch(request);
    if (fresh.ok && PRECACHE.length) cache.put(request, fresh.clone());
    return withIsolationHeaders(fresh);
  })());
});
