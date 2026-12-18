/* sw.js | محل المنظفات | كاش ثابت الإصدار cashier-v5
   • precache لكل الملفات المحلية (فشل ملف واحد لا يُسقط الباقي).
   • صفحات HTML: network-first مع fallback للكاش.
   • أصول محلية: cache-first مع تحديث من الشبكة عند الغياب.
   • تفعيل فوري + تنظيف الكاش القديم. لا ابتلاع صامت للأخطاء. */

const CACHE_NAME = 'cashier-v5';

const PRECACHE = [
  './',
  './index.html',
  './sales.html',
  './products.html',
  './expenses.html',
  './settings.html',
  './add-product.html',
  './app.css',
  './app.js',
  './chart.min.js',
  './xlsx.min.js',
  './manifest.json',
  './icon.svg','./icon-192.png','./icon-512.png',
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const results = await Promise.allSettled(
      PRECACHE.map(url => cache.add(url)));
    results.forEach((r, i) => {
      if (r.status === 'rejected')
        console.warn('[sw] تعذر تخزين', PRECACHE[i], r.reason);
    });
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)));
    } catch (e) {
      console.warn('[sw] تعذر تنظيف الكاش القديم', e);
    }
    await self.clients.claim();
  })());
});

function _isPage(request, url) {
  return request.mode === 'navigate' ||
    url.pathname.endsWith('.html') ||
    url.pathname.endsWith('/');
}

async function _networkFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (response && response.status === 200)
      cache.put(request, response.clone())
        .catch(e => console.warn('[sw] تعذر تحديث الكاش', request.url, e));
    return response;
  } catch (e) {
    const cached = await cache.match(request, { ignoreSearch: true });
    if (cached) return cached;
    console.warn('[sw] شبكة وكاش غير متاحين', request.url, e);
    const fallback = await cache.match('./index.html');
    if (fallback && _isPage(request, new URL(request.url))) return fallback;
    throw e;
  }
}

async function _cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request, { ignoreSearch: true });
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response && (response.status === 200 || response.type === 'opaque'))
      cache.put(request, response.clone())
        .catch(e => console.warn('[sw] تعذر حفظ الأصل في الكاش', request.url, e));
    return response;
  } catch (e) {
    console.warn('[sw] تعذر جلب الأصل', request.url, e);
    throw e;
  }
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin === self.location.origin) {
    event.respondWith(_isPage(request, url) ? _networkFirst(request) : _cacheFirst(request));
  } else {
    // CDN وغيره: شبكة أولاً حتى لا تتجمد نسخ قديمة، وكاش عند الانقطاع
    event.respondWith(_networkFirst(request));
  }
});
