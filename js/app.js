/* 东风波铁路查询 · 自建轻量 App —— 地图渲染 + 车次搜索 + 实时推算 */
(function () {
  'use strict';

  const R = window.Rail;
  const canvas = document.getElementById('map');
  const ctx = canvas.getContext('2d');
  const statusEl = document.getElementById('status');
  const searchInput = document.getElementById('search');
  const searchBtn = document.getElementById('searchBtn');
  const resultEl = document.getElementById('result');
  const closeBtn = document.getElementById('closeBtn');
  const clockEl = document.getElementById('clock');
  const clockLabelEl = document.getElementById('clockLabel');
  const timeCtrl = document.getElementById('timeCtrl');
  const nowBtn = document.getElementById('nowBtn');
  const playBtn = document.getElementById('playBtn');

  let rail = null;          // 解析后的铁路数据
  let boundaries = null;    // 行政边界 GeoJSON
  let view = { cx: 0.79, cy: 0.39, zoom: 5.2 }; // 视图中心(mercator)+缩放
  let dpr = 1, W = 0, H = 0;
  let selectedTrain = null; // 当前选中的车次索引
  let selectedIv = null;    // 选中车次当前所在区间
  let simMinute = null;     // 手动指定的时间(分钟)，null=跟随本机时间
  let speed = 60;           // 播放速度：模拟分钟/真实秒
  let playing = false;      // 手动快进模式下的播放开关
  let paused = false;       // 跟随本机时间模式下的暂停开关
  let lastFrame = 0;
  let needRedraw = true;

  // 离屏底图缓存：边界/铁路/站点只在视图变化时重画，列车层每帧画
  const bgCanvas = document.createElement('canvas');
  const bgCtx = bgCanvas.getContext('2d');
  let bgDirty = true;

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

  // ===== 初始化 =====
  async function init() {
    try {
      status('正在加载铁路数据…');
      const [r, b] = await Promise.all([
        R.loadRail('data/train-simulation-v1.bin.gz'),
        fetch('data/boundaries.json').then(x => x.json())
      ]);
      rail = r; boundaries = b;
      const d = new Date();
      status(`已加载 ${rail.trains.length} 车次 · 本机时间 ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')} 实时播放`);
      resize();
      bindEvents();
      loop(performance.now());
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
    if (bgDirty) {
      drawBoundaries();
      drawRailways();
      drawStations();
      bgDirty = false;
    }
    // 每帧把缓存底图贴上，再画动态列车层
    ctx.drawImage(bgCanvas, 0, 0, W, H);
    drawTrains();
    if (selectedTrain != null) drawSelection();
  }

  function drawBoundaries() {
    if (!boundaries) return;
    const css = getComputedStyle(document.body);
    // 底图画在离屏 canvas
    bgCtx.fillStyle = css.getPropertyValue('--bg-map').trim() || '#0d1b2a';
    bgCtx.fillRect(0, 0, W, H);
    const vp = viewport();

    // 省级边界：始终显示
    bgCtx.lineWidth = 1.1;
    bgCtx.strokeStyle = css.getPropertyValue('--line-boundary').trim() || '#55738f';
    for (const f of boundaries.province.features) drawGeom(f.geometry, bgCtx, vp);
    // 市级边界：中等缩放显示
    if (view.zoom >= 6.3) {
      bgCtx.lineWidth = 0.8;
      bgCtx.strokeStyle = css.getPropertyValue('--line-city').trim() || '#3d5871';
      for (const f of boundaries.city.features) drawGeom(f.geometry, bgCtx, vp);
    }
    // 县级边界：较大缩放显示
    if (view.zoom >= 7.8) {
      bgCtx.lineWidth = 0.6;
      bgCtx.strokeStyle = css.getPropertyValue('--line-county').trim() || '#2c4256';
      for (const f of boundaries.county.features) drawGeom(f.geometry, bgCtx, vp);
    }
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
    let feats, minZoom, font, color;
    if (view.zoom < 6.3) {
      feats = boundaries.province.features; font = 600; color = css.getPropertyValue('--label').trim() || '#cadcec';
    } else if (view.zoom < 7.8) {
      feats = boundaries.city.features; font = 600; color = css.getPropertyValue('--label').trim() || '#cadcec';
    } else {
      feats = boundaries.county.features; font = 500; color = css.getPropertyValue('--label').trim() || '#cadcec';
    }
    const size = view.zoom < 6.3 ? 13 : (view.zoom < 7.8 ? 12 : 11);
    bgCtx.font = `${font} ${size}px -apple-system, "PingFang SC", sans-serif`;
    bgCtx.textAlign = 'center';
    bgCtx.textBaseline = 'middle';
    bgCtx.lineWidth = 3;
    bgCtx.strokeStyle = css.getPropertyValue('--label-halo').trim() || 'rgba(9,18,29,0.9)';
    bgCtx.fillStyle = color;
    const placed = [];
    const minGap = size * 4;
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
    bgCtx.strokeStyle = css.getPropertyValue('--line-rail').trim() || '#2f5d7c';
    bgCtx.lineWidth = Math.max(0.6, Math.min(2, (view.zoom - 4) * 0.7));
    const V = rail.vertices, P = rail.paths, PTS = rail.points, B = rail.pathBounds;
    const vp = viewport();
    // 低缩放时每个屏幕像素对应很多点，抽点以免画 99 万个点
    const step = view.zoom < 6 ? 3 : (view.zoom < 8 ? 2 : 1);
    bgCtx.beginPath();
    let drawn = 0;
    for (let p = 0; p < P.length - 1; p++) {
      const o = p * 4;
      // 视口裁剪：整条线路不在屏幕内就跳过
      if (B[o + 2] < vp.x0 || B[o] > vp.x1 || B[o + 3] < vp.y0 || B[o + 1] > vp.y1) continue;
      const s = P[p], e = P[p + 1];
      if (e - s < 2) continue;
      let prev = null;
      for (let c = s; c < e; c += step) {
        const vi = PTS[c] * 2;
        const x = W / 2 + (V[vi] - view.cx) * scale();
        const y = H / 2 + (V[vi + 1] - view.cy) * scale();
        if (prev) { bgCtx.moveTo(prev[0], prev[1]); bgCtx.lineTo(x, y); }
        prev = [x, y];
        drawn++;
      }
    }
    bgCtx.stroke();
  }

  function drawStations() {
    if (view.zoom < 6.5) return; // 低缩放不画站点，避免杂乱
    const css = getComputedStyle(document.body);
    bgCtx.fillStyle = css.getPropertyValue('--dot-station').trim() || '#7fb3d5';
    const S = rail.stations;
    const r = Math.max(0.8, (view.zoom - 6) * 0.6);
    const vp = viewport();
    for (let i = 0; i < S.length; i++) {
      const mx = S[i * 2], my = S[i * 2 + 1];
      if (mx < vp.x0 || mx > vp.x1 || my < vp.y0 || my > vp.y1) continue;
      const x = W / 2 + (mx - view.cx) * scale();
      const y = H / 2 + (my - view.cy) * scale();
      bgCtx.beginPath(); bgCtx.arc(x, y, r, 0, 6.283); bgCtx.fill();
    }
  }

  function currentMinute() {
    // 默认跟随本机本地时间（连续分钟，列车逐秒平滑移动）
    return simMinute == null ? R.localMinute() : simMinute;
  }

  function drawTrains() {
    const minute = currentMinute();
    const active = R.activeIntervals(rail, minute);
    const pos = new Float32Array(3);
    const css = getComputedStyle(document.body);
    ctx.fillStyle = css.getPropertyValue('--dot-train').trim() || '#4fd1c5';
    for (const o of active) {
      if (!R.intervalPosition(rail, o, minute, pos)) continue;
      const [x, y] = mercToScreen(pos[0], pos[1]);
      if (x < -20 || y < -20 || x > W + 20 || y > H + 20) continue;
      const rr = view.zoom >= 7 ? 3.2 : 2.4;
      ctx.beginPath(); ctx.arc(x, y, rr, 0, 6.283); ctx.fill();
    }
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
    // 画整条车次轨迹（高亮）
    const css = getComputedStyle(document.body);
    ctx.strokeStyle = css.getPropertyValue('--line-selected').trim() || '#f6ad55';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    let any = false;
    for (const o of ivs) {
      const pc = rail.intervals[o * 6 + 5];
      if (pc === 0) continue;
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

    // 高亮列车当前位置
    if (found != null) {
      R.intervalPosition(rail, found, minute, pos);
      const [x, y] = mercToScreen(pos[0], pos[1]);
      ctx.fillStyle = css.getPropertyValue('--dot-selected').trim() || '#f56565';
      ctx.beginPath(); ctx.arc(x, y, 6, 0, 6.283); ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke();
    }
  }

  // ===== 主循环 =====
  // 默认状态：simMinute==null 且 !paused → 跟随本机时间实时播放
  // 手动状态：simMinute!=null → 定点或按 speed 快进
  function loop(now) {
    const dt = (now - lastFrame) / 1000;
    lastFrame = now;
    if (simMinute != null && playing) {
      simMinute = (simMinute + speed * dt / 60) % R.DAY;
      updateClock();
      needRedraw = true;
    } else if (simMinute == null && !paused) {
      needRedraw = true; // 跟随本机时间，逐帧平滑
    }
    if (needRedraw) { draw(); needRedraw = false; }
    requestAnimationFrame(loop);
  }

  function updateClock() {
    const m = currentMinute();
    // 跟随本机时间时显示到秒，体现实时校准；手动回放时显示到分
    if (simMinute == null) {
      const d = new Date();
      clockEl.textContent = R.fmtMinute(m) + ':' + String(d.getSeconds()).padStart(2, '0');
    } else {
      clockEl.textContent = R.fmtMinute(m);
    }
  }

  // ===== 交互 =====
  function bindEvents() {
    window.addEventListener('resize', resize);
    searchBtn.addEventListener('click', doSearch);
    searchInput.addEventListener('keydown', e => { if (e.key === 'Enter') doSearch(); });
    closeBtn.addEventListener('click', () => {
      selectedTrain = null; resultEl.classList.add('hidden'); needRedraw = true;
    });
    nowBtn.addEventListener('click', () => {
      // 回到本机时间实时跟随
      simMinute = null; paused = false; playing = false;
      updatePlayBtn(); syncTimeCtrl(); needRedraw = true;
    });
    playBtn.addEventListener('click', () => {
      if (simMinute == null) {
        // 跟随模式：暂停 / 恢复实时
        paused = !paused;
      } else {
        // 手动模式：播放 / 暂停快进
        playing = !playing;
      }
      updatePlayBtn(); needRedraw = true;
    });
    timeCtrl.addEventListener('input', () => {
      simMinute = +timeCtrl.value; playing = false; paused = true;
      updatePlayBtn(); updateClock(); needRedraw = true;
    });
    updatePlayBtn();
    syncTimeCtrl();
    setInterval(updateClock, 1000);

    // 地图拖拽 / 缩放
    let dragging = false, lastX = 0, lastY = 0;
    canvas.addEventListener('pointerdown', e => {
      dragging = true; lastX = e.clientX; lastY = e.clientY;
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointermove', e => {
      if (!dragging) return;
      const dx = e.clientX - lastX, dy = e.clientY - lastY;
      lastX = e.clientX; lastY = e.clientY;
      view.cx = clamp(view.cx - dx / scale(), BOUNDS.x0, BOUNDS.x1);
      view.cy = clamp(view.cy - dy / scale(), BOUNDS.y0, BOUNDS.y1);
      bgDirty = true; needRedraw = true;
    });
    canvas.addEventListener('pointerup', e => {
      dragging = false;
      try { canvas.releasePointerCapture(e.pointerId); } catch (_) {}
    });
    canvas.addEventListener('wheel', e => {
      e.preventDefault();
      const [mx, my] = screenToMerc(e.clientX, e.clientY);
      view.zoom = clamp(view.zoom - e.deltaY * 0.002, 4.5, 12);
      const [nx, ny] = screenToMerc(e.clientX, e.clientY);
      view.cx += mx - nx; view.cy += my - ny;
      view.cx = clamp(view.cx, BOUNDS.x0, BOUNDS.x1);
      view.cy = clamp(view.cy, BOUNDS.y0, BOUNDS.y1);
      bgDirty = true; needRedraw = true;
    }, { passive: false });
    // 双指缩放
    let pinchDist = 0;
    canvas.addEventListener('touchstart', e => {
      if (e.touches.length === 2) {
        pinchDist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
      }
    }, { passive: true });
    canvas.addEventListener('touchmove', e => {
      if (e.touches.length === 2 && pinchDist) {
        e.preventDefault();
        const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
        view.zoom = clamp(view.zoom + Math.log2(d / pinchDist), 4.5, 12);
        pinchDist = d; bgDirty = true; needRedraw = true;
      }
    }, { passive: false });
  }

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  function updatePlayBtn() {
    if (simMinute == null) {
      playBtn.textContent = paused ? '▶ 继续' : '⏸ 暂停';
      if (clockLabelEl) clockLabelEl.textContent = '本机时间';
    } else {
      playBtn.textContent = playing ? '⏸ 暂停' : '▶ 播放';
      if (clockLabelEl) clockLabelEl.textContent = '回放时间';
    }
  }

  function syncTimeCtrl() {
    const m = currentMinute();
    timeCtrl.value = Math.floor(m);
    timeCtrl.max = R.DAY - 1;
    updateClock();
  }

  function doSearch() {
    if (!rail) return;
    const q = searchInput.value.trim().toUpperCase();
    if (!q) return;
    // 精确匹配优先，其次前缀
    let idx = rail.trains.indexOf(q);
    if (idx < 0) idx = rail.trains.findIndex(t => t.startsWith(q));
    if (idx < 0) { showResult(null, q); return; }
    selectedTrain = idx;
    focusTrain(idx);
    showResult(idx, q);
    needRedraw = true;
  }

  function focusTrain(idx) {
    const ivs = R.trainIntervals(rail, idx);
    if (!ivs.length) return;
    // 找到当前时刻所在区间，或取第一个有路径的区间
    const minute = currentMinute();
    let target = null;
    for (const o of ivs) {
      const b = o * 6, start = rail.intervals[b], dur = rail.intervals[b + 1];
      if ((minute - start + R.DAY) % R.DAY < dur) { target = o; break; }
    }
    if (target == null) target = ivs.find(o => rail.intervals[o * 6 + 5] !== 0) ?? ivs[0];
    const b = target * 6;
    const from = rail.intervals[b + 3];
    const mx = rail.stations[from * 2], my = rail.stations[from * 2 + 1];
    if (Number.isFinite(mx)) {
      view.cx = clamp(mx, BOUNDS.x0, BOUNDS.x1);
      view.cy = clamp(my, BOUNDS.y0, BOUNDS.y1);
      view.zoom = Math.max(view.zoom, 8);
      bgDirty = true;
    }
  }

  function showResult(idx, query) {
    if (idx == null) {
      resultEl.innerHTML = `<div class="res-head">未找到车次 ${escapeHtml(query)}</div><div class="res-sub">试试完整车次号，如 Z176、V786、C15</div>`;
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
    let html = `<div class="res-head">${escapeHtml(name)}</div>`;
    if (cur != null) {
      const b = cur * 6;
      const from = rail.stationNames[rail.intervals[b + 3]];
      const to = rail.stationNames[rail.intervals[b + 4]];
      const start = rail.intervals[b], dur = rail.intervals[b + 1];
      const pct = Math.round(((minute - start + R.DAY) % R.DAY) / dur * 100);
      html += `<div class="res-status">正在 <b>${escapeHtml(to || from)}</b> 区间</div>`;
      html += `<div class="res-sub">${escapeHtml(from)} → ${escapeHtml(to)} · ${R.fmtMinute(start)} 发车 · 已走 ${pct}%</div>`;
    } else {
      html += `<div class="res-status">该车此刻不在运行中</div>`;
      html += `<div class="res-sub">共 ${ivs.length} 个运行区间</div>`;
    }
    // 时刻表（前后几站）
    html += '<div class="res-timeline">';
    const showFrom = curIdx >= 0 ? Math.max(0, curIdx - 2) : 0;
    const showTo = Math.min(ivs.length, showFrom + 6);
    for (let i = showFrom; i < showTo; i++) {
      const o = ivs[i], b = o * 6;
      const st = rail.stationNames[rail.intervals[b + 3]];
      const en = rail.stationNames[rail.intervals[b + 4]];
      if (rail.intervals[b + 3] === rail.intervals[b + 4]) continue;
      const cls = i === curIdx ? 'active' : '';
      html += `<div class="res-row ${cls}"><span>${R.fmtMinute(rail.intervals[b])}</span><span>${escapeHtml(st)} → ${escapeHtml(en)}</span></div>`;
    }
    html += '</div>';
    resultEl.innerHTML = html;
    resultEl.classList.remove('hidden');
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  init();
})();
