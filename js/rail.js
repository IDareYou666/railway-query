/* 铁路数据解析与列车位置推算 —— 复刻原站 worker 算法，不依赖混淆代码 */
(function (global) {
  'use strict';

  const DAY = 1440;          // 一天的分钟数
  const STRIDE = 6;          // 每条 interval 的字段数
  const MAGIC = 0x52575331;  // bin 魔数 "RWS1"（大端）

  // 解压 gzip ArrayBuffer（浏览器原生）
  async function gunzip(buf) {
    const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
    if (head[0] === 31 && head[1] === 139) {
      buf = await new Response(
        new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))
      ).arrayBuffer();
    }
    return buf;
  }

  // 无 bin 对比版：geometry.json.gz 提供纯几何，schedule.json.gz 提供车次/时刻/站序(路路通)。
  // 只有路路通版，不读 bin、不提供网站版。
  async function loadRail(geometryUrl, scheduleUrl) {
    const gbuf = await gunzip(await fetch(geometryUrl).then(r => {
      if (!r.ok) throw new Error('几何数据加载失败');
      return r.arrayBuffer();
    }));
    const geo = JSON.parse(new TextDecoder().decode(gbuf));
    const paths = new Uint32Array(geo.paths);
    const points = new Uint32Array(geo.points);
    const vertices = new Float32Array(geo.vertices);
    const rail = {
      stations: new Float32Array(geo.stations),
      paths, points, vertices,
      pathGrade: new Uint8Array(geo.pathGrade),
      stationGrade: new Uint8Array(geo.stationGrade),
      distance: pathDistances(paths, points, vertices),
      pathBounds: computePathBounds(paths, points, vertices),
      _trainIvCache: new Map(),
      _source: 'llt'
    };
    if (scheduleUrl) {
      const sbuf = await gunzip(await fetch(scheduleUrl).then(r => {
        if (!r.ok) throw new Error('时刻数据加载失败');
        return r.arrayBuffer();
      }));
      const sched = JSON.parse(new TextDecoder().decode(sbuf));
      rail.trains = sched.trains;
      rail.stationNames = sched.stationNames;
      rail.stations = new Float32Array(sched.stations);
      rail.intervals = new Int32Array(sched.intervals);
      rail.endpoints = sched.endpoints;
      rail.status = sched.status || null;
      rail.aliases = sched.aliases || null;
      rail.startDates = sched.startDates || null;
      rail.labels = { trains: sched.trains, stations: sched.stationNames, endpoints: sched.endpoints };
      rail.byHour = indexIntervals(rail.intervals, rail.stations);
    }
    return rail;
  }

  function parseBin(buf) {
    const dv = new DataView(buf);
    if (dv.getUint32(0) !== MAGIC) throw new Error('几何数据格式无效');
    const nStation = dv.getUint32(4, true);
    const nPath    = dv.getUint32(8, true);
    const nPoint   = dv.getUint32(12, true);
    const nVertex  = dv.getUint32(16, true);
    const nIv      = dv.getUint32(20, true);
    const nLabel   = dv.getUint32(24, true);

    const stations = new Float32Array(buf, 28, nStation * 2);
    const paths    = new Uint32Array(buf, 28 + stations.byteLength, nPath + 1);
    const points   = new Uint32Array(buf, paths.byteOffset + paths.byteLength, nPoint);
    const vertices = new Float32Array(buf, points.byteOffset + points.byteLength, nVertex * 2);
    const intervals= new Int32Array(buf, vertices.byteOffset + vertices.byteLength, nIv * STRIDE);
    const labelsBuf= new Uint8Array(buf, intervals.byteOffset + intervals.byteLength, nLabel);
    const labels   = JSON.parse(new TextDecoder().decode(labelsBuf));

    // 每条 path 的累计弧长（用于按距离插值）
    const distance = pathDistances(paths, points, vertices);
    // 按小时索引 interval，加速每分钟查询
    const byHour = indexIntervals(intervals, stations);
    // 预计算每条 path 的屏幕包围盒（用于视口裁剪，手机性能关键）
    const pathBounds = computePathBounds(paths, points, vertices);
    // 推断线路等级与车站等级（原 bin 无类型字段，基于真实车次数据反推）
    const grades = computeGrades(intervals, labels.trains, nPath, nStation);

    return {
      stations, paths, points, vertices, intervals, labels,
      trains: labels.trains, stationNames: labels.stations,
      endpoints: labels.endpoints,  // 每车次起终点站索引 [起点,终点]
      distance, byHour, pathBounds,
      pathGrade: grades.pathGrade, stationGrade: grades.stationGrade,
      // 缓存每个车次的区间列表
      _trainIvCache: new Map()
    };
  }

  // 线路等级: 0=普速 1=快铁/城际 2=高铁；车站等级: 0=小型 1=区域 2=主要 3=枢纽
  // 依据：车次号前缀(G→高铁, C/D→快铁城际, 其余→普速) + 经停次数(站点)
  function computeGrades(intervals, trains, nPath, nStation) {
    const pathGrade = new Uint8Array(nPath);
    // 每条 path 收集各等级车次的票数，取主导等级（平局时偏向更高等级）
    const votes = new Uint16Array(nPath * 3);
    const n = intervals.length / STRIDE;
    for (let o = 0; o < n; o++) {
      const b = o * STRIDE;
      const pathCode = intervals[b + 5];
      if (pathCode === 0) continue; // 停站区间无路径
      const pi = Math.abs(pathCode) - 1;
      if (pi < 0 || pi >= nPath) continue;
      const t = trains[intervals[b + 2]] || '';
      const c = t.charCodeAt(0);
      let g = 0; // 普速
      if (c === 71) g = 2;              // 'G' 高铁
      else if (c === 67 || c === 68) g = 1; // 'C'/'D' 快铁城际
      votes[pi * 3 + g]++;
    }
    for (let p = 0; p < nPath; p++) {
      const hi = votes[p * 3 + 2], fa = votes[p * 3 + 1], no = votes[p * 3];
      pathGrade[p] = hi >= fa && hi >= no ? 2 : (fa >= no ? 1 : 0);
    }
    // 车站等级：按被经停次数分级（枢纽/主要/区域/小型）
    const stops = new Uint32Array(nStation);
    for (let o = 0; o < n; o++) {
      const b = o * STRIDE;
      const from = intervals[b + 3], to = intervals[b + 4];
      if (from >= 0 && from < nStation) stops[from]++;
      if (to >= 0 && to < nStation) stops[to]++;
    }
    const stationGrade = new Uint8Array(nStation);
    for (let s = 0; s < nStation; s++) {
      const c = stops[s];
      stationGrade[s] = c >= 800 ? 3 : (c >= 300 ? 2 : (c >= 100 ? 1 : 0));
    }
    return { pathGrade, stationGrade };
  }

  // 计算每条 path 的累计弧长（米），近似等距投影
  function pathDistances(paths, points, vertices) {
    const dist = new Float32Array(points.length);
    const R = 40075017; // 地球周长（米）
    for (let p = 0; p < paths.length - 1; p++) {
      let acc = 0;
      for (let c = paths[p] + 1; c < paths[p + 1]; c++) {
        const a = points[c - 1] * 2, b = points[c] * 2;
        const dx = vertices[b] - vertices[a];
        const dy = vertices[b + 1] - vertices[a + 1];
        // 原站用 cosh 做纬度方向校正
        const latFactor = 1 / Math.cosh((0.5 - (vertices[b + 1] + vertices[a + 1]) / 2) * 2 * Math.PI);
        acc += Math.hypot(dx, dy) * R * latFactor;
        dist[c] = acc;
      }
    }
    return dist;
  }

  // 预计算每条 path 的经纬范围 [minx, miny, maxx, maxy]（mercator 坐标）
  function computePathBounds(paths, points, vertices) {
    const n = paths.length - 1;
    const b = new Float32Array(n * 4);
    for (let p = 0; p < n; p++) {
      let minx = 2, miny = 2, maxx = -1, maxy = -1;
      const s = paths[p], e = paths[p + 1];
      for (let c = s; c < e; c++) {
        const vi = points[c] * 2;
        const x = vertices[vi], y = vertices[vi + 1];
        if (x < minx) minx = x; if (x > maxx) maxx = x;
        if (y < miny) miny = y; if (y > maxy) maxy = y;
      }
      const o = p * 4;
      b[o] = minx; b[o + 1] = miny; b[o + 2] = maxx; b[o + 3] = maxy;
    }
    return b;
  }

  // 按小时分桶索引 interval
  function indexIntervals(intervals, stations) {
    const buckets = Array.from({ length: 24 }, () => []);
    const n = intervals.length / STRIDE;
    for (let o = 0; o < n; o++) {
      const b = o * STRIDE;
      const start = intervals[b];
      const dur = intervals[b + 1];
      const from = intervals[b + 3];
      const to = intervals[b + 4];
      // 停站(起终点相同且站点有效)或带路径标记
      const isStop = intervals[b + 5] !== 0 || (from === to && Number.isFinite(stations[from * 2]));
      const h0 = Math.floor(start / 60);
      const h1 = Math.min(h0 + 23, Math.floor((start + dur - 1) / 60));
      for (let h = h0; h <= h1; h++) buckets[h % 24].push(o);
    }
    return buckets;
  }

  // 给定分钟，返回活跃的 interval 索引数组
  function activeIntervals(rail, minute) {
    const bucket = rail.byHour[Math.floor(minute / 60) % 24];
    const out = [];
    const iv = rail.intervals;
    for (const o of bucket) {
      const b = o * STRIDE;
      const start = iv[b], dur = iv[b + 1];
      const elapsed = (minute - start + DAY) % DAY;
      if (elapsed < dur || iv[b + 5] !== 0) out.push(o);
    }
    return out;
  }

  // 某车次的全部区间（按发车时间排序）
  function trainIntervals(rail, trainIdx) {
    if (rail._trainIvCache.has(trainIdx)) return rail._trainIvCache.get(trainIdx);
    const out = [];
    const iv = rail.intervals;
    const n = iv.length / STRIDE;
    for (let o = 0; o < n; o++) {
      if (iv[o * STRIDE + 2] === trainIdx) out.push(o);
    }
    out.sort((a, b) => ((iv[a * STRIDE] - iv[b * STRIDE] + DAY) % DAY));
    rail._trainIvCache.set(trainIdx, out);
    return out;
  }

  // 计算某 interval 在给定分钟的位置 [mercX, mercY, onPath]
  // 复刻 zt: path>=0 走顶点插值; path=0 停站点; 负 path 表示反向
  function intervalPosition(rail, o, minute, out) {
    const iv = rail.intervals;
    const b = o * STRIDE;
    const start = iv[b], dur = iv[b + 1];
    const frac = ((minute - start + DAY) % DAY) / (dur || 1);
    if (frac >= 1) return false;
    const pathCode = iv[b + 5];
    const from = iv[b + 3], to = iv[b + 4];

    if (pathCode !== 0) {
      // 沿 path 插值
      const T = Math.abs(pathCode) - 1;
      let lo = rail.paths[T], hi = rail.paths[T + 1] - 1;
      const total = rail.distance[hi] || 1;
      const target = (pathCode < 0 ? 1 - frac : frac) * total;
      // 二分找距离对应的点
      while (hi - lo > 1) {
        const mid = (lo + hi) >>> 1;
        if (rail.distance[mid] <= target) lo = mid; else hi = mid;
      }
      const a = rail.points[lo] * 2, c = rail.points[hi] * 2;
      const d0 = rail.distance[lo], d1 = rail.distance[hi];
      const w = d1 === d0 ? 0 : (target - d0) / (d1 - d0);
      out[0] = rail.vertices[a] + (rail.vertices[c] - rail.vertices[a]) * w;
      out[1] = rail.vertices[a + 1] + (rail.vertices[c + 1] - rail.vertices[a + 1]) * w;
      out[2] = 1; // 在路径上
      return true;
    }
    // pc=0 且 from≠to：bin 无几何路径的运行区间。
    // 若已加载逐站坐标(fallbackPaths)，按途经小站逐段直线插值，车沿每个站平滑移动。
    if (from !== to) {
      const fp = rail._fallbackPaths;
      if (fp) {
        const tname = rail.trains[iv[b + 2]];
        const path = fp.get(tname);
        if (path && path.length >= 2) {
          // 在本车途经序列里定位 from、to 站(按站名)
          const fn = rail.stationNames[from], tn = rail.stationNames[to];
          let i0 = -1, i1 = -1;
          for (let i = 0; i < path.length; i++) {
            if (i0 < 0 && path[i][0] === fn) i0 = i;
            if (path[i][0] === tn) { i1 = i; break; }
          }
          if (i0 >= 0 && i1 > i0) {
            const seg = path.slice(i0, i1 + 1);
            // 用里程把时间比例 frac 映射到段内位置
            const km0 = seg[0][1], km1 = seg[seg.length - 1][1];
            const span = km1 - km0;
            const targetKm = span !== 0 ? km0 + frac * span : seg[0][1];
            // 找 targetKm 落在哪两站之间
            let k = 0;
            while (k < seg.length - 2 && (seg[k+1][1] - km0) * (span >= 0 ? 1 : -1) < (targetKm - km0) * (span >= 0 ? 1 : -1)) k++;
            const a = seg[k], c = seg[Math.min(k + 1, seg.length - 1)];
            const sk = c[1] - a[1];
            const w = sk !== 0 ? Math.max(0, Math.min(1, (targetKm - a[1]) / sk)) : 0;
            out[0] = a[2] + (c[2] - a[2]) * w;
            out[1] = a[3] + (c[3] - a[3]) * w;
            out[2] = 1;
            return true;
          }
          // 定位失败：用途经序列首末站坐标直线插值兜底
          const A = path[0], B = path[path.length - 1];
          out[0] = A[2] + (B[2] - A[2]) * frac;
          out[1] = A[3] + (B[3] - A[3]) * frac;
          out[2] = 1;
          return true;
        }
      }
      return false;   // 无逐站数据：不画(维持原行为)
    }
    // 停站：直接用站点坐标
    if (!Number.isFinite(rail.stations[from * 2])) return false;
    out[0] = rail.stations[from * 2];
    out[1] = rail.stations[from * 2 + 1];
    out[2] = 0;
    return true;
  }

  // Web Mercator 归一化坐标 (0-1) -> WGS84 经纬度
  function mercatorToLonLat(x, y) {
    const lon = x * 360 - 180;
    const n = Math.PI * (1 - 2 * y);
    const lat = (180 / Math.PI) * Math.atan(Math.sinh(n));
    return [lon, lat];
  }

  // WGS84 经纬度 -> Web Mercator 归一化 (0-1)
  function lonLatToMercator(lon, lat) {
    const x = (lon + 180) / 360;
    const s = Math.sin(lat * Math.PI / 180);
    const y = 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
    return [x, y];
  }

  // 北京时间当天 0 点起的秒数
  function beijingSeconds() {
    return (Date.now() / 1000 + 8 * 3600) % DAY;
  }
  function beijingMinute() {
    return Math.floor(beijingSeconds() / 60);
  }
  // 本机本地时间（连续分钟，含秒/毫秒）——用户所在时区即"本机时间"。
  // 中国全境标准时间为 UTC+8，本机时间与铁路时刻表天然一致。
  // 返回带小数的分钟，列车可逐秒平滑移动，而非每分钟跳一次。
  function localMinute() {
    const d = new Date();
    const m = d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60 + d.getMilliseconds() / 60000;
    return m % DAY;
  }
  function fmtMinute(m) {
    if (m == null || m < 0) return '—';
    const mm = Math.floor(((m % DAY) + DAY) % DAY); // 先取整，兼容连续分钟
    return String(Math.floor(mm / 60)).padStart(2, '0') + ':' + String(mm % 60).padStart(2, '0');
  }

  // 列车配色（原站规则）：车次首字母 -> 颜色
  const TRAIN_COLORS = {
    G: '#4689ff', D: '#a46cf5', C: '#0eb18e', S: '#ef962c',
    V: '#f65a87', Z: '#10acce', N: '#9aac32'
  };
  function trainColor(name) {
    return TRAIN_COLORS[(name || '').charAt(0).toUpperCase()] || '#7e91a9';
  }
  // 列车状态（原站 Kt 规则）：departure 为发车分钟，minute 为当前分钟，null=终到
  function trainStatus(departure, minute) {
    if (departure == null) return { key: 'terminal', label: '终到' };
    const t = departure - minute;
    if (t <= 0) return { key: 'departed', label: '已发车' };
    if (t <= 4) return { key: 'checkInClosed', label: '停止检票' };
    if (t <= 15) return { key: 'checkingIn', label: '检票中' };
    return { key: 'waiting', label: '候车中' };
  }

  global.Rail = {
    loadRail, parseBin, activeIntervals, trainIntervals, intervalPosition,
    mercatorToLonLat, lonLatToMercator, beijingMinute, beijingSeconds, localMinute, fmtMinute,
    trainColor, trainStatus, TRAIN_COLORS,
    DAY
  };
})(window);
