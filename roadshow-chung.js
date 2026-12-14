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
  function shopMarker(ll, name, popup) {
    // Giống app treo phướn: dấu + xanh nằm đúng tọa độ, tên shop trong vòng tròn phía trên có mũi tên chỉ xuống
    const html = `<div style="position:relative">
      <div title="${esc(name || 'Shop')}" style="position:absolute;left:-31px;top:-93px;width:62px;height:62px;box-sizing:border-box;display:flex;align-items:center;justify-content:center;text-align:center;background:rgba(255,255,255,.92);color:#1250dc;font-weight:800;font-size:10px;line-height:1.2;border-radius:50%;border:2px solid #1250dc;box-shadow:0 2px 6px rgba(0,0,0,.35)"><span style="display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden;max-width:52px;overflow-wrap:anywhere">${esc(name || 'Shop')}</span></div>
      <svg width="10" height="16" style="position:absolute;left:-5px;top:-31px;overflow:visible;filter:drop-shadow(0 1px 2px rgba(0,0,0,.45))"><path d="M5 0V10M1 8l4 8 4-8z" stroke="#fff" stroke-width="5" stroke-linejoin="round" fill="#fff"/><path d="M5 0V10M1 8l4 8 4-8z" stroke="#1250dc" stroke-width="1.5" fill="#1250dc"/></svg>
      <svg width="30" height="30" viewBox="0 0 30 30" style="position:absolute;left:-15px;top:-15px;filter:drop-shadow(0 2px 3px rgba(0,0,0,.45))"><path d="M11 2h8v9h9v8h-9v9h-8v-9H2v-8h9z" fill="#1250dc" stroke="#fff" stroke-width="2.5" stroke-linejoin="round"/></svg></div>`;
    const m = L.marker(ll, { zIndexOffset: 500, icon: L.divIcon({ className: '', iconSize: [0, 0], popupAnchor: [0, -18], html }) });
    if (popup) m.bindPopup(popup);
    return m;
  }

  /* ---------- Lên kế hoạch theo bán kính ---------- */
  // Lấy đường thật quanh shop từ OpenStreetMap (không lấy cao tốc, ngõ cụt nội bộ, đường cấm xe đạp)
  async function fetchRoads(center, radius, mainOnly) {
    const types = mainOnly ? 'trunk|primary|secondary|tertiary' : 'trunk|primary|secondary|tertiary|unclassified|residential|living_street';
    const q = `[out:json][timeout:60];way["highway"~"^(${types})(_link)?$"]["access"!~"^(private|no)$"]["bicycle"!="no"](around:${radius},${center[0]},${center[1]});(._;>;);out body;`;
    for (const url of ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter']) {
      try {
        const r = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: q }), signal: AbortSignal.timeout(60000) });
        if (r.ok) return (await r.json()).elements;
      } catch (e) { /* thử máy chủ tiếp theo */ }
    }
    throw new Error('Không tải được dữ liệu đường. Kiểm tra mạng rồi thử lại sau một phút.');
  }

  // Hàng đợi ưu tiên nhỏ nhất, phần tử dạng [khoảng cách, nút]
  function heapPush(h, x) {
    let i = h.length; h.push(x);
    while (i) { const p = (i - 1) >> 1; if (h[p][0] <= x[0]) break; h[i] = h[p]; i = p; }
    h[i] = x;
  }
  function heapPop(h) {
    const top = h[0], x = h.pop();
    if (h.length) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= h.length) break;
        if (c + 1 < h.length && h[c + 1][0] < h[c][0]) c++;
        if (h[c][0] >= x[0]) break;
        h[i] = h[c]; i = c;
      }
      h[i] = x;
    }
    return top;
  }

  // Chia các đường trong bán kính thành nhiều buổi, mỗi buổi đi từ shop rồi về shop, dài tối đa maxM mét.
  // Tôn trọng đường một chiều. Trả về { trips: [{path, meters}], streetM: tổng chiều dài đường, coveredM: phần được đi qua }
  function planRoutes(elements, center, radius, maxM) {
    const pos = new Map(elements.filter(e => e.type === 'node').map(e => [e.id, [e.lat, e.lon]]));
    const out = new Map(), back = new Map(), streets = new Map();
    const link = (map, a, e) => { if (!map.has(a)) map.set(a, []); map.get(a).push(e); };
    for (const w of elements) {
      if (w.type !== 'way') continue;
      const t = w.tags || {};
      const one = t['oneway:bicycle'] === 'no' ? 0 : t.oneway === '-1' ? -1 : ['yes', 'true', '1'].includes(t.oneway) || t.junction === 'roundabout' ? 1 : 0;
      for (let i = 1; i < w.nodes.length; i++) {
        const a = w.nodes[i - 1], b = w.nodes[i], p = pos.get(a), q = pos.get(b);
        if (!p || !q || dist(center, p) > radius || dist(center, q) > radius) continue;
        const len = dist(p, q), key = a < b ? a + '_' + b : b + '_' + a;
        streets.set(key, { a, b, len, name: t.name });
        const add = (u, v) => { link(out, u, { to: v, len, key }); link(back, v, { to: u, len, key }); };
        if (one >= 0) add(a, b);
        if (one <= 0) add(b, a);
      }
    }
    const reach = (graph, s) => { const seen = new Set([s]), stack = [s]; while (stack.length) for (const e of graph.get(stack.pop()) || []) if (!seen.has(e.to)) { seen.add(e.to); stack.push(e.to); } return seen; };
    // Chọn nút gần shop nhất mà từ đó đi ra rồi quay về được nhiều đường nhất
    const near = [...out.keys()].sort((a, b) => dist(center, pos.get(a)) - dist(center, pos.get(b)));
    let start = null, area = new Set();
    const tried = new Set();
    for (const n of near) {
      if (tried.has(n)) continue;
      const rev = reach(back, n), loop = new Set([...reach(out, n)].filter(x => rev.has(x)));
      loop.forEach(x => tried.add(x));
      if (loop.size > area.size) { start = n; area = loop; }
      if (area.size > out.size / 2) break;
    }
    const todo = new Set([...streets].filter(([, s]) => area.has(s.a) && area.has(s.b)).map(([k]) => k));
    const streetM = [...streets.values()].reduce((s, x) => s + x.len, 0);
    const coveredM = [...todo].reduce((s, k) => s + streets.get(k).len, 0);
    if (!todo.size) return { trips: [], streetM, coveredM: 0, names: [] };
    // Tên các đường sẽ đi qua, đường dài xếp trước
    const byName = new Map();
    todo.forEach(k => { const s = streets.get(k); if (s.name) byName.set(s.name, (byName.get(s.name) || 0) + s.len); });
    const names = [...byName].sort((a, b) => b[1] - a[1]).map(x => x[0]);

    // Đường ngắn nhất từ mọi nút về shop
    const home = new Map([[start, { d: 0 }]]), hh = [[0, start]];
    while (hh.length) {
      const [d, u] = heapPop(hh);
      if (d > home.get(u).d) continue;
      for (const e of back.get(u) || []) {
        if (!area.has(e.to)) continue;
        const nd = d + e.len, old = home.get(e.to);
        if (!old || nd < old.d) { home.set(e.to, { d: nd, next: u, key: e.key }); heapPush(hh, [nd, e.to]); }
      }
    }
    // Từ nút hiện tại, tìm đoạn đường chưa đi gần nhất
    function nearest(from) {
      const best = new Map([[from, { d: 0 }]]), h = [[0, from]];
      while (h.length) {
        const [d, u] = heapPop(h);
        if (d > best.get(u).d) continue;
        const edge = (out.get(u) || []).find(e => todo.has(e.key) && area.has(e.to));
        if (edge) {
          const steps = [edge];
          for (let n = u; n !== from; n = best.get(n).prev) steps.unshift(best.get(n).edge);
          return { steps, d: d + edge.len };
        }
        for (const e of out.get(u) || []) {
          if (!area.has(e.to)) continue;
          const nd = d + e.len, old = best.get(e.to);
          if (!old || nd < old.d) { best.set(e.to, { d: nd, prev: u, edge: e }); heapPush(h, [nd, e.to]); }
        }
      }
      return null;
    }

    const trips = [];
    let cur = start, nodes = [start], meters = 0;
    function finish() {
      for (let n = cur; n !== start;) { const s = home.get(n); todo.delete(s.key); n = s.next; nodes.push(n); }
      trips.push({ path: nodes.map(n => pos.get(n)), meters: meters + home.get(cur).d });
      cur = start; nodes = [start]; meters = 0;
    }
    while (todo.size && trips.length < 100) {
      const next = nearest(cur);
      if (!next) break;
      const end = next.steps[next.steps.length - 1].to;
      if (meters > 0 && meters + next.d + home.get(end).d > maxM) { finish(); continue; }
      for (const e of next.steps) { todo.delete(e.key); nodes.push(e.to); }
      meters += next.d; cur = end;
    }
    if (meters > 0) finish();
    const missed = [...todo].reduce((s, k) => s + streets.get(k).len, 0);
    return { trips, streetM, coveredM: coveredM - missed, names };
  }
  // Các mốc đánh số cách đều trên tuyến để người dẫn đường biết đi chỗ nào trước
  function milestones(path, every = 1000) {
    const marks = [[...path[0], 'Xuất phát']];
    let run = 0;
    for (let i = 1; i < path.length; i++) {
      run += dist(path[i - 1], path[i]);
      if (run >= every) { marks.push([...path[i], '']); run = 0; }
    }
    marks.push([...path[path.length - 1], 'Kết thúc']);
    return marks;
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
      async resolveLink() { return null; },
      async routes() { return db().routes.slice().reverse(); },
      async addRoute(r) { const d = db(), row = { ...r, id: id(), code: newCode() }; d.routes.push(row); save(d); return row; },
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
      // Link rút gọn (maps.app.goo.gl): nhờ hàm dynamic-responder đã cài cho app treo phướn
      async resolveLink(url) {
        if (!/^https?:\/\/(maps\.app\.goo\.gl\/|goo\.gl\/maps\/)/i.test(url)) return null;
        const data = ok(await sb.functions.invoke('dynamic-responder', { body: { urls: [url] } }));
        return (data && data.results && data.results[url]) || null;
      },
      async routes() { return ok(await sb.from('rs_routes').select('*').order('created_at', { ascending: false })); },
      async addRoute(r) { return ok(await sb.from('rs_routes').insert({ ...r, code: newCode() }).select().single()); },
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

  function baseMap(el) {
    const m = L.map(el);
    // OpenStreetMap chặn (lỗi 403) khi mở file thẳng từ máy vì không biết trang nào đang gọi, lúc đó dùng bản đồ của Esri
    const street = (location.protocol === 'file:'
      ? L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: 'Bản đồ © Esri' })
      : L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap', referrerPolicy: 'strict-origin-when-cross-origin' }));
    // Mặc định xem ảnh vệ tinh, muốn xem đường phố thì đổi ở nút góc trên bên phải
    const sat = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, maxNativeZoom: 18, attribution: 'Ảnh vệ tinh © Esri' }).addTo(m);
    L.control.layers({ 'Đường phố': street, 'Vệ tinh': sat }).addTo(m);
    return m;
  }
  // Vẽ tuyến được giao: các chấm đỏ đánh số 1, 2, 3... nối với nhau bằng đường đỏ
  // points: [[lat, lng, ghi chú]]; tuyến cũ không có thì chỉ đánh dấu A và B
  function drawRoute(layer, path, points, weight = 4) {
    L.polyline(path, { color: '#dc2626', weight, opacity: .85, interactive: false }).addTo(layer);
    const list = points && points.length > 1 ? points : [path[0], path[path.length - 1]];
    list.forEach((p, i) => {
      const t = points && points.length > 1 ? i + 1 : 'AB'[i];
      const m = L.marker([p[0], p[1]], { icon: L.divIcon({ className: '', iconSize: [26, 26], html: `<div class="pin" style="background:#dc2626">${t}</div>` }) }).addTo(layer);
      if (p[2]) m.bindPopup(`<b>Điểm ${t}</b><br>${esc(p[2])}`);
    });
  }

  return { fetchRoads, planRoutes, milestones, rowsToPoints,parseCoords,coordsFromLink, shopHtml, shopMarker, esc, dist, distToPath, pathLength, analyze, fmtDur, fmtDist, fmtTime, demo, api: demo ? demoApi() : supabaseApi(), baseMap, drawRoute };
})();
