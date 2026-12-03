// SAR — Service Worker para módulo Bomberos
// v4.1 — Network-First para assets, versión con auto-update
const CACHE = 'sar-bomberos-v4';

const PRECACHE_URLS = [
  '/bomberos',
  '/sar-config.js',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE).then(c => c.addAll(PRECACHE_URLS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys =>
    Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
  ));
  self.clients.claim();
});

self.addEventListener('fetch', e => {
  // API calls — siempre red, sin caché
  if (e.request.url.includes('/api/')) {
    e.respondWith(fetch(e.request).catch(() =>
      new Response(JSON.stringify([]), { headers: { 'Content-Type': 'application/json' } })
    ));
    return;
  }

  // HTML, config, navigation — Network-First
  const isHtmlOrConfig = e.request.mode === 'navigate' ||
                         e.request.url.includes('.html') ||
                         e.request.url.includes('/sar-config.js') ||
                         e.request.url.endsWith('/bomberos') ||
                         e.request.url.endsWith('/bomberos/');

  if (isHtmlOrConfig) {
    e.respondWith(
      fetch(e.request, { cache: 'no-cache' })
        .then(response => {
          if (response.status === 200) {
            const copy = response.clone();
            caches.open(CACHE).then(cache => cache.put(e.request, copy));
          }
          return response;
        })
        .catch(() => caches.match(e.request).then(cached =>
          cached || new Response('Offline / Network Error', { status: 408, statusText: 'Network Error' })
        ))
    );
    return;
  }

  // Range / Media — no interceptar
  if (e.request.headers.has('range') || e.request.url.match(/\.(mp4|webm|ogg|mp3|wav)$/i)) {
    return;
  }

  // Static assets — Network-First con caché offline
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' })
      .then(networkResponse => {
        if (networkResponse && networkResponse.status === 200) {
          const copy = networkResponse.clone();
          caches.open(CACHE).then(cache => cache.put(e.request, copy));
        }
        return networkResponse;
      })
      .catch(() => caches.match(e.request).then(cached =>
        cached || new Response('', { status: 408, statusText: 'Network Error' })
      ))
  );
});