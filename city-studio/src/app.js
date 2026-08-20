'use strict';
/* =========================================================
 * City Studio · 应用入口（自包含，不引用任何外部文件）
 * - 启动引导（类型 → 规模 → 生成）
 * - 相机：拖拽平移 / 滚轮缩放 / 双指捏合（0.15x ~ 10x）
 * - 生成面板（Bottom Sheet）、重新生成（保留视图）
 * - 撤销 / 重做、导出 PNG、悬停信息、图例
 * 命名空间：window.CityStudio.App
 * 依赖：Terrain / City / Layers / History
 * ========================================================= */
(function (NS) {
  'use strict';
  const T = NS.Terrain, C = NS.City, Layers = NS.Layers, History = NS.History;

  const CELL = 4;                       // 每格对应的世界像素（与 layers.js 一致）
  const ZOOM_MIN = 0.15, ZOOM_MAX = 10;

  const TYPES = [
    { id: 'inland', icon: '🏙️', name: '内陆城市', meta: '团块状 · 多中心' },
    { id: 'river',  icon: '🌉', name: '沿江城市', meta: '带状 · 跨江多桥' },
    { id: 'coast',  icon: '⚓', name: '沿海城市', meta: '扇形 · 港湾机场' },
  ];
  const SIZES = [
    { id: 'town',   icon: '🏘️', name: '小镇',     meta: '≈4 km² · 8 万人' },
    { id: 'medium', icon: '🏙', name: '中等城市', meta: '≈25 km² · 80 万人' },
    { id: 'large',  icon: '🌆', name: '大城市',   meta: '≈100 km² · 600 万人' },
    { id: 'mega',   icon: '🌇', name: '特大城市', meta: '≈400 km² · 3000 万人' },
  ];
  const LAYER_NAMES = { contour: '等高线图', population: '人口图', transport: '交通图' };

  /* ---------------- DOM ---------------- */
  const $ = id => document.getElementById(id);
  const stage = $('stage'), cv = $('cv'), ctx = cv.getContext('2d');
  const statsEl = $('stats'), infoEl = $('info'), legendEl = $('legend');
  const modesEl = $('modes');
  const onboard = $('onboard'), obStep1 = $('obStep1'), obStep2 = $('obStep2');
  const obTypes = $('obTypes'), obSizes = $('obSizes'), obNext = $('obNext'), obBack = $('obBack');
  const backdrop = $('backdrop'), genSheet = $('genSheet');
  const sheetTypes = $('sheetTypes'), sheetSizes = $('sheetSizes');
  const seedInput = $('seedInput');
  const btnUndo = $('btnUndo'), btnRedo = $('btnRedo');

  /* ---------------- 状态 ---------------- */
  const state = { type: 'inland', size: 'medium', seed: 1, layer: 'contour', hover: null };
  const sel = { type: 'inland', size: 'medium' };        // 面板 / 引导的当前选择
  const cam = { zoom: 1, cx: 0, cy: 0 };                 // 视图中心（世界像素）
  let curTerrain = null, curCity = null;
  let W = 0, H = 0, needFit = false, generating = false;
  let dirtyFlag = true;

  const clamp = T.clamp;
  const randSeed = () => 1 + Math.floor(Math.random() * 999999);
  const nameOf = (arr, id) => (arr.find(a => a.id === id) || {}).name || id;
  function dirty() { dirtyFlag = true; }

  /* ---------------- Toast ---------------- */
  let toastEl = null, toastT = 0;
  function toast(msg) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'cs-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastT);
    toastT = setTimeout(() => toastEl.classList.remove('show'), 2600);
  }

  /* ---------------- 画布尺寸 ---------------- */
  function resize() {
    const dpr = window.devicePixelRatio || 1;
    W = stage.clientWidth; H = stage.clientHeight;
    if (W <= 0 || H <= 0) return;
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
    cv.style.width = W + 'px';
    cv.style.height = H + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (needFit) fitView(); else dirty();
  }

  /* ---------------- 相机 ---------------- */
  function worldW() { return curTerrain ? curTerrain.GW * CELL : 0; }
  function worldH() { return curTerrain ? curTerrain.GH * CELL : 0; }
  function fitView() {
    if (!curTerrain || W <= 0 || H <= 0) { needFit = true; return; }
    const ww = worldW(), wh = worldH();
    cam.zoom = clamp(Math.min(W / ww, H / wh) * 0.95, ZOOM_MIN, ZOOM_MAX);
    cam.cx = ww / 2; cam.cy = wh / 2;
    needFit = false;
    updateInfo(); dirty();
  }
  function zoomAt(sx, sy, factor) {
    const wx = cam.cx + (sx - W / 2) / cam.zoom;
    const wy = cam.cy + (sy - H / 2) / cam.zoom;
    cam.zoom = clamp(cam.zoom * factor, ZOOM_MIN, ZOOM_MAX);
    cam.cx = wx - (sx - W / 2) / cam.zoom;
    cam.cy = wy - (sy - H / 2) / cam.zoom;
    updateInfo(); dirty();
  }
  function screenToWorld(sx, sy) {
    return { x: cam.cx + (sx - W / 2) / cam.zoom, y: cam.cy + (sy - H / 2) / cam.zoom };
  }

  /* ---------------- 生成 ---------------- */
  function generate(opts, keepView, skipHistory) {
    if (generating) return;
    generating = true;
    toast('正在生成城市…');
    setTimeout(() => {
      try {
        const t0 = performance.now();
        state.type = opts.type; state.size = opts.size; state.seed = opts.seed;
        curTerrain = T.generate({ type: opts.type, size: opts.size, seed: opts.seed });
        curCity = C.generate(curTerrain, { seed: opts.seed });
        Layers.attach(curTerrain, curCity);
        if (!skipHistory) History.push(opts);
        if (!keepView) fitView();
        updateStats(); renderLegend(); updateInfo(); updateHistoryBtns(); dirty();
        toast(`已生成 ${nameOf(TYPES, opts.type)} · ${nameOf(SIZES, opts.size)} · 种子 ${opts.seed}（${Math.round(performance.now() - t0)} ms）`);
      } catch (err) {
        console.error('[CityStudio] 生成失败：', err);
        toast('生成失败：' + err.message);
      }
      generating = false;
    }, 30);
  }

  function applySnap(snap) {
    if (!snap) return;
    generate(snap, true, true);
  }
  function undo() { applySnap(History.undo()); updateHistoryBtns(); }
  function redo() { applySnap(History.redo()); updateHistoryBtns(); }
  function updateHistoryBtns() {
    btnUndo.disabled = !History.canUndo();
    btnRedo.disabled = !History.canRedo();
  }

  /* ---------------- 统计 / 信息 / 图例 ---------------- */
  function fmtPop(p) {
    if (p >= 1e8) return (p / 1e8).toFixed(1) + ' 亿';
    if (p >= 1e4) return Math.round(p / 1e4) + ' 万';
    return String(p);
  }
  function fmtDist(m) { return m >= 1000 ? (m / 1000).toFixed(1) + ' km' : m + ' m'; }

  function updateStats() {
    if (!curTerrain || !curCity) { statsEl.textContent = '—'; return; }
    const t = curTerrain;
    let pop = 0;
    for (const z of curCity.zones) pop += z.population || 0;
    let coast = '';
    if (t.coastPts && t.coastPts.length > 1) {
      let len = 0;
      for (let i = 1; i < t.coastPts.length; i++)
        len += Math.hypot(t.coastPts[i].x - t.coastPts[i - 1].x, t.coastPts[i].y - t.coastPts[i - 1].y);
      coast = ` · 海岸线 ${Math.round(len * t.cellMeters / 1000)} km`;
    }
    statsEl.textContent =
      `面积 ${t.area} km² · 人口 ~${fmtPop(pop)} · 道路 ${curCity.edges.length} 段 · 地铁 ${curCity.metroLines.length} 条${coast}`;
  }
  function updateInfo() {
    if (!curTerrain) { infoEl.textContent = '—'; return; }
    infoEl.textContent =
      `${LAYER_NAMES[state.layer]} · 缩放 ${Math.round(cam.zoom * 100)}% · 1 格 = ${curTerrain.cellMeters} m`;
  }
  function renderLegend() {
    const lg = Layers.legend();
    legendEl.innerHTML = '';
    const title = document.createElement('div');
    title.className = 'cs-legend-title';
    title.textContent = lg.title;
    legendEl.appendChild(title);
    for (const r of lg.rows) {
      const row = document.createElement('div');
      row.className = 'cs-legend-row';
      const sw = document.createElement('span');
      sw.className = 'cs-legend-sw';
      sw.style.background = r.sw;
      if (r.line) { sw.style.height = '3px'; sw.style.borderRadius = '2px'; sw.style.margin = '5px 0'; }
      const tx = document.createElement('span');
      tx.textContent = r.t;
      row.appendChild(sw); row.appendChild(tx);
      legendEl.appendChild(row);
    }
  }

  /* ---------------- 选择卡片 ---------------- */
  function buildChoices(container, items, key) {
    container.innerHTML = '';
    for (const it of items) {
      const el = document.createElement('div');
      el.className = 'cs-choice' + (sel[key] === it.id ? ' active' : '');
      el.dataset.id = it.id;
      el.innerHTML = `<div class="cs-icon">${it.icon}</div><div class="cs-name">${it.name}</div><div class="cs-meta">${it.meta}</div>`;
      el.addEventListener('click', () => {
        sel[key] = it.id;
        container.querySelectorAll('.cs-choice').forEach(c => c.classList.toggle('active', c === el));
      });
      container.appendChild(el);
    }
  }
  function syncChoices() {
    for (const [cont, items, key] of [[obTypes, TYPES, 'type'], [obSizes, SIZES, 'size'],
                                      [sheetTypes, TYPES, 'type'], [sheetSizes, SIZES, 'size']]) {
      cont.querySelectorAll('.cs-choice').forEach(c =>
        c.classList.toggle('active', c.dataset.id === sel[key]));
    }
  }

  /* ---------------- 首屏引导 ---------------- */
  let obStep = 1;
  function obShow(step) {
    obStep = step;
    obStep1.classList.toggle('cs-hide', step !== 1);
    obStep2.classList.toggle('cs-hide', step !== 2);
    obBack.style.visibility = step === 1 ? 'hidden' : 'visible';
    obNext.textContent = step === 1 ? '下一步' : '生成城市';
  }
  obNext.addEventListener('click', () => {
    if (obStep === 1) { obShow(2); return; }
    onboard.classList.add('hidden');
    try { localStorage.setItem('cs_onboarded', '1'); } catch (e) { /* 隐私模式忽略 */ }
    generate({ type: sel.type, size: sel.size, seed: randSeed() });
  });
  obBack.addEventListener('click', () => obShow(1));

  /* ---------------- 生成面板（Bottom Sheet） ---------------- */
  function openSheet() {
    sel.type = state.type; sel.size = state.size;
    seedInput.value = state.seed;
    syncChoices();
    backdrop.classList.remove('hidden');
    genSheet.classList.remove('hidden');
  }
  function closeSheet() {
    backdrop.classList.add('hidden');
    genSheet.classList.add('hidden');
  }
  $('btnGen').addEventListener('click', openSheet);
  $('btnSheetClose').addEventListener('click', closeSheet);
  backdrop.addEventListener('click', closeSheet);
  $('btnSeedRnd').addEventListener('click', () => { seedInput.value = randSeed(); });
  $('btnSheetGen').addEventListener('click', () => {
    const s = parseInt(seedInput.value, 10);
    closeSheet();
    generate({ type: sel.type, size: sel.size, seed: s > 0 ? s : randSeed() }, true);
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') closeSheet();
  });

  /* ---------------- 顶栏 / 浮动按钮 ---------------- */
  modesEl.querySelectorAll('.cs-mode').forEach(b => {
    b.addEventListener('click', () => {
      modesEl.querySelectorAll('.cs-mode').forEach(x => x.classList.toggle('active', x === b));
      state.layer = b.dataset.layer;
      Layers.set(state.layer);
      renderLegend(); updateInfo(); dirty();
    });
  });
  $('fabCenter').addEventListener('click', () => {
    if (!curCity) return;
    cam.cx = curCity.center.x * CELL;
    cam.cy = curCity.center.y * CELL;
    if (cam.zoom < 0.8) cam.zoom = 0.8;
    updateInfo(); dirty();
  });
  $('fabRegen').addEventListener('click', () => {
    generate({ type: state.type, size: state.size, seed: randSeed() }, true);
  });
  function exportPNG() {
    if (!curTerrain) { toast('请先生成城市'); return; }
    cv.toBlob(b => {
      if (!b) { toast('导出失败'); return; }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(b);
      a.download = `city-studio-${state.type}-${state.seed}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast('已导出 PNG');
    }, 'image/png');
  }
  $('btnExport').addEventListener('click', exportPNG);
  $('fabShot').addEventListener('click', exportPNG);

  /* ---------------- 底部工具栏 ---------------- */
  $('btnZoomIn').addEventListener('click', () => zoomAt(W / 2, H / 2, 1.35));
  $('btnZoomOut').addEventListener('click', () => zoomAt(W / 2, H / 2, 1 / 1.35));
  $('btnFit').addEventListener('click', fitView);
  btnUndo.addEventListener('click', undo);
  btnRedo.addEventListener('click', redo);

  window.addEventListener('keydown', e => {
    if (e.target && /input|textarea|select/i.test(e.target.tagName)) return;
    const meta = e.ctrlKey || e.metaKey;
    if (meta && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
    } else if (meta && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      redo();
    }
  });

  /* ---------------- 指针交互（平移 / 缩放 / 悬停） ---------------- */
  const pointers = new Map();
  function evPos(e) {
    const r = cv.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  cv.addEventListener('pointerdown', e => {
    cv.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, evPos(e));
    if (pointers.size === 1) cv.classList.add('panning');
    state.hover = null;
  });
  cv.addEventListener('pointermove', e => {
    const p = pointers.get(e.pointerId);
    const n = evPos(e);
    if (!p) { // 悬停信息
      state.hover = n;
      const w = screenToWorld(n.x, n.y);
      const inf = Layers.infoAt(w.x, w.y);
      if (inf) {
        infoEl.textContent =
          `(${inf.gx}, ${inf.gy}) · ${inf.sea ? '水域' : '高程 ' + inf.h + ' m'} · ${inf.zone}` +
          (inf.station ? ` · 地铁「${inf.station}」${fmtDist(inf.stationDist)}` : '');
      } else updateInfo();
      dirty();
      return;
    }
    if (pointers.size === 1) { // 单指平移
      cam.cx -= (n.x - p.x) / cam.zoom;
      cam.cy -= (n.y - p.y) / cam.zoom;
      dirty();
    } else if (pointers.size === 2) { // 双指捏合 + 平移
      const ids = [...pointers.keys()];
      const other = pointers.get(ids[0] === e.pointerId ? ids[1] : ids[0]);
      const pm = { x: (p.x + other.x) / 2, y: (p.y + other.y) / 2 };
      const pd = Math.hypot(p.x - other.x, p.y - other.y) || 1;
      const nm = { x: (n.x + other.x) / 2, y: (n.y + other.y) / 2 };
      const nd = Math.hypot(n.x - other.x, n.y - other.y) || 1;
      cam.cx -= (nm.x - pm.x) / cam.zoom;
      cam.cy -= (nm.y - pm.y) / cam.zoom;
      zoomAt(nm.x, nm.y, nd / pd);
    }
    p.x = n.x; p.y = n.y;
  });
  function endPointer(e) {
    pointers.delete(e.pointerId);
    if (pointers.size === 0) cv.classList.remove('panning');
  }
  cv.addEventListener('pointerup', endPointer);
  cv.addEventListener('pointercancel', endPointer);
  cv.addEventListener('pointerleave', () => {
    if (pointers.size === 0) { state.hover = null; updateInfo(); dirty(); }
  });
  cv.addEventListener('wheel', e => {
    e.preventDefault();
    const p = evPos(e);
    zoomAt(p.x, p.y, Math.exp(-e.deltaY * 0.0015));
  }, { passive: false });

  /* ---------------- 渲染循环 ---------------- */
  function drawHover() {
    if (!state.hover || !curTerrain) return;
    const { x, y } = state.hover;
    ctx.save();
    ctx.strokeStyle = 'rgba(13,21,38,.65)';
    ctx.lineWidth = 3;
    cross(x, y);
    ctx.strokeStyle = 'rgba(255,255,255,.95)';
    ctx.lineWidth = 1.2;
    cross(x, y);
    ctx.restore();
    function cross(px, py) {
      ctx.beginPath();
      ctx.moveTo(px - 10, py); ctx.lineTo(px - 4, py);
      ctx.moveTo(px + 4, py); ctx.lineTo(px + 10, py);
      ctx.moveTo(px, py - 10); ctx.lineTo(px, py - 4);
      ctx.moveTo(px, py + 4); ctx.lineTo(px, py + 10);
      ctx.stroke();
    }
  }
  function frame() {
    if (dirtyFlag) {
      dirtyFlag = false;
      ctx.clearRect(0, 0, W, H);
      Layers.render(ctx, cam, W, H);
      drawHover();
    }
    requestAnimationFrame(frame);
  }

  /* ---------------- 初始化 ---------------- */
  function init() {
    buildChoices(obTypes, TYPES, 'type');
    buildChoices(obSizes, SIZES, 'size');
    buildChoices(sheetTypes, TYPES, 'type');
    buildChoices(sheetSizes, SIZES, 'size');
    obShow(1);
    window.addEventListener('resize', resize);
    if (window.ResizeObserver) new ResizeObserver(resize).observe(stage);
    resize();
    renderLegend();
    updateHistoryBtns();
    requestAnimationFrame(frame);
    let onboarded = false;
    try { onboarded = !!localStorage.getItem('cs_onboarded'); } catch (e) { /* 忽略 */ }
    if (onboarded) {
      onboard.classList.add('hidden');
      generate({ type: 'inland', size: 'medium', seed: randSeed() });
    } else {
      onboard.classList.remove('hidden');
    }
  }
  init();

  NS.App = {
    state, cam,
    generate, fitView,
    get terrain() { return curTerrain; },
    get city() { return curCity; },
  };
})(window.CityStudio = window.CityStudio || {});
