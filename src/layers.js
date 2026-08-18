'use strict';
/* =========================================================
 * 图层引擎：赤道/风场/洋流/气候（加载于 app.js 之后）
 * - 赤道折线 → 纬度场（北正南负 ±90°）
 * - 行星风带（边界可拖、每带风速/角度可调）+ 箭头/涡旋/区域笔刷
 * - 风驱洋流（海岸阻挡、科氏偏转、底摩擦、海底地形开关）+ 自定义暖/寒流曲线
 * - 气候：温度（纬度+海拔+洋流异常）、降水（蒸发输送+地形抬升+雨影）、简化柯本分类
 * - 与地形编辑实时联动（去抖重算），移动端友好的粒子动画
 * 依赖: GW GH CELL heights H clamp lerp worldW worldH cam cv dirty
 *       localPt screenToWorld History
 * ========================================================= */

window.EDIT_MODE = 'terrain';

const LS = {
  // 场（allocFields 分配）
  lat: null, windU: null, windV: null, rotD: null, spdD: null,
  cu: null, cvv: null, cuC: null, cvC: null, cuT: null, cvT: null,
  anomSrc: null, anomAdv: null, tempC: null, precip: null, kop: null,
  // 数据
  equator: { pts: null },                       // 赤道折线（世界像素）
  belts: { b1: 30, b2: 60, sT: 8, sW: 11, sP: 6, aT: 0, aW: 0, aP: 0 },
  arrows: [], vortices: [], currents: [], nextId: 1,
  sel: null,                                     // {kind, obj}
  params: { stress: 1, coriolis: 1, friction: 0.02, ekman: 28, bathy: true, particles: true, partK: 3, liveLink: true, rndStr: 1 },
  clim: { layer: 'koppen', opacity: 0.55 },
  brush: { rot: 30, spd: 0.4 },
  subtool: { wind: 'arrow', current: 'draw' },
  live: false,                                   // 拖动中 → 轻量重算
  doneRev: 1,                                    // 管线完成时对应的 terrainRev
  staleUI: false, failCount: 0,                  // 过期标记 / 连续失败计数（防死循环）
};

const IS_MOBILE = ('ontouchstart' in window) || (navigator.maxTouchPoints > 0) || (window.matchMedia && window.matchMedia('(pointer:coarse)').matches);
const NP = IS_MOBILE ? 160 : 320;                  // 洋流粒子数（移动端减半）
const ptX = new Float32Array(NP), ptY = new Float32Array(NP), ptA = new Float32Array(NP), ptP = new Float32Array(NP);
let ptInit = false, lastT = 0;

/* ---------------- 基础工具 ---------------- */
function gIdx(gx, gy) { return gy * GW + gx; }
function cellOf(wx) { return clamp(Math.floor(wx / CELL), 0, GW - 1); }
function cellOfY(wy) { return clamp(Math.floor(wy / CELL), 0, GH - 1); }
function sampleGrid(arr, wx, wy) {               // 双线性（格心对齐）
  let gx = wx / CELL - 0.5, gy = wy / CELL - 0.5;
  gx = clamp(gx, 0, GW - 1.001); gy = clamp(gy, 0, GH - 1.001);
  const x0 = gx | 0, y0 = gy | 0, fx = gx - x0, fy = gy - y0, i = y0 * GW + x0;
  return lerp(lerp(arr[i], arr[i + 1], fx), lerp(arr[i + GW], arr[i + GW + 1], fx), fy);
}
function latAtPoint(wx, wy) { return sampleGrid(LS.lat, wx, wy); }
function smoothstep(a, b, x) { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }
function distToSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1e-9;
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1);
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}
function distToPolyline(px, py, pts) {
  let m = Infinity;
  for (let i = 1; i < pts.length; i++)
    m = Math.min(m, distToSeg(px, py, pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y));
  return m;
}
function simplifyPts(pts, minD) {
  const out = pts.length ? [pts[0]] : [];
  for (const p of pts) {
    const q = out[out.length - 1];
    if (Math.hypot(p.x - q.x, p.y - q.y) >= minD) out.push(p);
  }
  if (out.length < 2 && pts.length) out.push(pts[pts.length - 1]);
  return out;
}
const D2R = Math.PI / 180;

/* ---------------- 场分配 / 画布比例变化 ---------------- */
const climCv = document.createElement('canvas');
const climCtx = climCv.getContext('2d');
let climImg = null;

function allocFields() {
  const n = GW * GH;
  const F = () => new Float32Array(n);
  LS.lat = F(); LS.windU = F(); LS.windV = F(); LS.rotD = F(); LS.spdD = F();
  LS.cu = F(); LS.cvv = F(); LS.cuC = F(); LS.cvC = F(); LS.cuT = F(); LS.cvT = F();
  LS.anomSrc = F(); LS.anomAdv = F(); LS.tempC = F(); LS.precip = F();
  LS.kop = new Uint8Array(n);
  climCv.width = GW; climCv.height = GH;
  climImg = climCtx.createImageData(GW, GH);
  ptInit = false;
}
function clampPt(p) {
  p.x = clamp(p.x, 2, worldW() - 2); p.y = clamp(p.y, 2, worldH() - 2);
  return p;
}
function defaultEquator() {
  LS.equator.pts = [{ x: 0, y: worldH() / 2 }, { x: worldW(), y: worldH() / 2 }];
}
function onAspectChanged() {
  const hadCur = LS.currents.length > 0;
  allocFields();
  LS.equator.pts = LS.equator.pts.map(clampPt);
  LS.arrows.forEach(clampPt); LS.vortices.forEach(clampPt);
  LS.currents.forEach(c => { c.pts = c.pts.map(clampPt); });
  if (hadCur) { LS.currents = []; LS.sel = null; mark('cur'); }
  mark('lat');
}
function resetCurrents(reason) {                 // 重置洋流（并清空选中）
  if (!LS.currents.length) return;
  LS.currents = [];
  LS.sel = null;
  mark('cur');
  renderPanelSafe();
  if (reason) toast('已根据 ' + reason + ' 清空所有洋流', 'warn');
}

/* ---------------- Toast 提示系统 ---------------- */
let toastEl = null, toastTimer = 0;
function toast(msg, kind) {
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.id = 'toastBox';
    document.body.appendChild(toastEl);
  }
  toastEl.className = 'toast ' + (kind || 'info');
  toastEl.textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { if (toastEl) toastEl.classList.add('hide'); }, 3000);
}

/* ---------------- 重算管线（去抖联动 + 版本校验 + 异常保护） ---------------- */
const need = { lat: true, wind: true, cur: true, clim: true };
let runTimer = 0;
function mark(k) { need[k] = true; scheduleRun(); }
function scheduleRun() {
  if (LS.failCount >= 3) return;                 // 持续失败时停止自动重试，等待手动「刷新」
  clearTimeout(runTimer);
  runTimer = setTimeout(runPipeline, LS.live ? 130 : 240);
}
function runPipeline() {
  const rev0 = window.terrainRev;                // 记录本次计算对应的地形版本
  LS.running = true;
  const t0 = performance.now();
  try {
    if (need.lat) { computeLat(); need.lat = false; need.wind = true; }
    if (need.wind) { computeWind(); need.wind = false; need.cur = need.clim = true; }
    if (need.cur) { solveCurrents(); splatCustoms(); need.cur = false; need.clim = true; }
    // 气候计算耗时最久，若已超时则跳过本轮（下帧由 syncIfStale 补算），避免卡退
    if (need.clim && performance.now() - t0 < (IS_MOBILE ? 250 : 400)) {
      advectAnomaly(); computeClimate(); recolorClimate(); need.clim = false;
    }
    // 只有全部计算完成才更新版本号；气候被跳过则保持 stale，下帧补算
    if (!need.clim) LS.doneRev = rev0;
    LS.failCount = 0;
    // 渲染后：检测每条洋流是否被地形阻断，标记 blocked 并提示
    for (const c of LS.currents) {
      if (c.pts.length < 2) { c.blocked = true; continue; }
      let blocked = false, firstLand = null;
      for (let i = 1; i < c.pts.length && !blocked; i++) {
        const a = c.pts[i - 1], b = c.pts[i];
        const segLen = Math.hypot(b.x - a.x, b.y - a.y);
        const steps = Math.max(2, Math.ceil(segLen / 4));
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          const gi = cellOfY(lerp(a.y, b.y, t)) * GW + cellOf(lerp(a.x, b.x, t));
          if (heights[gi] >= 0) { blocked = true; firstLand = i; break; }
        }
      }
      const wasBlocked = !!c.blocked;
      c.blocked = blocked;
      c.blockAt = firstLand;
      if (blocked && !wasBlocked) toast('「洋流 #' + c.id + '」被地形阻断，将不参与气候计算', 'warn');
    }
  } catch (err) {
    LS.failCount++;
    console.error('[图层] 重算失败(' + LS.failCount + '/3)：', err);
  } finally {
    LS.running = false;
    updateStaleUI();
    dirty();
  }
}
function updateStaleUI() {
  const stale = LS.doneRev !== window.terrainRev;
  if (stale !== LS.staleUI) {
    LS.staleUI = stale;
    if (window.EDIT_MODE && window.EDIT_MODE !== 'terrain') buildModeBar();
  }
}
function syncIfStale() {                          // 渲染时兜底校验：即使去抖定时器丢失也能补算
  updateStaleUI();
  if (LS.doneRev === window.terrainRev || LS.running) return;
  if (need.lat || need.wind || need.cur || need.clim) return;   // 已排队
  if (!LS.params.liveLink || LS.failCount >= 3) return;
  need.cur = need.clim = true;
  scheduleRun();
}
function refreshPipeline() {                      // 手动刷新：全量强制重算（绕过去抖与失败计数）
  LS.failCount = 0;
  need.lat = need.wind = need.cur = need.clim = true;
  clearTimeout(runTimer);
  runPipeline();
}
function notifyHeights() {
  if (!LS.params.liveLink) { dirty(); updateStaleUI(); return; }  // 关闭实时联动：仅标记过期
  need.cur = need.clim = true;
  scheduleRun();
}

/* ---------------- 赤道 → 纬度场 ---------------- */
function normalizeEquator() {
  const pts = LS.equator.pts;
  if (pts.length < 2) defaultEquator();
  let dx = 0;
  for (let i = 1; i < pts.length; i++) dx += pts[i].x - pts[i - 1].x;
  if (dx < 0) pts.reverse();                     // 统一自西向东，保证北为正
}
function computeLat() {
  normalizeEquator();
  const pts = LS.equator.pts, pole = worldH() / 2;
  const segs = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    segs.push([a.x, a.y, b.x - a.x, b.y - a.y]);
  }
  for (let cy = 0; cy < GH; cy++) {
    const py = (cy + 0.5) * CELL;
    for (let cx = 0; cx < GW; cx++) {
      const px = (cx + 0.5) * CELL;
      let best = Infinity, sgn = 1;
      for (let s = 0; s < segs.length; s++) {
        const g = segs[s];
        const t = clamp(((px - g[0]) * g[2] + (py - g[1]) * g[3]) / (g[2] * g[2] + g[3] * g[3] || 1e-9), 0, 1);
        const qx = px - g[0] - t * g[2], qy = py - g[1] - t * g[3];
        const d = qx * qx + qy * qy;
        if (d < best) {
          best = d;
          const cross = g[2] * (py - g[1]) - g[3] * (px - g[0]);
          sgn = cross < 0 ? 1 : -1;              // 折线左侧(北)为正
        }
      }
      LS.lat[cy * GW + cx] = sgn * Math.min(1, Math.sqrt(best) / pole) * 90;
    }
  }
}
function offsetCurve(latDeg) {                   // 等纬线（沿赤道法线偏移）
  const pts = LS.equator.pts, d = latDeg / 90 * (worldH() / 2), out = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    let nx = b.y - a.y, ny = -(b.x - a.x);
    const l = Math.hypot(nx, ny) || 1;
    out.push({ x: pts[i].x + nx / l * d, y: pts[i].y + ny / l * d });
  }
  return out;
}

/* ---------------- 风场 ---------------- */
const CT = Math.cos(20 * D2R), ST = Math.sin(20 * D2R);
function beltVecs(lat) {                          // 行星风带基础矢量（u 东、v 南）
  const a = Math.abs(lat), sgn = lat >= 0 ? 1 : -1, B = LS.belts;
  const wT = 1 - smoothstep(B.b1 - 5, B.b1 + 5, a);
  const wW = smoothstep(B.b1 - 5, B.b1 + 5, a) * (1 - smoothstep(B.b2 - 5, B.b2 + 5, a));
  const wP = smoothstep(B.b2 - 5, B.b2 + 5, a);
  // 信风(向西+向赤) 西风(向东+向极) 极地东风(向西+向极)
  let u = wT * B.sT * -CT + wW * B.sW * CT + wP * B.sP * -CT;
  let v = wT * B.sT * sgn * ST + wW * B.sW * -sgn * ST * 0.9 + wP * B.sP * -sgn * ST * 0.5;
  // 每带角度修正
  const ang = (wT * B.aT + wW * B.aW + wP * B.aP) / (wT + wW + wP || 1) * D2R;
  const ca = Math.cos(ang), sa = Math.sin(ang);
  const u2 = u * ca - v * sa, v2 = u * sa + v * ca;
  // 赤道无风带衰减
  const calm = 1 - 0.65 * Math.exp(-(lat / 6) * (lat / 6));
  return [u2 * calm, v2 * calm];
}
function computeWind() {
  const n = GW * GH;
  for (let i = 0; i < n; i++) {
    const lat = LS.lat[i];
    const bv = beltVecs(lat);
    let u = bv[0], v = bv[1];
    const px = (i % GW + 0.5) * CELL, py = ((i / GW | 0) + 0.5) * CELL;
    // 局部箭头
    for (const a of LS.arrows) {
      const dx = px - a.x, dy = py - a.y, r2 = a.r * a.r;
      const g = Math.exp(-(dx * dx + dy * dy) / (r2 * 0.5));
      if (g > 0.01) { u += Math.cos(a.ang) * a.str * g; v += Math.sin(a.ang) * a.str * g; }
    }
    // 涡旋（切向环绕，dir=+1 为屏幕逆时针 = 北半球气旋视觉）
    for (const vo of LS.vortices) {
      const dx = px - vo.x, dy = py - vo.y, r2 = vo.r * vo.r, d = Math.hypot(dx, dy);
      if (d < vo.r * 2.3 && d > 0.001) {
        const g = Math.exp(-(dx * dx + dy * dy) / (r2 * 0.5)) * vo.str;
        u += (dy / d) * g * vo.dir;
        v += (-dx / d) * g * vo.dir;
      }
    }
    // 区域笔刷：旋转 + 风速缩放
    const th = LS.rotD[i], k = 1 + LS.spdD[i];
    const c = Math.cos(th), s = Math.sin(th);
    LS.windU[i] = (u * c - v * s) * k;
    LS.windV[i] = (u * s + v * c) * k;
  }
}
function stampRegion(wx, wy, r, kind) {           // kind: 'rot' | 'spd'
  const gx = wx / CELL, gy = wy / CELL, R = r / CELL;
  const x0 = Math.max(0, Math.floor(gx - R)), x1 = Math.min(GW - 1, Math.ceil(gx + R));
  const y0 = Math.max(0, Math.floor(gy - R)), y1 = Math.min(GH - 1, Math.ceil(gy + R));
  for (let cy = y0; cy <= y1; cy++) for (let cx = x0; cx <= x1; cx++) {
    const dx = cx - gx, dy = cy - gy, d = Math.sqrt(dx * dx + dy * dy);
    if (d > R) continue;
    const w = 1 - d / R, k = w * w * (3 - 2 * w), i = cy * GW + cx;
    if (kind === 'rot') LS.rotD[i] = clamp(LS.rotD[i] + LS.brush.rot * D2R * k * 1.2, -Math.PI, Math.PI);
    else LS.spdD[i] = clamp(LS.spdD[i] + LS.brush.spd * k * 0.8, -0.9, 1.5);
  }
}

/* ---------------- 洋流 ---------------- */
function solveCurrents() {
  const N = IS_MOBILE ? (LS.live ? 12 : 22) : (LS.live ? 24 : 36);
  const u = LS.cu, v = LS.cvv, wU = LS.windU, wV = LS.windV, lat = LS.lat;
  const { stress, coriolis, friction, bathy, ekman } = LS.params;
  const ek = ekman * D2R;
  const n = GW * GH;
  // 掩膜
  for (let i = 0; i < n; i++) u[i] = v[i] = 0;
  for (let it2 = 0; it2 < N; it2++) {
    for (let cy = 0; cy < GH; cy++) {
      const py = (cy + 0.5) * CELL;
      for (let cx = 0; cx < GW; cx++) {
        const i = cy * GW + cx;
        if (heights[i] >= 0) continue;           // 陆地
        // 风应力目标（科氏 Ekman 偏转：北半球向右）
        const sgn = lat[i] >= 0 ? 1 : -1;
        const a = ek * sgn, ca = Math.cos(a), sa = Math.sin(a);
        let tu = wU[i] * stress, tv = wV[i] * stress;
        const tu2 = tu * ca - tv * sa, tv2 = tu * sa + tv * ca;
        u[i] += (tu2 - u[i]) * 0.22; v[i] += (tv2 - v[i]) * 0.22;
        // 科氏力持续偏转（北半球顺时针）
        const f = Math.sin(lat[i] * D2R) * 0.13 * coriolis;
        const cf = Math.cos(f), sf = Math.sin(f);
        const uu = u[i] * cf - v[i] * sf, vv = u[i] * sf + v[i] * cf;
        // 底摩擦（浅海增强）
        let fr = friction;
        if (bathy) fr *= 1 + 1.6 * Math.exp(heights[i] / 55);
        u[i] = uu * (1 - fr); v[i] = vv * (1 - fr);
      }
    }
    // 海洋内平滑
    for (let cy = 0; cy < GH; cy++) {
      for (let cx = 0; cx < GW; cx++) {
        const i = cy * GW + cx;
        if (heights[i] >= 0) continue;
        let su = u[i] * 4, sv = v[i] * 4, c = 4;
        if (cx > 0 && heights[i - 1] < 0) { su += u[i - 1]; sv += v[i - 1]; c++; }
        if (cx < GW - 1 && heights[i + 1] < 0) { su += u[i + 1]; sv += v[i + 1]; c++; }
        if (cy > 0 && heights[i - GW] < 0) { su += u[i - GW]; sv += v[i - GW]; c++; }
        if (cy < GH - 1 && heights[i + GW] < 0) { su += u[i + GW]; sv += v[i + GW]; c++; }
        LS.cuT[i] = su / c; LS.cvT[i] = sv / c;   // 借用总量场做缓冲
      }
    }
    for (let i = 0; i < n; i++) { if (heights[i] < 0) { u[i] = LS.cuT[i]; v[i] = LS.cvT[i]; } }
    // 海岸切向化：移除指向陆地的分量
    for (let cy = 0; cy < GH; cy++) {
      for (let cx = 0; cx < GW; cx++) {
        const i = cy * GW + cx;
        if (heights[i] >= 0) continue;
        let nx = 0, ny = 0;
        if (cx > 0 && heights[i - 1] >= 0) nx -= 1;
        if (cx < GW - 1 && heights[i + 1] >= 0) nx += 1;
        if (cy > 0 && heights[i - GW] >= 0) ny -= 1;
        if (cy < GH - 1 && heights[i + GW] >= 0) ny += 1;
        if (nx || ny) {
          const l = Math.hypot(nx, ny);
          nx /= l; ny /= l;
          const d = u[i] * nx + v[i] * ny;
          if (d > 0) { u[i] -= d * nx; v[i] -= d * ny; }
        }
      }
    }
    for (let i = 0; i < n; i++) if (heights[i] >= 0) { u[i] = 0; v[i] = 0; }
  }
}
function splatCustoms() {                         // 自定义洋流曲线 → 速度场 + 温度异常源
  LS.cuC.fill(0); LS.cvC.fill(0); LS.anomSrc.fill(0);
  for (const c of LS.currents) {
    if (c.blocked) continue;                     // 被地形阻断的洋流不参与计算
    const A = c.speed * 5, sig = Math.max(6, c.width / 2);
    for (let s = 1; s < c.pts.length; s++) {
      const a = c.pts[s - 1], b = c.pts[s];
      let tx = b.x - a.x, ty = b.y - a.y;
      const l = Math.hypot(tx, ty) || 1;
      tx /= l; ty /= l;
      const steps = Math.max(1, Math.ceil(l / CELL));
      for (let k = 0; k <= steps; k++) {
        const px = a.x + (b.x - a.x) * k / steps, py = a.y + (b.y - a.y) * k / steps;
        const R = sig * 2.6;
        const gx0 = Math.max(0, Math.floor((px - R) / CELL)), gx1 = Math.min(GW - 1, Math.ceil((px + R) / CELL));
        const gy0 = Math.max(0, Math.floor((py - R) / CELL)), gy1 = Math.min(GH - 1, Math.ceil((py + R) / CELL));
        for (let cy = gy0; cy <= gy1; cy++) for (let cx = gx0; cx <= gx1; cx++) {
          const dx = (cx + 0.5) * CELL - px, dy = (cy + 0.5) * CELL - py;
          const g = Math.exp(-(dx * dx + dy * dy) / (2 * sig * sig));
          if (g < 0.02) continue;
          const i = cy * GW + cx;
          LS.cuC[i] += tx * A * g; LS.cvC[i] += ty * A * g;
          LS.anomSrc[i] += c.anom * g * 0.9;
        }
      }
    }
  }
  for (let i = 0; i < GW * GH; i++) {             // 总量 = 风驱 + 自定义
    LS.cuT[i] = LS.cu[i] + LS.cuC[i];
    LS.cvT[i] = LS.cvv[i] + LS.cvC[i];
  }
}
function advectAnomaly() {                        // 洋流温度异常向下游扩散（雨影/增温效果）
  const src = LS.anomSrc, adv = LS.anomAdv, u = LS.cuT, v = LS.cvT;
  const n = GW * GH, L = 2.2;                     // 回溯步长（格）
  adv.set(src);
  const IT = IS_MOBILE ? (LS.live ? 12 : 22) : (LS.live ? 22 : 40);
  for (let it = 0; it < IT; it++) {
    for (let cy = 0; cy < GH; cy++) {
      for (let cx = 0; cx < GW; cx++) {
        const i = cy * GW + cx;
        if (heights[i] >= 0) { adv[i] *= 0.94; continue; }
        const sp = Math.hypot(u[i], v[i]) || 1;
        const bx = (cx + 0.5 - u[i] / sp * L) * CELL, by = (cy + 0.5 - v[i] / sp * L) * CELL;
        adv[i] = lerp(adv[i], sampleGrid(adv, bx, by), 0.2) * 0.996;
      }
    }
  }
  // 向沿岸陆地轻微渗透
  for (let p = 0; p < 2; p++) {
    for (let cy = 1; cy < GH - 1; cy++) for (let cx = 1; cx < GW - 1; cx++) {
      const i = cy * GW + cx;
      if (heights[i] < 0) continue;
      LS.tempC[i] = 0;                            // 借用温度场缓冲
      const s = adv[i - 1] + adv[i + 1] + adv[i - GW] + adv[i + GW];
      LS.tempC[i] = s * 0.25;
    }
    if (p === 0) for (let i = 0; i < n; i++) if (heights[i] >= 0) adv[i] = lerp(adv[i], LS.tempC[i], 0.5);
  }
}

/* ---------------- 气候 ---------------- */
function computeClimate() {
  const n = GW * GH;
  const T = LS.tempC, P = LS.precip, K = LS.kop, lat = LS.lat;
  // 降水潜势随纬度（ITCZ / 副热带干 / 中纬风暴带 / 极地）
  const pot = L => 1.05 * Math.exp(-(L * L) / 49)
    + 0.62 * Math.exp(-((Math.abs(L) - 52) * (Math.abs(L) - 52)) / 169)
    + 0.15 * Math.exp(-((Math.abs(L) - 88) * (Math.abs(L) - 88)) / 100)
    - 0.28 * Math.exp(-((Math.abs(L) - 30) * (Math.abs(L) - 30)) / 81);
  // 1) 温度
  for (let i = 0; i < n; i++) {
    const a = Math.abs(lat[i]) / 90;
    let t = 29 - 46 * Math.pow(Math.sin(a * Math.PI / 2), 1.7);
    if (heights[i] < 0) t = lerp(t, 16, 0.12);    // 海洋热惯性
    else t -= Math.max(0, heights[i]) * 0.0075;   // 垂直递减率：地形对气候影响加强
    t += (heights[i] < 0 ? LS.anomAdv[i] * 0.95 : LS.anomAdv[i] * 0.6);   // 洋流温度异常影响加强
    T[i] = t;
  }
  // 2) 降水：蒸发(海洋) → 风输送 → 地形抬升/雨影
  const m = LS.windU, mm = LS.windV;              // 风场
  const moist = LS.cuC, acc = LS.cvC;             // 借用自定义洋流数组做缓冲
  moist.fill(0); acc.fill(0);
  const ITER = IS_MOBILE ? (LS.live ? 8 : 14) : (LS.live ? 14 : 22);
  for (let it = 0; it < ITER; it++) {
    for (let cy = 0; cy < GH; cy++) {
      for (let cx = 0; cx < GW; cx++) {
        const i = cy * GW + cx;
        const ocean = heights[i] < 0;
        // 上风采样（输送系数提高，让水汽能深入内陆）
        const sp = Math.hypot(m[i], mm[i]);
        if (sp > 0.5) {
          const bx = (cx + 0.5 - m[i] / sp * 2.5) * CELL, by = (cy + 0.5 - mm[i] / sp * 2.5) * CELL;
          moist[i] = lerp(moist[i], sampleGrid(moist, bx, by), 0.45);
        }
        if (ocean) {
          // 海洋蒸发：温度越高蒸发越强，降水潜势越高蒸发越多
          const e = (0.9 + 0.7 * Math.max(0, pot(lat[i]))) * clamp((T[i] + 5) / 28, 0.1, 1.6);
          moist[i] = Math.max(moist[i], e);
          moist[i] *= 0.998;
        } else {
          moist[i] *= 0.985;                      // 陆地水汽衰减放慢，让水汽深入内陆
        }
        let pr = moist[i] * Math.max(0, pot(lat[i])) * 0.18;   // 对流/锋面降水（系数略增）
        if (!ocean) {                                          // 地形抬升（迎风坡多雨）
          const gx = H(cx + 1, cy) - H(cx - 1, cy), gy = H(cx, cy + 1) - H(cx, cy - 1);
          const lift = Math.max(0, (m[i] * gx + mm[i] * gy)) * 0.025;   // 地形抬升系数提升，海陆都生效
          pr += moist[i] * Math.min(0.85, lift);
        }
        acc[i] += pr;
        moist[i] = Math.max(0, moist[i] - pr * 0.3);           // 降水耗水（降低，保留更多水汽输向内陆）
      }
    }
  }
  for (let i = 0; i < n; i++) P[i] = clamp(acc[i] / ITER * 5200, 0, 4500);
  // 3) 简化柯本分类（干旱阈值略降低）
  for (let i = 0; i < n; i++) {
    const ocean = heights[i] < 0;
    if (ocean) { K[i] = 0; continue; }
    const t = T[i], p = P[i];
    const Pd = 8 * t + 110, Ps = 8 * t + 310;   // 干旱/半干/湿润阈值降低，更易判为湿润
    if (t < -10) K[i] = 12;                       // EF 冰原
    else if (t < 0) K[i] = 11;                    // ET 苔原
    else if (p < Pd) K[i] = t > 17 ? 3 : 4;       // BW 沙漠
    else if (p < Ps) K[i] = t > 17 ? 5 : 6;       // BS 草原
    else if (t >= 18.5) K[i] = p >= 1500 ? 1 : 2; // Af / Aw
    else if (t >= 10) K[i] = p >= 800 ? 7 : 8;    // Cf / Cs
    else K[i] = p >= 250 ? 9 : 10;                // Dfc / Dsc
  }
}

/* ---------------- 气候着色 ---------------- */
const KOP_INFO = [
  [0, '海洋', '#60849e'],
  [1, 'Af 热带雨林', '#0e7a3a'], [2, 'Aw 热带草原', '#9ec54f'],
  [3, 'BWh 热带沙漠', '#e8b766'], [4, 'BWk 温带荒漠', '#cfa963'],
  [5, 'BSh 热带草原(干)', '#d3c26a'], [6, 'BSk 温带草原(干)', '#b9bd74'],
  [7, 'Cf 温带湿润', '#58ad5a'], [8, 'Cs 地中海式', '#a5c47a'],
  [9, 'Dfc 亚寒带针叶林', '#3f8f8f'], [10, 'Dsc 亚寒带(干)', '#7fa3a0'],
  [11, 'ET 苔原', '#9fb6c6'], [12, 'EF 冰原', '#eef3f7'],
];
function hexRGB(hex) { return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)]; }
// #24 图例颜色一致性校验：渲染所用色值必须能被解析且与图例同源
function validateLegendColors() {
  let ok = true;
  for (const [, name, col] of KOP_INFO) {
    if (!/^#[0-9a-fA-F]{6}$/.test(col)) { console.warn('[图例] 颜色非法:', name, col); ok = false; continue; }
    const [r, g, b] = hexRGB(col);
    if (r == null || g == null || b == null) { console.warn('[图例] 解析失败:', name, col); ok = false; }
  }
  for (const [stops, name] of [[TEMP_STOPS, '温度'], [PRE_STOPS, '降水']]) {
    for (const s of stops) if (s.length < 4) { console.warn('[图例] 色标不完整:', name); ok = false; }
    for (let i = 1; i < stops.length; i++) if (stops[i][0] <= stops[i - 1][0]) { console.warn('[图例] 色标非单调:', name, stops[i][0]); ok = false; }
  }
  return ok;
}
const TEMP_STOPS = [[-30,45,62,190],[-10,80,140,225],[0,120,190,235],[10,176,214,222],[20,240,219,150],[30,244,168,80],[40,214,62,42]];
const PRE_STOPS = [[0,201,161,95],[250,209,197,106],[800,120,180,110],[1600,54,130,170],[3000,23,63,140]];
function rampStops(stops, v, out) {
  if (v <= stops[0][0]) { out[0] = stops[0][1]; out[1] = stops[0][2]; out[2] = stops[0][3]; return; }
  const L = stops[stops.length - 1];
  if (v >= L[0]) { out[0] = L[1]; out[1] = L[2]; out[2] = L[3]; return; }
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i], b = stops[i + 1];
    if (v >= a[0] && v <= b[0]) {
      const t = (v - a[0]) / (b[0] - a[0]);
      out[0] = lerp(a[1], b[1], t); out[1] = lerp(a[2], b[2], t); out[2] = lerp(a[3], b[3], t);
      return;
    }
  }
}
const _c = [0, 0, 0];
function recolorClimate() {
  const d = climImg.data, layer = LS.clim.layer;
  const n = GW * GH;
  for (let i = 0; i < n; i++) {
    const ocean = heights[i] < 0;
    let r = 0, g = 0, b = 0, a = ocean ? 55 : 205;
    if (layer === 'temp') { rampStops(TEMP_STOPS, LS.tempC[i], _c); r = _c[0]; g = _c[1]; b = _c[2]; }
    else if (layer === 'precip') { rampStops(PRE_STOPS, LS.precip[i], _c); r = _c[0]; g = _c[1]; b = _c[2]; }
    else {
      const k = LS.kop[i];
      const col = KOP_INFO[ocean ? 0 : k][2];     // #24 海洋与陆地均取自 KOP_INFO，与图例同源
      const rgb = hexRGB(col);
      r = rgb[0]; g = rgb[1]; b = rgb[2];
    }
    const o = i * 4;
    d[o] = r; d[o + 1] = g; d[o + 2] = b; d[o + 3] = a;
  }
  climCtx.putImageData(climImg, 0, 0);
}

/* ---------------- 渲染叠加 ---------------- */
function drawOver(c, zoom, forExport) {
  const mode = window.EDIT_MODE;
  if (mode === 'climate' || mode === 'current') syncIfStale();   // 渲染兜底：地形已变则补算
  // #12 导出 PNG 时：即便当前在地形/风场模式，也叠加已计算的气候层，使导出图包含图层
  if (forExport && mode !== 'climate' && LS.kop && climImg && LS.doneRev === window.terrainRev) {
    c.save();
    c.globalAlpha = LS.clim.opacity * 0.85;
    c.drawImage(climCv, 0, 0, worldW(), worldH());
    c.restore();
  }
  if (mode === 'wind') drawWindLayer(c, zoom, forExport);
  else if (mode === 'current') drawCurrentLayer(c, zoom, forExport);
  else if (mode === 'climate') {
    c.save();
    c.globalAlpha = LS.clim.opacity;
    c.drawImage(climCv, 0, 0, worldW(), worldH());
    c.restore();
  }
  if (!forExport) drawSelection(c, zoom);
}
function drawArrowIcon(c, x, y, ang, len, color, zoom, width) {
  const hx = x + Math.cos(ang) * len, hy = y + Math.sin(ang) * len;
  c.strokeStyle = color; c.lineWidth = (width || 1.6) / zoom; c.lineCap = 'round';
  c.beginPath(); c.moveTo(x - Math.cos(ang) * len * 0.35, y - Math.sin(ang) * len * 0.35); c.lineTo(hx, hy); c.stroke();
  const a1 = ang + 2.6, a2 = ang - 2.6, hs = 6 / zoom;
  c.beginPath();
  c.moveTo(hx + Math.cos(a1) * hs, hy + Math.sin(a1) * hs);
  c.lineTo(hx, hy);
  c.lineTo(hx + Math.cos(a2) * hs, hy + Math.sin(a2) * hs);
  c.stroke();
}
function drawWindLayer(c, zoom, forExport) {
  const sel = findSel();
  // 风带边界（等纬线）
  c.setLineDash([6 / zoom, 5 / zoom]);
  for (const b of [-LS.belts.b2, -LS.belts.b1, LS.belts.b1, LS.belts.b2]) {
    c.strokeStyle = 'rgba(125,211,252,.55)'; c.lineWidth = 1.2 / zoom;
    const cu = offsetCurve(b);
    c.beginPath(); cu.forEach((p, i) => i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)); c.stroke();
  }
  c.setLineDash([]);
  // 赤道
  c.strokeStyle = 'rgba(251,146,60,.95)'; c.lineWidth = 3 / zoom;
  c.beginPath();
  LS.equator.pts.forEach((p, i) => i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y));
  c.stroke();
  if (DS.op === 'equator' && DS.pts) {
    c.strokeStyle = 'rgba(255,255,255,.8)'; c.lineWidth = 2 / zoom;
    c.beginPath(); DS.pts.forEach((p, i) => i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)); c.stroke();
  }
  // 风场箭头网格
  const step = 6;
  c.strokeStyle = 'rgba(255,252,235,.8)';
  for (let cy = 2; cy < GH; cy += step) {
    for (let cx = 2; cx < GW; cx += step) {
      const i = cy * GW + cx;
      const u = LS.windU[i], v = LS.windV[i], sp = Math.hypot(u, v);
      if (sp < 0.8) continue;
      const px = (cx + 0.5) * CELL, py = (cy + 0.5) * CELL;
      const L = Math.min(6 + sp * 1.7, 26);
      drawArrowIcon(c, px, py, Math.atan2(v, u), L / 2, 'rgba(255,252,235,.75)', zoom, 1.3);
    }
  }
  // 箭头特征
  for (const a of LS.arrows) {
    const isSel = sel && sel.kind === 'arrow' && sel.obj === a;
    drawArrowIcon(c, a.x, a.y, a.ang, 8 + a.str * 1.1, isSel ? '#fbbf24' : 'rgba(251,191,36,.9)', zoom, isSel ? 3 : 2);
    c.strokeStyle = isSel ? '#fbbf24' : 'rgba(251,191,36,.4)';
    c.lineWidth = 1 / zoom;
    c.beginPath(); c.arc(a.x, a.y, a.r, 0, Math.PI * 2); c.stroke();
  }
  // 涡旋特征
  for (const vo of LS.vortices) {
    const isSel = sel && sel.kind === 'vortex' && sel.obj === vo;
    c.strokeStyle = isSel ? '#fbbf24' : 'rgba(196,181,253,.85)';
    c.lineWidth = (isSel ? 3 : 2) / zoom;
    c.beginPath(); c.arc(vo.x, vo.y, vo.r * 0.55, 0, Math.PI * 2); c.stroke();
    c.beginPath(); c.arc(vo.x, vo.y, vo.r, 0.28, Math.PI * 1.5); c.stroke();
    const a0 = vo.dir > 0 ? Math.PI * 1.5 : 0.28;
    const ex = vo.x + Math.cos(a0) * vo.r, ey = vo.y + Math.sin(a0) * vo.r;
    drawArrowIcon(c, vo.x + Math.cos(a0) * vo.r * 0.72, vo.y + Math.sin(a0) * vo.r * 0.72,
      a0 + (vo.dir > 0 ? -Math.PI / 2 : Math.PI / 2), 5, isSel ? '#fbbf24' : 'rgba(196,181,253,.95)', zoom, 2);
  }
  if (DS.op === 'arrowDraw' && DS.from) {
    drawArrowIcon(c, DS.from.x, DS.from.y,
      Math.atan2(DS.cur.y - DS.from.y, DS.cur.x - DS.from.x),
      Math.hypot(DS.cur.x - DS.from.x, DS.cur.y - DS.from.y) / 2, '#fff', zoom, 2);
  }
}
function drawCurrentLayer(c, zoom, forExport) {
  const sel = findSel();
  // 自定义洋流曲线
  for (const cur of LS.currents) {
    const isSel = sel && sel.kind === 'current' && sel.obj === cur;
    const warm = cur.anom >= 0;
    const blocked = !!cur.blocked;
    if (blocked) { c.setLineDash([6 / zoom, 5 / zoom]); } else c.setLineDash([]);
    c.strokeStyle = isSel ? '#fff' : blocked ? 'rgba(255,90,90,.85)' : warm ? 'rgba(255,120,80,.9)' : 'rgba(90,160,255,.9)';
    c.lineWidth = (isSel ? 4 : blocked ? 3.2 : 2.6) / zoom;
    c.lineCap = 'round';
    c.beginPath(); cur.pts.forEach((p, i) => i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)); c.stroke();
    // 方向箭头
    const mid = cur.pts[Math.floor(cur.pts.length / 2)], nxt = cur.pts[Math.min(cur.pts.length - 1, Math.floor(cur.pts.length / 2) + 1)];
    drawArrowIcon(c, mid.x, mid.y, Math.atan2(nxt.y - mid.y, nxt.x - mid.x), 8, isSel ? '#fff' : blocked ? '#ff5a5a' : 'rgba(255,255,255,.8)', zoom, 2);
    // 阻断标记：红色 X 标在阻断点
    if (blocked && cur.blockAt && cur.pts[cur.blockAt]) {
      const p = cur.pts[cur.blockAt];
      c.lineWidth = 2.4 / zoom; c.strokeStyle = '#ff3a3a';
      const s = 8 / zoom;
      c.beginPath(); c.moveTo(p.x - s, p.y - s); c.lineTo(p.x + s, p.y + s);
      c.moveTo(p.x + s, p.y - s); c.lineTo(p.x - s, p.y + s); c.stroke();
    }
  }
  c.setLineDash([]);
  if (DS.op === 'currentDraw' && DS.pts && DS.pts.length > 1) {
    c.strokeStyle = 'rgba(255,255,255,.85)'; c.lineWidth = 2.4 / zoom;
    c.beginPath(); DS.pts.forEach((p, i) => i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)); c.stroke();
  }
  if (!forExport && LS.params.particles) stepParticles(c, zoom);
}
function stepParticles(c, zoom) {
  const t = performance.now(), dt = clamp((t - lastT) / 1000, 0.005, 0.06);
  lastT = t;
  const K = LS.params.partK;
  if (!ptInit) {
    for (let i = 0; i < NP; i++) respawnParticle(i);
    ptInit = true;
  }
  c.lineCap = 'round';
  for (let i = 0; i < NP; i++) {
    const wx = ptX[i], wy = ptY[i];
    const u = sampleGrid(LS.cuT, wx, wy), v = sampleGrid(LS.cvT, wx, wy);
    const sp = Math.hypot(u, v);
    const nx = wx + u * K * dt, ny = wy + v * K * dt;
    const gi = cellOf(nx) + cellOfY(ny) * GW;
    ptA[i] += dt;
    const alive = ptA[i] < 6 && heights[gi] < 0 && nx >= 0 && ny >= 0 && nx < worldW() && ny < worldH() && sp > 0.15;
    if (alive) {
      const anom = sampleGrid(LS.anomAdv, nx, ny);
      const warm = anom > 0.6, cold = anom < -0.6;
      const fade = clamp(1.2 - ptA[i] / 6, 0, 1) * clamp(ptA[i] * 2, 0.15, 1);
      c.strokeStyle = warm ? `rgba(255,110,70,${0.55 * fade})`
        : cold ? `rgba(96,150,255,${0.55 * fade})`
          : `rgba(225,238,250,${0.5 * fade})`;
      c.lineWidth = 1.6 / zoom;
      c.beginPath(); c.moveTo(wx, wy); c.lineTo(nx, ny); c.stroke();
      ptX[i] = nx; ptY[i] = ny;
    } else respawnParticle(i);
  }
}
function respawnParticle(i) {
  for (let k = 0; k < 8; k++) {
    const gx = (Math.random() * GW) | 0, gy = (Math.random() * GH) | 0, idx = gy * GW + gx;
    if (heights[idx] < 0) {
      const u = LS.cuT[idx], v = LS.cvT[idx];
      if (Math.hypot(u, v) > 0.2 || k === 7) {
        ptX[i] = (gx + Math.random()) * CELL; ptY[i] = (gy + Math.random()) * CELL;
        ptA[i] = Math.random() * 2;
        return;
      }
    }
  }
}
function drawSelection(c, zoom) {
  const sel = findSel();
  if (!sel) return;
  c.setLineDash([4 / zoom, 4 / zoom]);
  c.strokeStyle = '#fbbf24'; c.lineWidth = 1.4 / zoom;
  if (sel.kind === 'current') {
    const b = curveBBox(sel.obj.pts);
    c.strokeRect(b.x, b.y, b.w, b.h);
  }
  c.setLineDash([]);
}
function curveBBox(pts) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
  return { x: x0 - 10, y: y0 - 10, w: x1 - x0 + 20, h: y1 - y0 + 20 };
}
function focusSelection(force) {                   // #7 选中后地图自动滚到对象（默认仅在对象离屏时平移）
  const sel = findSel(); if (!sel) return;
  let cx, cy, needZoom = false;
  if (sel.kind === 'current') { const b = curveBBox(sel.obj.pts); cx = b.x + b.w / 2; cy = b.y + b.h / 2; needZoom = b.w > cv.clientWidth * 0.7 || b.h > cv.clientHeight * 0.7; }
  else { cx = sel.obj.x; cy = sel.obj.y; }
  if (typeof worldInView !== 'function' || typeof centerOnWorld !== 'function') return;
  if (!force && worldInView(cx, cy, 40)) return;   // 已在视口内且不贴边 → 不打扰
  centerOnWorld(cx, cy, needZoom ? clamp(Math.min(cv.clientWidth / (sel.kind === 'current' ? curveBBox(sel.obj.pts).w : 200), cv.clientHeight / (sel.kind === 'current' ? curveBBox(sel.obj.pts).h : 200)) * 0.8, 0.15, 10) : null);
}
function findSel() {
  if (!LS.sel) return null;
  const list = LS.sel.kind === 'arrow' ? LS.arrows : LS.sel.kind === 'vortex' ? LS.vortices : LS.currents;
  const obj = list.find(o => o.id === LS.sel.obj.id);
  return obj ? { kind: LS.sel.kind, obj } : (LS.sel = null);
}

/* ---------------- 交互 ---------------- */
const DS = { op: null };                          // 当前拖拽状态
const lptrs = new Map();
let lpinch = null, climatePan = null;

function onPointer(e, phase) {
  const l = localPt(e);
  if (phase === 'down') {
    lptrs.set(e.pointerId, l);
    try { cv.setPointerCapture(e.pointerId); } catch (_) { /* 忽略非法捕获 */ }
    if (lptrs.size === 2) { cancelOp(); startLPinch(); return; }
    routeDown(l, screenToWorld(l));
  } else if (phase === 'move') {
    if (lptrs.has(e.pointerId)) lptrs.set(e.pointerId, l);
    if (lpinch && lptrs.size >= 2) { doLPinch(); return; }
    routeMove(l, screenToWorld(l));
  } else {
    lptrs.delete(e.pointerId);
    if (lptrs.size < 2) lpinch = null;
    routeUp(l, screenToWorld(l));
  }
}
function startLPinch() {
  const a = [...lptrs.values()];
  lpinch = {
    d: Math.max(1, Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y)),
    mid: { x: (a[0].x + a[1].x) / 2, y: (a[0].y + a[1].y) / 2 },
    zoom: cam.zoom, px: cam.px, py: cam.py,
  };
}
function doLPinch() {
  const a = [...lptrs.values()];
  const d = Math.max(1, Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y));
  const mid = { x: (a[0].x + a[1].x) / 2, y: (a[0].y + a[1].y) / 2 };
  const w0 = { x: (lpinch.mid.x - lpinch.px) / lpinch.zoom, y: (lpinch.mid.y - lpinch.py) / lpinch.zoom };
  cam.zoom = clamp(lpinch.zoom * d / lpinch.d, 0.15, 10);
  cam.px = mid.x - w0.x * cam.zoom;
  cam.py = mid.y - w0.y * cam.zoom;
  dirty();
}
function cancelOp() { DS.op = null; LS.live = false; }

function routeDown(l, w) {
  const mode = window.EDIT_MODE;
  LS.live = true;
  if (mode === 'wind') {
    const t = LS.subtool.wind;
    if (t === 'equator') { DS.op = 'equator'; DS.pts = [w]; }
    else if (t === 'bounds') {
      const lat = latAtPoint(w.x, w.y), a = Math.abs(lat);
      const which = Math.abs(a - LS.belts.b1) < Math.abs(a - LS.belts.b2) ? 'b1' : 'b2';
      if (Math.abs(a - LS.belts[which]) < 8) { DS.op = 'bounds'; DS.which = which; DS.before = { ...LS.belts }; }
    }
    else if (t === 'arrow') {
      const hit = LS.arrows.find(a => Math.hypot(w.x - a.x, w.y - a.y) < a.r);
      if (hit) { LS.sel = { kind: 'arrow', obj: hit }; DS.op = 'moveArrow'; DS.ref = hit; DS.from = w; DS.orig = { x: hit.x, y: hit.y }; renderPanel(); }
      else { DS.op = 'arrowDraw'; DS.from = w; DS.cur = w; }
    }
    else if (t === 'vortex') {
      const hit = LS.vortices.find(o => Math.hypot(w.x - o.x, w.y - o.y) < o.r);
      if (hit) { LS.sel = { kind: 'vortex', obj: hit }; DS.op = 'moveVortex'; DS.ref = hit; DS.from = w; DS.orig = { x: hit.x, y: hit.y }; renderPanel(); }
      else {
        const vo = { id: LS.nextId++, x: w.x, y: w.y, dir: 1, str: 14, r: 80 };
        pushListCmd('vortices', LS.vortices.slice(), [...LS.vortices, vo]);
        LS.vortices.push(vo);
        LS.sel = { kind: 'vortex', obj: vo };
        mark('wind'); renderPanel();
      }
    }
    else if (t === 'rotbrush' || t === 'spdbrush') {
      DS.op = t; DS.before = { rot: LS.rotD.slice(), spd: LS.spdD.slice() };
      stampRegion(w.x, w.y, state.brushSize * CELL, t === 'rotbrush' ? 'rot' : 'spd');
      mark('wind');
    }
  } else if (mode === 'current') {
    const t = LS.subtool.current;
    if (t === 'draw') { DS.op = 'currentDraw'; DS.pts = [w]; }
    else if (t === 'select') {
      const hit = LS.currents.find(c => distToPolyline(w.x, w.y, c.pts) < 20);
      if (hit) {
        LS.sel = { kind: 'current', obj: hit };
        DS.op = 'moveCurrent'; DS.ref = hit; DS.from = w;
        DS.orig = hit.pts.map(p => ({ x: p.x, y: p.y }));
        renderPanel();
      } else { LS.sel = null; renderPanel(); }
    }
  } else if (mode === 'climate') {
    climatePan = { l, px: cam.px, py: cam.py };
  }
  dirty();
}
function routeMove(l, w) {
  if (climatePan) {
    cam.px = climatePan.px + l.x - climatePan.l.x;
    cam.py = climatePan.py + l.y - climatePan.l.y;
    dirty(); return;
  }
  switch (DS.op) {
    case 'equator': {
      const q = DS.pts[DS.pts.length - 1];
      if (Math.hypot(w.x - q.x, w.y - q.y) > 8) DS.pts.push(w);
      dirty(); break;
    }
    case 'bounds': {
      const a = Math.abs(latAtPoint(w.x, w.y));
      if (DS.which === 'b1') LS.belts.b1 = clamp(a, 8, LS.belts.b2 - 8);
      else LS.belts.b2 = clamp(a, LS.belts.b1 + 8, 84);
      mark('wind'); buildModeBar(); break;
    }
    case 'arrowDraw': DS.cur = w; dirty(); break;
    case 'moveArrow': DS.ref.x = DS.orig.x + w.x - DS.from.x; DS.ref.y = DS.orig.y + w.y - DS.from.y; mark('wind'); break;
    case 'moveVortex': DS.ref.x = DS.orig.x + w.x - DS.from.x; DS.ref.y = DS.orig.y + w.y - DS.from.y; mark('wind'); break;
    case 'rotbrush': stampRegion(w.x, w.y, state.brushSize * CELL, 'rot'); mark('wind'); break;
    case 'spdbrush': stampRegion(w.x, w.y, state.brushSize * CELL, 'spd'); mark('wind'); break;
    case 'currentDraw': {
      const q = DS.pts[DS.pts.length - 1];
      if (Math.hypot(w.x - q.x, w.y - q.y) > 7) {
        // 检测从 q 到 w 的线段是否跨越陆地
        const segLen = Math.hypot(w.x - q.x, w.y - q.y);
        const steps = Math.max(2, Math.ceil(segLen / 4));
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          const px = lerp(q.x, w.x, t), py = lerp(q.y, w.y, t);
          const gi = cellOfY(py) * GW + cellOf(px);
          if (heights[gi] >= 0) {
            // 阻断：在当前 q 处停止绘制，提示并清掉 DS.op
            const before = DS.pts.slice();
            DS.pts.push({ x: clamp(px, 2, worldW() - 2), y: clamp(py, 2, worldH() - 2) });
            DS.blockedAt = before.length;          // 记录阻断点
            toast('洋流被陆地阻断，绘制已停止', 'warn');
            if (DS.pts.length >= 2) {
              const cur = { id: LS.nextId++, pts: simplifyPts(DS.pts, 7), speed: 1.2, width: 26, anom: 4, blocked: true };
              pushListCmd('currents', LS.currents.slice(), [...LS.currents, cur]);
              LS.currents.push(cur);
              LS.sel = { kind: 'current', obj: cur };
              mark('cur'); renderPanel();
            }
            DS.op = null;                         // 立即结束本次绘制
            dirty();
            return;
          }
        }
        DS.pts.push(w);
      }
      dirty(); break;
    }
    case 'moveCurrent': {
      for (let i = 0; i < DS.ref.pts.length; i++) {
        DS.ref.pts[i].x = clamp(DS.orig[i].x + w.x - DS.from.x, 2, worldW() - 2);
        DS.ref.pts[i].y = clamp(DS.orig[i].y + w.y - DS.from.y, 2, worldH() - 2);
      }
      // 检测整条曲线是否被陆地阻断（任意段跨越陆地即阻断）
      let blocked = false;
      for (let i = 1; i < DS.ref.pts.length && !blocked; i++) {
        const a = DS.ref.pts[i - 1], b = DS.ref.pts[i];
        const segLen = Math.hypot(b.x - a.x, b.y - a.y);
        const steps = Math.max(2, Math.ceil(segLen / 4));
        for (let s = 1; s <= steps; s++) {
          const t = s / steps;
          const gi = cellOfY(lerp(a.y, b.y, t)) * GW + cellOf(lerp(a.x, b.x, t));
          if (heights[gi] >= 0) { blocked = true; break; }
        }
      }
      const wasBlocked = !!DS.ref.blocked;
      DS.ref.blocked = blocked;
      if (blocked && !wasBlocked) toast('洋流被陆地阻断，将不参与气候计算', 'warn');
      if (!blocked && wasBlocked) toast('洋流已恢复连通', 'info');
      mark('cur'); break;
    }
  }
}
function routeUp(l, w) {
  climatePan = null;
  const op = DS.op;
  LS.live = false;
  switch (op) {
    case 'equator': {
      if (DS.pts.length >= 2) {
        const before = LS.equator.pts, drawn = DS.pts;
        LS.equator.pts = simplifyPts(drawn, 8);
        normalizeEquator();
        History.push({ undo: () => { LS.equator.pts = before; mark('lat'); }, redo: () => { LS.equator.pts = simplifyPts(drawn, 8); mark('lat'); } });
        mark('lat');
      }
      break;
    }
    case 'bounds':
      { const after = { ...LS.belts }, bf = DS.before;
        History.push({ undo: () => { LS.belts = { ...bf }; mark('wind'); buildModeBar(); }, redo: () => { LS.belts = { ...after }; mark('wind'); buildModeBar(); } }); }
      break;
    case 'arrowDraw': {
      const dx = w.x - DS.from.x, dy = w.y - DS.from.y;
      if (Math.hypot(dx, dy) > 10) {
        const a = { id: LS.nextId++, x: DS.from.x, y: DS.from.y, ang: Math.atan2(dy, dx), str: clamp(Math.hypot(dx, dy) / 8, 2, 30), r: 90 };
        pushListCmd('arrows', LS.arrows.slice(), [...LS.arrows, a]);
        LS.arrows.push(a);
        LS.sel = { kind: 'arrow', obj: a };
        mark('wind'); renderPanel();
      }
      break;
    }
    case 'moveArrow': case 'moveVortex': {
      const kind = op === 'moveArrow' ? 'arrows' : 'vortices';
      const id = DS.ref.id, from = DS.orig, ref = DS.ref;
      const to = { x: ref.x, y: ref.y };
      History.push({ undo: () => { const o = LS[kind].find(o => o.id === id); if (o) { o.x = from.x; o.y = from.y; } mark('wind'); }, redo: () => { const o = LS[kind].find(o => o.id === id); if (o) { o.x = to.x; o.y = to.y; } mark('wind'); } });
      break;
    }
    case 'rotbrush': case 'spdbrush': {
      const kind = op === 'rotbrush' ? 'rot' : 'spd';
      const before = DS.before, afterR = LS.rotD.slice(), afterS = LS.spdD.slice();
      History.push({
        undo: () => { LS.rotD.set(before.rot); LS.spdD.set(before.spd); mark('wind'); },
        redo: () => { LS.rotD.set(afterR); LS.spdD.set(afterS); mark('wind'); },
      });
      break;
    }
    case 'currentDraw': {
      if (DS.pts.length >= 2) {
        const cur = { id: LS.nextId++, pts: simplifyPts(DS.pts, 7), speed: 1.2, width: 26, anom: 4 };
        pushListCmd('currents', LS.currents.slice(), [...LS.currents, cur]);
        LS.currents.push(cur);
        LS.sel = { kind: 'current', obj: cur };
        mark('cur'); renderPanel();
      }
      break;
    }
    case 'moveCurrent': {
      const id = DS.ref.id, orig = DS.orig, ref = DS.ref;
      const nowPts = ref.pts.map(p => ({ x: p.x, y: p.y }));
      History.push({
        undo: () => { const c = LS.currents.find(c => c.id === id); if (c) { c.pts = orig.map(p => ({ ...p })); mark('cur'); } },
        redo: () => { const c = LS.currents.find(c => c.id === id); if (c) { c.pts = nowPts.map(p => ({ ...p })); mark('cur'); } },
      });
      mark('cur');
      break;
    }
  }
  DS.op = null;
  scheduleRun();                                  // 松手后做全量重算
  focusSelection();                               // #7 操作完成后若选中对象离屏则自动滚到
  dirty();
}
function pushListCmd(key, before, after) {
  History.push({
    undo: () => { LS[key] = cloneList(before); mark(key === 'currents' ? 'cur' : 'wind'); renderPanelSafe(); },
    redo: () => { LS[key] = cloneList(after); mark(key === 'currents' ? 'cur' : 'wind'); renderPanelSafe(); },
  });
}
function cloneList(list) {
  return list.map(o => o.pts ? { ...o, pts: o.pts.map(p => ({ ...p })) } : { ...o });
}
function renderPanelSafe() { if (window.EDIT_MODE !== 'terrain') renderPanel(); }

/* ---------------- 随机扰动 ---------------- */
function randomWind() {
  const bA = LS.arrows.slice(), bV = LS.vortices.slice();
  const nA = [...bA], nV = [...bV];
  const S = LS.params.rndStr;                       // #13 扰动强度：控制数量与量级
  const nVortex = Math.max(1, Math.round(3 * S));
  for (let k = 0; k < nVortex; k++) {
    nV.push({ id: LS.nextId++, x: Math.random() * worldW(), y: Math.random() * worldH(),
      dir: Math.random() < 0.5 ? 1 : -1, str: (8 + Math.random() * 16) * S, r: 70 + Math.random() * 90 });
  }
  const nArrow = Math.max(1, Math.round(1 + 0.5 * S));
  for (let k = 0; k < nArrow; k++) {
    const ang = Math.random() * Math.PI * 2;
    nA.push({ id: LS.nextId++, x: Math.random() * worldW(), y: Math.random() * worldH(),
      ang, str: (8 + Math.random() * 14) * S, r: 90 + Math.random() * 80 });
  }
  History.push({
    undo: () => { LS.arrows = cloneList(bA); LS.vortices = cloneList(bV); mark('wind'); renderPanelSafe(); },
    redo: () => { LS.arrows = cloneList(nA); LS.vortices = cloneList(nV); mark('wind'); renderPanelSafe(); },
  });
  LS.arrows = nA; LS.vortices = nV;
  mark('wind');
}
function randomCurrents() {
  const before = LS.currents.slice();
  const after = [...before];
  const S = LS.params.rndStr;                       // #13 扰动强度：控制数量与异常幅度
  const nCur = Math.max(1, Math.round(2 * S));
  for (let k = 0; k < nCur; k++) {
    let gx = 0, gy = 0;
    for (let t = 0; t < 20; t++) {
      gx = (Math.random() * GW) | 0; gy = (Math.random() * GH) | 0;
      if (heights[gy * GW + gx] < 0) break;
    }
    let ang = Math.random() * Math.PI * 2;
    const pts = [{ x: (gx + 0.5) * CELL, y: (gy + 0.5) * CELL }];
    for (let s = 0; s < 26; s++) {
      ang += (Math.random() - 0.5) * 0.55;
      const p = pts[pts.length - 1];
      const nx = clamp(p.x + Math.cos(ang) * 14, 4, worldW() - 4);
      const ny = clamp(p.y + Math.sin(ang) * 14, 4, worldH() - 4);
      if (heights[cellOfY(ny) * GW + cellOf(nx)] >= 0) {
        ang += Math.PI / 2;                        // 遇陆转向
        const p2 = pts[pts.length - 1];
        const nx2 = clamp(p2.x + Math.cos(ang) * 14, 4, worldW() - 4);
        const ny2 = clamp(p2.y + Math.sin(ang) * 14, 4, worldH() - 4);
        if (heights[cellOfY(ny2) * GW + cellOf(nx2)] >= 0) break;
        pts.push({ x: nx2, y: ny2 });
      } else pts.push({ x: nx, y: ny });
    }
    if (pts.length >= 4) after.push({
      id: LS.nextId++, pts,
      speed: 0.8 + Math.random() * 1.0, width: 18 + Math.random() * 14,
      anom: (Math.random() < 0.5 ? -1 : 1) * (3 + Math.random() * 4) * S,
    });
  }
  History.push({
    undo: () => { LS.currents = cloneList(before); mark('cur'); renderPanelSafe(); },
    redo: () => { LS.currents = cloneList(after); mark('cur'); renderPanelSafe(); },
  });
  LS.currents = after;
  mark('cur');
}

/* ---------------- UI：模式工具栏 ---------------- */
const modeBar = document.getElementById('modeBar');
const propPanel = document.getElementById('propPanel');
const terrainBar = document.getElementById('terrainBar');

function setMode(m) {
  window.EDIT_MODE = m;
  cancelOp(); climatePan = null;
  document.querySelectorAll('#modeTabs .mode').forEach(b => b.classList.toggle('active', b.dataset.mode === m));
  terrainBar.classList.toggle('hidden', m !== 'terrain');
  modeBar.classList.toggle('hidden', m === 'terrain');
  cv.style.cursor = m === 'climate' ? 'grab' : 'crosshair';
  buildModeBar();
  if (m === 'terrain') propPanel.classList.add('hidden');
  else { if (ppRemoved) { const s = document.getElementById('stage'); s.appendChild(ppRemoved); ppRemoved = null; }
         propPanel.classList.remove('hidden'); renderPanel(); }
  dirty();
}
const WIND_TOOLS = [['equator', '赤道'], ['bounds', '风带边界'], ['arrow', '箭头'], ['vortex', '涡旋'], ['rotbrush', '旋转笔刷'], ['spdbrush', '风速笔刷']];
const CUR_TOOLS = [['draw', '绘制洋流'], ['select', '选择']];
function buildModeBar() {
  const m = window.EDIT_MODE;
  if (m === 'terrain') return;
  let html = '';
  if (m === 'wind') {
    html = `<div class="tools">${WIND_TOOLS.map(([k, n]) =>
      `<button class="tool${LS.subtool.wind === k ? ' active' : ''}" data-st="${k}">${n}</button>`).join('')}</div>
      <label class="mb-slider">扰动强度 <input type="range" id="rndStr" min="0.2" max="3" step="0.1" value="${LS.params.rndStr}"><output id="rndStrO">${LS.params.rndStr.toFixed(1)}</output></label>
      <button class="btn" id="rndWind">随机扰动</button>
      <button class="btn" id="clrWind">清除局部编辑</button>
      <button class="btn primary" id="btnWindSet">参数设置</button>
      <span class="mbinfo">风带边界 ±${LS.belts.b1}° / ±${LS.belts.b2}°（可拖动虚线）</span>`;
  } else if (m === 'current') {
    html = `<div class="tools">${CUR_TOOLS.map(([k, n]) =>
      `<button class="tool${LS.subtool.current === k ? ' active' : ''}" data-st="${k}">${n}</button>`).join('')}</div>
      <label class="chk"><input type="checkbox" id="chkPart" ${LS.params.particles ? 'checked' : ''}/>粒子动画</label>
      <label class="mb-slider">扰动强度 <input type="range" id="rndStrC" min="0.2" max="3" step="0.1" value="${LS.params.rndStr}"><output id="rndStrCO">${LS.params.rndStr.toFixed(1)}</output></label>
      <button class="btn" id="rndCur">随机扰动</button>
      <button class="btn" id="clrCur">清除洋流</button>
      <button class="btn primary" id="btnCurSet">参数设置</button>
      ${LS.staleUI ? '<span class="mbwarn">● 地形已变化，待刷新</span><button class="btn" id="btnRefresh2">刷新</button>' : ''}`;
  } else if (m === 'climate') {
    html = `<div class="seg" id="climSeg">
      <button data-l="temp" class="${LS.clim.layer === 'temp' ? 'active' : ''}">温度</button>
      <button data-l="precip" class="${LS.clim.layer === 'precip' ? 'active' : ''}">降水</button>
      <button data-l="koppen" class="${LS.clim.layer === 'koppen' ? 'active' : ''}">气候类型</button>
    </div>
    <label class="chk"><input type="checkbox" id="chkLive" ${LS.params.liveLink ? 'checked' : ''}/>实时联动</label>
    <button class="btn" id="btnRefresh">刷新</button>
    ${LS.staleUI ? '<span class="mbwarn">● 地形已变化，待刷新</span>' : ''}
    <span class="mbinfo">拖动地图平移 · 属性面板可调不透明度</span>`;
  }
  modeBar.innerHTML = html;
  modeBar.querySelectorAll('[data-st]').forEach(b => b.addEventListener('click', () => {
    const m2 = window.EDIT_MODE;
    LS.subtool[m2] = b.dataset.st;
    buildModeBar();
  }));
  const rw = modeBar.querySelector('#rndWind'); if (rw) rw.addEventListener('click', randomWind);
  const rsW = modeBar.querySelector('#rndStr');
  if (rsW) rsW.addEventListener('input', e => {
    LS.params.rndStr = +e.target.value;
    const o = modeBar.querySelector('#rndStrO'); if (o) o.textContent = LS.params.rndStr.toFixed(1);
  });
  const rsC = modeBar.querySelector('#rndStrC');
  if (rsC) rsC.addEventListener('input', e => {
    LS.params.rndStr = +e.target.value;
    const o = modeBar.querySelector('#rndStrCO'); if (o) o.textContent = LS.params.rndStr.toFixed(1);
  });
  const bws = modeBar.querySelector('#btnWindSet'); if (bws) bws.addEventListener('click', () => openSettings('wind'));
  const bcs = modeBar.querySelector('#btnCurSet'); if (bcs) bcs.addEventListener('click', () => openSettings('current'));
  const cw = modeBar.querySelector('#clrWind');
  if (cw) cw.addEventListener('click', () => {
    const b = { arrows: LS.arrows, vortices: LS.vortices, rot: LS.rotD.slice(), spd: LS.spdD.slice() };
    const rot = LS.rotD.slice(), spd = LS.spdD.slice();
    LS.arrows = []; LS.vortices = []; LS.rotD.fill(0); LS.spdD.fill(0);
    History.push({
      undo: () => { LS.arrows = b.arrows; LS.vortices = b.vortices; LS.rotD.set(b.rot); LS.spdD.set(b.spd); mark('wind'); },
      redo: () => { LS.arrows = []; LS.vortices = []; LS.rotD.set(rot.fill(0)); LS.spdD.set(spd.fill(0)); mark('wind'); },
    });
    LS.sel = null; mark('wind'); renderPanel();
  });
  const rc = modeBar.querySelector('#rndCur'); if (rc) rc.addEventListener('click', randomCurrents);
  const cc = modeBar.querySelector('#clrCur');
  if (cc) cc.addEventListener('click', () => {
    const before = LS.currents.slice();
    LS.currents = [];
    History.push({ undo: () => { LS.currents = cloneList(before); mark('cur'); }, redo: () => { LS.currents = []; mark('cur'); } });
    LS.sel = null; mark('cur'); renderPanel();
  });
  const cp = modeBar.querySelector('#chkPart');
  if (cp) cp.addEventListener('change', e => { LS.params.particles = e.target.checked; dirty(); });
  const rf2 = modeBar.querySelector('#btnRefresh2');
  if (rf2) rf2.addEventListener('click', () => { refreshPipeline(); dirty(); });
  const seg = modeBar.querySelector('#climSeg');
  if (seg) seg.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    LS.clim.layer = b.dataset.l;
    recolorClimate(); buildModeBar(); renderPanel(); dirty();
  });
  const cl = modeBar.querySelector('#chkLive');
  if (cl) cl.addEventListener('change', e => {
    LS.params.liveLink = e.target.checked;
    if (LS.params.liveLink) { LS.failCount = 0; syncIfStale(); }   // 重新开启时若已过期则立即补算
    dirty();
  });
  const rf = modeBar.querySelector('#btnRefresh');
  if (rf) rf.addEventListener('click', () => { refreshPipeline(); dirty(); });
}

/* ---------------- UI：属性面板 ---------------- */
function sliderRow(label, min, max, step, val, unit, key) {
  return `<label class="prow"><span>${label}</span>
    <input type="range" data-p="${key}" min="${min}" max="${max}" step="${step}" value="${val}">
    <output>${(+val).toFixed(step < 1 ? (step < 0.1 ? 2 : 1) : 0)}${unit}</output></label>`;
}
/* ---------------- 调整界面（弹窗式参数设置） ---------------- */
let setSheet = null, setBackdrop = null;
let ppRemoved = null;                              // propPanel 暂存节点（打开设置时彻底移出 DOM）
function ensureSettingsEls() {
  if (setSheet) return;
  setBackdrop = document.createElement('div');
  setBackdrop.className = 'backdrop hidden';
  setBackdrop.addEventListener('click', closeSettings);
  setSheet = document.createElement('div');
  setSheet.className = 'sheet hidden';
  document.body.appendChild(setBackdrop);
  document.body.appendChild(setSheet);
}
function closeSettings() {
  if (setSheet) { setSheet.classList.add('hidden'); setBackdrop.classList.add('hidden'); }
  document.body.classList.remove('settings-open');
  if (ppRemoved) {                                 // 把 propPanel 插回原位，彻底杜绝双层
    const stage = document.getElementById('stage');
    stage.appendChild(ppRemoved);
    ppRemoved = null;
    propPanel.classList.remove('hidden');
  }
}
function bindSheetSliders(root) {
  root.querySelectorAll('input[type=range][data-p]').forEach(el => {
    el.addEventListener('input', () => {
      const v = +el.value, k = el.dataset.p;
      applyPanelValue(k, v);
      const o = el.parentElement.querySelector('output');
      if (o) {
        const unit = o.textContent.match(/[^\d.-]+$/);
        o.textContent = v.toFixed(el.step < 1 ? (el.step < 0.1 ? 2 : 1) : 0) + (unit ? unit[0] : '');
      }
    });
  });
  root.querySelectorAll('input[data-ck]').forEach(el => el.addEventListener('change', () => {
    LS.params[el.dataset.ck] = el.checked; mark('cur'); dirty();
  }));
}
function openSettings(kind) {                       // #8 风/洋流调整界面：按钮调出
  ensureSettingsEls();
  const B = LS.belts, P = LS.params;
  let html = `<h3>${kind === 'wind' ? '风场参数设置' : '洋流参数设置'}<button id="setClose" class="pp-close" title="关闭">×</button></h3><div class="set-body">`;
  if (kind === 'wind') {
    html += `<div class="pp-sec">风带参数</div>`
      + sliderRow('信风带边界', 8, Math.max(16, B.b2 - 8), 1, B.b1, '°', 'b1')
      + sliderRow('西风带边界', Math.min(48, B.b1 + 8), 84, 1, B.b2, '°', 'b2')
      + sliderRow('信风速度', 0, 25, 0.5, B.sT, ' m/s', 'sT')
      + sliderRow('西风速度', 0, 25, 0.5, B.sW, ' m/s', 'sW')
      + sliderRow('极地东风速度', 0, 25, 0.5, B.sP, ' m/s', 'sP')
      + sliderRow('信风角度', -40, 40, 5, B.aT, '°', 'aT')
      + sliderRow('西风角度', -40, 40, 5, B.aW, '°', 'aW')
      + sliderRow('极地角度', -40, 40, 5, B.aP, '°', 'aP')
      + `<div class="pp-sec">笔刷</div>`
      + sliderRow('笔刷半径', 1, 14, 0.5, state.brushSize, '', 'brushSize')
      + sliderRow('旋转量', -90, 90, 5, LS.brush.rot, '°', 'brushRot')
      + sliderRow('风速增减', -0.6, 0.6, 0.05, LS.brush.spd, '', 'brushSpd')
      + `<div class="pp-sec">扰动</div>`
      + sliderRow('随机扰动强度', 0.2, 3, 0.1, P.rndStr, '×', 'rndStr');
  } else {
    html += `<div class="pp-sec">全局参数</div>`
      + sliderRow('风应力系数', 0.1, 3, 0.05, P.stress, '×', 'stress')
      + sliderRow('科氏力强度', 0, 3, 0.05, P.coriolis, '×', 'coriolis')
      + sliderRow('Ekman 偏转角', 0, 90, 2, P.ekman, '°', 'ekman')
      + sliderRow('底摩擦', 0.002, 0.1, 0.002, P.friction, '', 'friction')
      + sliderRow('粒子速度', 1, 8, 0.5, P.partK, '×', 'partK')
      + `<label class="prow chk"><span>受海底地形影响</span><input type="checkbox" data-ck="bathy" ${P.bathy ? 'checked' : ''}/></label>`
      + `<label class="prow chk"><span>粒子动画</span><input type="checkbox" data-ck="particles" ${P.particles ? 'checked' : ''}/></label>`
      + `<div class="pp-sec">扰动</div>`
      + sliderRow('随机扰动强度', 0.2, 3, 0.1, P.rndStr, '×', 'rndStr');
  }
  html += `<div class="sheet-actions"><button class="btn primary" id="setDone">完成</button></div></div>`;
  setSheet.innerHTML = html;
  setSheet.classList.remove('hidden');
  setBackdrop.classList.remove('hidden');
  // 彻底移出 propPanel DOM，关闭时插回 — 从根本上避免与设置面板内容双层显示
  if (!ppRemoved && propPanel.parentNode) {
    ppRemoved = propPanel;                         // 暂存
    propPanel.parentNode.removeChild(propPanel);
  }
  document.body.classList.add('settings-open');
  setSheet.querySelector('#setClose').addEventListener('click', closeSettings);
  setSheet.querySelector('#setDone').addEventListener('click', closeSettings);
  bindSheetSliders(setSheet);
}
function renderPanel() {
  const m = window.EDIT_MODE;
  const sel = findSel();
  const headBtns = (sel ? `<button id="ppLocate" class="pp-locate" title="定位到选中对象">⊕</button>` : '');
  let html = `<div class="pp-head">${{ wind: '风场属性', current: '洋流属性', climate: '气候预览' }[m] || ''}
    ${headBtns}<button id="ppClose" class="pp-close">×</button></div><div class="pp-body">`;
  if (m === 'wind') {
    const B = LS.belts;
    html += `<div class="pp-sec">风带参数</div>`
      + sliderRow('信风带边界', 8, Math.max(16, B.b2 - 8), 1, B.b1, '°', 'b1')
      + sliderRow('西风带边界', Math.min(48, B.b1 + 8), 84, 1, B.b2, '°', 'b2')
      + sliderRow('信风速度', 0, 25, 0.5, B.sT, ' m/s', 'sT')
      + sliderRow('西风速度', 0, 25, 0.5, B.sW, ' m/s', 'sW')
      + sliderRow('极地东风速度', 0, 25, 0.5, B.sP, ' m/s', 'sP')
      + sliderRow('信风角度', -40, 40, 5, B.aT, '°', 'aT')
      + sliderRow('西风角度', -40, 40, 5, B.aW, '°', 'aW')
      + sliderRow('极地角度', -40, 40, 5, B.aP, '°', 'aP')
      + `<div class="pp-sec">笔刷</div>`
      + sliderRow('笔刷半径', 1, 14, 0.5, state.brushSize, '', 'brushSize')
      + sliderRow('旋转量', -90, 90, 5, LS.brush.rot, '°', 'brushRot')
      + sliderRow('风速增减', -0.6, 0.6, 0.05, LS.brush.spd, '', 'brushSpd');
    if (sel && sel.kind === 'arrow') {
      const a = sel.obj;
      html += `<div class="pp-sec">选中箭头 #${a.id}</div>`
        + sliderRow('风向', -180, 180, 5, a.ang / D2R, '°', 'selAng')
        + sliderRow('强度', 1, 30, 0.5, a.str, ' m/s', 'selStr')
        + sliderRow('影响半径', 20, 260, 5, a.r, '', 'selR')
        + `<button class="btn danger" data-del="arrow">删除箭头</button>`;
    } else if (sel && sel.kind === 'vortex') {
      const o = sel.obj;
      html += `<div class="pp-sec">选中涡旋 #${o.id}</div>
        <label class="prow"><span>方向</span><select data-sel="voDir">
          <option value="1" ${o.dir > 0 ? 'selected' : ''}>逆时针(气旋·北半球)</option>
          <option value="-1" ${o.dir < 0 ? 'selected' : ''}>顺时针(反气旋)</option></select></label>`
        + sliderRow('强度', 1, 30, 0.5, o.str, ' m/s', 'selStr')
        + sliderRow('半径', 30, 280, 5, o.r, '', 'selR')
        + `<button class="btn danger" data-del="vortex">删除涡旋</button>`;
    }
  } else if (m === 'current') {
    const P = LS.params;
    html += `<div class="pp-sec">全局参数</div>`
      + sliderRow('风应力系数', 0.1, 3, 0.05, P.stress, '×', 'stress')
      + sliderRow('科氏力强度', 0, 3, 0.05, P.coriolis, '×', 'coriolis')
      + sliderRow('Ekman 偏转角', 0, 90, 2, P.ekman, '°', 'ekman')
      + sliderRow('底摩擦', 0.002, 0.1, 0.002, P.friction, '', 'friction')
      + `<label class="prow chk"><span>受海底地形影响</span><input type="checkbox" data-ck="bathy" ${P.bathy ? 'checked' : ''}/></label>`
      + `<div class="mbinfo">白/蓝粒子=洋流 · 红=暖流 · 蓝=寒流</div>`;
    if (sel && sel.kind === 'current') {
      const c = sel.obj;
      html += `<div class="pp-sec">选中洋流 #${c.id}</div>`
        + sliderRow('速度', 0.1, 3, 0.05, c.speed, ' m/s', 'curSpd')
        + sliderRow('影响宽度', 8, 90, 1, c.width, '', 'curW')
        + `<label class="prow"><span>温性</span><select data-sel="curWarm">
            <option value="1" ${c.anom >= 0 ? 'selected' : ''}>暖流</option>
            <option value="-1" ${c.anom < 0 ? 'selected' : ''}>寒流</option></select></label>`
        + sliderRow('温度异常', -10, 10, 0.5, Math.abs(c.anom), ' °C', 'curAnom')
        + `<button class="btn danger" data-del="current">删除洋流</button>`;
    } else {
      html += `<div class="mbinfo">用「绘制洋流」拖拽画曲线，或「选择」点击曲线</div>`;
    }
  } else if (m === 'climate') {
    html += `<div class="pp-sec">显示</div>`
      + sliderRow('不透明度', 0.1, 1, 0.05, LS.clim.opacity, '', 'climOp');
    if (LS.clim.layer === 'koppen') {
      html += `<div class="pp-sec">柯本气候图例</div><div class="kleg">`
        + KOP_INFO.slice(1).map(([, n, col]) => `<span><i style="background:${col}"></i>${n}</span>`).join('')
        + `</div>`;
    } else if (LS.clim.layer === 'temp') {
      html += `<div class="pp-sec">温度色标</div><div class="mbinfo">深蓝 -30°C → 白 10°C → 红 +40°C<br/>含纬度辐射、海拔递减率(-6.5°C/km)与洋流异常</div>`;
    } else {
      html += `<div class="pp-sec">降水色标</div><div class="mbinfo">沙色 0mm → 绿 800mm → 深蓝 3000mm+<br/>海洋蒸发 → 风场输送 → 迎风坡抬升 / 背风雨影</div>`;
    }
  }
  html += `</div>`;
  // 若 propPanel 已被 openSettings 移出 DOM，暂存为 ppRemoved — 不在这里重新挂回
  if (!propPanel.parentNode) { ppRemoved = propPanel; return; }
  propPanel.innerHTML = html;

  propPanel.querySelector('#ppClose').addEventListener('click', () => propPanel.classList.add('hidden'));
  const ppLocate = propPanel.querySelector('#ppLocate');
  if (ppLocate) ppLocate.addEventListener('click', () => focusSelection(true));
  propPanel.querySelectorAll('input[type=range][data-p]').forEach(el => {
    el.addEventListener('input', () => {
      const v = +el.value, k = el.dataset.p;
      applyPanelValue(k, v);
      const o = el.parentElement.querySelector('output');
      if (o) o.textContent = v.toFixed(el.step < 1 ? (el.step < 0.1 ? 2 : 1) : 0) + (o.textContent.match(/[^\d.-]+$/) ? o.textContent.match(/[^\d.-]+$/)[0] : '');
    });
  });
  propPanel.querySelectorAll('select[data-sel]').forEach(el => el.addEventListener('change', () => {
    if (el.dataset.sel === 'voDir') { findSel().obj.dir = +el.value; mark('wind'); }
    else {
      const c = findSel().obj, s = +el.value;
      c.anom = s * Math.abs(c.anom || 4);
      mark('cur');
    }
  }));
  propPanel.querySelectorAll('input[data-ck]').forEach(el => el.addEventListener('change', () => {
    LS.params[el.dataset.ck] = el.checked; mark('cur');
  }));
  propPanel.querySelectorAll('[data-del]').forEach(el => el.addEventListener('click', () => {
    const kind = el.dataset.del, sel = findSel();
    if (!sel) return;
    const key = kind === 'arrow' ? 'arrows' : kind === 'vortex' ? 'vortices' : 'currents';
    const before = LS[key].slice(), after = LS[key].filter(o => o.id !== sel.obj.id);
    pushListCmd(key, before, after);
    LS[key] = cloneList(after);
    LS.sel = null;
    mark(key === 'currents' ? 'cur' : 'wind');
    renderPanel();
  }));
}
function syncRndStrUI() {               // #13 同步所有「扰动强度」滑块与输出
  document.querySelectorAll('input[data-p="rndStr"]').forEach(el => {
    el.value = LS.params.rndStr;
    const o = el.parentElement.querySelector('output');
    if (o) o.textContent = LS.params.rndStr.toFixed(1) + '×';
  });
  ['rndStr', 'rndStrC'].forEach(id => {
    const el = document.getElementById(id);
    if (el) { el.value = LS.params.rndStr; const o = document.getElementById(id + 'O'); if (o) o.textContent = LS.params.rndStr.toFixed(1); }
  });
}
function syncBeltSliders() {              // #16 风带边界防交叉：实时约束两条滑块的取值范围（属性面板+设置面板同步）
  document.querySelectorAll('input[data-p="b1"], input[data-p="b2"]').forEach(el => {
    if (el.dataset.p === 'b1') { el.max = Math.max(16, LS.belts.b2 - 8); el.value = LS.belts.b1; }
    else { el.min = Math.min(48, LS.belts.b1 + 8); el.value = LS.belts.b2; }
    const o = el.parentElement.querySelector('output');
    if (o) o.textContent = (el.dataset.p === 'b1' ? LS.belts.b1 : LS.belts.b2) + '°';
  });
}
function applyPanelValue(k, v) {
  const sel = findSel();
  switch (k) {
    case 'b1': LS.belts.b1 = clamp(v, 8, LS.belts.b2 - 8); syncBeltSliders(); mark('wind'); break;
    case 'b2': LS.belts.b2 = clamp(v, LS.belts.b1 + 8, 84); syncBeltSliders(); mark('wind'); break;
    case 'sT': LS.belts.sT = v; mark('wind'); break;
    case 'sW': LS.belts.sW = v; mark('wind'); break;
    case 'sP': LS.belts.sP = v; mark('wind'); break;
    case 'aT': LS.belts.aT = v; mark('wind'); break;
    case 'aW': LS.belts.aW = v; mark('wind'); break;
    case 'aP': LS.belts.aP = v; mark('wind'); break;
    case 'brushSize': state.brushSize = v; dirty(); break;
    case 'brushRot': LS.brush.rot = v; break;
    case 'brushSpd': LS.brush.spd = v; break;
    case 'selAng': if (sel && sel.kind === 'arrow') { sel.obj.ang = v * D2R; mark('wind'); } break;
    case 'selStr': if (sel) { sel.obj.str = v; mark(sel.kind === 'current' ? 'cur' : 'wind'); } break;
    case 'selR': if (sel) { sel.obj.r = v; mark('wind'); } break;
    case 'curSpd': if (sel) { sel.obj.speed = v; mark('cur'); } break;
    case 'curW': if (sel) { sel.obj.width = v; mark('cur'); } break;
    case 'curAnom': if (sel) { sel.obj.anom = Math.sign(sel.obj.anom || 1) * v; mark('cur'); } break;
    case 'stress': LS.params.stress = v; mark('cur'); break;
    case 'coriolis': LS.params.coriolis = v; mark('cur'); break;
    case 'ekman': LS.params.ekman = v; mark('cur'); break;
    case 'friction': LS.params.friction = v; mark('cur'); break;
    case 'partK': LS.params.partK = v; dirty(); break;
    case 'rndStr': LS.params.rndStr = clamp(v, 0.2, 3); syncRndStrUI(); break;
    case 'climOp': LS.clim.opacity = v; dirty(); break;
  }
}

/* ---------------- 初始化 ---------------- */
allocFields();
defaultEquator();
validateLegendColors();                            // #24 启动时校验图例颜色一致性
document.getElementById('modeTabs').addEventListener('click', e => {
  const b = e.target.closest('.mode'); if (b) setMode(b.dataset.mode);
});
const _prevOnChange = History.onChange;
History.onChange = () => { _prevOnChange && _prevOnChange(); validateAndRefresh(); };
function validateAndRefresh() {
  findSel();
  if (window.EDIT_MODE !== 'terrain' && !propPanel.classList.contains('hidden')) renderPanel();
}
mark('lat');
window.Layers = {
  onPointer, drawOver, notifyHeights, onAspectChanged,
  LS, mark, recolorClimate, refreshPipeline, syncIfStale,
  resetCurrents, toast,
};
