'use strict';
/* =========================================================
 * City Studio · 图层渲染（自包含，不引用任何外部文件）
 * - contour    等高线图：分层设色 + 山体阴影 + Marching Squares 等高线
 * - population 人口图：分区色块 + 人口热力图
 * - transport  交通图：去饱和底图 + 道路 / 桥梁 / 地铁 / 港口 / 机场
 * 命名空间：window.CityStudio.Layers
 * 依赖：Terrain（高度场）、City（城市要素）
 * ========================================================= */
(function (NS) {
  'use strict';
  const T = NS.Terrain;
  const clamp = T.clamp, lerp = T.lerp;

  const K = 4;            // 每格对应的世界像素（与 app.js 一致）
  const L = {
    layer: 'contour',     // contour | population | transport
    terrain: null,
    city: null,
    baseCv: null,         // 底图（2x 超采样）
    heatCv: null,         // 人口热力图
    contours: [],         // [{level, segs:[x1,y1,x2,y2,...], index, sea}]
    maxH: 0,
  };

  /* ---------------- 颜色 ---------------- */
  function parse(stops) { // [[h,'#rrggbb'],...] -> [[h,r,g,b],...]
    return stops.map(s => [s[0], parseInt(s[1].slice(1, 3), 16), parseInt(s[1].slice(3, 5), 16), parseInt(s[1].slice(5, 7), 16)]);
  }
  const WATER_P = parse([
    [-140, '#0e2a47'], [-70, '#164073'], [-30, '#1f4a7a'], [-10, '#2f639b'], [0, '#3a7bb5'],
  ]);
  const LAND_P = parse([
    [0, '#e9e3cf'], [15, '#dfe4bd'], [60, '#cfd9b4'], [160, '#aacb95'], [350, '#8fb98a'],
    [600, '#a3a06e'], [900, '#96795a'], [1200, '#8d8480'], [1500, '#c9c9cc'],
  ]);
  const _c = [0, 0, 0];
  function ramp(stops, h) {
    if (h <= stops[0][0]) { _c[0] = stops[0][1]; _c[1] = stops[0][2]; _c[2] = stops[0][3]; return _c; }
    const last = stops[stops.length - 1];
    if (h >= last[0]) { _c[0] = last[1]; _c[1] = last[2]; _c[2] = last[3]; return _c; }
    for (let i = 0; i < stops.length - 1; i++) {
      const a = stops[i], b = stops[i + 1];
      if (h >= a[0] && h <= b[0]) {
        const t = (h - a[0]) / (b[0] - a[0]);
        _c[0] = lerp(a[1], b[1], t); _c[1] = lerp(a[2], b[2], t); _c[2] = lerp(a[3], b[3], t);
        return _c;
      }
    }
    return _c;
  }

  const ZONE_STYLE = {
    commercial:  { fill: [245, 158, 11],  label: '商业区' },
    residential: { fill: [236, 72, 153],  label: '住宅区' },
    industrial:  { fill: [109, 91, 143],  label: '工业区' },
    green:       { fill: [22, 163, 74],   label: '绿地' },
  };
  function heatColor(d) { // 密度 0..1 -> rgb
    if (d < 0.22) return [37, 99, 235];
    if (d < 0.45) return [6, 182, 212];
    if (d < 0.70) return [250, 204, 21];
    return [239, 68, 68];
  }

  /* ---------------- 高度场采样 ---------------- */
  function sampleH(gx, gy) { // 双线性（格点对齐）
    const { GW, GH, heights } = L.terrain;
    gx = clamp(gx, 0, GW - 1.001); gy = clamp(gy, 0, GH - 1.001);
    const x0 = gx | 0, y0 = gy | 0, fx = gx - x0, fy = gy - y0, i = y0 * GW + x0;
    return lerp(lerp(heights[i], heights[i + 1], fx), lerp(heights[i + GW], heights[i + GW + 1], fx), fy);
  }

  /* ---------------- 底图（分层设色 + 山体阴影） ---------------- */
  function buildBase() {
    const { GW, GH, seaMask } = L.terrain;
    const S = 2; // 超采样倍率
    const cv = L.baseCv || (L.baseCv = document.createElement('canvas'));
    cv.width = GW * S; cv.height = GH * S;
    const c = cv.getContext('2d');
    const img = c.createImageData(GW * S, GH * S);
    const d = img.data;
    for (let py = 0; py < GH * S; py++) {
      const gy = py / S;
      const gyi = clamp(Math.round(gy), 0, GH - 1);
      for (let px = 0; px < GW * S; px++) {
        const gx = px / S;
        const gxi = clamp(Math.round(gx), 0, GW - 1);
        const h = sampleH(gx, gy);
        const i = (py * GW * S + px) * 4;
        let r, g, b;
        if (seaMask[gyi * GW + gxi] || h < 0) {
          const w = ramp(WATER_P, h);
          r = w[0]; g = w[1]; b = w[2];
        } else {
          const l = ramp(LAND_P, h);
          // 山体阴影：光来自西北
          const dhx = sampleH(gx - 1, gy) - sampleH(gx + 1, gy);
          const dhy = sampleH(gx, gy - 1) - sampleH(gx, gy + 1);
          const sh = clamp(1 + (dhx + dhy) * 0.011, 0.72, 1.28);
          r = l[0] * sh; g = l[1] * sh; b = l[2] * sh;
        }
        d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = 255;
      }
    }
    c.putImageData(img, 0, 0);
  }

  /* ---------------- Marching Squares（自包含） ---------------- */
  function iv(a, b, lv) { const dd = b - a; return dd === 0 ? 0.5 : clamp((lv - a) / dd, 0, 1); }
  function msSegments(level) {
    const { GW, GH, heights } = L.terrain;
    const segs = [];
    for (let y = 0; y < GH - 1; y++) {
      for (let x = 0; x < GW - 1; x++) {
        const tl = heights[y * GW + x], tr = heights[y * GW + x + 1];
        const br = heights[(y + 1) * GW + x + 1], bl = heights[(y + 1) * GW + x];
        let id = 0;
        if (tl > level) id |= 8;
        if (tr > level) id |= 4;
        if (br > level) id |= 2;
        if (bl > level) id |= 1;
        if (id === 0 || id === 15) continue;
        const tx = x + iv(tl, tr, level), rx = y + iv(tr, br, level);
        const bx = x + iv(bl, br, level), lx = y + iv(tl, bl, level);
        switch (id) {
          case 1: case 14: segs.push(x, lx, bx, y + 1); break;              // 左-下
          case 2: case 13: segs.push(bx, y + 1, x + 1, rx); break;          // 下-右
          case 3: case 12: segs.push(x, lx, x + 1, rx); break;              // 左-右
          case 4: case 11: segs.push(tx, y, x + 1, rx); break;              // 上-右
          case 6: case 9:  segs.push(tx, y, bx, y + 1); break;              // 上-下
          case 7: case 8:  segs.push(x, lx, tx, y); break;                  // 左-上
          case 5:  segs.push(x, lx, tx, y, bx, y + 1, x + 1, rx); break;    // 鞍点
          case 10: segs.push(tx, y, x + 1, rx, x, lx, bx, y + 1); break;    // 鞍点
        }
      }
    }
    return segs;
  }
  function buildContours() {
    const { heights } = L.terrain;
    let maxH = -Infinity;
    for (let i = 0; i < heights.length; i++) if (heights[i] > maxH) maxH = heights[i];
    L.maxH = maxH;
    const step = maxH > 900 ? 100 : maxH > 400 ? 50 : 25;
    const groups = [];
    for (let lv = step, n = 1; lv <= maxH; lv += step, n++) {
      const segs = msSegments(lv);
      if (segs.length) groups.push({ level: lv, segs, index: n % 5 === 0 });
    }
    const sea = msSegments(0);
    if (sea.length) groups.push({ level: 0, segs: sea, index: true, sea: true });
    L.contours = groups;
  }

  /* ---------------- 人口热力图 ---------------- */
  function buildHeat() {
    const { GW, GH } = L.terrain;
    const cv = L.heatCv || (L.heatCv = document.createElement('canvas'));
    cv.width = GW; cv.height = GH;
    const c = cv.getContext('2d');
    c.clearRect(0, 0, GW, GH);
    const centers = (L.city && L.city.popCenters) || [];
    let maxD = 0;
    for (const p of centers) if (p.density > maxD) maxD = p.density;
    if (maxD <= 0) maxD = 1;
    for (const p of centers) {
      const d = p.density / maxD;
      const r = 10 + d * 24;
      const col = heatColor(d);
      const a0 = 0.26 + d * 0.40;
      const g = c.createRadialGradient(p.x, p.y, 0, p.x, p.y, r);
      g.addColorStop(0, `rgba(${col[0]},${col[1]},${col[2]},${a0})`);
      g.addColorStop(0.6, `rgba(${col[0]},${col[1]},${col[2]},${a0 * 0.45})`);
      g.addColorStop(1, `rgba(${col[0]},${col[1]},${col[2]},0)`);
      c.fillStyle = g;
      c.fillRect(p.x - r, p.y - r, r * 2, r * 2);
    }
  }

  /* ---------------- 数据挂载 ---------------- */
  function attach(terrain, city) {
    L.terrain = terrain;
    L.city = city;
    buildBase();
    buildContours();
    buildHeat();
  }
  function set(name) {
    if (name === 'contour' || name === 'population' || name === 'transport') L.layer = name;
  }

  /* ---------------- 各图层绘制 ---------------- */
  function drawContours(ctx, z) {
    for (const g of L.contours) {
      const s = g.segs;
      ctx.beginPath();
      for (let i = 0; i < s.length; i += 4) {
        ctx.moveTo(s[i] * K, s[i + 1] * K);
        ctx.lineTo(s[i + 2] * K, s[i + 3] * K);
      }
      if (g.sea) {
        ctx.strokeStyle = 'rgba(125,211,252,.9)';
        ctx.lineWidth = 2.2 / z;
      } else if (g.index) {
        ctx.strokeStyle = 'rgba(60,66,76,.72)';
        ctx.lineWidth = 1.7 / z;
      } else {
        ctx.strokeStyle = 'rgba(90,98,110,.45)';
        ctx.lineWidth = 1 / z;
      }
      ctx.stroke();
    }
  }

  function drawPopulation(ctx, z) {
    const city = L.city;
    // 分区色块
    for (const zn of city.zones) {
      const st = ZONE_STYLE[zn.type];
      if (!st || !zn.poly || zn.poly.length < 3) continue;
      ctx.beginPath();
      ctx.moveTo(zn.poly[0].x * K, zn.poly[0].y * K);
      for (let i = 1; i < zn.poly.length; i++) ctx.lineTo(zn.poly[i].x * K, zn.poly[i].y * K);
      ctx.closePath();
      ctx.fillStyle = `rgba(${st.fill[0]},${st.fill[1]},${st.fill[2]},0.20)`;
      ctx.fill();
      ctx.strokeStyle = `rgba(${st.fill[0]},${st.fill[1]},${st.fill[2]},0.5)`;
      ctx.lineWidth = 1.2 / z;
      ctx.stroke();
    }
    // 热力图
    ctx.globalAlpha = 0.88;
    ctx.drawImage(L.heatCv, 0, 0, L.terrain.GW * K, L.terrain.GH * K);
    ctx.globalAlpha = 1;
    // 分区标签（较大分区且足够放大时）
    if (z >= 0.9) {
      ctx.font = `600 ${11 / z}px system-ui, "PingFang SC", "Microsoft YaHei", sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      for (const zn of city.zones) {
        const st = ZONE_STYLE[zn.type];
        if (!st || (zn.area || 0) < 6) continue;
        const x = zn.cx * K, y = zn.cy * K;
        ctx.lineWidth = 3.2 / z;
        ctx.strokeStyle = 'rgba(13,21,38,.55)';
        ctx.strokeText(st.label, x, y);
        ctx.fillStyle = 'rgba(255,255,255,.94)';
        ctx.fillText(st.label, x, y);
      }
    }
  }

  function strokeEdges(ctx, z, city, level, casing, fill, wC, wF) {
    ctx.beginPath();
    for (const e of city.edges) {
      if (e.level !== level) continue;
      const a = city.nodes[e.a], b = city.nodes[e.b];
      if (!a || !b) continue;
      ctx.moveTo(a.x * K, a.y * K);
      ctx.lineTo(b.x * K, b.y * K);
    }
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.strokeStyle = casing; ctx.lineWidth = wC / z; ctx.stroke();
    ctx.strokeStyle = fill; ctx.lineWidth = wF / z; ctx.stroke();
  }

  function drawTransport(ctx, z) {
    const city = L.city;
    // 次干道（白）+ 主干道（黄）
    strokeEdges(ctx, z, city, 2, 'rgba(70,76,86,.8)', 'rgba(254,252,232,.95)', 3.2, 1.8);
    strokeEdges(ctx, z, city, 1, 'rgba(120,66,18,.85)', '#fcd34d', 6.0, 3.4);
    // 桥梁高亮（蓝色虚线）
    ctx.beginPath();
    let hasBridge = false;
    for (const e of city.edges) {
      if (!e.bridge) continue;
      const a = city.nodes[e.a], b = city.nodes[e.b];
      if (!a || !b) continue;
      hasBridge = true;
      ctx.moveTo(a.x * K, a.y * K);
      ctx.lineTo(b.x * K, b.y * K);
    }
    if (hasBridge) {
      ctx.strokeStyle = 'rgba(147,197,253,.95)';
      ctx.lineWidth = 3.6 / z;
      ctx.setLineDash([6 / z, 4 / z]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    // 地铁线（白描边 + 彩色线）
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (const line of city.metroLines) {
      const p = line.path;
      if (!p || p.length < 2) continue;
      ctx.beginPath();
      ctx.moveTo(p[0].x * K, p[0].y * K);
      for (let i = 1; i < p.length; i++) ctx.lineTo(p[i].x * K, p[i].y * K);
      ctx.strokeStyle = 'rgba(255,255,255,.92)'; ctx.lineWidth = 3.8 / z; ctx.stroke();
      ctx.strokeStyle = line.color; ctx.lineWidth = 2.2 / z; ctx.stroke();
    }
    // 地铁站点
    for (const st of city.metroStations) {
      ctx.beginPath();
      ctx.arc(st.x * K, st.y * K, 4 / z, 0, Math.PI * 2);
      ctx.fillStyle = '#fff'; ctx.fill();
      ctx.lineWidth = 1.4 / z; ctx.strokeStyle = '#334155'; ctx.stroke();
    }
    // 站名（高倍缩放）
    if (z >= 1.8) {
      ctx.font = `600 ${9.5 / z}px system-ui, "PingFang SC", sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
      for (const st of city.metroStations) {
        const x = st.x * K, y = st.y * K - 6 / z;
        ctx.lineWidth = 2.8 / z; ctx.strokeStyle = 'rgba(255,255,255,.9)';
        ctx.strokeText(st.name, x, y);
        ctx.fillStyle = '#1f2937';
        ctx.fillText(st.name, x, y);
      }
    }
    // 港口 / 机场
    for (const p of city.ports) {
      const isAir = p.type === 'airport';
      const col = isAir ? '#1a73e8' : '#0e7490';
      ctx.beginPath();
      ctx.arc(p.x * K, p.y * K, 9 / z, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,255,.95)'; ctx.fill();
      ctx.lineWidth = 1.6 / z; ctx.strokeStyle = col; ctx.stroke();
      ctx.font = `${10 / z}px system-ui, sans-serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = col;
      ctx.fillText(isAir ? '✈' : '⚓', p.x * K, p.y * K + 0.5 / z);
      if (z >= 0.8) {
        ctx.font = `600 ${10 / z}px system-ui, "PingFang SC", sans-serif`;
        const y = p.y * K + 15 / z;
        ctx.lineWidth = 2.8 / z; ctx.strokeStyle = 'rgba(255,255,255,.9)';
        ctx.strokeText(p.name, p.x * K, y);
        ctx.fillStyle = '#111827';
        ctx.fillText(p.name, p.x * K, y);
      }
    }
    // 市中心标记
    const c = city.center;
    if (c) {
      ctx.beginPath();
      ctx.arc(c.x * K, c.y * K, 5 / z, 0, Math.PI * 2);
      ctx.fillStyle = '#1a73e8'; ctx.fill();
      ctx.lineWidth = 2 / z; ctx.strokeStyle = '#fff'; ctx.stroke();
      if (z >= 0.8) {
        ctx.font = `700 ${10.5 / z}px system-ui, "PingFang SC", sans-serif`;
        ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
        ctx.lineWidth = 3 / z; ctx.strokeStyle = 'rgba(255,255,255,.92)';
        ctx.strokeText('市中心', c.x * K, c.y * K - 8 / z);
        ctx.fillStyle = '#1a73e8';
        ctx.fillText('市中心', c.x * K, c.y * K - 8 / z);
      }
    }
  }

  /* ---------------- 主渲染入口 ---------------- */
  function render(ctx, cam, W, H) {
    if (!L.terrain) {
      ctx.fillStyle = '#0d1526';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = 'rgba(255,255,255,.5)';
      ctx.font = '14px system-ui, "PingFang SC", sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('请先生成城市', W / 2, H / 2);
      return;
    }
    const z = cam.zoom;
    const ww = L.terrain.GW * K, wh = L.terrain.GH * K;
    const ox = W / 2 - cam.cx * z, oy = H / 2 - cam.cy * z;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    // 底图（交通图做去饱和处理）
    if (L.layer === 'transport' && typeof ctx.filter === 'string') {
      ctx.filter = 'saturate(0.30) brightness(1.07)';
      ctx.drawImage(L.baseCv, ox, oy, ww * z, wh * z);
      ctx.filter = 'none';
    } else {
      ctx.drawImage(L.baseCv, ox, oy, ww * z, wh * z);
      if (L.layer === 'transport') { // filter 不可用时的降级
        ctx.fillStyle = 'rgba(233,236,240,.28)';
        ctx.fillRect(ox, oy, ww * z, wh * z);
      }
    }
    // 世界坐标系绘制
    ctx.save();
    ctx.translate(ox, oy);
    ctx.scale(z, z);
    if (L.layer === 'contour') drawContours(ctx, z);
    else if (L.layer === 'population') drawPopulation(ctx, z);
    else drawTransport(ctx, z);
    // 世界边框
    ctx.lineWidth = 2 / z;
    ctx.strokeStyle = 'rgba(255,255,255,.16)';
    ctx.strokeRect(0, 0, ww, wh);
    ctx.restore();
  }

  /* ---------------- 悬停信息 ---------------- */
  function infoAt(wx, wy) {
    if (!L.terrain || !L.city) return null;
    const t = L.terrain;
    const gx = Math.round(wx / K), gy = Math.round(wy / K);
    if (gx < 0 || gy < 0 || gx >= t.GW || gy >= t.GH) return null;
    const h = t.heights[gy * t.GW + gx];
    const sea = t.seaMask[gy * t.GW + gx];
    let zone = null, zd = Infinity;
    for (const zn of L.city.zones) {
      const d = Math.hypot(zn.cx - gx, zn.cy - gy);
      if (d < zd) { zd = d; zone = zn; }
    }
    let st = null, sd = Infinity;
    for (const s of L.city.metroStations) {
      const d = Math.hypot(s.x - gx, s.y - gy);
      if (d < sd) { sd = d; st = s; }
    }
    return {
      gx, gy,
      h: Math.round(h),
      sea: !!(sea || h < 0),
      zone: zone && ZONE_STYLE[zone.type] ? ZONE_STYLE[zone.type].label : '—',
      station: st ? st.name : null,
      stationDist: st ? Math.round(sd * t.cellMeters) : 0,
    };
  }

  /* ---------------- 图例 ---------------- */
  function legend() {
    if (L.layer === 'contour') {
      return {
        title: '等高线图 · 高程',
        rows: [
          { sw: '#3a7bb5', t: '水域' },
          { sw: '#e9e3cf', t: '平原 0–60m' },
          { sw: '#aacb95', t: '丘陵 160–350m' },
          { sw: '#96795a', t: '山地 600–900m' },
          { sw: '#c9c9cc', t: '高山 >1200m' },
          { sw: '#6b7280', t: '等高线 / 海平线', line: true },
        ],
      };
    }
    if (L.layer === 'population') {
      return {
        title: '人口密度',
        rows: [
          { sw: '#2563eb', t: '低' },
          { sw: '#06b6d4', t: '中' },
          { sw: '#facc15', t: '高' },
          { sw: '#ef4444', t: '极高' },
          { sw: '#f59e0b', t: '商业区' },
          { sw: '#ec4899', t: '住宅区' },
          { sw: '#6d5b8f', t: '工业区' },
          { sw: '#16a34a', t: '绿地' },
        ],
      };
    }
    return {
      title: '交通图',
      rows: [
        { sw: '#fcd34d', t: '主干道' },
        { sw: '#fefce8', t: '次干道' },
        { sw: '#93c5fd', t: '桥梁' },
        { sw: '#e11d48', t: '地铁 1 号线' },
        { sw: '#2563eb', t: '地铁 2 号线' },
        { sw: '#16a34a', t: '地铁 3 号线' },
        { sw: '#0e7490', t: '港口 ⚓' },
        { sw: '#1a73e8', t: '机场 ✈' },
      ],
    };
  }

  L.attach = attach;
  L.set = set;
  L.render = render;
  L.legend = legend;
  L.infoAt = infoAt;
  NS.Layers = L;
})(window.CityStudio = window.CityStudio || {});
