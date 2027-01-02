// Phần dùng chung của app Chạy roadshow: tính khoảng cách, phân tích hành trình, lưu / đọc dữ liệu.
const RS = (() => {
  const GAP_MS = 90 * 1000;   // quá thời gian này không có vị trí = mất tín hiệu
  const STILL_M = 35;         // loanh quanh trong bán kính này = đứng yên
  const MAX_ACC = 80;         // GPS sai số lớn hơn mức này thì không dùng để đánh giá

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const rad = x => x * Math.PI / 180;
  // Khoảng cách (mét) giữa 2 điểm dạng [lat, lng]
  function dist(a, b) {
    const h = Math.sin(rad(b[0] - a[0]) / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(rad(b[1] - a[1]) / 2) ** 2;
    return 12742000 * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  // Khoảng cách (mét) từ điểm p tới đoạn thẳng ab
  function toSeg(p, a, b) {
    const k = 111320, c = Math.cos(rad(p[0]));
    const ax = (a[1] - p[1]) * k * c, ay = (a[0] - p[0]) * k, bx = (b[1] - p[1]) * k * c, by = (b[0] - p[0]) * k;
    const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
    const u = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
    return Math.hypot(ax + u * dx, ay + u * dy);
  }
  function distToPath(p, path) {
    if (path.length === 1) return dist(p, path[0]);
    let m = Infinity;
    for (let i = 1; i < path.length; i++) m = Math.min(m, toSeg(p, path[i - 1], path[i]));
    return m;
  }
  const pathLength = path => path.reduce((s, p, i) => i ? s + dist(path[i - 1], p) : 0, 0);
  // Chia tuyến thành các điểm cách nhau khoảng 20 m để xem đoạn nào đã đi qua
  function samplePath(path, step = 20) {
    const out = [];
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i], n = Math.max(1, Math.ceil(dist(a, b) / step));
      for (let j = i === 1 ? 0 : 1; j <= n; j++) out.push([a[0] + (b[0] - a[0]) * j / n, a[1] + (b[1] - a[1]) * j / n]);
    }
    return out;
  }

  // points: [{t (ms), lat, lng, acc}], route: {path, off_m, stop_min}
  function analyze(points, route, now = Date.now(), endedAt = null) {
    const pts = points.filter(p => !(p.acc > MAX_ACC)).sort((a, b) => a.t - b.t).map(p => ({ ...p, ll: [p.lat, p.lng] }));
    const n = pts.length, stopMs = route.stop_min * 60000, path = route.path;
    const joined = i => pts[i].t - pts[i - 1].t <= GAP_MS;

    const gaps = [];
    for (let i = 1; i < n; i++) if (!joined(i)) gaps.push({ start: pts[i - 1].t, end: pts[i].t, ll: pts[i - 1].ll });

    // Các lần nghỉ: đứng quanh một chỗ lâu hơn stop_min phút
    const stops = [];
    for (let i = 0; i < n;) {
      let j = i;
      while (j + 1 < n && joined(j + 1)) {
        if (dist(pts[i].ll, pts[j + 1].ll) <= STILL_M) j++;
        // bỏ qua một lần GPS nhảy lung tung rồi quay lại chỗ cũ
        else if (j + 2 < n && joined(j + 2) && dist(pts[i].ll, pts[j + 2].ll) <= STILL_M) j += 2;
        else break;
      }
      if (pts[j].t - pts[i].t >= stopMs) { stops.push({ start: pts[i].t, end: pts[j].t, ll: pts[i].ll }); i = j + 1; }
      else i++;
    }

    // Các lần lệch tuyến (ít nhất 2 vị trí liên tiếp nằm ngoài khoảng cho phép)
    const offs = [];
    let cur = null;
    const close = () => { if (cur && cur.line.length >= 2) offs.push(cur); cur = null; };
    pts.forEach((p, i) => {
      const d = distToPath(p.ll, path);
      p.off = d > route.off_m; p.d = d;
      if (i && !joined(i)) close();
      if (!p.off) return close();
      if (!cur) cur = { start: p.t, end: p.t, ll: p.ll, max: d, line: [] };
      cur.end = p.t; cur.line.push(p.ll); if (d > cur.max) { cur.max = d; cur.ll = p.ll; }
    });
    close();

    // Phần trăm tuyến đã đi qua
    const samples = samplePath(path), hit = new Array(samples.length).fill(false);
    const margin = route.off_m / 90000;
    for (let i = 0; i < n; i++) {
      const b = pts[i].ll, a = i && joined(i) ? pts[i - 1].ll : b;
      const lo = Math.min(a[0], b[0]) - margin, hi = Math.max(a[0], b[0]) + margin;
      samples.forEach((s, k) => { if (!hit[k] && s[0] >= lo && s[0] <= hi && toSeg(s, a, b) <= route.off_m) hit[k] = true; });
    }
    const covered = samples.length ? Math.round(hit.filter(Boolean).length / samples.length * 100) : 0;

    // Quãng đường đã chạy (không tính GPS rung khi đứng yên)
    let meters = 0, last = null;
    pts.forEach((p, i) => {
      if (!last || !joined(i)) { last = p.ll; return; }
      if (stops.some(s => p.t > s.start && p.t <= s.end)) { last = p.ll; return; }
      const d = dist(last, p.ll);
      if (d >= 12) { meters += d; last = p.ll; }
    });

    // Tình trạng hiện tại
    const L = pts[n - 1];
    let state = 'waiting', since = 0;
    if (endedAt) state = 'ended';
    else if (L) {
      if (now - L.t > GAP_MS) { state = 'lost'; since = now - L.t; }
      else {
        let k = n - 1;
        while (k > 0 && joined(k) && dist(pts[k - 1].ll, L.ll) <= STILL_M) k--;
        const still = L.t - pts[k].t;
        if (still >= 60000) { state = still >= stopMs ? 'rest' : 'still'; since = still; }
        else state = 'moving';
      }
    }
    const sum = list => list.reduce((s, x) => s + x.end - x.start, 0);
    return { pts, stops, gaps, offs, covered, samples, hit, meters, state, since, last: L || null,
      restMs: sum(stops), offMs: sum(offs), lostMs: sum(gaps),
      totalMs: n ? (endedAt || L.t) - pts[0].t : 0 };
  }

  const fmtDur = ms => { const m = Math.floor(ms / 60000), s = Math.round(ms / 1000) % 60; return m >= 60 ? `${Math.floor(m / 60)} giờ ${m % 60} phút` : m ? `${m} phút` : `${s} giây`; };
  const fmtDist = m => m < 1000 ? Math.round(m) + ' m' : (m / 1000).toFixed(1) + ' km';
  const fmtTime = t => new Date(t).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });

  /* ---------- Shop / Trung Tâm ---------- */
  function parseCoords(s) {
    const m = String(s || '').trim().match(/^(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)$/);
    return m && Math.abs(+m[1]) <= 90 && Math.abs(+m[2]) <= 180 ? [+m[1], +m[2]] : null;
  }
  function coordsFromLink(u) {
    for (const p of [/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/, /@(-?\d+\.\d+),(-?\d+\.\d+)/, /[?&](?:q|query|ll|destination|center)=(-?\d+\.\d+)(?:,|%2C)(-?\d+\.\d+)/]) {
      const m = String(u || '').match(p);
      if (m) return [+m[1], +m[2]];
    }
    return null;
  }
  // Đọc các dòng của file Excel thành danh sách điểm. Mỗi dòng cần: cột tọa độ, hoặc 2 cột lat + lng, hoặc link Maps.
  // Trả về { points: [{ll, link, label, row}], bad: [số dòng không có tọa độ] }; điểm chỉ có link rút gọn thì ll = null.
  function rowsToPoints(rows) {
    const norm = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/đ/g, 'd').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    const findLL = cell => parseCoords(cell) && String(cell).includes('.') ? parseCoords(cell) : coordsFromLink(cell);
    const head = (rows[0] || []).map(norm);
    const col = (...names) => head.findIndex(h => names.includes(h));
    const iLat = col('lat', 'latitude', 'vi_do'), iLng = col('lng', 'long', 'lon', 'longitude', 'kinh_do');
    const iStt = col('stt', 'so_thu_tu', 'tt', 'thu_tu');
    const iName = col('ten', 'name', 'ten_diem', 'ten_nha_thuoc', 'dia_diem'), iAddr = col('dia_chi', 'address', 'diachi');
    const hasHead = !(rows[0] || []).some(c => findLL(c));
    const points = [], bad = [];
    rows.forEach((r, i) => {
      if ((hasHead && !i) || !r.some(c => String(c ?? '').trim())) return;
      const num = k => k >= 0 ? parseFloat(String(r[k] ?? '').replace(',', '.')) : NaN;
      let ll = !isNaN(num(iLat)) && !isNaN(num(iLng)) ? [num(iLat), num(iLng)] : null;
      for (const c of r) { if (ll) break; ll = findLL(c); }
      const link = r.map(c => String(c ?? '').trim()).find(c => /^https?:\/\/(maps\.app\.goo\.gl|goo\.gl\/maps)\//i.test(c)) || '';
      // chặn điền sai hoặc ngược vĩ độ và kinh độ
      if (ll && !(ll[0] >= 8 && ll[0] <= 24.5 && ll[1] >= 102 && ll[1] <= 110.5)) ll = null;
      if (!ll && !link) return bad.push(i + 1);
      const text = k => k >= 0 ? String(r[k] ?? '').trim() : '';
      points.push({ ll, link, label: [text(iName), text(iAddr)].filter(Boolean).join(' · '), row: i + 1, stt: num(iStt) });
    });
    // Có cột Stt thì đi theo thứ tự Stt, không thì theo thứ tự dòng
    if (points.every(p => !isNaN(p.stt))) points.sort((a, b) => a.stt - b.stt);
    return { points, bad };
  }
  // Tên, địa chỉ và đường dẫn mở Google Maps của shop
  function shopHtml(s) {
    if (!s) return '';
    const url = /^https?:\/\//i.test(s.link || '') ? s.link : s.ll ? `https://www.google.com/maps/search/?api=1&query=${s.ll[0]},${s.ll[1]}` : '';
    return [s.name ? `<b>${esc(s.name)}</b>` : '', esc(s.address || ''), url ? `<a href="${esc(url)}" target="_blank" rel="noopener">Mở Google Maps</a>` : ''].filter(Boolean).join(' · ');
  }
  // Ký hiệu shop: dấu + xanh luôn nằm đúng tọa độ, tên trong vòng tròn bên cạnh có mũi tên chỉ về dấu +.
  // Vòng tên tự chọn chỗ trống quanh tọa độ để không che điểm xuất phát, các điểm đánh số và tuyến đường.
  function shopMarker(ll, name, popup) {
    const m = L.marker(ll, { zIndexOffset: 500, icon: L.divIcon({ className: '', iconSize: [0, 0], popupAnchor: [0, -18], html: '' }) });
    m.rsShop = name || 'Shop';
    if (popup) m.bindPopup(popup);
    return m.on('add', () => { watchLabels(m._map); homeButton(m._map); });
  }
  // Nút 🏠 trên bản đồ: phóng to lạc chỗ thì bấm để về shop (nhiều shop thì thu lại cho thấy hết)
  function homeButton(map) {
    if (map.rsHome) return;
    const c = map.rsHome = L.control({ position: 'topleft' });
    c.onAdd = () => {
      const box = L.DomUtil.create('div', 'leaflet-bar rs-home');
      const b = L.DomUtil.create('a', '', box);
      b.href = '#'; b.title = 'Về vị trí shop'; b.textContent = '🏠'; b.setAttribute('role', 'button');
      L.DomEvent.disableClickPropagation(box);
      L.DomEvent.on(b, 'click', e => {
        L.DomEvent.preventDefault(e);
        const at = [];
        map.eachLayer(l => { if (l.rsShop) at.push(l.getLatLng()); });
        if (!at.length) return;
        map.fire('rshome');
        if (at.length === 1) map.setView(at[0], 17); else map.fitBounds(L.latLngBounds(at), { padding: [50, 50] });
      });
      return box;
    };
    c.addTo(map);
  }
  // Chụm hai ngón hoặc Ctrl + lăn chuột ngoài bản đồ không phóng to cả trang: chỉ bản đồ được phóng to
  if (typeof document !== 'undefined' && document.head) {
    const css = document.createElement('style');
    css.textContent = 'html,body{touch-action:pan-x pan-y}';
    document.head.appendChild(css);
    window.addEventListener('wheel', e => { if (e.ctrlKey) e.preventDefault(); }, { passive: false });
    document.addEventListener('gesturestart', e => e.preventDefault()); // iPhone
  }
  const LABEL_R = 23, PLUS_R = 13, PIN_R = 11, CELL = 6, REACH = 280;
  // Xếp lại vòng tên mỗi khi phóng to, di chuyển, xoay bản đồ hoặc có lớp vẽ mới
  function watchLabels(map) {
    if (!map.rsLabels) {
      const st = map.rsLabels = { spots: {}, waiting: false };
      st.ask = () => {
        if (st.waiting) return;
        st.waiting = true;
        queueMicrotask(() => { st.waiting = false; if (map._loaded && map._mapPane) placeLabels(map); });
      };
      map.on('zoomend moveend resize rotate', st.ask);
      map.on('layeradd layerremove', e => { if (!(e.layer instanceof L.Popup) && !(e.layer instanceof L.Tooltip && !e.layer.options.permanent)) st.ask(); });
    }
    map.rsLabels.ask();
  }
  function placeLabels(map) {
    const size = map.getSize(), px = ll => map.latLngToContainerPoint(ll);
    const area = L.bounds([-REACH, -REACH], [size.x + REACH, size.y + REACH]);
    const shops = [], pins = [], boxes = [], cells = new Map();
    const addLine = lls => {
      if (!lls.length) return;
      if (Array.isArray(lls[0])) return lls.forEach(addLine);
      const p = lls.map(px);
      for (let i = 1; i < p.length; i++) {
        const s = L.LineUtil.clipSegment(p[i - 1], p[i], area);
        if (!s) continue;
        const n = Math.max(1, Math.ceil(s[0].distanceTo(s[1]) / CELL));
        for (let k = 0; k <= n; k++) {
          const x = s[0].x + (s[1].x - s[0].x) * k / n, y = s[0].y + (s[1].y - s[0].y) * k / n;
          cells.set(Math.round(x / CELL) + ',' + Math.round(y / CELL), { x, y });
        }
      }
    };
    const frame = map.getContainer().getBoundingClientRect();
    map.eachLayer(l => {
      if (l.rsShop) shops.push({ m: l, p: px(l.getLatLng()) });
      else if (l instanceof L.Polyline) addLine(l.getLatLngs());
      else if (l instanceof L.CircleMarker) pins.push({ p: px(l.getLatLng()), r: l.getRadius() + 2 });
      else if (l instanceof L.Marker && !l.rsSea) pins.push({ p: l.rsOff ? px(l.getLatLng()).add(l.rsOff) : px(l.getLatLng()), r: PIN_R });
      else if (l instanceof L.Tooltip && l.options.permanent && l.getElement()) {
        const b = l.getElement().getBoundingClientRect();
        boxes.push([b.left - frame.left, b.top - frame.top, b.right - frame.left, b.bottom - frame.top]);
      }
    });
    const far = (x, y, q) => Math.hypot(x - q.x, y - q.y);
    const placed = [];
    shops.forEach(({ m, p }) => {
      const near = [...cells.values()].filter(c => far(p.x, p.y, c) < REACH);
      const nearPins = pins.filter(c => far(p.x, p.y, c.p) < REACH)
        .concat(shops.filter(s => s.m !== m && far(p.x, p.y, s.p) < REACH).map(s => ({ p: s.p, r: PLUS_R })));
      const key = String(m.getLatLng()), old = map.rsLabels.spots[key];
      let best = null;
      for (const d of [64, 80, 100, 125, 155, 190]) for (let a = 0; a < 360; a += 15) {
        const ux = Math.sin(rad(a)), uy = -Math.cos(rad(a));   // a = 0 là phía trên
        const x = p.x + ux * d, y = p.y + uy * d;
        const hit = (q, r) => far(x, y, q) < LABEL_R + r;
        // Ưu tiên gần tọa độ và nằm phía trên; giữ chỗ cũ nếu vẫn tốt để vòng tên không nhảy qua lại
        let cost = d * .15 + (1 - Math.cos(rad(a))) * 2 - (old && old.a === a && old.d === d ? 6 : 0);
        for (const c of near) if (hit(c, 6)) cost += 10;
        for (const c of nearPins) {
          if (hit(c.p, c.r + 3)) cost += 120;
          // mũi tên không đi ngang qua điểm đánh số khác
          else { const t = (c.p.x - p.x) * ux + (c.p.y - p.y) * uy; if (t > c.r && t < d && far(p.x + ux * t, p.y + uy * t, c.p) < c.r) cost += 15; }
        }
        for (const b of boxes) if (hit({ x: Math.max(b[0], Math.min(x, b[2])), y: Math.max(b[1], Math.min(y, b[3])) }, 3)) cost += 120;
        for (const c of placed) if (hit(c, LABEL_R + 4)) cost += 200;
        if (x < LABEL_R || y < LABEL_R || x > size.x - LABEL_R || y > size.y - LABEL_R) cost += 60;
        if (!best || cost < best.cost) best = { cost, a, d, ux, uy, x, y };
      }
      placed.push(best);
      map.rsLabels.spots[key] = { a: best.a, d: best.d };
      // Mũi tên dừng ở mép dấu +, hoặc mép điểm đánh số nằm sát đó
      let tip = PLUS_R;
      pins.forEach(c => {
        const dx = c.p.x - p.x, dy = c.p.y - p.y;
        if (Math.hypot(dx, dy) > c.r) return;
        const t = dx * best.ux + dy * best.uy;
        tip = Math.max(tip, t + Math.sqrt(Math.max(0, c.r * c.r - (dx * dx + dy * dy - t * t))));
      });
      drawLabel(m, best, Math.min(tip, best.d - LABEL_R - 6));
    });
  }
  function drawLabel(m, { a, d, ux, uy }, tip) {
    const el = m.getElement(), state = [a, d, Math.round(tip)].join();
    if (!el || el.rsState === state) return;
    el.rsState = state;
    const cx = ux * d, cy = uy * d, name = esc(m.rsShop), arrow = `M0 ${-(d - LABEL_R)}V${-tip - 8}M-4 ${-tip - 9}L0 ${-tip - 1}L4 ${-tip - 9}Z`;
    el.innerHTML = `<div style="position:relative">
      <svg width="1" height="1" style="position:absolute;left:0;top:0;overflow:visible;pointer-events:none"><g transform="rotate(${a})" stroke-linejoin="round"><path d="${arrow}" stroke="#fff" stroke-width="5" fill="#fff"/><path d="${arrow}" stroke="#1250dc" stroke-width="2" fill="#1250dc"/></g></svg>
      <div title="${name}" style="position:absolute;left:${cx - LABEL_R}px;top:${cy - LABEL_R}px;width:${LABEL_R * 2}px;height:${LABEL_R * 2}px;box-sizing:border-box;display:flex;align-items:center;justify-content:center;text-align:center;background:rgba(255,255,255,.92);color:#1250dc;font-weight:800;font-size:8.5px;line-height:1.2;border-radius:50%;border:2px solid #1250dc;box-shadow:0 2px 6px rgba(0,0,0,.35)"><span style="display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden;max-width:${LABEL_R * 2 - 8}px;overflow-wrap:anywhere">${name}</span></div>
      <svg width="24" height="24" viewBox="0 0 30 30" style="position:absolute;left:-12px;top:-12px;filter:drop-shadow(0 2px 3px rgba(0,0,0,.45))"><path d="M11 2h8v9h9v8h-9v9h-8v-9H2v-8h9z" fill="#1250dc" stroke="#fff" stroke-width="2.5" stroke-linejoin="round"/></svg></div>`;
  }

  /* ---------- Dữ liệu: Supabase nếu có config.js, nếu không thì chạy thử ngay trên máy này ---------- */
  const cfg = window.APP_CONFIG || {};
  const demo = !cfg.SUPABASE_URL || cfg.SUPABASE_URL.includes('YOUR-PROJECT');
  const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), b => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');

  function demoApi() {
    const load = () => { try { return JSON.parse(localStorage.getItem('rs_demo')) || {}; } catch (e) { return {}; } };
    const db = () => ({ routes: [], trips: [], locs: [], ...load() });
    const save = d => localStorage.setItem('rs_demo', JSON.stringify(d));
    const id = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    return {
      async open(code) { return db().routes.find(r => r.code === code) || null; },
      async start(code, driver) { const d = db(), r = d.routes.find(x => x.code === code); const t = { id: id(), route_id: r.id, driver, started_at: new Date().toISOString(), ended_at: null }; d.trips.push(t); save(d); return t.id; },
      async push(trip, list) { const d = db(); list.forEach(p => d.locs.push({ id: d.locs.length ? d.locs[d.locs.length - 1].id + 1 : 1, trip_id: trip, ...p })); save(d); },
      async end(trip) { const d = db(), t = d.trips.find(x => x.id === trip); if (t) t.ended_at = new Date().toISOString(); save(d); },
      async session() { return true; }, async login() {}, async logout() {},
      async checkPassword() { return true; },   // chạy thử không có máy chủ nên không có mật khẩu để so
      async resolveLink() { return null; },
      async routes() { return db().routes.slice().reverse(); },
      async addRoute(r) { const d = db(), row = { ...r, id: id(), code: newCode() }; d.routes.push(row); save(d); return row; },
      async setRoute(rid, fields) { const d = db(), r = d.routes.find(x => x.id === rid); if (r) Object.assign(r, fields); save(d); },
      async setShop(rid, shop) { const d = db(), r = d.routes.find(x => x.id === rid); if (r) r.shop = shop; save(d); },
      async deleteRoute(rid) { const d = db(), gone = new Set(d.trips.filter(t => t.route_id === rid).map(t => t.id)); d.routes = d.routes.filter(r => r.id !== rid); d.trips = d.trips.filter(t => !gone.has(t.id)); d.locs = d.locs.filter(l => !gone.has(l.trip_id)); save(d); },
      async trips(rid) { return db().trips.filter(t => t.route_id === rid).reverse(); },
      async locations(trip, after) { return db().locs.filter(l => l.trip_id === trip && l.id > after); }
    };
  }
  function supabaseApi() {
    const sb = supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
    const ok = ({ data, error }) => { if (error) throw error; return data; };
    return {
      async open(code) { return ok(await sb.rpc('rs_open', { p_code: code })); },
      async start(code, driver) { return ok(await sb.rpc('rs_start', { p_code: code, p_driver: driver })); },
      async push(trip, list) { ok(await sb.rpc('rs_push', { p_trip: trip, p_points: list })); },
      async end(trip) { ok(await sb.rpc('rs_end', { p_trip: trip })); },
      async session() { return !!(await sb.auth.getSession()).data.session; },
      async login(email, password) { ok(await sb.auth.signInWithPassword({ email, password })); },
      async logout() { await sb.auth.signOut(); },
      // Mật khẩu xóa shop (riêng, không phải mật khẩu đăng nhập), so trên máy chủ: xem roadshow.sql
      async checkPassword(password) { return ok(await sb.rpc('rs_check_delete_pw', { p_password: password })) === true; },
      // Link rút gọn (maps.app.goo.gl): nhờ hàm dynamic-responder đã cài cho app treo phướn
      async resolveLink(url) {
        if (!/^https?:\/\/(maps\.app\.goo\.gl\/|goo\.gl\/maps\/)/i.test(url)) return null;
        const data = ok(await sb.functions.invoke('dynamic-responder', { body: { urls: [url] } }));
        return (data && data.results && data.results[url]) || null;
      },
      async routes() { return ok(await sb.from('rs_routes').select('*').order('created_at', { ascending: false })); },
      async addRoute(r) { return ok(await sb.from('rs_routes').insert({ ...r, code: newCode() }).select().single()); },
      async setRoute(id, fields) { ok(await sb.from('rs_routes').update(fields).eq('id', id).select().single()); },
      async setShop(id, shop) { ok(await sb.from('rs_routes').update({ shop }).eq('id', id)); },
      async deleteRoute(id) { ok(await sb.from('rs_routes').delete().eq('id', id)); },
      async trips(routeId) { return ok(await sb.from('rs_trips').select('*').eq('route_id', routeId).order('started_at', { ascending: false })); },
      // Supabase trả tối đa 1000 dòng mỗi lần nên phải lấy nhiều lượt
      async locations(trip, after) {
        const all = [];
        for (;;) {
          const rows = ok(await sb.from('rs_locations').select('*').eq('trip_id', trip).gt('id', after).order('id').limit(1000));
          all.push(...rows);
          if (rows.length < 1000) return all;
          after = rows[rows.length - 1].id;
        }
      }
    };
  }

  // Nhãn chủ quyền: chữ trắng viền tối để đọc được trên cả ảnh vệ tinh lẫn bản đồ đường phố
  function seaLabels(map) {
    [['Hoàng Sa', [16.5, 112]], ['Trường Sa', [9.8, 114.2]]].forEach(([name, ll]) => {
      const html = `<div style="position:absolute;transform:translate(-50%,-50%);white-space:nowrap;text-align:center;font:700 12px/1.4 system-ui,sans-serif;color:#fff;text-shadow:0 0 2px #000,0 0 3px #000,0 1px 4px #000">Quần đảo ${name}<br>(Việt Nam)</div>`;
      const m = L.marker(ll, { interactive: false, keyboard: false, zIndexOffset: -1000, icon: L.divIcon({ className: '', iconSize: [0, 0], html }) });
      m.rsSea = true;   // không tính là điểm cần tránh khi xếp vòng tên shop
      m.addTo(map);
    });
  }
  // Có mạng không vào được máy chủ ảnh chính của Esri (DNS trỏ nhầm). Khi đó lấy ảnh ở máy chủ dự phòng.
  const SAT_MAIN = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
  const SAT_BACKUP = 'https://clarity.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
  // Tải thử một mảnh ảnh, quá 6 giây coi như không được. "?probe" để roadshow-sw.js không trả bản đã lưu
  async function reachable(tpl) {
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 6000);
    const url = tpl.replace('{z}', 5).replace('{y}', 14).replace('{x}', 25) + '?probe=' + Date.now();
    try { return (await fetch(url, { cache: 'no-store', signal: stop.signal })).ok; }
    catch (e) { return false; }
    finally { clearTimeout(timer); }
  }
  let satCheck;
  // Chỉ chuyển khi máy chủ chính hỏng VÀ dự phòng tải được: mất mạng hẳn thì giữ nguồn chính để dùng ảnh đã lưu
  const needBackup = () => satCheck || (satCheck = reachable(SAT_MAIN).then(async ok => {
    const use = !ok && await reachable(SAT_BACKUP);
    if (!use) setTimeout(() => { satCheck = null; }, ok ? 300000 : 0);   // lâu lâu thử lại, mạng có thể đã đổi
    return use;
  }));
  function baseMap(el, opts) {
    const m = L.map(el, opts || {});
    m.attributionControl.setPrefix(false); // bỏ lá cờ và chữ "Leaflet" ở góc, vẫn giữ dòng ghi nguồn ảnh bản đồ
    // OpenStreetMap chặn (lỗi 403) khi mở file thẳng từ máy vì không biết trang nào đang gọi, lúc đó dùng bản đồ của Esri
    const street = (location.protocol === 'file:'
      ? L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: 'Bản đồ © Esri' })
      : L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap', referrerPolicy: 'strict-origin-when-cross-origin' }));
    // Mặc định xem ảnh vệ tinh, muốn xem đường phố thì đổi ở nút góc trên bên phải
    const esri = n => 'https://server.arcgisonline.com/ArcGIS/rest/services/' + n + '/MapServer/tile/{z}/{y}/{x}';
    // Ảnh vệ tinh kèm lớp tên đường và địa danh để nhìn ra đường nào
    const image = L.tileLayer(SAT_MAIN, { maxZoom: 19, maxNativeZoom: 18, attribution: 'Ảnh vệ tinh © Esri' });
    const names = ['Reference/World_Transportation', 'Reference/World_Boundaries_and_Places']
      .map(n => L.tileLayer(esri(n), { maxZoom: 19, maxNativeZoom: 18 }));
    const sat = L.layerGroup([image, ...names]).addTo(m);
    L.control.layers({ 'Đường phố': street, 'Vệ tinh': sat }).addTo(m);
    // Máy chủ dự phòng không có lớp tên đường (lớp đó nằm ở máy chủ chính) nên bỏ đi
    needBackup().then(use => {
      if (!use) return;
      image.setUrl(SAT_BACKUP);
      names.forEach(l => sat.removeLayer(l));
    });
    seaLabels(m);
    return m;
  }
  /* ---------- Chấm số: nhỏ, nằm cạnh tuyến đường, có vạch ngắn chỉ vào đúng chỗ ---------- */
  const PIN_OUT = 22;   // khoảng cách (px) từ tuyến đến tâm chấm
  // Chọn hướng đặt chấm (độ, tính từ hướng Bắc) xa các nhánh đường đi qua điểm đó nhất
  function pinAngle(path, p) {
    const k = 111320, c = Math.cos(rad(p[0])), busy = [];
    for (let i = 1; i < (path || []).length; i++) {
      const a = path[i - 1], b = path[i];
      if (toSeg(p, a, b) > 25) continue;
      const ax = (a[1] - p[1]) * k * c, ay = (a[0] - p[0]) * k, bx = (b[1] - p[1]) * k * c, by = (b[0] - p[0]) * k;
      for (const [x, y] of [[ax, ay], [bx, by]]) if (Math.hypot(x, y) > 12) busy.push(Math.atan2(x, y) * 180 / Math.PI);
    }
    if (!busy.length) return 45;
    let best = 45, score = -1;
    for (let a = 45; a < 405; a += 15) {
      const gap = Math.min(...busy.map(b => Math.abs(((a - b) % 360 + 540) % 360 - 180)));
      const s = Math.min(gap, 90);   // vuông góc với đường là đủ xa
      if (s > score) { score = s; best = a; }
    }
    return best % 360;
  }
  function routePin(path, p, text, color, opts) {
    const m = L.marker([p[0], p[1]], { ...opts, icon: L.divIcon({ className: '', iconSize: [0, 0], popupAnchor: [0, -30],
      html: `<div class="pin" style="position:absolute;width:20px;height:20px;font-size:11px;background:${color}">${text}</div><i style="position:absolute;left:0;top:-1px;width:${PIN_OUT - 9}px;height:2px;background:#fff;box-shadow:0 0 2px #000;transform-origin:0 50%"></i><s style="position:absolute;left:-3px;top:-3px;width:6px;height:6px;border-radius:50%;background:#fff;box-shadow:0 0 2px #000"></s>` }) });
    const angle = pinAngle(path, p);
    let map = null;
    // Chấm không xoay theo bản đồ, nên khi bản đồ xoay thì tính lại chỗ đặt trên màn hình
    const place = () => {
      const el = m.getElement(); if (!el) return;
      const a = rad(angle + (map && map.getBearing ? map.getBearing() : 0)), x = Math.sin(a) * PIN_OUT, y = -Math.cos(a) * PIN_OUT;
      m.rsOff = [x, y];
      const [pin, stem] = el.children;
      pin.style.left = x - 10 + 'px'; pin.style.top = y - 10 + 'px';
      stem.style.transform = `rotate(${Math.atan2(y, x)}rad)`;
    };
    m.on('add', () => { map = m._map; map.on('rotate', place); place(); });
    m.on('remove', () => map && map.off('rotate', place));
    return m;
  }
  // Vẽ tuyến được giao: các chấm đỏ đánh số 1, 2, 3... nối với nhau bằng đường đỏ
  // points: [[lat, lng, ghi chú]]; tuyến cũ không có thì chỉ đánh dấu A và B
  function drawRoute(layer, path, points, weight = 7) {
    L.polyline(path, { color: '#dc2626', weight, opacity: .9, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(layer);
    const list = points && points.length > 1 ? points : [path[0], path[path.length - 1]];
    list.forEach((p, i) => {
      const t = points && points.length > 1 ? i + 1 : 'AB'[i];
      const m = routePin(path, p, t, '#dc2626').addTo(layer);
      if (p[2]) m.bindPopup(`<b>Điểm ${t}</b><br>${esc(p[2])}`);
    });
  }

  return { rowsToPoints,parseCoords,coordsFromLink, shopHtml, shopMarker, esc, dist, distToPath, pathLength, analyze, fmtDur, fmtDist, fmtTime, demo, api: demo ? demoApi() : supabaseApi(), baseMap, drawRoute, routePin };
})();
