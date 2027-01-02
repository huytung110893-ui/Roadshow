// Giữ sẵn app người dẫn đường trong điện thoại để mất mạng vẫn mở được. Chỉ phục vụ trang roadshow.html.
const APP = 'rs-app-v2', TILES = 'rs-tiles-v1', MAX_TILES = 800;
const SHELL = ['roadshow.html', 'roadshow-chung.js', 'config.js'];
const LIBS = [
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
  'https://unpkg.com/leaflet-rotate@0.2.8/dist/leaflet-rotate-src.js',
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.min.js'
];
const TILE_HOSTS = ['server.arcgisonline.com', 'clarity.maptiles.arcgis.com', 'tile.openstreetmap.org'];

self.addEventListener('install', e => {
  // Lưu từng file một: thiếu một file (ví dụ chạy thử chưa có config.js) thì các file khác vẫn được lưu
  e.waitUntil(caches.open(APP).then(c => Promise.all(SHELL.concat(LIBS).map(u => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('rs-') && k !== APP && k !== TILES).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

// File của app: ưu tiên bản mới trên mạng, mạng yếu quá 4 giây hoặc mất mạng thì dùng bản đã lưu
async function appFile(req, key) {
  const cache = await caches.open(APP), old = await cache.match(key);
  const net = fetch(req).then(res => { if (res.ok) cache.put(key, res.clone()); return res; });
  if (!old) return net;
  const slow = new Promise(done => setTimeout(() => done(old), 4000));
  return Promise.race([net.then(res => res.ok ? res : old).catch(() => old), slow]);
}
// Thư viện và ảnh bản đồ: đã có thì dùng luôn, chưa có thì tải rồi lưu
async function saved(name, req) {
  const cache = await caches.open(name), old = await cache.match(req.url);
  if (old) return old;
  let res;
  try { res = await fetch(req.url, { mode: 'cors', referrer: req.referrer, referrerPolicy: 'strict-origin-when-cross-origin' }); }
  catch (e) { return fetch(req); }
  if (res.ok) {
    await cache.put(req.url, res.clone());
    if (name === TILES) cache.keys().then(k => Promise.all(k.slice(0, Math.max(0, k.length - MAX_TILES)).map(x => cache.delete(x))));
  }
  return res;
}

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.searchParams.has('probe')) return;   // tải thử máy chủ ảnh: luôn đi thẳng ra mạng
  if (url.origin === location.origin) {
    if (SHELL.includes(url.pathname.split('/').pop())) e.respondWith(appFile(req, url.origin + url.pathname));
  } else if (LIBS.includes(req.url)) e.respondWith(saved(APP, req));
  else if (TILE_HOSTS.includes(url.hostname)) e.respondWith(saved(TILES, req));
});
