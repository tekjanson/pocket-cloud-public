(function (root) {
  "use strict";
  root.BlinkClient = root.BlinkClient || {};
  root.BlinkClient.attachRig25d = function attachRig25d(A) {
    const M = root.BlinkClient.createRigMotionClips();
    const { clamp } = M;
    const rigCache = {};
    const AVAILABLE_RIGS = {
      "companion-moth": 1,
      "boss-steward": 1,
    };

    function requestRig(rigId) {
      if (!rigId || !AVAILABLE_RIGS[rigId]) return null;
      if (rigCache[rigId]) return rigCache[rigId];
      const entry = { id: rigId, meta: null, atlas: null, loading: true, failed: false };
      rigCache[rigId] = entry;
      if (typeof fetch !== "function" || typeof Image !== "function") {
        entry.failed = true;
        entry.loading = false;
        return entry;
      }
      fetch("./assets/rigs/" + rigId + "-rig.json")
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (meta) {
          if (!meta || !meta.atlas || !meta.parts) { entry.failed = true; entry.loading = false; return; }
          entry.meta = meta;
          const img = new Image();
          img.decoding = "async";
          img.onload = function () { entry.atlas = img; entry.loading = false; };
          img.onerror = function () { entry.failed = true; entry.loading = false; };
          img.src = "./assets/rigs/" + meta.atlas;
        })
        .catch(function () { entry.failed = true; entry.loading = false; });
      return entry;
    }

    function isRigReady(rigId) {
      const entry = requestRig(rigId);
      return Boolean(entry && entry.meta && entry.atlas);
    }

    function drawPart(ctx, atlas, pmeta, x, y, drawW, drawH, rotRad, depthTint) {
      if (!atlas || !pmeta || !pmeta.aw || !pmeta.ah) return;
      const pivX = (pmeta.pivotUv ? pmeta.pivotUv[0] : 0.5) * drawW;
      const pivY = (pmeta.pivotUv ? pmeta.pivotUv[1] : 0.5) * drawH;
      ctx.save();
      ctx.translate(x, y);
      if (rotRad) ctx.rotate(rotRad);
      if (typeof depthTint === "number" && depthTint < 0.99) {
        ctx.globalAlpha = ctx.globalAlpha * Math.max(0.55, depthTint);
      }
      ctx.drawImage(atlas, pmeta.ax, pmeta.ay, pmeta.aw, pmeta.ah, -pivX, -pivY, drawW, drawH);
      ctx.restore();
    }

    // Draws the Floor 10 Steward AI weathered brass/white gimbal monolith
    function drawStewardGimbal25d(ctx, rigId, opts) {
      const o = opts || {};
      const entry = requestRig(rigId || "boss-steward");
      const t = o.time || 0;
      const sz = o.size || 156;
      const overclock = (o.bossPhase || 1) === 3;
      const defeated = Boolean(o.defeated);
      const rate = overclock ? 2.4 : 1.05;
      const pulse = 0.72 + 0.28 * Math.sin(t * (overclock ? 5.8 : 2.1));
      const aimX = o.aimX || 0, aimY = o.aimY || 0;
      const aimMag = Math.max(1, Math.hypot(aimX, aimY));
      const lookX = (aimX / aimMag) * sz * 0.06;
      const lookY = (aimY / aimMag) * sz * 0.06;
      const outerScaleY = 0.78 + Math.sin(t * 2.2) * 0.08;
      const innerScaleX = 0.84 + Math.cos(t * 2.8) * 0.08;
      const hoverBob = Math.sin(t * 1.8) * (overclock ? 5.5 : 3.5);

      ctx.save();
      if (o.flash) ctx.filter = "brightness(2.2)";
      if (overclock && !defeated) {
        const ocGlow = ctx.createRadialGradient(0, hoverBob, sz * 0.14, 0, hoverBob, sz * 0.68);
        ocGlow.addColorStop(0, "rgba(245,158,11," + (0.28 + 0.14 * Math.sin(t * 6.4)).toFixed(2) + ")");
        ocGlow.addColorStop(1, "rgba(245,158,11,0)");
        ctx.fillStyle = ocGlow;
        ctx.beginPath(); ctx.arc(0, hoverBob, sz * 0.68, 0, Math.PI * 2); ctx.fill();
      }
      if (entry && entry.meta && entry.atlas && entry.meta.parts && entry.meta.parts.torso) {
        const p = entry.meta.parts;
        const a = entry.atlas;
        if (p["outer-ring"]) {
          ctx.save(); ctx.rotate(t * 0.55 * rate); ctx.scale(1, outerScaleY);
          drawPart(ctx, a, p["outer-ring"], 0, 0, sz * 1.18, sz * 1.18, 0, 0.86);
          ctx.restore();
        }
        if (p["inner-ring"]) {
          ctx.save(); ctx.rotate(-t * 0.82 * rate); ctx.scale(innerScaleX, 1);
          drawPart(ctx, a, p["inner-ring"], 0, 0, sz * 0.96, sz * 0.96, 0, 0.94);
          ctx.restore();
        }
        drawPart(ctx, a, p.torso, 0, hoverBob, sz * 0.72, sz * 0.72, Math.sin(t * 1.6) * 0.04, 1.0);
        if (p.iris) {
          ctx.globalAlpha = defeated ? 0.45 : pulse;
          drawPart(ctx, a, p.iris, lookX, lookY + hoverBob, sz * 0.28, sz * 0.28, 0, 1.0);
        }
      } else {
        ctx.strokeStyle = overclock ? "#f59e0b" : "#b89b6a";
        ctx.lineWidth = Math.max(3, sz * 0.05);
        ctx.save(); ctx.rotate(t * 0.48 * rate); ctx.scale(1, outerScaleY);
        ctx.beginPath(); ctx.ellipse(0, 0, sz * 0.54, sz * 0.46, 0, 0, Math.PI * 2); ctx.stroke();
        ctx.restore();
        ctx.save(); ctx.rotate(-t * 0.72 * rate); ctx.scale(innerScaleX, 1);
        ctx.strokeStyle = "#d9b372";
        ctx.beginPath(); ctx.ellipse(0, 0, sz * 0.40, sz * 0.46, 0, 0, Math.PI * 2); ctx.stroke();
        ctx.restore();
        ctx.fillStyle = "#e2ded5"; ctx.strokeStyle = "#2b2623"; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.arc(0, hoverBob, sz * 0.28, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.fillStyle = defeated ? "#8c6936" : "#f5b841";
        ctx.globalAlpha = defeated ? 0.6 : pulse;
        ctx.beginPath(); ctx.arc(lookX, lookY + hoverBob, sz * 0.11, 0, Math.PI * 2); ctx.fill();
      }
      ctx.restore();
      return true;
    }

    // Draws M-09 "Moth" (crooked left rotor + velocity dart tilt + sweeping amber headlamp)
    function drawMothCompanion(ctx, x, y, sc, t, hurtPulse, extraOpts) {
      const eo = extraOpts || {};
      const entry = requestRig("companion-moth");
      const bob = Math.sin(t * 3.1) * 4.5 * sc;
      const tilt = 0.08 + clamp((Number(eo.vx) || 0) / 1400, -0.22, 0.22) + Math.sin(t * 5.8) * 0.055;
      const sweepX = (8 + Math.sin(t * 2.1) * 5) * sc;
      const sweepY = (6 + Math.cos(t * 1.7) * 3) * sc;
      ctx.save();
      ctx.translate(x, y + bob);
      const lamp = ctx.createRadialGradient(sweepX, sweepY, 2 * sc, sweepX, sweepY, 50 * sc);
      lamp.addColorStop(0, hurtPulse ? "rgba(251,146,60,0.44)" : "rgba(245,190,92,0.36)");
      lamp.addColorStop(1, "rgba(245,190,92,0)");
      ctx.fillStyle = lamp;
      ctx.beginPath(); ctx.arc(sweepX, sweepY, 50 * sc, 0, Math.PI * 2); ctx.fill();
      ctx.rotate(tilt);
      if (entry && entry.meta && entry.atlas && entry.meta.parts && entry.meta.parts.torso) {
        const p = entry.meta.parts;
        drawPart(ctx, entry.atlas, p.torso, 0, 0, 44 * sc, 44 * sc, 0, 1.0);
        if (p.iris) drawPart(ctx, entry.atlas, p.iris, 5 * sc + Math.sin(t * 2.5) * 1.4 * sc, 2 * sc, 16 * sc, 16 * sc, 0, 1.0);
      } else {
        ctx.fillStyle = "#9aa0a6"; ctx.strokeStyle = "#1c1e24"; ctx.lineWidth = Math.max(1.5, 2 * sc);
        ctx.beginPath(); ctx.arc(0, 0, 13 * sc, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.strokeStyle = "#5f9ea0"; ctx.lineWidth = 3 * sc;
        ctx.beginPath(); ctx.arc(0, 0, 10 * sc, -0.7, 0.7); ctx.stroke();
        ctx.strokeStyle = "#2b2f38"; ctx.lineWidth = 2.2 * sc;
        ctx.beginPath(); ctx.moveTo(-14 * sc, -10 * sc); ctx.lineTo(-2 * sc, -13 * sc); ctx.stroke();
        ctx.fillStyle = "#f5b841";
        ctx.beginPath(); ctx.arc(5 * sc, 1 * sc, 4.5 * sc, 0, Math.PI * 2); ctx.fill();
      }
      ctx.restore();
    }

    A.rig25d = {
      ALL_CLIP_IDS: M.ALL_CLIP_IDS,
      preloadMotionClips: M.preloadMotionClips,
      isRigReady: isRigReady,
      requestRig: requestRig,
      requestMotionClip: M.requestMotionClip,
      sampleClipPose: M.sampleClipPose,
      selectEnemyClipId: M.selectEnemyClipId,
      sampleEnemyMotionPose: M.sampleEnemyMotionPose,
      drawStewardGimbal25d: drawStewardGimbal25d,
      drawMothCompanion: drawMothCompanion,
    };
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
