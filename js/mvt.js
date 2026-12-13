/* 轻量 MVT (Mapbox Vector Tile) 解析器 —— 纯 JS，无依赖
 * 解析铁路瓦片，输出按原站规则分类后的线路与站点几何
 */
(function (global) {
  'use strict';

  // ===== protobuf 基础 =====
  function varint(buf, i) {
    let v = 0, sh = 0, b;
    do {
      b = buf[i++];
      v += (b & 0x7f) * Math.pow(2, sh);
      sh += 7;
    } while (b & 0x80 && sh < 70);
    return [v, i];
  }

  function readFields(buf) {
    const out = [];
    let i = 0;
    while (i < buf.length) {
      const [key, k] = varint(buf, i); i = k;
      const field = key >>> 3, wt = key & 7;
      let val;
      if (wt === 0) { [val, i] = varint(buf, i); }
      else if (wt === 2) { const [len, p] = varint(buf, i); i = p; val = buf.subarray(i, i + len); i += len; }
      else if (wt === 1) { val = buf.subarray(i, i + 8); i += 8; }
      else if (wt === 5) { val = buf.subarray(i, i + 4); i += 4; }
      else break;
      out.push([field, wt, val]);
    }
    return out;
  }

  function readValue(buf) {
    let result;
    for (const [f, , v] of readFields(buf)) {
      if (f === 1) result = new TextDecoder().decode(v);        // string
      else if (f === 2 || f === 3) result = new DataView(v.buffer, v.byteOffset, v.byteLength).getFloat32(0, true);
      else if (f === 4) result = v;                              // int64 -> number(varint)
      else if (f === 5) result = v;                              // uint64
      else if (f === 6) result = (v >>> 1) ^ -(v & 1);          // sint64
      else if (f === 7) result = !!v;                            // bool
    }
    return result;
  }

  // 解码 Point 几何 -> 单个点 [x,y]（瓦片局部坐标）
  function decodePoint(cmds) {
    let x = 0, y = 0, i = 0;
    while (i < cmds.length) {
      const [cmdLen, p] = varint(cmds, i); i = p;
      const id = cmdLen & 7, count = cmdLen >>> 3;
      if (id === 1) {
        const [dx, p1] = varint(cmds, i); i = p1;
        const [dy, p2] = varint(cmds, i); i = p2;
        x = (dx >>> 1) ^ -(dx & 1);
        y = (dy >>> 1) ^ -(dy & 1);
        return [x, y];
      } else if (id === 2) {
        for (let n = 0; n < count; n++) { varint(cmds, i); varint(cmds, i); }
      } else break;
    }
    return null;
  }

  // 解码几何命令 -> 点坐标数组（瓦片局部坐标 0..extent）
  function decodeGeometry(cmds, extent) {
    const parts = [];   // 多条线/多边形环
    let cur = null;
    let x = 0, y = 0, i = 0;
    while (i < cmds.length) {
      const [cmdLen, p] = varint(cmds, i); i = p;
      const id = cmdLen & 7, count = cmdLen >>> 3;
      if (id === 1 || id === 2) { // MoveTo / LineTo
        for (let n = 0; n < count; n++) {
          const [dx, p1] = varint(cmds, i); i = p1;
          const [dy, p2] = varint(cmds, i); i = p2;
          const mx = (dx >>> 1) ^ -(dx & 1);
          const my = (dy >>> 1) ^ -(dy & 1);
          x += mx; y += my;
          if (id === 1) {
            if (cur && cur.length > 1) parts.push(cur);
            cur = [];
          }
          if (cur) cur.push([x, y]);
        }
      } else if (id === 7) { // ClosePath
        if (cur && cur.length > 1) parts.push(cur.slice());
        cur = [];
      } else {
        break;
      }
    }
    if (cur && cur.length > 1) parts.push(cur);
    return parts;
  }

  // 解析一个瓦片 -> { railways:[{pts,type,cls,tunnel,construction,name}], stations:[{x,y,type,cls,name}] }
  function parseTile(buf) {
    if (!buf || buf.byteLength < 2) return { railways: [], stations: [] };
    const layers = {};
    for (const [f, , layerBuf] of readFields(buf)) {
      if (f !== 3) continue; // tile.layers
      let name = '', extent = 4096;
      const keys = [], values = [], features = [];
      const dec = new TextDecoder();
      for (const [lf, wt, v] of readFields(layerBuf)) {
        if (lf === 1 && wt === 2) name = dec.decode(v);
        else if (lf === 3 && wt === 2) keys.push(dec.decode(v));
        else if (lf === 4 && wt === 2) values.push(readValue(v));
        else if (lf === 5) extent = v;
        else if (lf === 2) features.push(v);
      }
      layers[name] = { extent, keys, values, features };
    }

    const out = { railways: [], stations: [] };

    // 线路分类（复刻原站 en 表达式）
    function lineClass(props) {
      const type = props.type || '';
      if (props.under_construction === true ||
          ['F_CON', 'R_CON', 'RR_CON', 'HSR_CON'].includes(type)) return 'construction';
      if (type === 'NONE' || /联络线|聯絡線/.test(String(props.name_zh || ''))) return 'connector';
      if (type === 'HSR' || type === 'HSR2') return 'highSpeed';
      if (type === 'RR' || type === 'RR2') return 'intercity';
      return 'conventional';
    }
    // 车站分类（复刻原站 X 映射）
    function stationClass(type) {
      if (type === 'S0') return 'hub';
      if (type === 'S1') return 'major';
      if (type === 'S2') return 'regional';
      if (type === 'S4' || type === 'S5') return 'local';
      if (['F1', 'F2', 'F5', 'M1', 'M2'].includes(type)) return 'freight';
      return 'local';
    }

    // 线路图层
    const rl = layers['railways'];
    if (rl) {
      for (const feat of rl.features) {
        const props = {};
        let geomBuf = null;
        for (const [ff, , v] of readFields(feat)) {
          if (ff === 2) { // tags: packed [keyIdx,valIdx,...]
            let i = 0;
            const tags = [];
            while (i < v.length) {
              const [k, p1] = varint(v, i); i = p1;
              const [val, p2] = varint(v, i); i = p2;
              tags.push([k, val]);
            }
            for (let t = 0; t < tags.length; t += 2) {
              const key = keysSafe(rl.keys, tags[t][0]);
              const val = rl.values[tags[t][1]];
              if (key != null) props[key] = val;
            }
          } else if (ff === 4) geomBuf = v;  // geometry (MVT feature: id=1, tags=2, type=3, geometry=4)
          else if (ff === 3) { /* type */ }
        }
        if (!geomBuf) continue;
        const parts = decodeGeometry(geomBuf, rl.extent);
        if (!parts.length) continue;
        const cls = lineClass(props);
        const tunnel = props.brunnel === 'tunnel';
        for (const pts of parts) {
          out.railways.push({ pts, cls, tunnel, type: props.type || '', name: props.name_zh || '' });
        }
      }
    }

    // 站点图层
    const sl = layers['stations'];
    if (sl) {
      for (const feat of sl.features) {
        const props = {};
        let geomBuf = null;
        for (const [ff, , v] of readFields(feat)) {
          if (ff === 2) {
            let i = 0; const tags = [];
            while (i < v.length) {
              const [k, p1] = varint(v, i); i = p1;
              const [val, p2] = varint(v, i); i = p2;
              tags.push([k, val]);
            }
            for (let t = 0; t < tags.length; t += 2) {
              const key = keysSafe(sl.keys, tags[t][0]);
              const val = sl.values[tags[t][1]];
              if (key != null) props[key] = val;
            }
          } else if (ff === 4) geomBuf = v;  // geometry
        }
        if (!geomBuf) continue;
        const pt = decodePoint(geomBuf);
        if (!pt) continue;
        out.stations.push({
          x: pt[0] / sl.extent, y: pt[1] / sl.extent,
          cls: stationClass(props.type), type: props.type || '', name: props.name_zh || ''
        });
      }
    }
    return out;
  }

  function keysSafe(keys, i) { return i >= 0 && i < keys.length ? keys[i] : null; }

  global.MVT = { parseTile, decodeGeometry };
})(window);
