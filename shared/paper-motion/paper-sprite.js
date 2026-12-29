(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.PaperSprite = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const EIGHT_DIRS = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [0.707, 0.707], [-0.707, 0.707], [0.707, -0.707], [-0.707, -0.707],
  ];

  function createPaperSpriteRenderer(opts) {
    const cfg = opts && typeof opts === "object" ? opts : {};
    const maxCache = typeof cfg.maxCache === "number" && cfg.maxCache > 8 ? cfg.maxCache : 96;
    const defaultRimColor = cfg.rimColor || "#f8f4e8";
    const defaultRimPx = typeof cfg.rimPx === "number" ? cfg.rimPx : 3;
    const cache = new Map();

    function canUseDom() {
      return typeof document !== "undefined" && typeof document.createElement === "function";
    }

    function touchCache(key, val) {
      if (cache.has(key)) cache.delete(key);
      cache.set(key, val);
      while (cache.size > maxCache) {
        const oldest = cache.keys().next().value;
        cache.delete(oldest);
      }
    }

    function clearCache() {
      cache.clear();
    }

    function getCacheSize() {
      return cache.size;
    }

    function getDieCutCanvas(cacheKey, img, sx, sy, sw, sh, rimPx, rimColor) {
      if (!canUseDom() || !img || sw <= 0 || sh <= 0) return null;
      const pad = Math.max(1, Math.min(8, Math.round(typeof rimPx === "number" ? rimPx : defaultRimPx)));
      const col = rimColor || defaultRimColor;
      const key = String(cacheKey || "sp") + "::r" + pad + "::" + col;
      if (cache.has(key)) {
        const hit = cache.get(key);
        touchCache(key, hit);
        return hit;
      }

      const dw = Math.max(1, Math.round(sw));
      const dh = Math.max(1, Math.round(sh));
      const cw = dw + pad * 2;
      const ch = dh + pad * 2;

      const sil = document.createElement("canvas");
      sil.width = dw;
      sil.height = dh;
      const scx = sil.getContext("2d");
      if (!scx) return null;
      scx.drawImage(img, sx, sy, sw, sh, 0, 0, dw, dh);
      scx.globalCompositeOperation = "source-in";
      scx.fillStyle = col;
      scx.fillRect(0, 0, dw, dh);

      const out = document.createElement("canvas");
      out.width = cw;
      out.height = ch;
      const ocx = out.getContext("2d");
      if (!ocx) return null;

      // Crisp die-cut paper silhouette halo via 8-direction stamp
      for (let i = 0; i < EIGHT_DIRS.length; i += 1) {
        const dir = EIGHT_DIRS[i];
        ocx.drawImage(sil, pad + dir[0] * pad, pad + dir[1] * pad);
      }
      // Slight inner ink separation keeps cream border crisp on bright highlights
      ocx.globalCompositeOperation = "source-over";
      ocx.drawImage(img, sx, sy, sw, sh, pad, pad, dw, dh);

      const entry = { canvas: out, pad: pad, width: cw, height: ch, srcW: dw, srcH: dh };
      touchCache(key, entry);
      return entry;
    }

    function drawContactShadow(ctx, x, y, radiusX, radiusY, altitudeZ, alpha) {
      if (!ctx) return;
      const alt = Math.max(0, typeof altitudeZ === "number" ? altitudeZ : 0);
      const shrink = Math.max(0.32, 1 - alt / 260);
      const baseA = typeof alpha === "number" ? alpha : 0.42;
      const a = Math.max(0.08, baseA * shrink);
      ctx.save();
      ctx.fillStyle = "rgba(2, 6, 23, " + a.toFixed(3) + ")";
      ctx.beginPath();
      ctx.ellipse(x, y, Math.max(4, radiusX * shrink), Math.max(2, radiusY * shrink), 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    function drawPaperActor(ctx, img, sx, sy, sw, sh, drawOpts) {
      if (!ctx || !img || sw <= 0 || sh <= 0) return false;
      const o = drawOpts && typeof drawOpts === "object" ? drawOpts : {};
      const dx = typeof o.x === "number" ? o.x : 0;
      const dy = typeof o.y === "number" ? o.y : 0;
      const dw = typeof o.w === "number" ? o.w : sw;
      const dh = typeof o.h === "number" ? o.h : sh;
      const scaleX = typeof o.scaleX === "number" ? o.scaleX : 1;
      const scaleY = typeof o.scaleY === "number" ? o.scaleY : 1;
      const rot = typeof o.rot === "number" ? o.rot : 0;
      const anchorX = typeof o.anchorX === "number" ? o.anchorX : 0.5;
      const anchorY = typeof o.anchorY === "number" ? o.anchorY : 0.92;
      const alpha = typeof o.alpha === "number" ? o.alpha : 1;
      const useRim = o.paperRim !== false;
      const edgeDarken = typeof o.edgeDarken === "number" ? o.edgeDarken : 0;

      ctx.save();
      ctx.globalAlpha = ctx.globalAlpha * alpha;
      ctx.translate(dx, dy);
      if (rot) ctx.rotate(rot);
      ctx.scale(scaleX, scaleY);

      if (useRim && canUseDom() && o.cacheKey) {
        const stamped = getDieCutCanvas(
          o.cacheKey,
          img,
          sx,
          sy,
          sw,
          sh,
          o.rimPx,
          o.rimColor
        );
        if (stamped && stamped.canvas) {
          const padRatioX = dw / Math.max(1, stamped.srcW);
          const padRatioY = dh / Math.max(1, stamped.srcH);
          const padW = stamped.pad * padRatioX;
          const padH = stamped.pad * padRatioY;
          const rw = dw + padW * 2;
          const rh = dh + padH * 2;
          ctx.drawImage(
            stamped.canvas,
            -rw * anchorX,
            -rh * anchorY,
            rw,
            rh
          );
          if (edgeDarken > 0.02) {
            ctx.fillStyle = "rgba(15, 23, 42, " + (edgeDarken * 0.25).toFixed(3) + ")";
            ctx.fillRect(-dw * anchorX, -dh * anchorY, dw, dh);
          }
          ctx.restore();
          return true;
        }
      }

      ctx.drawImage(img, sx, sy, sw, sh, -dw * anchorX, -dh * anchorY, dw, dh);
      ctx.restore();
      return true;
    }

    return {
      getDieCutCanvas: getDieCutCanvas,
      drawContactShadow: drawContactShadow,
      drawPaperActor: drawPaperActor,
      clearCache: clearCache,
      getCacheSize: getCacheSize,
    };
  }

  return {
    createPaperSpriteRenderer: createPaperSpriteRenderer,
  };
});
