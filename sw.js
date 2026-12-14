/* Service Worker —— 首次联网缓存全部资源，之后完全离线可用 */
const CACHE = 'railway-nobin-v3';
// 瓦片预缓存：首次联网装齐全部层级，之后任意缩放都能离线
const TILE_ASSETS = [];
for (let z = 0; z <= 11; z++) {
  TILE_ASSETS.push(`./data/tiles/z${z}.bin.gz`, `./data/tiles/z${z}.ibin`);
}
const ASSETS = [
  './', './index.html', './manifest.webmanifest', './icon-192.png',
  './css/style.css', './js/rail.js', './js/mvt.js', './js/tiles.js', './js/terrain.js', './js/app.js',
  './data/geometry.json.gz', './data/boundaries.json.gz', './data/route-full.json.gz',
  './data/schedule.json.gz', './data/station-extra.json.gz',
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
// 跨域图片(原站vivid)也缓存，这样放大看过的彩色瓦片离线仍可用
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const sameOrigin = new URL(req.url).origin === self.location.origin;
  e.respondWith(
    caches.match(req).then(hit => hit || fetch(req).then(resp => {
      // 缓存 ok 响应，或 opaque/no-cors 图片响应（type 为空或 opaque）
      if (resp.ok || resp.type === 'opaque' || req.destination === 'image') {
        const copy = resp.clone();
        caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
      }
      return resp;
    }).catch(() => {
      // 同源导航失败回退首页；跨域图片失败则抛错（由 img.onerror 回退灰度底图）
      if (sameOrigin && req.mode === 'navigate') return caches.match('./index.html');
      throw new Error('network failed');
    }))
  );
});
