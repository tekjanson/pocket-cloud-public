(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.PocketCelPlayer = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function sampleCelClip(meta, clipName, timeSec, opts) {
    if (!meta || !meta.clips) return { frame: 0, clipName: "idle", progress: 0, done: true };
    const options = opts || {};
    const clip =
      meta.clips[clipName] ||
      (clipName === "sprint" && meta.clips.run) ||
      (clipName === "slash" && meta.clips.attack) ||
      (clipName === "attack" && meta.clips.slash) ||
      meta.clips.idle ||
      meta.clips.play ||
      meta.clips[Object.keys(meta.clips)[0]];
    if (!clip || !Array.isArray(clip.frames) || clip.frames.length === 0) {
      return { frame: 0, clipName: clipName || "idle", progress: 0, done: true };
    }
    const fps = (Number(clip.fps) || 12) * (Number(options.speedScale) || 1);
    const len = clip.frames.length;
    const t = Math.max(0, Number(timeSec) || 0);
    const rawIdx = Math.floor(t * Math.max(0.01, fps));
    const loop = options.loop !== undefined ? Boolean(options.loop) : Boolean(clip.loop);
    const done = !loop && rawIdx >= len;
    const seqIdx = loop ? rawIdx % len : clamp(rawIdx, 0, len - 1);
    const progress = len <= 1 ? (done ? 1 : 0) : seqIdx / (len - 1);
    return {
      frame: clip.frames[seqIdx],
      seqIdx,
      clipName,
      progress,
      done,
    };
  }

  function createTintCanvas(img, cols, frameW, frameH, frameIdx, fillStyle, alpha) {
    if (typeof document === "undefined" || !document.createElement) return null;
    const c = document.createElement("canvas");
    c.width = frameW;
    c.height = frameH;
    const g = c.getContext("2d");
    if (!g) return null;
    const sx = (frameIdx % cols) * frameW;
    const sy = Math.floor(frameIdx / cols) * frameH;
    g.drawImage(img, sx, sy, frameW, frameH, 0, 0, frameW, frameH);
    g.globalCompositeOperation = "source-atop";
    g.globalAlpha = clamp(alpha, 0, 1);
    g.fillStyle = fillStyle;
    g.fillRect(0, 0, frameW, frameH);
    return c;
  }

  function createCelPlayer(opts) {
    const options = opts || {};
    const baseUrl = String(options.baseUrl || "./assets/cel-sheets").replace(/\/+$/, "");
    const fetchFn = options.fetchFn || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    const makeImage =
      options.makeImage ||
      function () {
        return typeof Image === "function" ? new Image() : null;
      };
    const sheets = new Map();
    const states = new Map();
    const tintCache = new Map();

    function getLoadState(id) {
      return states.get(id) || "idle";
    }

    function isSheetReady(id) {
      const rec = sheets.get(id);
      return Boolean(rec && rec.ready && rec.img && rec.meta);
    }

    function getSheet(id) {
      return isSheetReady(id) ? sheets.get(id) : null;
    }

    function computeRefHeight(meta) {
      if (!meta || !Array.isArray(meta.frames) || !meta.frames.length) {
        return Math.round((meta && meta.frameH ? meta.frameH : 224) * 0.82);
      }
      const clips = meta.clips || {};
      let refFrames = [];
      if (clips.idle && Array.isArray(clips.idle.frames) && clips.idle.frames.length) {
        refFrames = clips.idle.frames;
      } else {
        const keys = Object.keys(clips);
        for (let k = 0; k < keys.length; k += 1) {
          if (/-idle$/i.test(keys[k]) && clips[keys[k]] && Array.isArray(clips[keys[k]].frames)) {
            refFrames = clips[keys[k]].frames;
            break;
          }
        }
      }
      if (!refFrames.length) {
        const fallbacks = ["swim", "swimming-fast", "views", "walk", "play"];
        for (let f = 0; f < fallbacks.length; f += 1) {
          const cf = clips[fallbacks[f]];
          if (cf && Array.isArray(cf.frames) && cf.frames.length) {
            refFrames = cf.frames;
            break;
          }
        }
      }
      const heights = [];
      if (refFrames.length) {
        for (let i = 0; i < refFrames.length; i += 1) {
          const fr = meta.frames[refFrames[i]];
          if (fr && Number(fr.h) > 16) heights.push(Number(fr.h));
        }
      }
      if (!heights.length) {
        for (let j = 0; j < meta.frames.length; j += 1) {
          const fr2 = meta.frames[j];
          if (fr2 && !fr2.empty && Number(fr2.h) > 16) heights.push(Number(fr2.h));
        }
      }
      if (!heights.length) {
        return Math.round((meta.frameH || 224) * 0.82);
      }
      heights.sort(function (a, b) { return a - b; });
      return heights[Math.floor(heights.length * 0.5)];
    }

    function getFrameBottomRatio(meta, fi) {
      const fh = (meta && meta.frameH) || 256;
      const fr = meta && Array.isArray(meta.frames) ? meta.frames[fi] : null;
      if (fr) {
        if (Number(fr.by) > 0) return clamp(Number(fr.by) / fh, 0.72, 0.98);
        if (Array.isArray(fr.bbox) && Number(fr.bbox[3]) > 0) return clamp(Number(fr.bbox[3]) / fh, 0.72, 0.98);
        if (Array.isArray(fr.box) && Number(fr.box[3]) > 0) return clamp(Number(fr.box[3]) / fh, 0.72, 0.98);
      }
      return meta && meta.anchor ? meta.anchor.y : 0.92;
    }

    function getNormalizedScale(sheet, frameIndex, clipHint) {
      if (!sheet || !sheet.meta) return 1;
      const meta = sheet.meta;
      const fi = clamp(Math.floor(Number(frameIndex) || 0), 0, (meta.frameCount || 12) - 1);
      const fr = meta.frames && meta.frames[fi];
      const fh = fr ? Number(fr.h) : 0;
      const refH = Number(sheet.refHeight) || computeRefHeight(meta);
      if (!(fh > 24) || !(refH > 24)) return 1;
      const rawRatio = refH / fh;
      const isImpactClip = clipHint === "blink" || clipHint === "hit" || clipHint === "ko";
      return isImpactClip ? clamp(rawRatio, 0.95, 1.12) : clamp(rawRatio, 0.90, 1.46);
    }

    function registerSheet(id, meta, img) {
      const refHeight = computeRefHeight(meta);
      const rec = { id, meta, img, refHeight, ready: Boolean(meta && img) };
      sheets.set(id, rec);
      states.set(id, rec.ready ? "ready" : "error");
      return rec;
    }

    function requestSheet(id, customBaseUrl) {
      if (!id) return Promise.resolve(null);
      const cur = states.get(id);
      if (cur === "ready") return Promise.resolve(sheets.get(id));
      if (cur === "loading" && sheets.has(id) && sheets.get(id).promise) {
        return sheets.get(id).promise;
      }
      if (!fetchFn) {
        states.set(id, "unavailable");
        return Promise.resolve(null);
      }
      const rootUrl = String(customBaseUrl || baseUrl).replace(/\/+$/, "");
      const metaUrl = `${rootUrl}/${id}-cel12.json`;
      states.set(id, "loading");
      const promise = fetchFn(metaUrl)
        .then(function (res) {
          if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : 0}`);
          return res.json();
        })
        .then(function (meta) {
          return new Promise(function (resolve, reject) {
            const img = makeImage();
            if (!img) {
              reject(new Error("Image constructor unavailable"));
              return;
            }
            const imgUrl = `${rootUrl}/${meta.image || `${id}-cel12.png`}`;
            img.onload = function () {
              const rec = registerSheet(id, meta, img);
              resolve(rec);
            };
            img.onerror = function () {
              reject(new Error(`Failed to load ${imgUrl}`));
            };
            img.src = imgUrl;
          });
        })
        .catch(function () {
          states.set(id, "missing");
          sheets.delete(id);
          return null;
        });
      sheets.set(id, { id, ready: false, promise });
      return promise;
    }

    function drawCelFrame(ctx, sheet, frameIndex, x, y, drawH, optsDraw) {
      if (!ctx || !sheet || !sheet.img || !sheet.meta) return false;
      const meta = sheet.meta;
      const fw = meta.frameW || 256;
      const fh = meta.frameH || 256;
      const count = meta.frameCount || 12;
      const cols = meta.cols || count;
      const fi = clamp(Math.floor(Number(frameIndex) || 0), 0, count - 1);
      const sx = (fi % cols) * fw;
      const sy = Math.floor(fi / cols) * fh;
      const o = optsDraw || {};
      const normFactor = o.normalizeHeight ? getNormalizedScale(sheet, fi, o.clipName || "") : 1;
      let scale;
      let anchorY;
      if (o.paintedHeight) {
        const refH = Number(sheet.refHeight) || computeRefHeight(meta);
        const contentFill = clamp(refH / Math.max(1, fh), 0.16, 1.0);
        const cellDrawH = (Number(drawH) || fh) / contentFill;
        scale = (cellDrawH * normFactor) / fh;
        anchorY = getFrameBottomRatio(meta, fi);
      } else {
        scale = ((Number(drawH) || fh) * normFactor) / fh;
        anchorY = meta.anchor ? meta.anchor.y : 0.92;
      }
      const drawW = fw * scale;
      const scaledDrawH = fh * scale;
      const anchorX = meta.anchor ? meta.anchor.x : 0.5;
      const facing = Number(o.facing) < 0 ? -1 : 1;
      const alpha = o.alpha !== undefined ? clamp(Number(o.alpha), 0, 1) : 1;
      const rot = Number(o.rotation) || 0;
      const scaleX = Number(o.scaleX) || 1;
      const scaleY = Number(o.scaleY) || 1;
      if (alpha <= 0.005) return false;

      ctx.save();
      ctx.translate(x, y);
      if (rot) ctx.rotate(rot);
      ctx.scale(facing * scaleX, scaleY);
      ctx.globalAlpha *= alpha;

      const dx = -drawW * anchorX;
      const dy = -scaledDrawH * anchorY;
      const lt = o.lighting || null;
      const li = lt && lt.lightInfo ? lt.lightInfo : null;
      const extrudePx = o.depthExtrude ? (typeof o.depthExtrude === "number" ? o.depthExtrude : 2.6) : 0;

      // Subtle 2.75D standee thickness back-relief opposite the dominant room light
      if (extrudePx > 0.2) {
        const exOff = (li ? -li.dirX : 0.6) * extrudePx * facing;
        const eyOff = (li ? -li.dirY * 0.45 : 0.4) * extrudePx;
        const extKey = `${sheet.id}:${fi}:ext`;
        let extC = tintCache.get(extKey);
        if (extC === undefined) {
          extC = createTintCanvas(sheet.img, cols, fw, fh, fi, "#0f172a", 0.68);
          if (tintCache.size > 120) tintCache.clear();
          tintCache.set(extKey, extC);
        }
        if (extC) {
          ctx.save();
          ctx.globalAlpha *= 0.62;
          ctx.drawImage(extC, 0, 0, fw, fh, dx + exOff, dy + eyOff, drawW, scaledDrawH);
          ctx.restore();
        }
      }

      // Per-pixel WebGL2 2.75D normal-mapped relighting when lighting context is supplied
      const relitCanvas = (lt && lt.relighter && typeof lt.relighter === "function")
        ? lt.relighter(sheet.id, sheet.img, lt.normalImg || null, sx, sy, fw, fh, {
            wx: lt.wx, wy: lt.wy, wz: lt.wz, roomMap: lt.roomMap,
            timeSec: lt.timeSec, facing: facing, rimStrength: lt.rimStrength,
          })
        : null;

      if (relitCanvas) {
        ctx.drawImage(relitCanvas, dx, dy, drawW, scaledDrawH);
      } else if (o.rimColor && Number(o.rimAlpha) > 0.01) {
        ctx.save();
        ctx.shadowColor = o.rimColor;
        ctx.shadowBlur = Number(o.rimBlur) || 12;
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = 0;
        ctx.drawImage(sheet.img, sx, sy, fw, fh, dx, dy, drawW, scaledDrawH);
        ctx.restore();
      } else {
        ctx.drawImage(sheet.img, sx, sy, fw, fh, dx, dy, drawW, scaledDrawH);
      }

      // Clipped Canvas 2D directional light tint fallback when WebGL2 relighter is absent
      if (!relitCanvas && li && li.color && li.strength > 0.05) {
        const lk = `${sheet.id}:${fi}:lit:${li.color}`;
        let ltc = tintCache.get(lk);
        if (ltc === undefined) {
          ltc = createTintCanvas(sheet.img, cols, fw, fh, fi, li.color, 0.28);
          if (tintCache.size > 120) tintCache.clear();
          tintCache.set(lk, ltc);
        }
        if (ltc) {
          ctx.save();
          ctx.globalCompositeOperation = "lighter";
          ctx.globalAlpha *= clamp(li.strength * 0.45, 0.05, 0.36);
          ctx.drawImage(ltc, 0, 0, fw, fh, dx, dy, drawW, scaledDrawH);
          ctx.restore();
        }
      }

      if (o.flash > 0.01 || o.tintColor) {
        const isFlash = Number(o.flash) > 0.01;
        const fill = isFlash ? "#ffffff" : o.tintColor;
        const fillAlpha = isFlash ? clamp(Number(o.flash), 0, 1) * 0.85 : clamp(Number(o.tintAlpha) || 0.35, 0, 1);
        const key = `${sheet.id}:${fi}:${fill}:${Math.round(fillAlpha * 20)}`;
        let tc = tintCache.get(key);
        if (tc === undefined) {
          tc = createTintCanvas(sheet.img, cols, fw, fh, fi, fill, fillAlpha);
          if (tintCache.size > 120) tintCache.clear();
          tintCache.set(key, tc);
        }
        if (tc) {
          ctx.drawImage(tc, 0, 0, fw, fh, dx, dy, drawW, scaledDrawH);
        }
      }

      ctx.restore();
      return true;
    }

    function drawCelEffect(ctx, sheet, ageSec, x, y, drawSize, optsFx) {
      if (!ctx || !sheet || !sheet.meta) return false;
      const o = optsFx || {};
      const clipName = o.clip || "play";
      const sampled = sampleCelClip(sheet.meta, clipName, ageSec, {
        speedScale: o.speedScale || 1,
        loop: o.loop,
      });
      if (sampled.done && !o.holdLast) return false;
      return drawCelFrame(ctx, sheet, sampled.frame, x, y, drawSize, {
        facing: o.facing,
        rotation: o.rotation,
        alpha: o.alpha,
        rimColor: o.rimColor,
        rimAlpha: o.rimAlpha,
        rimBlur: o.rimBlur,
        tintColor: o.tintColor,
        tintAlpha: o.tintAlpha,
      });
    }

    return {
      baseUrl,
      getLoadState,
      isSheetReady,
      getSheet,
      registerSheet,
      requestSheet,
      sampleCelClip,
      getNormalizedScale,
      getFrameBottomRatio,
      computeRefHeight,
      drawCelFrame,
      drawCelEffect,
    };
  }

  return {
    createCelPlayer,
    sampleCelClip,
  };
});
