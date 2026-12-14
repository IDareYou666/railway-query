/* 铁路瓦片底图层 —— 加载打包瓦片，按原站规则渲染分类线路与站点
 * 依赖: window.MVT, window.Rail(mercToScreen 由 app 提供)
 */
(function (global) {
  'use strict';

  const BASE = 'data/tiles/';
  const EXTENT = 4096;

  // 分类配色（原站精确值）
  const LINE_COLORS = {
    construction: '#a5afb9',  // 在建铁路 灰
    connector:    '#25272b',  // 联络线、专用线 深灰
    conventional: '#25272b',  // 普通铁路 深灰
    intercity:    '#ca671e',  // 快速/城际铁路 橙
    highSpeed:    '#c32b42'   // 高速铁路 红
  };
  // 车站配色（原站精确值）
  const STATION_STYLE = {
    hub:      { r: 4.3,  color: '#ab345a' },
    major:    { r: 3.55, color: '#284e7f' },
    regional: { r: 3.05, color: '#1e746a' },
    local:    { r: 2.45, color: '#526577' },
    freight:  { r: 2.75, color: '#735781' }
  };

  function TileSource() {
    this.cache = new Map();      // z -> {data:Uint8Array, idx:Uint32Array}
    this.tiles = new Map();      // "z/x/y" -> parsed
    this.failed = new Set();     // 加载失败的层级，避免重复请求
  }

  // 加载某 zoom 的索引(.ibin)与数据(.bin.gz)
  TileSource.prototype.loadZoom = async function (z) {
    if (this.cache.has(z) || this.failed.has(z)) return;
    const [ibinResp, gbResp] = await Promise.all([
      fetch(`${BASE}z${z}.ibin`),
      fetch(`${BASE}z${z}.bin.gz`)
    ]);
    if (!ibinResp.ok || !gbResp.ok) { this.failed.add(z); throw new Error(`瓦片 z${z} 不存在`); }
    const [ibin, gb] = await Promise.all([
      ibinResp.arrayBuffer(),
      gbResp.arrayBuffer()
    ]);
    // 解压 gzip
    let data;
    if (gb.byteLength > 2 && new Uint8Array(gb)[0] === 31 && new Uint8Array(gb)[1] === 139) {
      data = await new Response(new Blob([gb]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    } else {
      data = gb;
    }
    this.cache.set(z, {
      data: new Uint8Array(data),
      idx: new Uint32Array(ibin)  // 每4个uint32一组: x,y,offset,len
    });
  };

  // 二分查找索引中 (x,y)对应的瓦片数据；找不到返回 null
  TileSource.prototype.getTileData = function (z, x, y) {
    const c = this.cache.get(z);
    if (!c) return null;
    const idx = c.idx, n = idx.length / 4;
    // 索引按 (y,x) 排序
    let lo = 0, hi = n - 1;
    const target = y * 100000 + x;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1, o = mid * 4;
      const key = idx[o + 1] * 100000 + idx[o];
      if (key === target) {
        return c.data.subarray(idx[o + 2], idx[o + 2] + idx[o + 3]);
      } else if (key < target) lo = mid + 1;
      else hi = mid - 1;
    }
    return null;
  };

  // 解析并缓存瓦片；本级无数据时回退到父级瓦片并裁剪到本象限
  TileSource.prototype.getTile = function (z, x, y) {
    const key = `${z}/${x}/${y}`;
    if (this.tiles.has(key)) return this.tiles.get(key);
    const buf = this.getTileData(z, x, y);
    // 校验 MVT 首字节(0x1a=field3 wire2)，非二进制的假瓦片视为无效
    let parsed = (buf && buf.length > 2 && buf[0] === 0x1a) ? global.MVT.parseTile(buf) : null;
    // 仅当本级无有效数据时回退父级瓦片（高zoom段数少是正常现象，不按数量判断）
    if (!parsed || (parsed.railways.length === 0 && parsed.stations.length === 0)) {
      let parentResult = null;
      if (z > 0) {
        const px = Math.floor(x / 2), py = Math.floor(y / 2);
        const parent = this.getTile(z - 1, px, py);
        if (parent) parentResult = cropQuadrant(parent, x % 2, y % 2);
      }
      if (parentResult && (parentResult.railways.length || parentResult.stations.length)) {
        this.tiles.set(key, parentResult); return parentResult;
      }
    }
    if (!parsed) { this.tiles.set(key, null); return null; }
    this.tiles.set(key, parsed);
    return parsed;
  };

  // 计算当前视图需要的瓦片列表
  // view: {cx,cy,zoom} (merc 0..1), mercToScreen 由 app 提供
  function visibleTiles(view, W, H, forceZ) {
    const z = forceZ != null ? forceZ : Math.max(0, Math.min(11, Math.round(view.zoom + 1)));
    const n = Math.pow(2, z);
    // 视图中心 merc -> 瓦片坐标
    const ctx = view.cx * n, cty = view.cy * n;
    // 视图半宽/半高对应的瓦片数：scale = 像素/merc单位
    const s = Math.pow(2, view.zoom) * 256; // app 的 scale()
    const halfW = (W / 2) / s * n;
    const halfH = (H / 2) / s * n;
    const x0 = Math.max(0, Math.floor(ctx - halfW)), x1 = Math.min(n - 1, Math.ceil(ctx + halfW));
    const y0 = Math.max(0, Math.floor(cty - halfH)), y1 = Math.min(n - 1, Math.ceil(cty + halfH));
    return { z, n, x0, x1, y0, y1 };
  }

  // 渲染瓦片底图到 g (离屏 canvas ctx)
  // coord: (mercX,mercY)->[sx,sy] 由 app 提供
  TileSource.prototype.render = function (g, view, W, H, coord) {
    let { z, n } = visibleTiles(view, W, H);
    // 目标层级未加载时，退到最接近的已加载层级（overzoom 放大显示），避免白屏
    if (!this.cache.has(z)) {
      const avail = [...this.cache.keys()];
      if (!avail.length) return { ready: false, z };
      z = avail.reduce((a, b) => Math.abs(b - z) < Math.abs(a - z) ? b : a);
      n = Math.pow(2, z);
    }
    const { x0, x1, y0, y1 } = visibleTiles(view, W, H, z);
    // 先收集站点，线路按分类批量画
    const byCls = { construction: [], connector: [], conventional: [], intercity: [], highSpeed: [] };
    const stations = [];
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        const tile = this.getTile(z, tx, ty);
        if (!tile) continue;
        for (const w of tile.railways) {
          const pts = w.pts.map(([px, py]) =>
            coord((tx + px / EXTENT) / n, (ty + py / EXTENT) / n));
          byCls[w.cls].push({ pts, tunnel: w.tunnel });
        }
        for (const st of tile.stations) {
          stations.push({
            xy: coord((tx + st.x) / n, (ty + st.y) / n),
            cls: st.cls, name: st.name, type: st.type
          });
        }
      }
    }
    // ===== 线路：严格复刻原站 MapLibre 图层结构 =====
    // 每个分类三层：本体 → 隧道 → markings(内芯)，按原站 order 依次叠加
    const vz = view.zoom;
    const lineW = interpZoom(vz, [[1,.4875],[2,.675],[5,1.125],[6,2.55],[10,4.65],[14,6.3],[16,7.2]]);
    const connW = interpZoom(vz, [[7,1.125],[10,1.5],[14,2.1],[16,2.4]]);
    // 普通内芯(白色虚线): 5→.45,6→1.215,10→2.475,14→3.3; opacity 5→0,7→1
    const markW = interpZoom(vz, [[5,.45],[6,1.215],[10,2.475],[14,3.3],[16,3.8]]);
    const markOpacity = Math.max(0, Math.min(1, (vz - 5) / 2));
    // 在建/联络线内芯(同色点状): 7→4.2,10→5.25,14→6.75
    const dotMarkW = interpZoom(vz, [[7,4.2],[10,5.25],[14,6.75],[16,7.7]]);
    g.lineCap = 'butt'; g.lineJoin = 'round';
    // 原站绘制顺序 = Object.entries(ct)：construction→connector→conventional→intercity→highSpeed
    // 高铁最后画=最上层（xn 数组只是图例顺序，不是绘制顺序）
    const order = ['construction', 'connector', 'conventional', 'intercity', 'highSpeed'];
    const lineMinZoom = { construction: 1, connector: 7, conventional: 1, intercity: 1, highSpeed: 1 };
    for (const cls of order) {
      if (vz < lineMinZoom[cls]) continue;
      const lines = byCls[cls];
      if (!lines.length) continue;
      const isConn = cls === 'connector';
      const w = isConn ? connW : lineW;
      const color = LINE_COLORS[cls];
      const solid = lines.filter(ln => !ln.tunnel);
      const tunnels = lines.filter(ln => ln.tunnel);
      // 1) 本体实线
      if (solid.length) {
        g.strokeStyle = color; g.lineWidth = w; g.setLineDash([]);
        g.beginPath(); for (const ln of solid) drawLine(g, ln.pts); g.stroke();
      }
      // 2) 隧道：同色虚线 (connector dash[2.6667,2], 其他[1.8333,1.1667])
      if (tunnels.length) {
        g.strokeStyle = color; g.lineWidth = w;
        g.setLineDash(isConn ? [w*2.6667, w*2] : [w*1.8333, w*1.1667]);
        g.beginPath(); for (const ln of tunnels) drawLine(g, ln.pts); g.stroke();
      }
      // 3) markings 内芯：minzoom=max(本级minzoom,5)
      const markMin = Math.max(lineMinZoom[cls], 5);
      if (vz >= markMin) {
        if (isConn) {
          // 联络线：同色点状内芯 dash[.12,1.6667]
          g.strokeStyle = color; g.lineWidth = dotMarkW;
          g.setLineDash([dotMarkW*.12, dotMarkW*1.6667]);
        } else {
          // 其他：白色虚线内芯 dash[2.3333,2.3333]
          g.strokeStyle = `rgba(255,255,255,${markOpacity})`;
          g.lineWidth = markW;
          g.setLineDash([markW*2.3333, markW*2.3333]);
        }
        g.beginPath();
        for (const ln of lines) drawLine(g, ln.pts); // 原站 markings 对全部线路(含隧道)
        g.stroke(); g.setLineDash([]);
      }
    }
    // ===== 站点：完全复刻原站样式与缩放规律 =====
    // 原站 X 映射: hub(S0)z1 r4.3 #ab345a / major(S1)z4 r3.55 #284e7f /
    // regional(S2)z6 r3.05 #1e746a / local(S4,S5)z8 r2.45 #526577 / freight(F*)z8 r2.75 #735781
    const stOrder = ['local', 'freight', 'regional', 'major', 'hub'];
    const minZoom = { hub: 1, major: 4, regional: 6, local: 8, freight: 8 };

    // 1) 图标：彩色圆 + 1.25px 白描边，按 minzoom 显示（原站 an() + B 图层）
    for (const cls of stOrder) {
      if (vz < minZoom[cls]) continue;
      const st = STATION_STYLE[cls];
      for (const s of stations) {
        if (s.cls !== cls) continue;
        // S5 小型站图标要 zoom>=9（原站 qe=9）
        if (cls === 'local' && s.type === 'S5' && vz < 9) continue;
        const [x, y] = s.xy;
        if (x < -10 || y < -10 || x > W + 10 || y > H + 10) continue;
        g.beginPath(); g.arc(x, y, st.r, 0, 6.283);
        g.fillStyle = st.color; g.fill();
        g.lineWidth = 1.25; g.strokeStyle = '#fff'; g.stroke();
      }
    }

    // 2) 站名文字：原站 B[0..2] 三图层规则
    // 字号: 普通 K(4,12,8,13,12,14.5); hub/major K(4,13,8,14,12,15.5)
    // 颜色: 普通=等级色, 但 regional(S2)用 major 蓝; hub/major 用各自色
    // 位置: text-variable-anchor[top,right,left,bottom] + radial-offset .4 + padding 2
    const labelOrder = ['hub', 'major', 'regional', 'local', 'freight']; // 高等级优先占位
    const placed = []; // 已放标签包围盒 [x0,y0,x1,y1]
    const fontSmall = interpZoom(vz, [[4,12],[8,13],[12,14.5],[16,16]]);
    const fontBig   = interpZoom(vz, [[4,13],[8,14],[12,15.5],[16,17]]);
    for (const cls of labelOrder) {
      let mz = minZoom[cls];
      if (vz < mz) continue;
      const big = (cls === 'hub' || cls === 'major');
      const fontSize = big ? fontBig : fontSmall;
      const bold = cls === 'hub'; // 原站 S0 用 Arial Bold
      g.font = `${bold ? '600 ' : ''}${fontSize}px -apple-system, "PingFang SC", sans-serif`;
      g.lineWidth = 1.35; g.strokeStyle = '#fff'; // text-halo
      // regional 文字用 major 蓝（原站 B[1] paint override）
      g.fillStyle = (cls === 'regional') ? '#284e7f' : STATION_STYLE[cls].color;
      for (const s of stations) {
        if (s.cls !== cls || !s.name) continue;
        if (cls === 'local' && s.type === 'S5' && vz < 9) continue;
        const [x, y] = s.xy;
        if (x < -20 || y < -20 || x > W + 20 || y > H + 20) continue;
        const r = STATION_STYLE[cls].r;
        const offset = fontSize * 0.4 + 2; // radial-offset .4 + padding 2
        const tw = g.measureText(s.name).width;
        const th = fontSize;
        // 四方向 anchor：top / bottom / right / left，取第一个不重叠的
        const candidates = [
          { x, y: y - r - offset - th * 0.5, align: 'center', baseline: 'bottom' },
          { x, y: y + r + offset + th * 0.5, align: 'center', baseline: 'top' },
          { x: x + r + offset, y, align: 'left', baseline: 'middle' },
          { x: x - r - offset, y, align: 'right', baseline: 'middle' }
        ];
        let chosen = null;
        for (const c of candidates) {
          let bx0, bx1, by0, by1;
          if (c.align === 'center') { bx0 = c.x - tw / 2; bx1 = c.x + tw / 2; }
          else if (c.align === 'left') { bx0 = c.x; bx1 = c.x + tw; }
          else { bx0 = c.x - tw; bx1 = c.x; }
          if (c.baseline === 'bottom') { by0 = c.y - th; by1 = c.y; }
          else if (c.baseline === 'top') { by0 = c.y; by1 = c.y + th; }
          else { by0 = c.y - th / 2; by1 = c.y + th / 2; }
          // 检测与已放标签冲突（padding 2）
          let hit = false;
          for (const p of placed) {
            if (bx0 < p[2] + 2 && bx1 > p[0] - 2 && by0 < p[3] + 2 && by1 > p[1] - 2) { hit = true; break; }
          }
          if (!hit && bx0 > -4 && bx1 < W + 4 && by0 > -4 && by1 < H + 4) {
            chosen = { c, box: [bx0, by0, bx1, by1] }; break;
          }
        }
        if (!chosen) continue;
        placed.push(chosen.box);
        g.textAlign = chosen.c.align; g.textBaseline = chosen.c.baseline;
        g.strokeText(s.name, chosen.c.x, chosen.c.y);
        g.fillText(s.name, chosen.c.x, chosen.c.y);
      }
    }
    return { ready: true, z };
  };

  // 从父瓦片裁出指定象限并映射到子瓦片坐标(0..EXTENT)
  // parent: {railways:[{pts:[[x,y]...]}], stations:[{x,y,...}]}
  function cropQuadrant(parent, sx, sy) {
    const HALF = EXTENT / 2;
    const out = { railways: [], stations: [] };
    const inQuad = (x, y) => x >= sx * HALF && x < (sx + 1) * HALF &&
                             y >= sy * HALF && y < (sy + 1) * HALF;
    const mapPt = (p) => [(p[0] - sx * HALF) * 2, (p[1] - sy * HALF) * 2];
    for (const w of parent.railways) {
      // 保留至少有一个点落在本象限的线路段
      const pts = w.pts.filter(p => inQuad(p[0], p[1]));
      if (pts.length >= 2) {
        out.railways.push({ pts: pts.map(mapPt), cls: w.cls, tunnel: w.tunnel, type: w.type, name: w.name });
      }
    }
    for (const st of parent.stations) {
      if (inQuad(st.x * EXTENT, st.y * EXTENT)) {
        out.stations.push({
          x: (st.x * EXTENT - sx * HALF) * 2 / EXTENT,
          y: (st.y * EXTENT - sy * HALF) * 2 / EXTENT,
          cls: st.cls, name: st.name, type: st.type
        });
      }
    }
    return out;
  }

  // MapLibre interpolate[linear] 分段线性插值
  function interpZoom(z, stops) {
    if (z <= stops[0][0]) return stops[0][1];
    for (let i = 1; i < stops.length; i++) {
      if (z <= stops[i][0]) {
        const [z0, v0] = stops[i - 1], [z1, v1] = stops[i];
        return v0 + (v1 - v0) * (z - z0) / (z1 - z0);
      }
    }
    return stops[stops.length - 1][1];
  }

  function drawLine(g, pts) {
    if (pts.length < 2) return;
    g.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
  }

  global.TileSource = TileSource;
  global.TileStyle = { LINE_COLORS, STATION_STYLE };
})(window);
