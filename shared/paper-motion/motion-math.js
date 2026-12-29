(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.PaperMotionMath = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function stepOvershootSpring(state, target, dt, stiffness, damping) {
    const s = state && typeof state === "object" ? state : { value: target, velocity: 0 };
    const k = typeof stiffness === "number" && stiffness > 0 ? stiffness : 260;
    const d = typeof damping === "number" && damping >= 0 ? damping : 16;
    const h = clamp(typeof dt === "number" ? dt : 0, 0, 0.05);
    const val = typeof s.value === "number" ? s.value : target;
    const vel = typeof s.velocity === "number" ? s.velocity : 0;
    if (h <= 0) return { value: val, velocity: vel };
    const accel = (target - val) * k - vel * d;
    const nextVel = vel + accel * h;
    const nextVal = val + nextVel * h;
    s.value = nextVal;
    s.velocity = nextVel;
    return s;
  }

  function computeLivingIdle(t, seed, opts) {
    const cfg = opts && typeof opts === "object" ? opts : {};
    const time = typeof t === "number" ? t : 0;
    const sd = typeof seed === "number" ? seed : 0;
    const rate = typeof cfg.rate === "number" ? cfg.rate : 2.35;
    const breatheAmp = typeof cfg.breatheAmp === "number" ? cfg.breatheAmp : 0.042;
    const bobAmp = typeof cfg.bobAmp === "number" ? cfg.bobAmp : 2.2;
    const tiltAmp = typeof cfg.tiltAmp === "number" ? cfg.tiltAmp : 0.032;
    const phaseA = time * rate + sd * 1.73;
    const phaseB = time * (rate * 0.618) + sd * 2.91;
    const wave = Math.sin(phaseA);
    const sway = Math.sin(phaseB);
    const scaleY = 1 + wave * breatheAmp;
    const scaleX = 1 - wave * (breatheAmp * 0.65);
    const bobY = -Math.abs(Math.sin(phaseA * 0.5)) * bobAmp;
    const tiltRad = sway * tiltAmp;
    return {
      scaleX: scaleX,
      scaleY: scaleY,
      bobY: bobY,
      tiltRad: tiltRad,
      phase: phaseA,
    };
  }

  function computeCardFlip(faceBlend) {
    const b = clamp(typeof faceBlend === "number" ? faceBlend : 1, -1, 1);
    const absB = Math.abs(b);
    const sign = b >= 0 ? 1 : -1;
    const minThickness = 0.14;
    const curved = Math.pow(absB, 0.86);
    const sx = sign * Math.max(minThickness, curved);
    const isEdgeOn = absB < 0.28;
    const edgeDarken = isEdgeOn ? (0.28 - absB) / 0.28 : 0;
    return {
      scaleX: sx,
      edgeDarken: clamp(edgeDarken, 0, 1),
      isEdgeOn: isEdgeOn,
    };
  }

  function stepPaperCadence(t, fps) {
    const time = typeof t === "number" ? t : 0;
    const rate = typeof fps === "number" && fps > 0 ? fps : 12;
    const frame = Math.floor(time * rate);
    const steppedT = frame / rate;
    const h1 = Math.sin(frame * 12.9898) * 43758.5453;
    const h2 = Math.sin(frame * 78.233) * 24634.6345;
    const jx = ((h1 - Math.floor(h1)) * 2 - 1) * 0.65;
    const jy = ((h2 - Math.floor(h2)) * 2 - 1) * 0.55;
    return {
      t: steppedT,
      boilFrame: frame,
      jitterX: jx,
      jitterY: jy,
    };
  }

  function stepHitStop(timer, dt) {
    const cur = typeof timer === "number" && timer > 0 ? timer : 0;
    const raw = typeof dt === "number" && dt > 0 ? dt : 0;
    if (cur <= 0) {
      return { active: false, remaining: 0, effectiveDt: raw };
    }
    const next = Math.max(0, cur - raw);
    const eff = cur >= raw ? 0 : raw - cur;
    return {
      active: next > 0,
      remaining: next,
      effectiveDt: eff,
    };
  }

  return {
    clamp: clamp,
    stepOvershootSpring: stepOvershootSpring,
    computeLivingIdle: computeLivingIdle,
    computeCardFlip: computeCardFlip,
    stepPaperCadence: stepPaperCadence,
    stepHitStop: stepHitStop,
  };
});
