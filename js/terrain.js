/* 地形底图：在线热链接原站 vivid 彩色地形影像；离线/失败回退本地打包的灰度晕渲
 * 本地数据: data/terrain.bin.gz (128x128灰度块) + terrain.idx
 * 依赖: 全局 Terrain；mercToScreen 由 app 注入 */
(function (global) {
  'use strict';
  const EXT = 128;
  const VIVID = 'https://next.easterlywave.com/tiles/vivid/{z}/{x}/{y}';

  function Terrain() {
    this.data = null;      // Uint8Array 灰度块
    this.idx = new Map();  // "z/x/y" -> offset
    this.canvas = document.createElement('canvas');
    this.canvas.width = this.canvas.height = EXT;
    this.ctx = this.canvas.getContext('2d');
    this.img = this.ctx.createImageData(EXT, EXT);
    this.ready = false;
    // vivid 热链接缓存: key -> {img, state:'loading'|'ok'|'fail'}
    this.vividCache = new Map();
    this.onProgress = null;  // 有瓦片加载完成时回调，触发重绘
    this.vividEnabled = true; // 彩色地形开关：开=热链接原站彩色，关=本地灰度晕渲
  }
  Terrain.prototype.setVivid = function (enabled) {
    this.vividEnabled = !!enabled;
  };

  Terrain.prototype.load = async function () {
    // 彩色地形走热链接，无需加载本地灰度数据；白底/彩色二选一
    this.ready = true;
    return true;
  };

  // 加载原站 vivid 瓦片（TMS scheme: y 需翻转）
  Terrain.prototype.getVivid = function (z, x, y) {
    const key = `${z}/${x}/${y}`;
    let e = this.vividCache.get(key);
    if (e) return e.state === 'ok' ? e.img : null;
    if (!navigator.onLine) return null;
    const yt = (1 << z) - 1 - y;  // XYZ -> TMS
    const img = new Image();
    img.crossOrigin = 'anonymous'; // CORS 响应可被 Service Worker 缓存
    e = { img, state: 'loading' };
    this.vividCache.set(key, e);
    img.onload = () => { e.state = 'ok'; if (this.onProgress) this.onProgress(); };
    img.onerror = () => { e.state = 'fail'; if (this.onProgress) this.onProgress(); };
    img.src = VIVID.replace('{z}', z).replace('{x}', x).replace('{y}', yt);
    return null;
  };

  // 本地灰度块渲染（离线兜底）
  Terrain.prototype.drawGray = function (ctx, off, dx, dy, dw, dh) {
    if (off == null || !this.data) return;
    const d = this.data, img = this.img.data;
    // 极淡渲染：灰度仅作"关掉彩色时"的备用底纹，对比度压到很低，
    // 避免高缩放 overzoom 时相邻瓦片块的亮度差形成一格一格的阴影
    for (let i = 0; i < EXT*EXT; i++) {
      const g = d[off + i];
      const v = 240 + (g - 100) * 0.08; // g:100-251 -> v:240-252，块间差异极小
      const val = v > 252 ? 252 : v < 238 ? 238 : v;
      const o = i*4;
      img[o] = val; img[o+1] = val + 1; img[o+2] = val + 2; img[o+3] = 255;
    }
    this.ctx.putImageData(this.img, 0, 0);
    ctx.drawImage(this.canvas, dx, dy, dw, dh);
  };

  // 渲染入口
  Terrain.prototype.render = function (ctx, vp, mercToScreen, zoom) {
    if (!this.ready) return;
    // 彩色关闭：不画任何地形，直接用纯色白底(#eef1f3)+行政边界，彻底无瓦片块阴影
    if (!this.vividEnabled) return;
    const z = Math.max(0, Math.min(11, Math.round(zoom + 1)));
    const n = Math.pow(2, z);
    const x0 = Math.max(0, Math.floor(vp.x0 * n));
    const x1 = Math.min(n-1, Math.floor(vp.x1 * n));
    const y0 = Math.max(0, Math.floor(vp.y0 * n));
    const y1 = Math.min(n-1, Math.floor(vp.y1 * n));
    const cell = 1 / n;
    for (let ty = y0; ty <= y1; ty++) {
      for (let tx = x0; tx <= x1; tx++) {
        const [sx, sy] = mercToScreen(tx*cell, ty*cell);
        const [ex, ey] = mercToScreen((tx+1)*cell, (ty+1)*cell);
        const dw = ex-sx+1, dh = ey-sy+1;
        // 优先原站彩色瓦片
        const vivid = this.vividEnabled ? this.getVivid(z, tx, ty) : null;
        if (vivid) {
          // vivid 是 TMS，取图时已翻转；画到对应 xyz 位置
          ctx.globalAlpha = 1;
          ctx.drawImage(vivid, 0, 0, vivid.width, vivid.height, sx, sy, dw, dh);
          continue;
        }
        // 彩色瓦片未加载到位 → 留白底（不再回退灰度，避免高缩放 overzoom 的瓦片块阴影）
      }
    }
  };

  global.Terrain = Terrain;
})(window);
