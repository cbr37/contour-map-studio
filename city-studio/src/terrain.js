'use strict';
/* =========================================================
 * City Studio · 地形生成（自包含，不引用任何外部文件）
 * - 自实现 mulberry32 / Perlin / fBm
 * - 三类地形：inland / river / coast
 * - 输出统一 Float32Array 高度场（米）+ 静态元数据
 * 命名空间：所有符号挂在 window.CityStudio.Terrain
 * ========================================================= */

(function (NS) {
  'use strict';
  const T = {};

  /* ---------------- 工具 ---------------- */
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
      return (g(p[a], x, y) + (g(p[b], x - 1, y) - g(p[a], x, y)) * u +
        (g(p[a + 1], x, y - 1) - g(p[a], x, y)) * v +
        (g(p[a], x, y) - g(p[b], x - 1, y) - g(p[a + 1], x, y - 1) + g(p[b + 1], x - 1, y - 1)) * u * v);
    };
  }
  function fbm(n, x, y, oct) {
    let a = 1, f = 1, s = 0, norm = 0;
    for (let i = 0; i < oct; i++) { s += a * n(x * f, y * f); norm += a; a *= 0.5; f *= 2; }
    return s / norm;
  }
  const clamp = (v, a, b) => v < a ? a : v > b ? b : v;

  /* ---------------- 尺寸档（与计划 1.4 对齐） ---------------- */
  const SIZE_PRESETS = {
    town:    { GW: 160, GH: 160, cellMeters: 5,  area: 4,   popCap: 80000,     roads: 2, metro: 0 },
    medium:  { GW: 240, GH: 240, cellMeters: 8,  area: 25,  popCap: 800000,    roads: 3, metro: 2 },
    large:   { GW: 320, GH: 320, cellMeters: 12, area: 100, popCap: 6000000,   roads: 4, metro: 3 },
    mega:    { GW: 400, GH: 400, cellMeters: 18, area: 400, popCap: 30000000,  roads: 5, metro: 5 },
  };

  /* ---------------- 内陆地形 ---------------- */
  function generateInland(GW, GH, seed) {
    const heights = new Float32Array(GW * GH);
    const noise = makePerlin(seed);
    const cx = GW / 2, cy = GH / 2;
    const rad = Math.min(cx, cy);
    const f = 1 / 38;
    for (let y = 0; y < GH; y++) {
      for (let x = 0; x < GW; x++) {
        const bx = (x - cx) * f, by = (y - cy) * f;
        const d = Math.hypot(x - cx, y - cy) / rad;
        let n = fbm(noise, bx, by, 5);
        // 中心平原 + 边缘山脉
        const fall = clamp(1.05 - d * d * 0.55, 0.3, 1);
        n = n * fall + (fall - 1) * 0.4;
        // 边缘加山
        if (d > 0.65) n += (d - 0.65) * 0.9;
        heights[y * GW + x] = n;
      }
    }
    return { heights, waterPct: 0.04, seaMask: makeInlandLake(GW, GH, heights, seed) };
  }
  function makeInlandLake(GW, GH, heights, seed) {
    // 中心偏一侧挖一个湖（h<0）
    const mask = new Uint8Array(GW * GH);
    const rng = mulberry32((seed + 7) >>> 0);
    const cx = GW * (0.5 + (rng() - 0.5) * 0.3);
    const cy = GH * (0.5 + (rng() - 0.5) * 0.3);
    const r = Math.min(GW, GH) * 0.12;
    for (let y = 0; y < GH; y++) {
      for (let x = 0; x < GW; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d < r) {
          heights[y * GW + x] -= (1 - d / r) * 80;
          mask[y * GW + x] = 1;
        }
      }
    }
    return mask;
  }

  /* ---------------- 沿江地形 ---------------- */
  function generateRiver(GW, GH, seed) {
    const heights = new Float32Array(GW * GH);
    const noise = makePerlin(seed);
    const noise2 = makePerlin((seed + 0x12345) >>> 0);
    const cx = GW / 2, cy = GH / 2;
    const rad = Math.min(cx, cy);
    const f = 1 / 40;

    // 主江：自西向东，中段略呈 S 形
    const mainRiver = []; // [{x,y,w}]
    const segs = 80;
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      const x = t * GW;
      // 用正弦扰动让江弯一下
      const y = cy + Math.sin(t * Math.PI * 2.0) * GH * 0.18 + (noise2(t * 3, 0.5)) * GH * 0.12;
      const w = GW * 0.04 + Math.abs(noise2(t * 5, 1.7)) * GW * 0.04;
      mainRiver.push({ x, y, w });
    }
    // 支流：从主江第 25 / 55 处分叉，向北 / 南绕
    const branchStarts = [Math.floor(segs * 0.3), Math.floor(segs * 0.65)];
    const branches = branchStarts.map(idx => {
      const start = mainRiver[idx];
      const dir = idx === branchStarts[0] ? -1 : 1;
      const pts = [start];
      let cx2 = start.x + GW * 0.15, cy2 = start.y + dir * GH * 0.15;
      for (let i = 1; i <= 18; i++) {
        const t = i / 18;
        pts.push({
          x: lerp(start.x, cx2, t) + noise2(t * 4, idx) * 30,
          y: lerp(start.y, cy2, t) + noise2(t * 4, idx + 1) * 30,
          w: GW * 0.018,
        });
      }
      return pts;
    });

    // 距离最近河流的最小距离（用于高度衰减）
    const riverField = new Float32Array(GW * GH); // 0..1
    for (let y = 0; y < GH; y++) {
      for (let x = 0; x < GW; x++) {
        let dMin = Infinity;
        for (let i = 0; i < mainRiver.length - 1; i++) {
          const a = mainRiver[i], b = mainRiver[i + 1];
          const d = distToSeg(x, y, a.x, a.y, b.x, b.y);
          if (d < dMin) dMin = d;
        }
        for (const br of branches) {
          for (let i = 0; i < br.length - 1; i++) {
            const d = distToSeg(x, y, br[i].x, br[i].y, br[i + 1].x, br[i + 1].y);
            if (d < dMin) dMin = d;
          }
        }
        riverField[y * GW + x] = dMin;
      }
    }
    // 归一化
    let maxD = 0;
    for (let i = 0; i < riverField.length; i++) if (riverField[i] > maxD) maxD = riverField[i];
    for (let i = 0; i < riverField.length; i++) riverField[i] /= maxD;

    for (let y = 0; y < GH; y++) {
      for (let x = 0; x < GW; x++) {
        const bx = (x - cx) * f, by = (y - cy) * f;
        const d = Math.hypot(x - cx, y - cy) / rad;
        let n = fbm(noise, bx, by, 5);
        // 距江越远越高
        const riverH = clamp(1 - riverField[y * GW + x] * 1.4, 0, 1);
        n = n * (0.4 + 0.9 * riverH) + (riverH - 0.5) * 0.3;
        // 边缘降一些
        const fall = clamp(1.1 - d * d * 0.4, 0.4, 1);
        n *= fall;
        heights[y * GW + x] = n;
      }
    }
    // 把江的路径强制压到 -80m 以下
    const seaMask = new Uint8Array(GW * GH);
    stampRiver(mainRiver, heights, seaMask, -100, 1.0);
    for (const br of branches) stampRiver(br, heights, seaMask, -40, 0.6);

    return { heights, waterPct: 0.18, seaMask, rivers: { main: mainRiver, branches } };
  }
  function stampRiver(pts, heights, seaMask, depth, widthMul) {
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      const steps = Math.max(2, Math.ceil(len / 4));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const x = a.x + (b.x - a.x) * t;
        const y = a.y + (b.y - a.y) * t;
        const w = (a.w + (b.w - a.w) * t) * widthMul;
        stampDisk(heights, seaMask, x, y, w, depth);
      }
    }
  }
  function stampDisk(heights, seaMask, cx, cy, r, depth) {
    const GW = Math.sqrt(heights.length) | 0;
    const GH = GW;
    const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(GW - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(GH - 1, Math.ceil(cy + r));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d > r) continue;
        const t = 1 - d / r;
        const i = y * GW + x;
        heights[i] = Math.min(heights[i], depth * t - 5);
        if (heights[i] < 0) seaMask[i] = 1;
      }
    }
  }
  function distToSeg(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1e-9;
    const tt = clamp(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1);
    return Math.hypot(px - ax - tt * dx, py - ay - tt * dy);
  }
  function lerp(a, b, t) { return a + (b - a) * t; }

  /* ---------------- 沿海地形 ---------------- */
  function generateCoast(GW, GH, seed) {
    const heights = new Float32Array(GW * GH);
    const noise = makePerlin(seed);
    const cx = GW / 2, cy = GH / 2;
    const rad = Math.min(cx, cy);
    const f = 1 / 40;
    const rng = mulberry32((seed + 13) >>> 0);
    // 海岸在右侧，海占比 30~50%
    const seaStart = GW * (0.5 + rng() * 0.2);

    for (let y = 0; y < GH; y++) {
      for (let x = 0; x < GW; x++) {
        const bx = (x - cx) * f, by = (y - cy) * f;
        const d = Math.hypot(x - cx, y - cy) / rad;
        let n = fbm(noise, bx, by, 5);
        // 边缘衰减
        const fall = clamp(1.1 - d * d * 0.5, 0.3, 1);
        n *= fall;
        heights[y * GW + x] = n;
      }
    }
    // 海岸线：在 x = seaStart 附近用噪声做一点弯曲
    const coastPts = [];
    for (let y = 0; y < GH; y++) {
      const wobble = noise(y * 0.05, 0.5) * 16;
      const x = seaStart + wobble;
      coastPts.push({ x, y });
    }
    // 把海压成 -100m
    const seaMask = new Uint8Array(GW * GH);
    for (let y = 0; y < GH; y++) {
      const x0 = Math.max(0, Math.floor(coastPts[y].x));
      for (let x = x0; x < GW; x++) {
        const i = y * GW + x;
        heights[i] = -100 - (rng() * 5);
        seaMask[i] = 1;
      }
    }
    // 把陆地缓抬到 0m 以上
    for (let y = 0; y < GH; y++) {
      const xL = Math.floor(coastPts[y].x) - 1;
      for (let x = 0; x <= xL; x++) {
        const d = xL - x;
        if (d < 12) heights[y * GW + x] = Math.max(heights[y * GW + x], d * 0.5 - 2);
      }
    }
    return { heights, waterPct: 0.42, seaMask, coastPts };
  }

  /* ---------------- 后处理：分位数定海平线 ---------------- */
  function normalizeToSeaLevel(heights, waterPct, seaMask) {
    // 用海掩膜为依据，0m 即海平线；陆上保持原比例
    const landArr = [];
    for (let i = 0; i < heights.length; i++) {
      if (!seaMask[i]) landArr.push(heights[i]);
    }
    landArr.sort((a, b) => a - b);
    if (!landArr.length) return 0;
    const q = landArr[Math.max(0, Math.floor(landArr.length * (1 - waterPct)))];
    // 重新缩放陆地
    let maxH = 0, minH = Infinity;
    for (let i = 0; i < heights.length; i++) {
      if (!seaMask[i]) {
        heights[i] = (heights[i] - q) * 4; // 放大 4 倍
        if (heights[i] > maxH) maxH = heights[i];
        if (heights[i] < minH) minH = heights[i];
      }
    }
    // 限制最大高度
    const CAP = 1400;
    if (maxH > CAP) {
      for (let i = 0; i < heights.length; i++) {
        if (!seaMask[i]) heights[i] = heights[i] / maxH * CAP;
      }
    }
    return q;
  }

  /* ---------------- 公共入口 ---------------- */
  function generate(opts) {
    const { type, size, seed } = opts;
    const preset = SIZE_PRESETS[size] || SIZE_PRESETS.medium;
    const GW = preset.GW, GH = preset.GH;
    let res;
    if (type === 'inland') res = generateInland(GW, GH, seed);
    else if (type === 'river') res = generateRiver(GW, GH, seed);
    else if (type === 'coast') res = generateCoast(GW, GH, seed);
    else res = generateInland(GW, GH, seed);
    normalizeToSeaLevel(res.heights, res.waterPct, res.seaMask);
    return {
      GW, GH,
      cellMeters: preset.cellMeters,
      area: preset.area,
      popCap: preset.popCap,
      roads: preset.roads,
      metro: preset.metro,
      heights: res.heights,
      seaMask: res.seaMask,
      rivers: res.rivers,
      coastPts: res.coastPts,
    };
  }

  T.SIZE_PRESETS = SIZE_PRESETS;
  T.generate = generate;
  T.clamp = clamp;
  T.lerp = lerp;
  T.fbm = fbm;
  T.makePerlin = makePerlin;
  T.mulberry32 = mulberry32;

  NS.Terrain = T;
})(window.CityStudio = window.CityStudio || {});
