(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.PaperDirector = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function easeOutCubic(t) {
    const x = 1 - clamp(t, 0, 1);
    return 1 - x * x * x;
  }

  function easeInOutQuad(t) {
    const x = clamp(t, 0, 1);
    return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
  }

  function createPaperDirector(opts) {
    const cfg = opts && typeof opts === "object" ? opts : {};
    const state = {
      active: false,
      mode: "idle",
      t: 0,
      dur: 0,
      camX: 0,
      camY: 0,
      targetX: 0,
      targetY: 0,
      zoom: 1,
      letterbox: 0,
      timeScale: 1,
      punch: 0,
      killCamCd: 0,
      titleCard: null,
      enabled: cfg.enabled !== false,
    };

    function reset() {
      state.active = false;
      state.mode = "idle";
      state.t = 0;
      state.dur = 0;
      state.zoom = 1;
      state.letterbox = 0;
      state.timeScale = 1;
      state.punch = 0;
      state.titleCard = null;
      return getSnapshot();
    }

    function triggerBossIntro(boss, introOpts) {
      if (!state.enabled || !boss) return false;
      const o = introOpts && typeof introOpts === "object" ? introOpts : {};
      state.active = true;
      state.mode = "boss-intro";
      state.t = 0;
      state.dur = typeof o.dur === "number" && o.dur > 0.4 ? o.dur : 1.65;
      state.targetX = typeof boss.x === "number" ? boss.x : 0;
      state.targetY = typeof boss.y === "number" ? boss.y : 0;
      state.camX = state.targetX;
      state.camY = state.targetY;
      state.punch = 0.08;
      state.titleCard = {
        title: String(o.title || boss.label || boss.name || "WARDEN").toUpperCase(),
        sub: String(o.sub || "BOSS ENCOUNTER").toUpperCase(),
        accent: o.accent || "#f97316",
        alpha: 0,
      };
      return true;
    }

    function triggerKillCam(x, y, killOpts) {
      if (!state.enabled) return false;
      if (state.mode === "boss-intro") return false;
      if (state.killCamCd > 0) return false;
      const o = killOpts && typeof killOpts === "object" ? killOpts : {};
      state.active = true;
      state.mode = "kill-cam";
      state.t = 0;
      state.dur = typeof o.dur === "number" && o.dur > 0.15 ? o.dur : 0.36;
      state.killCamCd = typeof o.cooldown === "number" ? o.cooldown : 3.2;
      state.targetX = typeof x === "number" ? x : 0;
      state.targetY = typeof y === "number" ? y : 0;
      state.camX = state.targetX;
      state.camY = state.targetY;
      state.punch = 0.11;
      state.titleCard = o.label ? {
        title: String(o.label).toUpperCase(),
        sub: "",
        accent: o.accent || "#fde047",
        alpha: 1,
      } : null;
      return true;
    }

    function skip() {
      if (!state.active) return false;
      if (state.mode === "boss-intro" && state.t < 0.42) return false;
      reset();
      return true;
    }

    function getSnapshot() {
      return {
        active: state.active,
        mode: state.mode,
        t: state.t,
        dur: state.dur,
        camX: state.camX,
        camY: state.camY,
        zoom: state.zoom,
        letterbox: state.letterbox,
        timeScale: state.timeScale,
        punch: state.punch,
        titleCard: state.titleCard ? {
          title: state.titleCard.title,
          sub: state.titleCard.sub,
          accent: state.titleCard.accent,
          alpha: state.titleCard.alpha,
        } : null,
      };
    }

    function step(dt, fallbackTarget) {
      const h = clamp(typeof dt === "number" ? dt : 0, 0, 0.1);
      if (state.killCamCd > 0) state.killCamCd = Math.max(0, state.killCamCd - h);
      state.punch = Math.max(0, state.punch - h * 0.45);

      const fx = fallbackTarget && typeof fallbackTarget.x === "number" ? fallbackTarget.x : state.camX;
      const fy = fallbackTarget && typeof fallbackTarget.y === "number" ? fallbackTarget.y : state.camY;

      if (!state.active) {
        state.camX = fx;
        state.camY = fy;
        state.zoom = lerp(state.zoom, 1, Math.min(1, h * 9));
        state.letterbox = lerp(state.letterbox, 0, Math.min(1, h * 9));
        state.timeScale = 1;
        state.titleCard = null;
        return getSnapshot();
      }

      state.t += h;
      const u = clamp(state.t / Math.max(0.01, state.dur), 0, 1);

      if (state.mode === "boss-intro") {
        const enter = easeOutCubic(clamp(u / 0.25, 0, 1));
        const exit = u > 0.72 ? easeInOutQuad(clamp((u - 0.72) / 0.28, 0, 1)) : 0;
        const holdAmt = enter * (1 - exit);
        state.camX = lerp(fx, state.targetX, holdAmt);
        state.camY = lerp(fy, state.targetY, holdAmt);
        state.zoom = 1 + 0.22 * holdAmt;
        state.letterbox = holdAmt;
        state.timeScale = lerp(1, 0.48, holdAmt);
        if (state.titleCard) {
          state.titleCard.alpha = clamp(holdAmt * 1.15, 0, 1);
        }
        if (u >= 1) reset();
      } else if (state.mode === "kill-cam") {
        const pulse = Math.sin(u * Math.PI);
        state.camX = lerp(fx, state.targetX, pulse * 0.35);
        state.camY = lerp(fy, state.targetY, pulse * 0.35);
        state.zoom = 1 + 0.12 * pulse + state.punch * 0.25;
        state.letterbox = pulse * 0.32;
        state.timeScale = lerp(1, 0.36, pulse);
        if (state.titleCard) state.titleCard.alpha = pulse;
        if (u >= 1) reset();
      }

      return getSnapshot();
    }

    function applyScriptedCues(cues, t) {
      const list = Array.isArray(cues) ? cues.slice().sort(function (a, b) { return (a.t || 0) - (b.t || 0); }) : [];
      if (!list.length) return getSnapshot();
      const time = typeof t === "number" ? t : 0;
      let prev = list[0];
      let next = list[list.length - 1];
      for (let i = 0; i < list.length; i += 1) {
        if ((list[i].t || 0) <= time) prev = list[i];
        if ((list[i].t || 0) >= time) { next = list[i]; break; }
      }
      const span = Math.max(0.0001, (next.t || 0) - (prev.t || 0));
      const u = prev === next ? 0 : easeInOutQuad(clamp((time - (prev.t || 0)) / span, 0, 1));
      state.active = true;
      state.mode = "scripted";
      state.t = time;
      state.camX = lerp(prev.camX || 0, next.camX || 0, u);
      state.camY = lerp(prev.camY || 0, next.camY || 0, u);
      state.zoom = lerp(prev.zoom != null ? prev.zoom : 1, next.zoom != null ? next.zoom : 1, u);
      state.letterbox = lerp(prev.letterbox || 0, next.letterbox || 0, u);
      state.timeScale = lerp(prev.timeScale != null ? prev.timeScale : 1, next.timeScale != null ? next.timeScale : 1, u);
      state.titleCard = prev.title ? {
        title: String(prev.title).toUpperCase(),
        sub: String(prev.sub || "").toUpperCase(),
        accent: prev.accent || "#38bdf8",
        alpha: prev.titleAlpha != null ? prev.titleAlpha : 1,
      } : null;
      return getSnapshot();
    }

    return {
      state: state,
      reset: reset,
      triggerBossIntro: triggerBossIntro,
      triggerKillCam: triggerKillCam,
      skip: skip,
      step: step,
      applyScriptedCues: applyScriptedCues,
      getSnapshot: getSnapshot,
    };
  }

  return {
    createPaperDirector: createPaperDirector,
  };
});
