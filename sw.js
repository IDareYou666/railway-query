/* Service Worker —— 首次联网缓存全部资源，之后完全离线可用 */
const CACHE = 'railway-v6';
// 瓦片预缓存：首次联网装齐全部层级，之后任意缩放都能离线
const TILE_ASSETS = [];
for (let z = 0; z <= 11; z++) {
  TILE_ASSETS.push(`./data/tiles/z${z}.bin.gz`, `./data/tiles/z${z}.ibin`);
}
const ASSETS = [
  './', './index.html', './manifest.webmanifest', './icon-192.png',
  './css/style.css', './js/rail.js', './js/mvt.js', './js/tiles.js', './js/app.js',
  './data/train-simulation-v1.bin.gz', './data/boundaries.json.gz',
  ...TILE_ASSETS
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// 缓存优先：命中缓存直接用，否则网络拉取并缓存
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  e.respondWith(
    caches.match(e.request).then(hit => hit || fetch(e.request).then(resp => {
      if (resp.ok) {
        const copy = resp.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
      }
      return resp;
    }).catch(() => caches.match('./index.html')))
  );
});
