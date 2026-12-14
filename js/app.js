/* 东风波铁路查询 · 自建轻量 App —— 地图渲染 + 车次搜索 + 实时推算 */
(function () {
  'use strict';

  const R = window.Rail;
  const canvas = document.getElementById('map');
  const ctx = canvas.getContext('2d');
  const statusEl = document.getElementById('status');
  const searchInput = document.getElementById('search');
  const searchBtn = document.getElementById('searchBtn');
  const suggestEl = document.getElementById('suggest');
  const historyBar = document.getElementById('historyBar');
  const HISTORY_KEY = 'railway-search-history';
  const HISTORY_MAX = 6;
  const resultEl = document.getElementById('result');
  const closeBtn = document.getElementById('closeBtn');
  const clockEl = document.getElementById('clock');
  const legendCard = document.getElementById('legendCard');
  const legendToggle = document.getElementById('legendToggle');
  const colorToggle = document.getElementById('colorToggle');
  const COLOR_KEY = 'railway-color-terrain';

  let rail = null;          // 路路通版铁路数据(无 bin、无网站版)
  let boundaries = null;    // 行政边界 GeoJSON
  let terrain = null;       // 地形晕渲底图
  let routeLines = null;    // 车次→完整经由（线路上全部站点，CC BY 4.0）
  let stationXY = null;     // 站名→[x,y]（含插值小站），用于缺失路径区间逐站直线插值
  let tileSource = null;    // 分类瓦片数据源
  let loadedZoom = -1;      // 已加载的瓦片层级
  let view = { cx: 0.79, cy: 0.39, zoom: 5.2 }; // 视图中心(mercator)+缩放
  let dpr = 1, W = 0, H = 0;
  let selectedTrain = null; // 当前选中的车次索引
  let selectedIv = null;    // 选中车次当前所在区间
  let followTrain = false;  // 是否让地图持续跟踪选中列车
  let lastFrame = 0;
  let needRedraw = true;

  // 离屏底图缓存：边界/铁路/站点只在视图变化时重画，列车层每帧画
  const bgCanvas = document.createElement('canvas');
  const bgCtx = bgCanvas.getContext('2d');
  let bgDirty = true;
  let bgView = null;      // 底图最近一次完整渲染时的视图(zoom,cx,cy)
  let pinching = false;   // 双指缩放进行中：用变换预览，避免每帧全量重绘

  // 中国范围 mercator 大致边界，用于限制平移
  const BOUNDS = { x0: 0.70, x1: 0.88, y0: 0.31, y1: 0.46 };

  function status(msg) { statusEl.textContent = msg; }

  // ===== 坐标变换 =====
  function scale() { return Math.pow(2, view.zoom) * 256; } // 每 1.0 mercator 对应的像素
  function mercToScreen(mx, my) {
    return [
      W / 2 + (mx - view.cx) * scale(),
      H / 2 + (my - view.cy) * scale()
    ];
  }
  function screenToMerc(sx, sy) {
    return [
      view.cx + (sx - W / 2) / scale(),
      view.cy + (sy - H / 2) / scale()
    ];
  }

  // 确保指定 zoom 的瓦片已加载；加载完触发底图重绘
  function ensureZoom(z) {
    z = Math.max(0, Math.min(11, z));
    if (!tileSource || tileSource.cache.has(z)) { loadedZoom = z; bgDirty = true; return; }
    tileSource.loadZoom(z).then(() => {
      loadedZoom = z; bgDirty = true; needRedraw = true;
    }).catch(() => { /* 该层级尚未打包，用已有层级 overzoom 显示 */ });
  }

  // ===== 初始化 =====
  async function init() {
    try {
      status('正在加载铁路数据…');
      // 边界用 gzip 版本（12.6MB→3.8MB，加载快），失败回退原始
      const loadBoundaries = async () => {
        try {
          const resp = await fetch('data/boundaries.json.gz');
          if (!resp.ok) throw new Error('no gz');
          const gzBuf = await resp.arrayBuffer();
          const txt = await new Response(
            new Blob([gzBuf]).stream().pipeThrough(new DecompressionStream('gzip'))
          ).text();
          return JSON.parse(txt);
        } catch (e) {
          return await fetch('data/boundaries.json').then(x => x.json());
        }
      };
      const loadRouteLines = async () => {
        try {
          const resp = await fetch('data/route-full.json.gz');
          if (!resp.ok) return null;
          const gzBuf = await resp.arrayBuffer();
          const txt = await new Response(
            new Blob([gzBuf]).stream().pipeThrough(new DecompressionStream('gzip'))
          ).text();
          return JSON.parse(txt);
        } catch (_) { return null; }
      };
      const loadStationXY = async () => {
        try {
          const resp = await fetch('data/station-extra.json.gz');
          if (!resp.ok) return null;
          const txt = await new Response(
            new Blob([await resp.arrayBuffer()]).stream().pipeThrough(new DecompressionStream('gzip'))
          ).text();
          return JSON.parse(txt);
        } catch (_) { return null; }
      };
      const [r, b, rl, sxy] = await Promise.all([
        R.loadRail('data/geometry.json.gz', 'data/schedule.json.gz'),
        loadBoundaries(),
        loadRouteLines(),
        loadStationXY()
      ]);
      rail = r;                    // 唯一路路通版
      boundaries = b;
      // route-full 新格式 {names,data}：按车次名建 Map（与 schedule 索引解耦）
      if (rl && Array.isArray(rl.names) && Array.isArray(rl.data)) {
        const m = new Map();
        for (let i = 0; i < rl.names.length; i++) m.set(rl.names[i], rl.data[i]);
        routeLines = m;
      } else {
        routeLines = rl;   // 兼容旧格式
      }
      stationXY = sxy;
      // 构造"逐站坐标路径"：车次名 → [[站名,km,x,y,是否办客],...]
      // 供 bin 无几何路径的区间逐站直线插值(车沿每个小站平滑移动)
      buildFallbackPaths();
      // 地形底图异步加载，失败不影响铁路显示
      if (window.Terrain) {
        terrain = new window.Terrain();
        // 读取彩色地形开关状态（默认开）
        let colorOn = true;
        try { const v = localStorage.getItem(COLOR_KEY); if (v === '0') colorOn = false; } catch (_) {}
        terrain.setVivid(colorOn);
        colorToggle.setAttribute('aria-pressed', colorOn ? 'true' : 'false');
        // vivid 瓦片陆续加载完成 → 触发底图重绘
        terrain.onProgress = () => {
          if (!pinching) bgDirty = true; // 手势中不触发完整重绘
          needRedraw = true;
        };
        terrain.load().then(ok => { if (ok) { bgDirty = true; needRedraw = true; } });
      }
      const d = new Date();
      status(`已加载 ${rail.trains.length} 车次 · 当前时间 ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')} 实时播放`);
      resize();
      bindEvents();
      renderHistory();
      loop(performance.now());
      // 加载分类瓦片（初始层级），加载完触发重绘
      tileSource = new window.TileSource();
      ensureZoom(Math.round(view.zoom + 1));
      // 缓存完成后注册 service worker
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('sw.js').catch(() => {});
      }
    } catch (e) {
      console.error(e);
      const isFetch = /Failed to fetch|NetworkError|load failed/i.test(e.message || '');
      if (isFetch) {
        status('数据加载失败：请通过 http(s) 网址打开，不要直接双击文件');
        resultEl.innerHTML = '<div class="res-head">无法加载数据</div>' +
          '<div class="res-sub">这个文件需要从网站打开。<br>' +
          '• iPhone：用 Safari 打开网址<br>' +
          '• 电脑：访问 https://idareyou666.github.io/railway-query/<br>' +
          '不要直接双击 index.html 文件。</div>';
        resultEl.classList.remove('hidden');
      } else {
        status('加载失败：' + e.message);
      }
    }
  }

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = canvas.clientWidth; H = canvas.clientHeight;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    bgCanvas.width = canvas.width; bgCanvas.height = canvas.height;
    bgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    bgDirty = true;
    needRedraw = true;
  }

  // ===== 渲染 =====
  // 当前屏幕对应的 mercator 可视范围
  function viewport() {
    const [x0, y0] = screenToMerc(0, 0);
    const [x1, y1] = screenToMerc(W, H);
    return { x0, y0, x1, y1 };
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    if (!rail) return;
    // 底图（边界+铁路+站点）只在视图变化时重画到离屏 canvas
    // 双指手势中强制不重画（冻结底图，只做变换预览），彻底避免卡顿
    if (bgDirty && !pinching) {
      drawBoundaries();
      // 有分类瓦片用瓦片渲染真实分类；否则回退到 bin 推断线路
      if (tileSource && loadedZoom >= 0) {
        const res = tileSource.render(bgCtx, view, W, H, mercToScreen);
        if (!res.ready) { drawRailways(); drawStations(); }
      } else {
        drawRailways(); drawStations();
      }
      bgDirty = false;
      bgView = { zoom: view.zoom, cx: view.cx, cy: view.cy };
    }
    // 贴底图：双指缩放中对缓存底图做仿射变换预览(快)，松手后再完整重绘
    if (pinching && bgView) {
      const k = Math.pow(2, view.zoom - bgView.zoom); // 当前相对底图的缩放比
      const sc = scale();
      // bgCanvas 像素 p_bg → 当前屏幕：p_screen = k*p_bg + [W/2 + (bgView.cx-view.cx)*sc - W/2*k]
      const dx = W/2 + (bgView.cx - view.cx) * sc - (W/2) * k;
      const dy = H/2 + (bgView.cy - view.cy) * sc - (H/2) * k;
      ctx.save();
      ctx.translate(dx, dy); ctx.scale(k, k);
      ctx.drawImage(bgCanvas, 0, 0, W, H); // 必须指定宽高：bgCanvas是W*dpr物理像素，漏参数会被放大dpr倍
      ctx.restore();
    } else {
      ctx.drawImage(bgCanvas, 0, 0, W, H);
    }
    if (selectedTrain != null) drawSelection();
  }

  function drawBoundaries() {
    if (!boundaries) return;
    const css = getComputedStyle(document.body);
    // 底图画在离屏 canvas
    bgCtx.fillStyle = css.getPropertyValue('--bg-map').trim() || '#0d1b2a';
    bgCtx.fillRect(0, 0, W, H);
    const vp = viewport();
    // 地形晕渲底纹（叠在底色之上、行政边界之下）
    if (terrain && terrain.ready) terrain.render(bgCtx, vp, mercToScreen, view.zoom);

    // 行政边界：白色描边打底 + 彩色线，保证在彩色地形底图上清晰
    const strokeBorders = (features, haloW, lineW, color, haloAlpha) => {
      bgCtx.lineJoin = 'round'; bgCtx.lineCap = 'round';
      bgCtx.lineWidth = haloW; bgCtx.strokeStyle = `rgba(255,255,255,${haloAlpha})`;
      for (const f of features) drawGeom(f.geometry, bgCtx, vp);
      bgCtx.lineWidth = lineW; bgCtx.strokeStyle = color;
      for (const f of features) drawGeom(f.geometry, bgCtx, vp);
    };
    // 省级边界：始终显示，加深加粗作为主要层级
    strokeBorders(boundaries.province.features, 4.2, 2.1, '#3c5368', 0.88);
    // 市级边界：中等缩放显示
    if (view.zoom >= 6.3) strokeBorders(boundaries.city.features, 3.2, 1.4, '#52697d', 0.82);
    // 县级边界：较大缩放显示
    if (view.zoom >= 7.8) strokeBorders(boundaries.county.features, 2.8, 1.1, '#647b8e', 0.78);
    // 九段线
    bgCtx.strokeStyle = css.getPropertyValue('--line-dash').trim() || '#6b7f92';
    bgCtx.setLineDash([4, 3]);
    for (const f of boundaries.boundary_line.features) drawGeom(f.geometry, bgCtx, vp);
    bgCtx.setLineDash([]);

    // 行政区名称：按缩放分级显示 省→市→县
    drawLabels(vp, css);
  }

  // 视口裁剪：判断几何包围盒是否可见（包围盒按经纬度估算）
  function geomVisible(geom, vp) {
    let minx = 2, miny = 2, maxx = -1, maxy = -1;
    const scan = (p) => {
      const [mx, my] = R.lonLatToMercator(p[0], p[1]);
      if (mx < minx) minx = mx; if (mx > maxx) maxx = mx;
      if (my < miny) miny = my; if (my > maxy) maxy = my;
    };
    const rec = (c) => {
      if (typeof c[0] === 'number') scan(c);
      else for (const x of c) rec(x);
    };
    rec(geom.coordinates);
    return !(maxx < vp.x0 || minx > vp.x1 || maxy < vp.y0 || miny > vp.y1);
  }

  // 绘制行政区名称（带描边保证可读），按缩放选择层级并做防重叠
  function drawLabels(vp, css) {
    if (view.zoom < 5.2) return; // 全国视图太密，不显示
    // 省→市→县三级按缩放层级显示名称，字色清晰、白描边保证在彩色底图上可读
    let feats, font, color;
    if (view.zoom < 6.3) {
      feats = boundaries.province.features; font = 600; color = '#33475b';
    } else if (view.zoom < 7.8) {
      feats = boundaries.city.features; font = 600; color = '#4a5d70';
    } else {
      feats = boundaries.county.features; font = 500; color = '#5a6b7c';
    }
    const size = view.zoom < 6.3 ? 14 : (view.zoom < 7.8 ? 13 : 12);
    bgCtx.font = `${font} ${size}px -apple-system, "PingFang SC", sans-serif`;
    bgCtx.textAlign = 'center';
    bgCtx.textBaseline = 'middle';
    bgCtx.lineWidth = 3.5;
    bgCtx.strokeStyle = css.getPropertyValue('--label-halo').trim() || 'rgba(255,255,255,0.92)';
    bgCtx.fillStyle = color;
    const placed = [];
    const minGap = size * 2.6;
    for (const f of feats) {
      const label = f.properties && f.properties.label;
      const name = f.properties && f.properties.name;
      if (!label || !name) continue;
      const [mx, my] = R.lonLatToMercator(label[0], label[1]);
      if (mx < vp.x0 || mx > vp.x1 || my < vp.y0 || my > vp.y1) continue;
      const [x, y] = mercToScreen(mx, my);
      if (x < 0 || y < 0 || x > W || y > H) continue;
      // 防重叠：同屏名称太近则跳过
      let overlap = false;
      for (const p of placed) {
        if (Math.abs(p[0] - x) < minGap && Math.abs(p[1] - y) < minGap * 0.6) { overlap = true; break; }
      }
      if (overlap) continue;
      placed.push([x, y]);
      bgCtx.strokeText(name, x, y);
      bgCtx.fillText(name, x, y);
    }
  }

  function drawGeom(geom, g, vp) {
    if (!geom) return;
    if (vp && !geomVisible(geom, vp)) return;
    const drawRing = (ring) => {
      if (ring.length < 2) return;
      g.beginPath();
      for (let i = 0; i < ring.length; i++) {
        const [mx, my] = R.lonLatToMercator(ring[i][0], ring[i][1]);
        const [x, y] = mercToScreen(mx, my);
        if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();
    };
    if (geom.type === 'MultiPolygon') {
      for (const poly of geom.coordinates) for (const ring of poly) drawRing(ring);
    } else if (geom.type === 'MultiLineString') {
      for (const line of geom.coordinates) drawRing(line);
    }
  }

  function drawRailways() {
    const css = getComputedStyle(document.body);
    // 三等级分组：0普速 1快铁城际 2高铁；按等级配色，高铁最粗在上层
    const colors = [
      css.getPropertyValue('--rail-normal').trim() || '#34495e',
      css.getPropertyValue('--rail-fast').trim() || '#d35400',
      css.getPropertyValue('--rail-high').trim() || '#c0392b'
    ];
    const baseW = Math.max(0.7, Math.min(2.2, (view.zoom - 4) * 0.7));
    const widths = [baseW, baseW * 1.25, baseW * 1.55];
    const V = rail.vertices, P = rail.paths, PTS = rail.points, B = rail.pathBounds, G = rail.pathGrade;
    const vp = viewport();
    // 低缩放时每个屏幕像素对应很多点，抽点以免画 99 万个点
    const step = view.zoom < 6 ? 3 : (view.zoom < 8 ? 2 : 1);
    const groups = [new Path2D(), new Path2D(), new Path2D()];
    for (let p = 0; p < P.length - 1; p++) {
      const o = p * 4;
      if (B[o + 2] < vp.x0 || B[o] > vp.x1 || B[o + 3] < vp.y0 || B[o + 1] > vp.y1) continue;
      const s = P[p], e = P[p + 1];
      if (e - s < 2) continue;
      const gp = groups[G[p]] || groups[0];
      let prev = null;
      for (let c = s; c < e; c += step) {
        const vi = PTS[c] * 2;
        const x = W / 2 + (V[vi] - view.cx) * scale();
        const y = H / 2 + (V[vi + 1] - view.cy) * scale();
        if (prev) { gp.moveTo(prev[0], prev[1]); gp.lineTo(x, y); }
        prev = [x, y];
      }
    }
    bgCtx.lineCap = 'round';
    for (let g = 0; g < 3; g++) {
      bgCtx.strokeStyle = colors[g];
      bgCtx.lineWidth = widths[g];
      bgCtx.stroke(groups[g]);
    }
  }

  function drawStations() {
    if (view.zoom < 6.5) return; // 低缩放不画站点，避免杂乱
    const css = getComputedStyle(document.body);
    // 四级车站：0小型 1区域 2主要 3枢纽；从小到大、灰→绿→蓝→红，枢纽最后画在上层
    const colors = [
      css.getPropertyValue('--st-small').trim() || '#7f8c8d',
      css.getPropertyValue('--st-region').trim() || '#1e8449',
      css.getPropertyValue('--st-major').trim() || '#2874a6',
      css.getPropertyValue('--st-hub').trim() || '#922b21'
    ];
    const S = rail.stations, SG = rail.stationGrade;
    const baseR = Math.max(0.9, (view.zoom - 6) * 0.6);
    const radii = [baseR * 0.85, baseR * 1.15, baseR * 1.5, baseR * 1.9];
    const vp = viewport();
    for (let g = 0; g < 4; g++) {
      bgCtx.fillStyle = colors[g];
      const r = radii[g];
      for (let i = 0; i < S.length; i++) {
        if (SG[i] !== g) continue;
        const mx = S[i * 2], my = S[i * 2 + 1];
        if (mx < vp.x0 || mx > vp.x1 || my < vp.y0 || my > vp.y1) continue;
        const x = W / 2 + (mx - view.cx) * scale();
        const y = H / 2 + (my - view.cy) * scale();
        bgCtx.beginPath(); bgCtx.arc(x, y, r, 0, 6.283); bgCtx.fill();
      }
    }
  }

  function currentMinute() {
    // 连续分钟(含秒)：运行区间内列车平滑移动；停站区间 pathCode=0 固定站点坐标，自然不动
    return R.localMinute();
  }

  function drawSelection() {
    const minute = currentMinute();
    const ivs = R.trainIntervals(rail, selectedTrain);
    const pos = new Float32Array(3);
    let found = null;
    for (const o of ivs) {
      const b = o * 6;
      const start = rail.intervals[b], dur = rail.intervals[b + 1];
      const elapsed = (minute - start + R.DAY) % R.DAY;
      if (elapsed < dur && R.intervalPosition(rail, o, minute, pos)) { found = o; break; }
    }
    selectedIv = found;
    // 车次类型配色（原站规则 G蓝/D紫/C青绿/V粉/Z青…）
    const trainName = rail.trains[selectedTrain] || '';
    const trainColor = R.trainColor(trainName);
    // 画整条车次轨迹（高亮）
    ctx.strokeStyle = trainColor;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    let any = false;
    for (const o of ivs) {
      const b = o * 6;
      const pc = rail.intervals[b + 5];
      const from = rail.intervals[b + 3], to = rail.intervals[b + 4];
      if (pc === 0) {
        // 无 bin 几何的运行区间：用逐站坐标折线画轨迹(含小站)
        if (from === to) continue;
        const fp = rail._fallbackPaths;
        const path = fp && fp.get(trainName);
        if (!path || path.length < 2) continue;
        const fn = rail.stationNames[from], tn = rail.stationNames[to];
        let i0 = -1, i1 = -1;
        for (let i = 0; i < path.length; i++) {
          if (i0 < 0 && path[i][0] === fn) i0 = i;
          if (path[i][0] === tn) { i1 = i; break; }
        }
        if (i0 < 0 || i1 <= i0) continue;
        any = true;
        let prev = null;
        for (let i = i0; i <= i1; i++) {
          const [x, y] = mercToScreen(path[i][2], path[i][3]);
          if (prev) { ctx.moveTo(prev[0], prev[1]); ctx.lineTo(x, y); }
          prev = [x, y];
        }
        continue;
      }
      const T = Math.abs(pc) - 1;
      if (T < 0 || T >= rail.paths.length - 1) continue;
      any = true;
      let prev = null;
      for (let c = rail.paths[T]; c < rail.paths[T + 1]; c++) {
        const vi = rail.points[c] * 2;
        const [x, y] = mercToScreen(rail.vertices[vi], rail.vertices[vi + 1]);
        if (prev) { ctx.moveTo(prev[0], prev[1]); ctx.lineTo(x, y); }
        prev = [x, y];
      }
    }
    if (any) ctx.stroke();

    // 高亮列车当前位置 + 车次号标注
    if (found != null) {
      R.intervalPosition(rail, found, minute, pos);
      const [x, y] = mercToScreen(pos[0], pos[1]);
      ctx.fillStyle = trainColor;
      ctx.beginPath(); ctx.arc(x, y, 6, 0, 6.283); ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke();
      // 车次号标签（白底 + 车次类型色文字）
      const label = trainName;
      ctx.font = '600 13px -apple-system, "PingFang SC", sans-serif';
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      const tx = x + 9, ty = y - 10;
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.fillRect(tx - 2, ty - 8, tw + 4, 16);
      ctx.fillStyle = trainColor;
      ctx.fillText(label, tx, ty);
    }
  }

  // ===== 主循环 =====
  function loop(now) {
    lastFrame = now;
    needRedraw = true; // 跟随本机时间，逐帧平滑
    trackSelectedTrain(); // 镜头持续跟随选中列车
    // 缩放跨层级时加载对应分类瓦片（双指手势中跳过，松手后再加载，避免中途卡顿）
    if (tileSource && !pinching) {
      const wantZ = Math.max(0, Math.min(11, Math.round(view.zoom + 1)));
      if (wantZ !== loadedZoom && !tileSource.cache.has(wantZ) && !tileSource.failed.has(wantZ)) ensureZoom(wantZ);
      else if (wantZ !== loadedZoom && tileSource.cache.has(wantZ)) { loadedZoom = wantZ; bgDirty = true; }
    }
    if (needRedraw) { draw(); needRedraw = false; }
    requestAnimationFrame(loop);
  }

  function updateClock() {
    const d = new Date();
    const hhmm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    clockEl.textContent = hhmm + ':' + String(d.getSeconds()).padStart(2, '0');
  }

  // ===== 交互 =====
  function bindEvents() {
    window.addEventListener('resize', resize);
    legendToggle.addEventListener('click', () => legendCard.classList.toggle('collapsed'));
    colorToggle.addEventListener('click', () => {
      const on = colorToggle.getAttribute('aria-pressed') !== 'true';
      colorToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
      try { localStorage.setItem(COLOR_KEY, on ? '1' : '0'); } catch (_) {}
      if (terrain) terrain.setVivid(on);
      bgDirty = true; needRedraw = true; // 立即重绘底图
    });
    searchBtn.addEventListener('click', () => { suggestEl.classList.add('hidden'); doSearch(); });
    searchInput.addEventListener('input', renderSuggest);
    searchInput.addEventListener('focus', renderSuggest);
    searchInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') { suggestEl.classList.add('hidden'); doSearch(); }
      if (e.key === 'Escape') suggestEl.classList.add('hidden');
    });
    // 关闭当前车次查询：清空选中状态，地图恢复无车（只有右上角×触发）
    function clearSelection() {
      selectedTrain = null; selectedIv = null; followTrain = false;
      resultEl.classList.add('hidden');
      suggestEl.classList.add('hidden');
      needRedraw = true;
    }
    closeBtn.addEventListener('click', clearSelection);
    setInterval(updateClock, 1000);

    // 地图拖拽 / 缩放
    let dragging = false, lastX = 0, lastY = 0, downX = 0, downY = 0;
    // Pointer 事件只处理鼠标；触摸的拖拽/缩放交给 touch 事件，避免两套逻辑打架导致跳屏
    canvas.addEventListener('pointerdown', e => {
      if (e.pointerType !== 'mouse') return;
      followTrain = false;
      suggestEl.classList.add('hidden');
      downX = e.clientX; downY = e.clientY;
      dragging = true; lastX = e.clientX; lastY = e.clientY;
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointermove', e => {
      if (e.pointerType !== 'mouse' || !dragging) return;
      const dx = e.clientX - lastX, dy = e.clientY - lastY;
      lastX = e.clientX; lastY = e.clientY;
      view.cx = clamp(view.cx - dx / scale(), BOUNDS.x0, BOUNDS.x1);
      view.cy = clamp(view.cy - dy / scale(), BOUNDS.y0, BOUNDS.y1);
      bgDirty = true; needRedraw = true;
    });
    canvas.addEventListener('pointerup', e => {
      if (e.pointerType !== 'mouse') return;
      dragging = false;
      try { canvas.releasePointerCapture(e.pointerId); } catch (_) {}
      const moved = Math.hypot(e.clientX - downX, e.clientY - downY);
      if (moved < 6 && selectedTrain != null && rail) {
        if (resultEl.classList.contains('hidden')) {
          showResult(selectedTrain, rail.trains[selectedTrain]);
        } else {
          resultEl.classList.add('hidden');
        }
      }
    });
    canvas.addEventListener('wheel', e => {
      e.preventDefault();
      followTrain = false; // 用户手动缩放 → 暂停镜头跟踪
      const [mx, my] = screenToMerc(e.clientX, e.clientY);
      view.zoom = clamp(view.zoom - e.deltaY * 0.002, 4.5, 16);
      const [nx, ny] = screenToMerc(e.clientX, e.clientY);
      view.cx += mx - nx; view.cy += my - ny;
      view.cx = clamp(view.cx, BOUNDS.x0, BOUNDS.x1);
      view.cy = clamp(view.cy, BOUNDS.y0, BOUNDS.y1);
      bgDirty = true; needRedraw = true;
    }, { passive: false });
    // 触摸：单指拖拽 / 双指缩放。真机防跳核心：双指放下瞬间坐标会跳变，
    // 必须"连续多帧、同方向、渐进变化"才认定为真实缩放，单帧跳变一律忽略。
    let pinchDist = 0, pinchBase = 0;
    let pinchFrames = 0, pinchSign = 0;   // 连续同向帧数 / 方向(1张开,-1捏合)
    let touchLast = null, touchMoved = 0;
    let dragActive = false;               // 单指：累计移动够阈值才真拖拽



    canvas.addEventListener('touchstart', e => {
      suggestEl.classList.add('hidden');
      if (e.touches.length === 2) {
        pinchDist = pinchBase = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
        pinchFrames = 0; pinchSign = 0;
        pinching = true; touchLast = null;
      } else if (e.touches.length === 1) {
        touchLast = { x: e.touches[0].clientX, y: e.touches[0].clientY };
        touchMoved = 0; dragActive = false;
      }
    }, { passive: true });

    canvas.addEventListener('touchmove', e => {
      if (e.touches.length === 2 && pinching) {
        e.preventDefault();
        followTrain = false;
        const t0 = e.touches[0], t1 = e.touches[1];
        const d = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY);
        const dev = d / (pinchBase || 1) - 1;  // 相对基准的偏离

        // 回到基准附近 → 判定为抖动，全部清零（放下不动时一直走这里）
        if (Math.abs(dev) < 0.05) {
          pinchFrames = 0; pinchSign = 0; pinchDist = d; return;
        }
        // 方向与之前相反 → 抖动，重置
        const sign = dev > 0 ? 1 : -1;
        if (pinchSign && sign !== pinchSign) {
          pinchFrames = 0; pinchSign = 0; pinchDist = d; return;
        }
        // 连续同向帧累加
        pinchSign = sign;
        pinchFrames++;
        // 未满 4 帧连续同向 → 不缩放（单帧/偶发跳变在此被吞掉）
        if (pinchFrames < 4) { pinchDist = d; return; }

        // 已确认真实缩放：增量缩放 + 每帧限幅
        const ratio = d / (pinchDist || d);
        if (ratio > 1.3 || ratio < 0.77) { pinchDist = d; return; } // 单帧暴变忽略
        let dz = Math.log2(ratio);
        dz = Math.max(-0.25, Math.min(0.25, dz)); // 每帧最多 0.25 级，杜绝一次性暴跳
        const cx = (t0.clientX + t1.clientX) / 2;
        const cy = (t0.clientY + t1.clientY) / 2;
        const [ax, ay] = screenToMerc(cx, cy);
        view.zoom = clamp(view.zoom + dz, 4.5, 16);
        const sc = scale();
        view.cx = clamp(ax - (cx - W/2) / sc, BOUNDS.x0, BOUNDS.x1);
        view.cy = clamp(ay - (cy - H/2) / sc, BOUNDS.y0, BOUNDS.y1);
        pinchDist = d;
        needRedraw = true;
      } else if (e.touches.length === 1 && touchLast && !pinching) {
        e.preventDefault();
        followTrain = false;
        const t = e.touches[0];
        const dx = t.clientX - touchLast.x, dy = t.clientY - touchLast.y;
        touchMoved += Math.hypot(dx, dy);
        touchLast = { x: t.clientX, y: t.clientY };
        // 累计移动 > 8px 才认定为真拖拽，放下瞬间的微动忽略
        if (!dragActive && touchMoved < 8) return;
        dragActive = true;
        view.cx = clamp(view.cx - dx / scale(), BOUNDS.x0, BOUNDS.x1);
        view.cy = clamp(view.cy - dy / scale(), BOUNDS.y0, BOUNDS.y1);
        bgDirty = true; needRedraw = true;
      }
    }, { passive: false });

    const endTouch = e => {
      if (pinching) {
        if (e.touches.length < 2) { pinching = false; pinchFrames = 0; pinchSign = 0; bgDirty = true; needRedraw = true; }
        pinchDist = 0;
      } else if (e.touches.length === 0 && touchLast) {
        if (touchMoved < 8 && selectedTrain != null && rail) {
          if (resultEl.classList.contains('hidden')) showResult(selectedTrain, rail.trains[selectedTrain]);
          else resultEl.classList.add('hidden');
        }
        touchLast = null;
      }
    };
    canvas.addEventListener('touchend', endTouch, { passive: true });
    canvas.addEventListener('touchcancel', endTouch, { passive: true });
  }

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  // ===== 搜索历史（localStorage，最多 HISTORY_MAX 条）=====
  function getHistory() {
    try {
      const arr = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
      return Array.isArray(arr) ? arr.filter(x => typeof x === 'string').slice(0, HISTORY_MAX) : [];
    } catch (e) { return []; }
  }
  function addHistory(train) {
    let arr = getHistory().filter(x => x !== train); // 去重
    arr.unshift(train);                              // 最近的排最前
    arr = arr.slice(0, HISTORY_MAX);
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(arr)); } catch (e) {}
    renderHistory();
  }
  function renderHistory() {
    const arr = getHistory();
    historyBar.innerHTML = '';
    if (!arr.length) { historyBar.classList.add('hidden'); return; }
    historyBar.classList.remove('hidden');
    for (const t of arr) {
      const chip = document.createElement('button');
      chip.className = 'history-chip';
      chip.textContent = t;
      chip.addEventListener('click', () => {
        searchInput.value = t;
        doSearch();
      });
      historyBar.appendChild(chip);
    }
  }

  // 构造逐站坐标路径：车次名 → [[站名, km, x, y, 办客], ...]
  //  Combine 途经表站点(含小站)与站坐标表；供缺失 bin 路径的区间逐站插值。
  function buildFallbackPaths() {
    const fp = new Map();
    if (!routeLines || !stationXY) { rail._fallbackPaths = fp; return; }
    const names = routeLines instanceof Map ? [...routeLines.keys()] : Object.keys(routeLines);
    for (const nm of names) {
      const data = routeLines instanceof Map ? routeLines.get(nm) : routeLines[nm];
      if (!data || !data.stops || !data.stops.length) continue;
      const path = [];
      for (const st of data.stops) {
        const xy = stationXY[st[0]];
        if (xy && Number.isFinite(xy[0]) && Number.isFinite(xy[1])) {
          path.push([st[0], st[1], xy[0], xy[1], st[2] ? 1 : 0]);
        }
      }
      if (path.length >= 2) fp.set(nm, path);
    }
    rail._fallbackPaths = fp;
  }

  // 显示名：捆绑的上下行车次用 / 连接，如 Z176/Z177
  function trainLabel(idx) {
    const al = rail && rail.aliases && rail.aliases[idx];
    return (al && al.length > 1) ? al.join('/') : (rail ? rail.trains[idx] : '');
  }

  // 车次匹配：主名 + 全部别名(上下行)，如 Z176/Z177 搜任一都能命中同一趟
  function matchAlias(i, q, exact) {
    const names = rail.aliases && rail.aliases[i] ? rail.aliases[i] : [rail.trains[i]];
    for (const n of names) {
      if (exact ? n === q : n.startsWith(q)) return true;
    }
    return false;
  }

  // 输入联想：部分车次号快速匹配填充
  function renderSuggest() {
    if (!rail) return;
    const q = searchInput.value.trim().toUpperCase();
    if (!q) { suggestEl.classList.add('hidden'); suggestEl.innerHTML = ''; return; }
    // 收集全部前缀匹配，按匹配度排序：精确匹配 > 名字越短越优先 > 表内顺序。
    // 例：搜 G23 → G23 排第一，然后 G238/G239 > G2311/G2356...
    const cand = [];
    const seen = new Set();
    for (let i = 0; i < rail.trains.length; i++) {
      const names = rail.aliases && rail.aliases[i] ? rail.aliases[i] : [rail.trains[i]];
      let exact = false, minLen = Infinity;
      for (const n of names) {
        if (n === q) exact = true;
        if (n.startsWith(q) && n.length < minLen) minLen = n.length;
      }
      if (!isFinite(minLen)) continue;
      const label = trainLabel(i);
      if (seen.has(label)) continue;   // 同名车次(不同版本/时期)只显示一条
      seen.add(label);
      cand.push({ i, exact, minLen });
    }
    // 精确优先；再按最短匹配名长度升序（越接近输入越靠前）；再按表内顺序
    cand.sort((a, b) => (b.exact - a.exact) || (a.minLen - b.minLen) || (a.i - b.i));
    const matches = cand.slice(0, 8).map(x => x.i);
    if (!matches.length) { suggestEl.classList.add('hidden'); suggestEl.innerHTML = ''; return; }
    suggestEl.innerHTML = '';
    for (const idx of matches) {
      const name = rail.trains[idx];
      const label = trainLabel(idx);
      const ep = rail.endpoints && rail.endpoints[idx];
      const route = ep && ep.length === 2
        ? (rail.stationNames[ep[0]] || '') + ' → ' + (rail.stationNames[ep[1]] || '')
        : '';
      const item = document.createElement('button');
      item.className = 'suggest-item';
      item.innerHTML = `<span class="train-dot" style="background:${R.trainColor(name)}"></span>` +
        `<span class="sg-name">${escapeHtml(label)}</span>${statusTag(idx, true)}` +
        `<span class="sg-route">${escapeHtml(route)}</span>`;
      item.addEventListener('click', () => {
        searchInput.value = name;
        suggestEl.classList.add('hidden');
        doSearch();
      });
      suggestEl.appendChild(item);
    }
    suggestEl.classList.remove('hidden');
  }

  // 在某个数据源里查车次，返回最佳匹配索引(精确优先，其次前缀)
  function findIn(src, q) {
    if (!src) return -1;
    for (let i = 0; i < src.trains.length; i++) if (matchAliasIn(src, i, q, true)) return i;
    for (let i = 0; i < src.trains.length; i++) if (matchAliasIn(src, i, q, false)) return i;
    return -1;
  }
  function matchAliasIn(src, i, q, exact) {
    const names = src.aliases && src.aliases[i] ? src.aliases[i] : [src.trains[i]];
    for (const n of names) if (exact ? n === q : n.startsWith(q)) return true;
    return false;
  }
  function doSearch() {
    if (!rail) return;
    const q = searchInput.value.trim().toUpperCase();
    if (!q) return;
    const idx = findIn(rail, q);
    if (idx < 0) { showResult(null, q); return; }
    addHistory(q);
    selectedTrain = idx;
    followTrain = true;
    focusTrain(idx);
    showResult(idx, rail.trains[idx]);
    needRedraw = true;
  }

  // 该车是否有"忠于路路通"的权威途经表(auth=1且非调图车)
  function hasAuthRoute(src, idx) {
    if (!src || src._source !== 'llt') return false;
    if (src.status && src.status[idx] === 1) return false;   // 调图车不给
    const name = src.trains[idx];
    const item = routeLines instanceof Map ? routeLines.get(name)
               : (routeLines && routeLines[name]);
    return !!(item && item.auth === 1 && item.stops && item.stops.length);
  }

  // 车在屏幕上的期望位置：水平居中、垂直偏下（避开顶部结果卡片）
  // 返回"为了让车落在该点，视图中心应处的 mercator 坐标"
  function focusCenterFor(carX, carY) {
    const s = scale();
    // 目标屏幕点：(W/2, H*0.62)，换算所需视图中心。
    // screenY = H/2 + (carY - view.cy)*s，要 screenY=0.62H 则 view.cy = carY - 0.12H/s
    const cx = carX;                                    // 水平居中
    const cy = carY - (H * 0.62 - H / 2) / s;           // 视图中心上移 → 车显示在中心下方
    return [clamp(cx, BOUNDS.x0, BOUNDS.x1), clamp(cy, BOUNDS.y0, BOUNDS.y1)];
  }

  // 算出选中列车此刻的 mercator 位置 [x,y]（沿路径插值），不在运行段则返回 null
  function selectedTrainPos() {
    if (selectedTrain == null) return null;
    const minute = currentMinute();
    const ivs = R.trainIntervals(rail, selectedTrain);
    const pos = new Float32Array(3);
    for (const o of ivs) {
      const b = o * 6, start = rail.intervals[b], dur = rail.intervals[b + 1];
      if ((minute - start + R.DAY) % R.DAY < dur && R.intervalPosition(rail, o, minute, pos)) {
        return [pos[0], pos[1]];
      }
    }
    return null;
  }

  function focusTrain(idx) {
    const ivs = R.trainIntervals(rail, idx);
    if (!ivs.length) return;
    // 优先定位到列车此刻的真实位置（沿轨迹插值点）
    let p = selectedTrainPos();
    if (!p) {
      // 不在运行段：退而求其次，定位到最近一个将发车/刚发车区间的起点站
      const minute = currentMinute();
      let target = ivs.find(o => rail.intervals[o * 6 + 5] !== 0) ?? ivs[0];
      let best = Infinity;
      for (const o of ivs) {
        const wait = (rail.intervals[o * 6] - minute + R.DAY) % R.DAY;
        if (wait < best) { best = wait; target = o; }
      }
      const from = rail.intervals[target * 6 + 3];
      p = [rail.stations[from * 2], rail.stations[from * 2 + 1]];
    }
    if (p && Number.isFinite(p[0])) {
      view.zoom = Math.max(view.zoom, 8.5);
      const [fcx, fcy] = focusCenterFor(p[0], p[1]);
      view.cx = fcx; view.cy = fcy;
      bgDirty = true;
    }
  }

  // 镜头跟随选中列车：仅当车偏离屏幕中心超过阈值才平滑重新居中，
  // 车在中心附近时镜头静止，避免逐帧重绘底图（区县+铁路网很重）。
  function trackSelectedTrain() {
    if (!followTrain || selectedTrain == null) return;
    const p = selectedTrainPos();
    if (!p) return;
    const [wantCx, wantCy] = focusCenterFor(p[0], p[1]); // 车应处的理想视图中心
    const dcx = wantCx - view.cx, dcy = wantCy - view.cy;
    const s = scale();
    const deadPx = Math.min(W, H) * 0.10; // 死区：偏差 < 10% 屏宽不动，省去重绘
    if (Math.abs(dcx) * s < deadPx && Math.abs(dcy) * s < deadPx) return;
    view.cx += dcx * 0.15;
    view.cy += dcy * 0.15;
    bgDirty = true;
  }

  // 生成"途经线路"完整经由表（含不办客小站），办客站带*高亮，客里表里程
  function buildRouteLinesHtml(idx) {
    // 按车次名(含上下行别名)查找，不再用索引（两个数据源顺序不同）
    let data = null;
    if (routeLines instanceof Map) {
      const names = (rail.aliases && rail.aliases[idx]) || [rail.trains[idx]];
      for (const n of names) {
        if (routeLines.has(n)) { data = routeLines.get(n); break; }
      }
      // 带字母后缀的旧车次名也试一下（D202B -> D202）
      if (!data) {
        for (const n of names) {
          const base = n.replace(/[A-Z]$/, '');
          if (base !== n && routeLines.has(base)) { data = routeLines.get(base); break; }
        }
      }
    } else {
      data = routeLines && routeLines[idx];   // 兼容旧格式
    }
    if (!data || !data.stops || !data.stops.length) return '';
    const stops = data.stops; // [[站名, km, 是否办客, 线路名], ...]
    // 站名->发车时间
    const timeByStation = new Map();
    for (const o of R.trainIntervals(rail, idx)) {
      const b = o * 6, sn = rail.stationNames[rail.intervals[b + 3]];
      if (sn && !timeByStation.has(sn)) timeByStation.set(sn, rail.intervals[b]);
    }
    let rows = '';
    for (const [sname, km, isStop, line] of stops) {
      const t = timeByStation.get(sname);
      // 办客站：带*高亮深色；非办客小站：淡化
      const cls = isStop ? 'rl-stop' : 'rl-pass';
      rows += `<tr class="${cls}"><td>${escapeHtml(sname)}` +
              (isStop ? '<sup class="rl-star">*</sup>' : '') +
              (t != null && isStop ? `<span class="rl-time">${R.fmtMinute(t)}</span>` : '') +
              `</td><td class="rl-line">${escapeHtml(line || '—')}</td>` +
              `<td class="rl-km">${km}km</td></tr>`;
    }
    return `<details class="route-lines"><summary>途经线路 <span class="rl-count">${stops.length}站</span></summary>` +
           `<div class="rl-scroll"><table class="rl-table"><thead><tr><th>车站</th><th>线路名称</th><th>里程</th></tr></thead>` +
           `<tbody>${rows}</tbody></table></div></details>`;
  }

  function showResult(idx, query) {
    if (idx == null) {
      document.getElementById('resultBody').innerHTML = `<div class="res-head">未找到车次 ${escapeHtml(query)}</div><div class="res-sub">试试完整车次号，如 Z176、V786、C15</div>`;
      resultEl.classList.remove('hidden');
      return;
    }
    const minute = currentMinute();
    const ivs = R.trainIntervals(rail, idx);
    const name = rail.trains[idx];
    // 定位当前区间
    let cur = null, curIdx = -1;
    for (let i = 0; i < ivs.length; i++) {
      const o = ivs[i], b = o * 6, start = rail.intervals[b], dur = rail.intervals[b + 1];
      if ((minute - start + R.DAY) % R.DAY < dur) { cur = o; curIdx = i; break; }
    }
    const color = R.trainColor(name);
    const srcBadge = '<span class="src-badge src-llt" title="路路通官方时刻+途经">路路通</span>';
    // 全程区间（始发 → 终点）
    let routeHtml = '';
    const ep = rail.endpoints && rail.endpoints[idx];
    if (ep && ep.length === 2) {
      const a = rail.stationNames[ep[0]], b = rail.stationNames[ep[1]];
      if (a && b) routeHtml = `<div class="res-route">${escapeHtml(a)} <span>→</span> ${escapeHtml(b)}</div>`;
    }
    let html = `<div class="res-head"><span class="train-dot" style="background:${color}"></span>${escapeHtml(trainLabel(idx))}${srcBadge}${statusTag(idx)}</div>${routeHtml}`;
    if (cur != null) {
      const b = cur * 6;
      const from = rail.stationNames[rail.intervals[b + 3]];
      const to = rail.stationNames[rail.intervals[b + 4]];
      const start = rail.intervals[b], dur = rail.intervals[b + 1];
      const pathCode = rail.intervals[b + 5];
      const isStop = pathCode === 0 && from === to;
      const pct = Math.round(((minute - start + R.DAY) % R.DAY) / dur * 100);
      if (isStop) {
        // 停站区间：显示"停靠XX站 · 停站中"，不显示"XX→XX"
        const departAt = start + dur;
        const minsLeft = Math.max(0, Math.ceil(departAt - minute));
        html += `<div class="res-status">停靠 <b>${escapeHtml(from)}</b> 站 <span class="train-status st-checkingIn">停站中</span></div>`;
        html += `<div class="res-sub">预计 ${R.fmtMinute(departAt)} 发车 · 约 ${minsLeft} 分钟后开车</div>`;
      } else {
        const st = R.trainStatus(start, minute);
        html += `<div class="res-status">正在 <b>${escapeHtml(to || from)}</b> 区间 <span class="train-status st-${st.key}">${st.label}</span></div>`;
        html += `<div class="res-sub">${escapeHtml(from)} → ${escapeHtml(to)} · ${R.fmtMinute(start)} 发车 · 已走 ${pct}%</div>`;
      }
    } else {
      html += `<div class="res-status">该车此刻不在运行中</div>`;
      html += `<div class="res-sub">共 ${ivs.length} 个运行区间</div>`;
    }
    // 途经线路面板——只显示忠于路路通的官方途经表(auth=1且非调图车)；
    // 推断/无数据/调图车/网站版一律不给，避免拿推断数据冒充路路通。
    if (hasAuthRoute(rail, idx)) html += buildRouteLinesHtml(idx);
    // 时刻表（前后几站）
    html += '<div class="res-timeline">';
    // 整趟车时刻表：全部运行段按发车时间排序（跳过停站占位行），卡片内可上下滚动
    const curStart = cur != null ? rail.intervals[cur * 6] : 0;
    const timed = ivs.filter(o => {
      const ob = o * 6;
      return rail.intervals[ob + 3] !== rail.intervals[ob + 4]; // 只留运行段
    }).sort((a, b) => (rail.intervals[a * 6] - rail.intervals[b * 6] + R.DAY) % R.DAY);
    const showFrom = 0, showTo = timed.length;
    // 高亮：运行中高亮当前区间；停站时高亮紧随其后的第一个运行区间
    let activeIv = null;
    const curIsStop = cur != null && rail.intervals[cur * 6 + 5] === 0;
    if (cur != null) {
      if (!curIsStop) activeIv = cur;
      else {
        // 停站后按"发车时间"找紧接着的运行区间（而非数组顺序）
        const curEnd = rail.intervals[cur * 6] + rail.intervals[cur * 6 + 1];
        let best = null, bestGap = Infinity;
        for (const o of ivs) {
          const ob = o * 6;
          if (rail.intervals[ob + 5] === 0) continue;
          const os = rail.intervals[ob];
          const gap = (os - curEnd + R.DAY) % R.DAY;
          if (gap < bestGap) { bestGap = gap; best = o; }
        }
        activeIv = best;
      }
    }
    for (let i = showFrom; i < showTo; i++) {
      const o = timed[i], b = o * 6;
      const st = rail.stationNames[rail.intervals[b + 3]];
      const en = rail.stationNames[rail.intervals[b + 4]];
      const cls = o === activeIv ? 'active' : '';
      html += `<div class="res-row ${cls}"><span>${R.fmtMinute(rail.intervals[b])}</span><span>${escapeHtml(st)} → ${escapeHtml(en)}</span></div>`;
    }
    html += '</div>';
    document.getElementById('resultBody').innerHTML = html;
    resultEl.classList.remove('hidden');
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  // 开行状态：0=现行(当前在跑，不显示标签)，1=调图(未开行或已停运)
  function statusInfo(idx) {
    const v = rail && rail.status ? rail.status[idx] : 0;
    if (v === 1) {
      const d = rail.startDates && rail.startDates[idx];
      const when = d && d >= 20260101
        ? `${String(d).slice(4, 6)}-${String(d).slice(6, 8)}`
        : '';
      return {
        cls: 'st-future',
        text: when ? `调图 ${when}` : '调图',
        title: when ? `新调图，${when}起开行` : '新调图车次，当前未开行'
      };
    }
    return null;
  }
  function statusTag(idx, compact) {
    const info = statusInfo(idx);
    if (!info) return '';
    return `<span class="st-tag ${info.cls}${compact ? ' st-compact' : ''}" title="${info.title}">${escapeHtml(info.text)}</span>`;
  }

  init();
})();
