'use strict';
/* =========================================================
 * 等高线工坊 · 核心引擎
 * - 高度场（米）雕刻：笔刷 = 逻辑高度的增加/减少
 * - Marching Squares 等高线：陆上等高线 / 水下深度线 / 海平线(0m)
 * - 分层设色 + 山体阴影，海洋之下保留地形（水深分层）
 * - 噪声地形生成（种子/地貌/海洋占比/起伏/尺度）
 * - 画布比例可调（初始 1:1），切换时保留重叠区数据
 * - Pointer Events：单指绘制，双指缩放平移，滚轮缩放
 * ========================================================= */

/* ---------------- 常量与状态 ---------------- */
const CELL = 4;                     // 每格对应的世界像素
const AREA = 160 * 160;             // 参考总格数：切换比例时保持面积不变
const MIN_H = -400, MAX_H = 1600;   // 高度限值（米）

let GW = 160, GH = 160;             // 画布格数，初始比例 1:1
let heights = new Float32Array(GW * GH).fill(-1); // 需求：初始全场 -1m 海洋
window.terrainRev = 1;              // 地形版本号：任何 heights 变化时 +1，图层据此判断是否过期

const worldW = () => GW * CELL;
const worldH = () => GH * CELL;

const state = {
  tool: 'raise',        // raise | lower | smooth | pan
  brushSize: 5,         // 笔刷半径（格）
  brushStr: 14,         // 笔刷强度（米）
  interval: 10,         // 等高距（米）
  showContours: true,
  hover: null,          // 悬停/触摸的世界坐标
};
const cam = { zoom: 1, px: 0, py: 0 }; // 视图：screen = world*zoom + pan

const genOpts = { type: 'island', seaPct: 45, relief: 220, scale: 45, seed: 2024 };

/* ---------------- DOM ---------------- */
const cv = document.getElementById('cv');
const ctx = cv.getContext('2d');
const statsEl = document.getElementById('stats');
const hintEl = document.getElementById('hint');
const legendCv = document.getElementById('legendCv');
const btnUndo = document.getElementById('btnUndo');

/* ---------------- 小工具 ---------------- */
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const lerp = (a, b, t) => a + (b - a) * t;
function H(x, y) { // 越界取边界的采样
  x = x < 0 ? 0 : x >= GW ? GW - 1 : x;
  y = y < 0 ? 0 : y >= GH ? GH - 1 : y;
  return heights[y * GW + x];
}

/* ---------------- 画布比例 ---------------- */
function setupTerrainCanvas() {
  terrainCv.width = GW;
  terrainCv.height = GH;
  timg = tctx.createImageData(GW, GH);
}
function applyAspect(rw, rh) { // 切换画布比例：重建高度场，重叠区数据保留
  if (GW * rh === GH * rw) return;
  const old = heights, oW = GW, oH = GH;
  const k = Math.sqrt(AREA / (rw * rh));   // 保持总格数≈AREA
  GW = Math.max(40, Math.round(k * rw));
  GH = Math.max(40, Math.round(k * rh));
  heights = new Float32Array(GW * GH).fill(-1); // 新增区域为 -1m 海洋
  const cy = Math.min(oH, GH), cx = Math.min(oW, GW);
  for (let y = 0; y < cy; y++)
    for (let x = 0; x < cx; x++) heights[y * GW + x] = old[y * oW + x];
  History.clear();                                 // 尺寸不同的快照不可回放
  window.terrainRev++;
  if (window.Layers) Layers.onAspectChanged();
  setupTerrainCanvas();
  fitView();
  dirty();
}

/* ---------------- 种子噪声（Perlin + fBm） ---------------- */
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function makePerlin(seed) {
  const rng = mulberry32(seed >>> 0);
  const perm = [...Array(256).keys()];
  for (let i = 255; i > 0; i--) { const j = (rng() * (i + 1)) | 0; [perm[i], perm[j]] = [perm[j], perm[i]]; }
  const p = new Uint8Array(512);
  for (let i = 0; i < 512; i++) p[i] = perm[i & 255];
  const G = [[1, 1], [-1, 1], [1, -1], [-1, -1], [1, 0], [-1, 0], [0, 1], [0, -1]];
  const fade = t => t * t * t * (t * (t * 6 - 15) + 10);
  const g = (h, x, y) => { const v = G[h & 7]; return v[0] * x + v[1] * y; };
  return function (x, y) {
    const X = Math.floor(x) & 255, Y = Math.floor(y) & 255;
    x -= Math.floor(x); y -= Math.floor(y);
    const u = fade(x), v = fade(y);
    const a = p[X] + Y, b = p[X + 1] + Y;
    return lerp(
      lerp(g(p[a], x, y), g(p[b], x - 1, y), u),
      lerp(g(p[a + 1], x, y - 1), g(p[b + 1], x - 1, y - 1), u),
      v); // ∈ 约[-1,1]
  };
}
function fbm(n, x, y, oct) {
  let a = 1, f = 1, s = 0, norm = 0;
  for (let i = 0; i < oct; i++) { s += a * n(x * f, y * f); norm += a; a *= 0.5; f *= 2; }
  return s / norm;
}
/* 经度方向无缝噪声（全球模式用）：X 与 X±W 等价，t 为未扭曲坐标的混合权重 */
function noiseWrap(n, x, y, W, t) { return lerp(n(x, y), n(x - W, y), t); }
function fbmWrapX(n, x, y, W, oct, t) {
  if (t === undefined) t = x / W;
  let a = 1, f = 1, s = 0, norm = 0;
  for (let i = 0; i < oct; i++) { s += a * noiseWrap(n, x * f, y * f, W * f, t); norm += a; a *= 0.5; f *= 2; }
  return s / norm;
}

/* ---------------- 高度 → 颜色（分层设色） ---------------- */
const WATER_STOPS = [ // 水深分层（海洋之下也有地形）
  [-400, 14, 42, 72], [-250, 21, 58, 96], [-120, 37, 92, 142],
  [-60, 58, 126, 174], [-25, 92, 164, 205], [-8, 148, 206, 226], [0, 188, 224, 233],
];
const LAND_STOPS = [ // 陆地高程分层
  [0, 232, 220, 163], [12, 201, 216, 133], [40, 168, 199, 110], [90, 132, 178, 90],
  [160, 180, 158, 96], [260, 196, 164, 110], [420, 160, 128, 88], [650, 148, 120, 92],
  [900, 178, 166, 154], [1250, 236, 236, 238], [1600, 255, 255, 255],
];
const _rgb = [0, 0, 0];
function rampColor(h) {
  const s = h < 0 ? WATER_STOPS : LAND_STOPS;
  if (h <= s[0][0]) { _rgb[0] = s[0][1]; _rgb[1] = s[0][2]; _rgb[2] = s[0][3]; return _rgb; }
  const last = s[s.length - 1];
  if (h >= last[0]) { _rgb[0] = last[1]; _rgb[1] = last[2]; _rgb[2] = last[3]; return _rgb; }
  for (let i = 0; i < s.length - 1; i++) {
    const a = s[i], b = s[i + 1];
    if (h >= a[0] && h <= b[0]) {
      const t = (h - a[0]) / (b[0] - a[0]);
      _rgb[0] = lerp(a[1], b[1], t); _rgb[1] = lerp(a[2], b[2], t); _rgb[2] = lerp(a[3], b[3], t);
      return _rgb;
    }
  }
  return _rgb;
}

/* ---------------- 地形栅格渲染（离帆布 + 山体阴影） ---------------- */
const terrainCv = document.createElement('canvas');
const tctx = terrainCv.getContext('2d');
let timg = tctx.createImageData(GW, GH);

function renderTerrain() {
  const d = timg.data;
  for (let y = 0; y < GH; y++) {
    for (let x = 0; x < GW; x++) {
      const i = y * GW + x, h = heights[i];
      const gx = H(x + 1, y) - H(x - 1, y);
      const gy = H(x, y + 1) - H(x, y - 1);
      const e = h < 0 ? 0.022 : 0.05;              // 水下阴影更柔和
      const nx = -gx * e, ny = -gy * e;
      const inv = 1 / Math.sqrt(nx * nx + ny * ny + 1);
      // 光来自西北：(-0.48,-0.48,0.734)
      const dot = Math.max(0, (nx * -0.48 + ny * -0.48 + inv * 0.734));
      const shade = 0.72 + 0.5 * dot;
      const r = rampColor(h);
      const o = i * 4;
      d[o] = Math.min(255, r[0] * shade);
      d[o + 1] = Math.min(255, r[1] * shade);
      d[o + 2] = Math.min(255, r[2] * shade);
      d[o + 3] = 255;
    }
  }
  tctx.putImageData(timg, 0, 0);
}

/* ---------------- 等高线（Marching Squares） ---------------- */
function lowerBoundGT(arr, v) { // 第一个 > v 的下标
  let lo = 0, hi = arr.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] > v) hi = m; else lo = m + 1; }
  return lo;
}

function drawContours(c, zoom) {
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < heights.length; i++) { const h = heights[i]; if (h < min) min = h; if (h > max) max = h; }
  const iv = state.interval;
  const levels = [];
  for (let L = Math.ceil(min / iv) * iv; L <= max; L += iv) levels.push(L);
  if (!levels.length) return;

  const pCoast = new Path2D(), pLandMin = new Path2D(), pLandMaj = new Path2D(),
        pDepthMin = new Path2D(), pDepthMaj = new Path2D();
  const majStep = iv * 5;
  const segPath = L => L === 0 ? pCoast
    : L > 0 ? (Math.abs(L) % majStep === 0 ? pLandMaj : pLandMin)
            : (Math.abs(L) % majStep === 0 ? pDepthMaj : pDepthMin);
  const seg = (L, a, b) => { const p = segPath(L); p.moveTo(a[0], a[1]); p.lineTo(b[0], b[1]); };

  for (let y = 0; y < GH - 1; y++) {
    const r0 = y * GW, r1 = r0 + GW;
    for (let x = 0; x < GW - 1; x++) {
      const tl = heights[r0 + x], tr = heights[r0 + x + 1], bl = heights[r1 + x], br = heights[r1 + x + 1];
      let cmin = tl, cmax = tl;
      if (tr < cmin) cmin = tr; else if (tr > cmax) cmax = tr;
      if (bl < cmin) cmin = bl; else if (bl > cmax) cmax = bl;
      if (br < cmin) cmin = br; else if (br > cmax) cmax = br;
      if (cmax <= cmin) continue;
      const x0 = x * CELL, y0 = y * CELL;
      for (let li = lowerBoundGT(levels, cmin); li < levels.length; li++) {
        const L = levels[li];
        if (L >= cmax) break;
        const pts = [];
        if ((tl < L) !== (tr < L)) pts.push([x0 + ((L - tl) / (tr - tl)) * CELL, y0]);          // 上边
        if ((tr < L) !== (br < L)) pts.push([x0 + CELL, y0 + ((L - tr) / (br - tr)) * CELL]);   // 右边
        if ((bl < L) !== (br < L)) pts.push([x0 + ((L - bl) / (br - bl)) * CELL, y0 + CELL]);   // 下边
        if ((tl < L) !== (bl < L)) pts.push([x0, y0 + ((L - tl) / (bl - tl)) * CELL]);          // 左边
        if (pts.length === 2) seg(L, pts[0], pts[1]);
        else if (pts.length === 4) { // 鞍点：按中心值配对
          if ((tl + tr + bl + br) / 4 >= L) { seg(L, pts[0], pts[1]); seg(L, pts[2], pts[3]); }
          else { seg(L, pts[0], pts[3]); seg(L, pts[1], pts[2]); }
        }
      }
    }
  }
  const stroke = (p, style, w) => { c.strokeStyle = style; c.lineWidth = w / zoom; c.lineCap = 'round'; c.stroke(p); };
  stroke(pDepthMin, 'rgba(215,236,250,0.45)', 1);    // 水下普通深度线
  stroke(pDepthMaj, 'rgba(215,236,250,0.8)', 1.7);   // 水下计曲线
  stroke(pLandMin, 'rgba(110,82,52,0.5)', 1);        // 陆上首曲线
  stroke(pLandMaj, 'rgba(92,66,40,0.85)', 1.8);      // 陆上计曲线
  stroke(pCoast, 'rgba(255,255,255,0.55)', 4);       // 海平线白色衬底
  stroke(pCoast, '#0d4f7a', 2.2);                    // 海平线（0m）
}

/* ---------------- 主渲染 ---------------- */
let dirtyFlag = true;
const dirty = () => { dirtyFlag = true; };

function drawWorld(c, zoom) {
  c.imageSmoothingEnabled = true;
  c.imageSmoothingQuality = 'high';
  c.drawImage(terrainCv, 0, 0, worldW(), worldH());
  if (state.showContours) drawContours(c, zoom);
}

function render() {
  renderTerrain();
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cv.width / dpr, cv.height / dpr);
  ctx.setTransform(dpr * cam.zoom, 0, 0, dpr * cam.zoom, dpr * cam.px, dpr * cam.py);
  drawWorld(ctx, cam.zoom);
  ctx.strokeStyle = 'rgba(255,255,255,.18)';
  ctx.lineWidth = 1 / cam.zoom;
  ctx.strokeRect(0, 0, worldW(), worldH());
  if (window.Layers) Layers.drawOver(ctx, cam.zoom);
  drawBrushCursor(ctx);
  updateStats();
}

function drawBrushCursor(c) {
  if (!state.hover || state.tool === 'pan') return;
  if (window.EDIT_MODE && window.EDIT_MODE !== 'terrain') return;
  const r = state.brushSize * CELL;
  c.beginPath();
  c.arc(state.hover.x, state.hover.y, r, 0, Math.PI * 2);
  c.strokeStyle = 'rgba(0,0,0,.55)'; c.lineWidth = 2.5 / cam.zoom; c.stroke();
  c.strokeStyle = 'rgba(255,255,255,.9)'; c.lineWidth = 1.2 / cam.zoom; c.stroke();
}

function updateStats() {
  let min = Infinity, max = -Infinity, oc = 0;
  for (let i = 0; i < heights.length; i++) {
    const h = heights[i];
    if (h < min) min = h; if (h > max) max = h;
    if (h < 0) oc++;
  }
  let txt = `最低 ${min.toFixed(0)}m · 最高 ${max.toFixed(0)}m · 海洋 ${(oc / heights.length * 100).toFixed(0)}% · 画布 ${GW}×${GH}`;
  if (state.hover) {
    const gx = clamp(Math.round(state.hover.x / CELL), 0, GW - 1);
    const gy = clamp(Math.round(state.hover.y / CELL), 0, GH - 1);
    txt += ` · 指针 ${heights[gy * GW + gx].toFixed(1)}m`;
  }
  statsEl.textContent = txt;
}

function loop() { if (dirtyFlag) { render(); dirtyFlag = false; } requestAnimationFrame(loop); }

/* ---------------- 撤销 / 重做（History 定义于 history.js，地形/图层共用） ---------------- */
let strokeBefore = null;
function pushTerrainCmd(before, after) {
  History.push({
    undo: () => { heights.set(before); window.terrainRev++; if (window.Layers) Layers.notifyHeights(); dirty(); },
    redo: () => { heights.set(after); window.terrainRev++; if (window.Layers) Layers.notifyHeights(); dirty(); },
  });
}
function undo() { History.undo(); }
function redo() { History.redo(); }

/* ---------------- 笔刷（高度的增加/减少，单位米） ---------------- */
let strokeChanged = false;
function stamp(wx, wy) {
  const gx = wx / CELL, gy = wy / CELL, r = state.brushSize;
  const x0 = Math.max(0, Math.floor(gx - r)), x1 = Math.min(GW - 1, Math.ceil(gx + r));
  const y0 = Math.max(0, Math.floor(gy - r)), y1 = Math.min(GH - 1, Math.ceil(gy + r));
  const tool = state.tool, sign = tool === 'lower' ? -1 : 1;
  for (let cy = y0; cy <= y1; cy++) {
    for (let cx = x0; cx <= x1; cx++) {
      const dx = cx - gx, dy = cy - gy, d = Math.sqrt(dx * dx + dy * dy);
      if (d > r) continue;
      const t = 1 - d / r, w = t * t * (3 - 2 * t); // 平滑核
      const i = cy * GW + cx;
      if (tool === 'smooth') {
        const avg = (H(cx - 1, cy - 1) + H(cx, cy - 1) + H(cx + 1, cy - 1) +
                     H(cx - 1, cy) + H(cx, cy) + H(cx + 1, cy) +
                     H(cx - 1, cy + 1) + H(cx, cy + 1) + H(cx + 1, cy + 1)) / 9;
        heights[i] = lerp(heights[i], avg, 0.5 * w);
      } else {
        heights[i] = clamp(heights[i] + sign * state.brushStr * w * 0.3, MIN_H, MAX_H);
      }
    }
  }
  strokeChanged = true;
  window.terrainRev++;
  if (window.Layers) Layers.notifyHeights();
  dirty();
}
function strokeTo(w) {
  const last = lastWorld;
  const dist = Math.hypot(w.x - last.x, w.y - last.y);
  const step = Math.max(1, state.brushSize * CELL / 3);
  const n = Math.max(1, Math.ceil(dist / step));
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    stamp(lerp(last.x, w.x, t), lerp(last.y, w.y, t));
  }
  lastWorld = w;
}

/* ---------------- 指针交互（鼠标 + 触摸统一） ---------------- */
const pointers = new Map();
let stroking = false, lastWorld = null, panning = false, panPrev = null, pinch = null;

function localPt(e) {
  const r = cv.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}
function screenToWorld(l) { return { x: (l.x - cam.px) / cam.zoom, y: (l.y - cam.py) / cam.zoom }; }

cv.addEventListener('pointerdown', e => {
  e.preventDefault();
  if (hintEl) hintEl.remove();
  if (window.EDIT_MODE && window.EDIT_MODE !== 'terrain') { if (window.Layers) Layers.onPointer(e, 'down'); return; }
  try { cv.setPointerCapture(e.pointerId); } catch (_) { /* 合成事件/已释放指针时忽略 */ }
  const l = localPt(e);
  pointers.set(e.pointerId, l);
  if (pointers.size === 2) { // 进入双指手势：取消笔划
    stroking = false; lastWorld = null; strokeChanged = false;
    const arr = [...pointers.values()];
    pinch = {
      d: Math.max(1, Math.hypot(arr[0].x - arr[1].x, arr[0].y - arr[1].y)),
      mid: { x: (arr[0].x + arr[1].x) / 2, y: (arr[0].y + arr[1].y) / 2 },
      zoom: cam.zoom, px: cam.px, py: cam.py,
    };
    return;
  }
  if (state.tool === 'pan') { panning = true; panPrev = l; cv.classList.add('panning'); return; }
  strokeBefore = heights.slice(); strokeChanged = false;
  stroking = true;
  const w = screenToWorld(l);
  lastWorld = w; state.hover = w;
  stamp(w.x, w.y);
});

cv.addEventListener('pointermove', e => {
  if (window.EDIT_MODE && window.EDIT_MODE !== 'terrain') { if (window.Layers) Layers.onPointer(e, 'move'); return; }
  const l = localPt(e);
  if (pointers.has(e.pointerId)) pointers.set(e.pointerId, l);
  state.hover = screenToWorld(l);
  dirty();
  if (pinch && pointers.size >= 2) { // 双指：缩放 + 平移
    const arr = [...pointers.values()];
    const d = Math.max(1, Math.hypot(arr[0].x - arr[1].x, arr[0].y - arr[1].y));
    const mid = { x: (arr[0].x + arr[1].x) / 2, y: (arr[0].y + arr[1].y) / 2 };
    const w0 = { x: (pinch.mid.x - pinch.px) / pinch.zoom, y: (pinch.mid.y - pinch.py) / pinch.zoom };
    cam.zoom = clamp(pinch.zoom * d / pinch.d, 0.15, 10);
    cam.px = mid.x - w0.x * cam.zoom;
    cam.py = mid.y - w0.y * cam.zoom;
    return;
  }
  if (stroking) { strokeTo(screenToWorld(l)); return; }
  if (panning) { cam.px += l.x - panPrev.x; cam.py += l.y - panPrev.y; panPrev = l; dirty(); }
});

function endPointer(e) {
  if (window.EDIT_MODE && window.EDIT_MODE !== 'terrain') { if (window.Layers) Layers.onPointer(e, 'up'); return; }
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinch = null;
  if (stroking) {
    stroking = false; lastWorld = null;
    if (strokeChanged && strokeBefore) pushTerrainCmd(strokeBefore, heights.slice());
    strokeBefore = null; strokeChanged = false;
  }
  if (panning && pointers.size === 0) { panning = false; cv.classList.remove('panning'); }
}
cv.addEventListener('pointerup', endPointer);
cv.addEventListener('pointercancel', endPointer);
cv.addEventListener('pointerleave', () => { if (!stroking && !panning) { state.hover = null; dirty(); } });
cv.addEventListener('contextmenu', e => e.preventDefault());

// #2 失焦/隐藏时兜底：中断进行中的笔划与手势，避免移动端切后台后状态残留
function abortAllPointers() {
  if (window.EDIT_MODE && window.EDIT_MODE !== 'terrain') {
    if (typeof cancelOp === 'function') cancelOp();   // 图层模式：仅取消进行中的操作（不触发虚假坐标）
  }
  if (stroking) {
    if (strokeChanged && strokeBefore) pushTerrainCmd(strokeBefore, heights.slice());
    stroking = false; lastWorld = null; strokeBefore = null; strokeChanged = false;
  }
  if (panning) { panning = false; cv.classList.remove('panning'); }
  pinch = null; pointers.clear();
  dirty();
}
window.addEventListener('blur', abortAllPointers);
document.addEventListener('visibilitychange', () => { if (document.hidden) abortAllPointers(); });

function zoomAt(sx, sy, f) {
  const w = screenToWorld({ x: sx, y: sy });
  cam.zoom = clamp(cam.zoom * f, 0.15, 10);
  cam.px = sx - w.x * cam.zoom;
  cam.py = sy - w.y * cam.zoom;
  dirty();
}
cv.addEventListener('wheel', e => {
  e.preventDefault();
  const l = localPt(e);
  zoomAt(l.x, l.y, e.deltaY < 0 ? 1.18 : 1 / 1.18);
}, { passive: false });

window.addEventListener('keydown', e => {
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  else if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); redo(); }
});

/* ---------------- 视图适配 ---------------- */
let fitted = false;
function fitView() {
  const w = cv.clientWidth || 1, h = cv.clientHeight || 1;
  cam.zoom = Math.min(w / worldW(), h / worldH()) * 0.92;
  cam.px = (w - worldW() * cam.zoom) / 2;
  cam.py = (h - worldH() * cam.zoom) / 2;
  dirty();
}
// #7 选中后地图自动滚到对象：将世界坐标居中（可选缩放），并判断是否已在视口内
function worldInView(wx, wy, margin) {
  const w = cv.clientWidth || 1, h = cv.clientHeight || 1, m = margin || 0;
  const sx = wx * cam.zoom + cam.px, sy = wy * cam.zoom + cam.py;
  return sx >= m && sx <= w - m && sy >= m && sy <= h - m;
}
function centerOnWorld(wx, wy, targetZoom) {
  const w = cv.clientWidth || 1, h = cv.clientHeight || 1;
  if (targetZoom) cam.zoom = clamp(targetZoom, 0.15, 10);
  cam.px = w / 2 - wx * cam.zoom;
  cam.py = h / 2 - wy * cam.zoom;
  dirty();
}
new ResizeObserver(() => {
  const dpr = window.devicePixelRatio || 1;
  cv.width = Math.round(cv.clientWidth * dpr);
  cv.height = Math.round(cv.clientHeight * dpr);
  if (!fitted && cv.clientWidth > 0 && cv.clientHeight > 0) { fitView(); fitted = true; }
  dirty();
}).observe(document.getElementById('stage'));

/* ---------------- 地形生成 ---------------- */
function generate() {
  const genBefore = heights.slice();
  const { type, seaPct, relief, scale, seed } = genOpts;
  const noise = makePerlin(seed);
  const cx = GW / 2, cy = GH / 2;
  const rad = Math.min(cx, cy);     // 归一化半径：按短边计
  let f = 1 / scale;                // 特征尺度（格）
  if (type === 'archipelago') f *= 2.4;
  const vals = new Float32Array(GW * GH);
  if (type === 'world') {
    /* ── 全球大陆：经度无缝环绕 + 多大陆 + 板块山系 + 极地冰盖 ── */
    const warpA = makePerlin((seed + 0x9e37) >>> 0);
    const warpB = makePerlin((seed + 0x1b8735) >>> 0);
    const ridgeN = makePerlin((seed + 1013) >>> 0);
    const f2 = f * 0.55, Wn = GW * f2;          // 更大尺度的大陆轮廓；Wn 为噪声空间经向周期
    for (let y = 0; y < GH; y++) {
      const vy = (y - cy) * f2, lat = y / (GH - 1);
      const polar = Math.pow(Math.abs(lat - 0.5) * 2, 5);  // 0 赤道 → 1 极地
      const cap = lat < 0.5 ? 0.22 : 0.42;                 // 北极弱（格陵兰式），南极强（环状冰盖）
      for (let x = 0; x < GW; x++) {
        const vx = x * f2, t = vx / Wn;
        const wx = fbmWrapX(warpA, vx, vy + 31.7, Wn, 3) * 1.5;  // 域扭曲：大陆轮廓更有机
        const wy = fbmWrapX(warpB, vx, vy + 77.3, Wn, 3) * 1.5;
        let n = fbmWrapX(noise, vx + wx, vy + wy, Wn, 5, t);
        n += polar * cap;                                         // 极地抬升
        let r = 0, a = 1, fr = 1, norm = 0;                       // 板块山系（仅陆内成链）
        for (let o = 0; o < 4; o++) {
          let v = 1 - Math.abs(noiseWrap(ridgeN, vx * 3 * fr, vy * 3 * fr + 7.7, Wn * 3 * fr, t));
          v = v * v; r += v * a; norm += a; a *= 0.55; fr *= 2.1;
        }
        n += (r / norm) * (() => { const t = clamp((n - 0.02) / 0.23, 0, 1); return t * t * (3 - 2 * t); })() * 0.55;
        vals[y * GW + x] = n;
      }
    }
  } else {
    for (let y = 0; y < GH; y++) {
      for (let x = 0; x < GW; x++) {
        const bx = (x - cx) * f, by = (y - cy) * f;
        const d = Math.hypot(x - cx, y - cy) / rad; // 距中心归一化距离
        let n;
        if (type === 'mountain') {   // 山脊噪声
          let r = 0, a = 1, fr = 1, norm = 0;
          for (let o = 0; o < 5; o++) {
            let v = 1 - Math.abs(noise(bx * fr + 7.3, by * fr + 3.1));
            v = v * v; r += v * a; norm += a; a *= 0.55; fr *= 2.1;
          }
          n = r / norm * 1.6 - 0.55;
        } else {
          n = fbm(noise, bx, by, 5);
        }
        if (type === 'island') {     // 岛屿：径向衰减，边缘强制入海
          const fall = clamp(1 - d * d * 1.1, 0, 1);
          n = n * fall + (fall - 1) * 0.6;
        } else if (type === 'continent') { // 大陆：轻微边缘衰减
          const fall = clamp(1.15 - d * d * 0.45, 0.3, 1);
          n *= fall;
        }
        vals[y * GW + x] = n;
      }
    }
  }
  // 用分位数把海平面定在 0m，使海洋占比贴近设定值
  const sorted = Float32Array.from(vals).sort();
  const q = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * seaPct / 100))];
  for (let i = 0; i < heights.length; i++) {
    let h = (vals[i] - q) * relief;
    if (h < 0) h *= 0.55;          // 水下地形平缓一些，便于阅读深度线
    heights[i] = clamp(h, MIN_H, MAX_H);
  }
  pushTerrainCmd(genBefore, heights.slice());
  window.terrainRev++;
  if (window.Layers) Layers.notifyHeights();
  dirty();
}

/* ---------------- 导出 PNG ---------------- */
function exportPNG() {
  const S = 3;
  const off = document.createElement('canvas');
  off.width = worldW() * S;
  off.height = worldH() * S;
  const c = off.getContext('2d');
  c.setTransform(S, 0, 0, S, 0, 0);
  drawWorld(c, S);
  if (window.Layers) Layers.drawOver(c, S, true);
  c.strokeStyle = 'rgba(255,255,255,.3)';
  c.lineWidth = 2 / S;
  c.strokeRect(0, 0, worldW(), worldH());
  const a = document.createElement('a');
  a.download = `contour-map-${Date.now()}.png`;
  a.href = off.toDataURL('image/png');
  a.click();
}

/* ---------------- 图例 ---------------- */
function drawLegend() {
  const dpr = window.devicePixelRatio || 1;
  const W = 86, H = 220;
  legendCv.width = W * dpr; legendCv.height = H * dpr;
  legendCv.style.width = W + 'px'; legendCv.style.height = H + 'px';
  const c = legendCv.getContext('2d');
  c.scale(dpr, dpr);
  const hMin = -300, hMax = 1300, barH = H - 8;
  for (let py = 0; py < barH; py++) {
    const h = hMax - (py / barH) * (hMax - hMin);
    const r = rampColor(h);
    c.fillStyle = `rgb(${r[0] | 0},${r[1] | 0},${r[2] | 0})`;
    c.fillRect(0, 4 + py, 14, 1);
  }
  c.font = '9px system-ui';
  const ticks = [-300, -200, -100, 0, 200, 500, 800, 1100];
  for (const h of ticks) {
    const y = 4 + (hMax - h) / (hMax - hMin) * barH;
    c.strokeStyle = h === 0 ? '#d93025' : 'rgba(95,99,104,.5)';
    c.lineWidth = 1;
    c.beginPath(); c.moveTo(14, y); c.lineTo(19, y); c.stroke();
    c.fillStyle = h === 0 ? '#d93025' : '#5f6368';
    c.fillText(h === 0 ? '海平面 0' : String(h), 22, y + 3);
  }
}

/* ---------------- UI 绑定 ---------------- */
document.getElementById('tools').addEventListener('click', e => {
  const b = e.target.closest('.tool'); if (!b) return;
  state.tool = b.dataset.tool;
  document.querySelectorAll('.tool').forEach(t => t.classList.toggle('active', t === b));
  cv.style.cursor = state.tool === 'pan' ? 'grab' : 'crosshair';
});

document.getElementById('brushSize').addEventListener('input', e => { state.brushSize = +e.target.value; dirty(); });
document.getElementById('brushStr').addEventListener('input', e => {
  state.brushStr = +e.target.value;
  document.getElementById('brushStrVal').textContent = `${state.brushStr} m`;
});
document.getElementById('interval').addEventListener('change', e => {
  state.interval = clamp(parseInt(e.target.value, 10) || 10, 1, 100);
  e.target.value = state.interval;
  dirty();
});
document.getElementById('showContours').addEventListener('change', e => { state.showContours = e.target.checked; dirty(); });
document.getElementById('aspect').addEventListener('change', e => {
  const [rw, rh] = e.target.value.split(',').map(Number);
  applyAspect(rw, rh);
});

btnUndo.addEventListener('click', undo);
const btnRedo = document.getElementById('btnRedo');
btnRedo.addEventListener('click', redo);
History.onChange = () => {
  btnUndo.disabled = History.index < 0;
  btnRedo.disabled = History.index >= History.stack.length - 1;
};
document.getElementById('btnReset').addEventListener('click', () => {
  if (!confirm('确定重置为初始 -1m 海洋？')) return;
  const before = heights.slice();
  heights.fill(-1);
  pushTerrainCmd(before, heights.slice());
  window.terrainRev++;
  if (window.Layers) { Layers.resetCurrents('重置'); Layers.notifyHeights(); }
  dirty();
});
document.getElementById('btnExport').addEventListener('click', exportPNG);
document.getElementById('btnFit').addEventListener('click', fitView);
document.getElementById('zoomIn').addEventListener('click', () => zoomAt(cv.clientWidth / 2, cv.clientHeight / 2, 1.3));
document.getElementById('zoomOut').addEventListener('click', () => zoomAt(cv.clientWidth / 2, cv.clientHeight / 2, 1 / 1.3));

/* 生成面板 */
const genSheet = document.getElementById('genSheet');
const genBackdrop = document.getElementById('genBackdrop');
const openGen = () => { genSheet.classList.remove('hidden'); genBackdrop.classList.remove('hidden'); };
const closeGen = () => { genSheet.classList.add('hidden'); genBackdrop.classList.add('hidden'); };
document.getElementById('btnGenerate').addEventListener('click', openGen);
document.getElementById('gCancel').addEventListener('click', closeGen);
genBackdrop.addEventListener('click', closeGen);

document.getElementById('genType').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  genOpts.type = b.dataset.type;
  document.querySelectorAll('#genType button').forEach(t => t.classList.toggle('active', t === b));
});
const bindRange = (id, key, out, fmt) => {
  const el = document.getElementById(id), o = document.getElementById(out);
  el.addEventListener('input', () => { genOpts[key] = +el.value; o.textContent = fmt(+el.value); });
};
bindRange('gSea', 'seaPct', 'gSeaO', v => v + '%');
bindRange('gRelief', 'relief', 'gReliefO', v => v + ' m');
bindRange('gScale', 'scale', 'gScaleO', v => String(v));
document.getElementById('gSeedRnd').addEventListener('click', () => {
  document.getElementById('gSeed').value = 1 + Math.floor(Math.random() * 999999);
});
document.getElementById('gApply').addEventListener('click', () => {
  // 每次生成自动随机化种子，避免同一参数生成相同地形
  const newSeed = 1 + Math.floor(Math.random() * 999999);
  document.getElementById('gSeed').value = newSeed;
  genOpts.seed = newSeed;
  if (window.Layers) Layers.resetCurrents('重新生成地形');   // 旧洋流坐标对不上新地形
  generate();
  closeGen();
});

/* ---------------- 启动 ---------------- */
setupTerrainCanvas();   // 初始 1:1
drawLegend();
requestAnimationFrame(loop);

/* ---------------- 首屏引导 #6 ---------------- */
(function onboard() {
  const el = document.getElementById('onboard');
  const start = document.getElementById('onboardStart');
  if (!el || !start) return;
  let seen = false;
  try { seen = localStorage.getItem('cms_onboarded') === '1'; } catch (_) { /* 隐私模式忽略 */ }
  if (seen) { el.classList.add('hidden'); return; }
  el.classList.remove('hidden');
  if (hintEl) hintEl.style.display = 'none';        // 引导显示期间隐藏顶部气泡
  start.addEventListener('click', () => {
    el.classList.add('hidden');
    try { localStorage.setItem('cms_onboarded', '1'); } catch (_) { /* ignore */ }
    if (hintEl) { hintEl.style.display = ''; hintEl.remove(); }   // 引导过后不再显示气泡
  }, { once: true });
})();

