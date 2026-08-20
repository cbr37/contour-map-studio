'use strict';
/* =========================================================
 * City Studio · 城市生成（道路 / 分区 / 人口 / 地铁）
 * 命名空间：window.CityStudio.City
 *
 * 输入：terrain.js 输出的 GW/GH/heights/seaMask/coastPts/rivers
 * 输出：{
 *   center: {x,y},
 *   nodes: [{x,y,id}],
 *   edges: [{a,b,level,bridge?}],     // level 1=主干道 2=次干道
 *   zones: [{type,poly,center,area,popDensity}],  // type: commercial/residential/industrial/green
 *   popCenters: [{x,y,density,zoneType}],
 *   metroLines: [{color,path,stations:[{x,y,name}]}],
 *   ports: [{x,y,name,type:'port'|'airport'}],
 *   cityCenterIdx
 * }
 * ========================================================= */
(function (NS) {
  'use strict';
  const T = NS.Terrain;
  const C = {};
  const clamp = T.clamp, lerp = T.lerp;
  const RNG = (seed) => T.mulberry32(seed >>> 0);

  function dist(ax, ay, bx, by) { return Math.hypot(ax - bx, ay - by); }

  /* --------------- 工具：在地形上判断是否在陆 / 水 --------------- */
  function isLand(terrain, x, y) {
    const gx = Math.floor(x), gy = Math.floor(y);
    if (gx < 0 || gy < 0 || gx >= terrain.GW || gy >= terrain.GH) return false;
    return terrain.heights[gy * terrain.GW + gx] >= -1 && !terrain.seaMask[gy * terrain.GW + gx];
  }
  function heightAt(terrain, x, y) {
    const gx = clamp(Math.floor(x), 0, terrain.GW - 1);
    const gy = clamp(Math.floor(y), 0, terrain.GH - 1);
    return terrain.heights[gy * terrain.GW + gx];
  }

  /* --------------- 选城市中心 --------------- */
  function pickCityCenter(terrain, rng) {
    const { GW, GH, seaMask, rivers, coastPts } = terrain;
    // 候选评分 = 陆地 + 平坦度 + 离水不太近也不太远
    let best = null, bestScore = -Infinity;
    for (let i = 0; i < 200; i++) {
      let x, y;
      if (coastPts && rng() < 0.5) {
        // 沿海：海岸线内侧最平坦
        const py = Math.floor(rng() * GH);
        const cx = coastPts[py] ? coastPts[py].x : GW * 0.5;
        x = clamp(cx - GW * (0.05 + rng() * 0.15), 1, GW - 2);
        y = py;
      } else if (rivers && rivers.main && rng() < 0.6) {
        // 沿江：主江中段 + 一侧 30~60%
        const idx = Math.floor(rivers.main.length * (0.3 + rng() * 0.4));
        const p = rivers.main[idx];
        const side = rng() < 0.5 ? -1 : 1;
        x = clamp(p.x + side * GW * 0.05, 1, GW - 2);
        y = clamp(p.y + side * GH * (0.15 + rng() * 0.25), 1, GH - 2);
      } else {
        x = GW * (0.3 + rng() * 0.4);
        y = GH * (0.3 + rng() * 0.4);
      }
      const gx = Math.floor(x), gy = Math.floor(y);
      if (seaMask[gy * GW + gx]) continue;
      const h = heightAt(terrain, x, y);
      if (h < 0 || h > 400) continue;
      // 邻域坡度
      let slope = 0;
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++) {
          const hh = heightAt(terrain, x + dx, y + dy);
          slope += Math.abs(hh - h);
        }
      const score = -h - slope * 0.4 + (h > 5 && h < 80 ? 5 : 0);
      if (score > bestScore) { bestScore = score; best = { x, y }; }
    }
    return best || { x: GW / 2, y: GH / 2 };
  }

  /* --------------- 道路网络 --------------- */
  function buildRoads(terrain, center, roadCount) {
    const { GW, GH, seaMask } = terrain;
    const nodes = [];
    const edges = [];
    const nodeIndex = (x, y) => {
      const key = `${Math.round(x)},${Math.round(y)}`;
      for (let i = 0; i < nodes.length; i++) {
        if (nodes[i].key === key) return i;
      }
      const id = nodes.length;
      nodes.push({ x, y, key, id });
      return id;
    };
    const centerIdx = nodeIndex(center.x, center.y);
    // 干道：从中心向 6~8 个方向延伸，遇水绕行或终止
    const dirCount = 7;
    for (let i = 0; i < dirCount; i++) {
      const ang = (i / dirCount) * Math.PI * 2 + (Math.random() - 0.5) * 0.4;
      growRoad(center.x, center.y, ang, GW, GH, seaMask, nodes, edges, nodeIndex, 1, 0.55 + Math.random() * 0.4);
    }
    // 次干道：连相邻干道末端
    for (let i = 0; i < dirCount; i++) {
      const a = centerIdx, bIdx = i + 1;
      if (bIdx < nodes.length) {
        const dx = nodes[bIdx].x - center.x, dy = nodes[bIdx].y - center.y;
        // 沿干道再细分成 2~3 段次干道
        const segs = 2 + Math.floor(Math.random() * 2);
        const ang = Math.atan2(dy, dx); // 该干道的放射方向
        for (let s = 1; s <= segs; s++) {
          const t = s / (segs + 1);
          const px = center.x + dx * t + (Math.random() - 0.5) * 20;
          const py = center.y + dy * t + (Math.random() - 0.5) * 20;
          if (!isLand(terrain, px, py)) continue;
          // 在 px,py 垂直方向发一条次干道
          const perp = ang - Math.PI / 2;
          growRoad(px, py, perp, GW, GH, seaMask, nodes, edges, nodeIndex, 2, 0.3 + Math.random() * 0.3, a);
          growRoad(px, py, perp + Math.PI, GW, GH, seaMask, nodes, edges, nodeIndex, 2, 0.3 + Math.random() * 0.3, a);
        }
      }
    }
    // 在城市中心附近加一个环路
    addRing(center.x, center.y, Math.min(GW, GH) * 0.12, GW, GH, seaMask, nodes, edges, nodeIndex, 1);
    addRing(center.x, center.y, Math.min(GW, GH) * 0.22, GW, GH, seaMask, nodes, edges, nodeIndex, 2);

    return { nodes, edges, centerIdx };

    function growRoad(sx, sy, ang, GW, GH, seaMask, nodes, edges, nodeIndex, level, lengthFactor, connectTo) {
      const stepLen = 4;
      const maxSteps = Math.floor(Math.min(GW, GH) * lengthFactor);
      let x = sx, y = sy;
      let prev = connectTo != null ? connectTo : nodeIndex(x, y);
      let bridge = false;
      for (let s = 0; s < maxSteps; s++) {
        const nx = x + Math.cos(ang) * stepLen + (Math.random() - 0.5) * 0.6;
        const ny = y + Math.sin(ang) * stepLen + (Math.random() - 0.5) * 0.6;
        if (nx < 2 || ny < 2 || nx >= GW - 2 || ny >= GH - 2) break;
        const land = isLand(terrain, nx, ny);
        const gx = Math.floor(nx), gy = Math.floor(ny);
        const wasOnWater = seaMask[gy * GW + gx] || heightAt(terrain, x, y) < -1;
        if (!land) {
          if (!bridge) { bridge = true; } // 进入水：标记桥开始
        } else {
          if (bridge) { bridge = false; } // 桥结束
        }
        const cur = nodeIndex(nx, ny);
        edges.push({ a: prev, b: cur, level, bridge: wasOnWater && !land ? 0 : (bridge ? 1 : 0) });
        prev = cur;
        x = nx; y = ny;
      }
    }
  }
  function addRing(cx, cy, r, GW, GH, seaMask, nodes, edges, nodeIndex, level) {
    const segs = 16;
    const idxs = [];
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const x = cx + Math.cos(a) * r;
      const y = cy + Math.sin(a) * r;
      if (!isLand({ GW, GH, seaMask, heights: new Float32Array(GW * GH) }, x, y)) continue;
      idxs.push(nodeIndex(x, y));
    }
    for (let i = 0; i < idxs.length; i++) {
      const a = idxs[i], b = idxs[(i + 1) % idxs.length];
      edges.push({ a, b, level, bridge: 0 });
    }
  }

  /* --------------- 加权 Voronoi 分区 --------------- */
  function buildZoning(terrain, center, roads, popCap) {
    const { GW, GH, seaMask } = terrain;
    // 种子点：商业 2~4 个，工业 2~3 个，绿地 1~3 个，住宅兜底
    const seeds = [];
    // CBD：中心与 1 个副中心
    seeds.push({ x: center.x, y: center.y, type: 'commercial', w: 1.0 });
    const sub1 = jitter(center, GW * 0.18, GH * 0.18);
    seeds.push({ x: sub1.x, y: sub1.y, type: 'commercial', w: 0.8 });
    if (Math.random() < 0.7) {
      const sub2 = jitter(center, GW * 0.25, GH * 0.25);
      seeds.push({ x: sub2.x, y: sub2.y, type: 'commercial', w: 0.6 });
    }
    // 工业：城市外围 3~5 个
    for (let i = 0; i < 4; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = Math.min(GW, GH) * (0.25 + Math.random() * 0.18);
      const p = { x: center.x + Math.cos(a) * r, y: center.y + Math.sin(a) * r };
      if (isLand(terrain, p.x, p.y)) seeds.push({ x: p.x, y: p.y, type: 'industrial', w: 0.6 });
    }
    // 绿地：1~3 个，靠外围/山地
    for (let i = 0; i < 2; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = Math.min(GW, GH) * (0.2 + Math.random() * 0.2);
      const p = { x: center.x + Math.cos(a) * r, y: center.y + Math.sin(a) * r };
      if (isLand(terrain, p.x, p.y)) seeds.push({ x: p.x, y: p.y, type: 'green', w: 0.5 });
    }
    // 住宅：用中心与干道末端之间的"网格"撒
    for (let i = 0; i < 12; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = Math.min(GW, GH) * (0.08 + Math.random() * 0.22);
      const p = { x: center.x + Math.cos(a) * r, y: center.y + Math.sin(a) * r };
      if (isLand(terrain, p.x, p.y)) seeds.push({ x: p.x, y: p.y, type: 'residential', w: 0.7 });
    }

    // 用道路节点作为"小区"中心
    const cellSize = 16; // 网格大小
    const zones = [];
    for (let y = cellSize; y < GH - cellSize; y += cellSize) {
      for (let x = cellSize; x < GW - cellSize; x += cellSize) {
        if (!isLand(terrain, x, y)) continue;
        // 加权 Voronoi：找最近的种子
        let bestIdx = 0, bestD = Infinity;
        for (let i = 0; i < seeds.length; i++) {
          const s = seeds[i];
          let d = Math.hypot(s.x - x, s.y - y);
          // 距道路近 -> 距离减小（更容易被住宅/商业吸附）
          const roadBoost = nearestRoadDist(roads, x, y);
          d -= roadBoost * 0.5;
          // 离 CBD 远 -> 倾向于工业
          d += Math.hypot(center.x - x, center.y - y) * (s.type === 'industrial' ? -0.05 : 0);
          d += Math.hypot(center.x - x, center.y - y) * (s.type === 'commercial' ? 0.05 : 0);
          if (d < bestD) { bestD = d; bestIdx = i; }
        }
        const s = seeds[bestIdx];
        zones.push({ x, y, type: s.type, w: s.w });
      }
    }

    // 合并相邻同类型为多边形（简单网格框即可）
    const grouped = groupZones(zones);

    // 人口密度
    const totalLand = grouped.reduce((a, z) => a + z.cells.length, 0);
    const typeWeight = { commercial: 1.4, residential: 1.8, industrial: 0.4, green: 0.05 };
    for (const z of grouped) {
      const t = z.type;
      const base = (typeWeight[t] || 0.5);
      // 距 CBD 越近人口越密
      const distCbd = Math.hypot(z.cx - center.x, z.cy - center.y);
      const distFactor = clamp(1.2 - distCbd / Math.min(GW, GH), 0.1, 1.5);
      z.popDensity = base * distFactor;
      z.population = Math.round((z.cells.length / totalLand) * popCap * (0.4 + base * 0.6));
    }
    return { seeds, zones: grouped, cellSize };
  }
  function jitter(center, dx, dy) {
    return { x: center.x + (Math.random() - 0.5) * dx * 2, y: center.y + (Math.random() - 0.5) * dy * 2 };
  }
  function nearestRoadDist(roads, x, y) {
    let best = Infinity;
    for (const e of roads.edges) {
      const a = roads.nodes[e.a], b = roads.nodes[e.b];
      const d = distToSeg(x, y, a.x, a.y, b.x, b.y);
      if (d < best) best = d;
    }
    return best || 1;
  }
  function distToSeg(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1e-9;
    const tt = clamp(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1);
    return Math.hypot(px - ax - tt * dx, py - ay - tt * dy);
  }
  function groupZones(zones) {
    const map = new Map();
    for (const z of zones) {
      if (!map.has(z.type)) map.set(z.type, []);
      map.get(z.type).push(z);
    }
    const result = [];
    for (const [type, arr] of map) {
      // 每 8~16 个相邻 cell 合并为一个 polygon
      const bucket = [];
      const visited = new Set();
      for (let i = 0; i < arr.length; i++) {
        if (visited.has(i)) continue;
        const group = [arr[i]];
        visited.add(i);
        // 找周围
        for (let j = i + 1; j < arr.length; j++) {
          if (visited.has(j)) continue;
          if (group.some(g => Math.abs(g.x - arr[j].x) < 20 && Math.abs(g.y - arr[j].y) < 20)) {
            group.push(arr[j]);
            visited.add(j);
            if (group.length > 14) break;
          }
        }
        bucket.push(group);
      }
      for (const g of bucket) {
        const cx = g.reduce((a, c) => a + c.x, 0) / g.length;
        const cy = g.reduce((a, c) => a + c.y, 0) / g.length;
        // 框出 bbox + 不规则多边形
        const minX = Math.min(...g.map(c => c.x)) - 4;
        const maxX = Math.max(...g.map(c => c.x)) + 4;
        const minY = Math.min(...g.map(c => c.y)) - 4;
        const maxY = Math.max(...g.map(c => c.y)) + 4;
        // 用 cells 的实际位置构造不规则多边形
        const pts = g.map(c => ({ x: c.x, y: c.y }));
        // 凸包（简化：bbox + 内部扰动）
        const poly = jitterPoly(minX, minY, maxX, maxY, 0.15);
        result.push({ type, cells: g, cx, cy, poly, area: g.length });
      }
    }
    return result;
  }
  function jitterPoly(x0, y0, x1, y1, jit) {
    const w = x1 - x0, h = y1 - y0;
    const n = 8 + Math.floor(Math.random() * 4);
    const pts = [];
    for (let i = 0; i < n; i++) {
      const t = i / n;
      const ang = t * Math.PI * 2;
      const r = (w + h) / 4 * (0.85 + Math.random() * jit);
      pts.push({
        x: (x0 + x1) / 2 + Math.cos(ang) * r + (Math.random() - 0.5) * w * 0.1,
        y: (y0 + y1) / 2 + Math.sin(ang) * r * (h / w) + (Math.random() - 0.5) * h * 0.1,
      });
    }
    return pts;
  }

  /* --------------- 人口中心（用于热力图） --------------- */
  function buildPopCenters(zoning, popCap, count) {
    const centers = [];
    for (const z of zoning.zones) {
      // 高密度区放 1~2 个，低密度区按比例放
      const n = z.type === 'commercial' ? 2 : (z.type === 'residential' ? 2 : (z.type === 'industrial' ? 1 : 0));
      for (let i = 0; i < n; i++) {
        centers.push({
          x: z.cx + (Math.random() - 0.5) * 20,
          y: z.cy + (Math.random() - 0.5) * 20,
          density: (z.popDensity || 0.5) * (0.6 + Math.random() * 0.4),
          zoneType: z.type,
        });
      }
    }
    // 限制数量
    if (centers.length > count) {
      centers.sort((a, b) => b.density - a.density);
      centers.length = count;
    }
    return centers;
  }

  /* --------------- 地铁线路 --------------- */
  function buildMetro(terrain, center, zoning, metroCount) {
    if (metroCount <= 0) return { lines: [], stations: [] };
    const colors = ['#e11d48', '#2563eb', '#16a34a', '#f59e0b', '#9333ea'];
    const lines = [];
    // 选 4~6 个枢纽：CBD + 高密度商业区 + 主要道路末端
    const hubs = [];
    hubs.push({ x: center.x, y: center.y, name: '中央广场' });
    for (const z of zoning.zones) {
      if (z.type === 'commercial' && z.cx !== center.x) {
        hubs.push({ x: z.cx, y: z.cy, name: '副中心' });
      }
    }
    // 每个 metroCount 选 3 个枢纽
    for (let i = 0; i < metroCount; i++) {
      const c = colors[i % colors.length];
      // 选 3 个枢纽：CBD + 2 个随机其他
      const sampled = [hubs[0]];
      const others = hubs.slice(1).sort(() => Math.random() - 0.5);
      for (let k = 0; k < Math.min(2, others.length); k++) sampled.push(others[k]);
      // 用样条插值出平滑路径
      const path = interpolateSpline(sampled.map(h => ({ x: h.x, y: h.y, n: h.name })));
      // 沿路径按距离撒站
      const stations = [];
      let acc = 0;
      const stationGap = 30;
      for (let s = 0; s < path.length - 1; s++) {
        const a = path[s], b = path[s + 1];
        const segLen = Math.hypot(b.x - a.x, b.y - a.y);
        let t = 0;
        if (s === 0) stations.push({ x: a.x, y: a.y, name: stationName(sampled[0].name) });
        while (t < 1) {
          const px = a.x + (b.x - a.x) * t;
          const py = a.y + (b.y - a.y) * t;
          stations.push({ x: px, y: py, name: stationName() });
          t += stationGap / Math.max(segLen, 1);
        }
        acc += segLen;
      }
      stations.push({ x: path[path.length - 1].x, y: path[path.length - 1].y, name: stationName() });
      lines.push({ color: c, path, stations });
    }
    return { lines, stations: lines.flatMap(l => l.stations) };
  }
  function interpolateSpline(pts) {
    if (pts.length < 2) return pts;
    // Catmull-Rom -> Bezier
    const out = [];
    const segs = 12;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] || pts[i];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[i + 2] || pts[i + 1];
      for (let s = 0; s < segs; s++) {
        const t = s / segs;
        const t2 = t * t, t3 = t2 * t;
        const x = 0.5 * ((2 * p1.x) +
          (-p0.x + p2.x) * t +
          (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 +
          (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3);
        const y = 0.5 * ((2 * p1.y) +
          (-p0.y + p2.y) * t +
          (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 +
          (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3);
        out.push({ x, y });
      }
    }
    out.push(pts[pts.length - 1]);
    return out;
  }
  const STATION_NAMES = ['人民广场', '中央公园', '商业中心', '文化宫', '火车站', '机场', '港湾', '新城', '东湖', '西城', '北苑', '南门', '老城', '滨江', '湖滨', '会展', '大学城', '科技园', '工业园', '奥体', '会展中心', '软件园', '金融街', '市政府', '图书馆', '美术馆', '音乐厅', '古城', '新城', '副中心', '枢纽', '北站', '南站'];
  function stationName(seed) {
    return STATION_NAMES[Math.floor(Math.random() * STATION_NAMES.length)];
  }

  /* --------------- 港口 / 机场 --------------- */
  function buildPorts(terrain, city, seed) {
    const ports = [];
    if (terrain.coastPts) {
      // 沿海：在主海岸段两端
      const GH = terrain.GH;
      const segs = 3;
      for (let i = 0; i < segs; i++) {
        const y = (i + 0.5) / segs * GH;
        const c = terrain.coastPts[Math.floor(y)] || terrain.coastPts[Math.floor(GH / 2)];
        ports.push({ x: c.x - 4, y, type: 'port', name: i === 1 ? '中心港' : (i === 0 ? '北港' : '南港') });
      }
      // 机场：内陆离岸不远的平原
      ports.push({ x: city.x - 80, y: city.y - 60, type: 'airport', name: '国际机场' });
    } else if (terrain.rivers && terrain.rivers.main) {
      // 沿江：在主江两端
      const m = terrain.rivers.main;
      ports.push({ x: m[0].x, y: m[0].y, type: 'port', name: '上游港' });
      ports.push({ x: m[m.length - 1].x, y: m[m.length - 1].y, type: 'port', name: '下游港' });
      ports.push({ x: city.x - 60, y: city.y - 60, type: 'airport', name: '机场' });
    } else {
      // 内陆：仅机场
      ports.push({ x: city.x - 60, y: city.y - 60, type: 'airport', name: '机场' });
    }
    return ports;
  }

  /* --------------- 公共入口 --------------- */
  function generate(terrain, opts) {
    const seed = opts.seed || 1;
    Math.random = T.mulberry32(seed >>> 0); // 让本模块使用种子
    const rng = Math.random;
    const center = pickCityCenter(terrain, rng);
    const roads = buildRoads(terrain, center, terrain.roads);
    const zoning = buildZoning(terrain, center, roads, terrain.popCap);
    const popCenters = buildPopCenters(zoning, terrain.popCap, 24);
    const metro = buildMetro(terrain, center, zoning, terrain.metro);
    const ports = buildPorts(terrain, center, seed);
    return {
      center,
      centerIdx: roads.centerIdx,
      nodes: roads.nodes,
      edges: roads.edges,
      zones: zoning.zones,
      seeds: zoning.seeds,
      cellSize: zoning.cellSize,
      popCenters,
      metroLines: metro.lines,
      metroStations: metro.stations,
      ports,
    };
  }

  C.generate = generate;
  C.isLand = isLand;
  C.heightAt = heightAt;
  NS.City = C;
})(window.CityStudio = window.CityStudio || {});
