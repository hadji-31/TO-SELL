/* Tosell seller PWA service worker */
const CACHE_VERSION = 'v1';
const CACHE_PREFIX = 'tosell-seller-';
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;

const SHELL = [
  './',
  './index.html',
  './styles.css',
  './theme.css',
  './config.js',
  './manifest.webmanifest',
  './src/app.js',
  './vendor/qrcode.min.js',
  './vendor/JsBarcode.all.min.js',
  './vendor/html2canvas.min.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon-180.png',
  './offline.html'
];

const OPTIONAL = [
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm',
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css',
  'https://fonts.googleapis.com/css2?family=Cairo:wght@400;600;700;800;900&family=Space+Grotesk:wght@400;500;600;700&display=swap'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(SHELL);
    await Promise.allSettled(OPTIONAL.map((url) => cache.add(url)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
        .map((key) => caches.delete(key))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Supabase API / auth / private storage must always go to the network.
  // Public product images may be cached for offline browsing.
  if (url.hostname.endsWith('.supabase.co')
      && !url.pathname.startsWith('/storage/v1/object/public/')) {
    return;
  }

  if (url.origin === self.location.origin) {
    if (url.pathname.endsWith('/config.js')) {
      event.respondWith(networkFirst(request, './config.js'));
      return;
    }
    if (request.mode === 'navigate') {
      event.respondWith(networkFirst(request, './index.html'));
      return;
    }
    event.respondWith(staleWhileRevalidate(request));
    return;
  }

  if (['cdn.jsdelivr.net', 'cdnjs.cloudflare.com', 'fonts.googleapis.com', 'fonts.gstatic.com']
      .includes(url.hostname)
      || url.hostname.endsWith('.supabase.co')) {
    event.respondWith(staleWhileRevalidate(request));
  }
});

async function networkFirst(request, fallbackUrl) {
  try {
    const response = await fetch(request);
    if (response && response.ok) {
      const cache = await caches.open(CACHE_NAME);
      try { await cache.put(fallbackUrl, response.clone()); } catch { /* ignore */ }
    }
    return response;
  } catch {
    const cache = await caches.open(CACHE_NAME);
    return (await cache.match(fallbackUrl))
      || (await cache.match(request))
      || (await cache.match('./offline.html'))
      || Response.error();
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  const network = fetch(request).then(async (response) => {
    if (response && (response.ok || response.type === 'opaque')) {
      try { await cache.put(request, response.clone()); } catch { /* ignore */ }
    }
    return response;
  }).catch(() => null);
  return cached || (await network) || Response.error();
}
