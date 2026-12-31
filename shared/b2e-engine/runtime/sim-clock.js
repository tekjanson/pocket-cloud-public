(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.B2eSimClock = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // WebView 74 safe: ES5-compatible syntax only.
  // Deterministic fixed-timestep simulation clock, Mulberry32 PRNG,
  // 2.5D kinematic body stepper, and WebRTC snapshot interpolation buffer.

  var DEFAULT_FIXED_DT = 1 / 60;
  var DEFAULT_MAX_FRAME_DT = 0.05;
  var DEFAULT_MAX_SUB_STEPS = 4;
  var DEFAULT_SNAP_LOW = 1 / 64;
  var DEFAULT_SNAP_HIGH = 1 / 56;
  var DEFAULT_INTERP_DELAY_MS = 90;
  var DEFAULT_MAX_BUFFER_SIZE = 32;
  var DEFAULT_MAX_EXTRAPOLATE_MS = 120;
  var DEFAULT_SNAP_THRESHOLD = 220;
  var DEFAULT_NUMERIC_FIELDS = ["x", "y", "z", "vx", "vy", "hp"];

  function clamp(val, lo, hi) {
    if (val < lo) return lo;
    if (val > hi) return hi;
    return val;
  }

  function quantize(val, scale) {
    var s = typeof scale === "number" && scale > 0 && isFinite(scale) ? scale : 1000;
    var n = Number(val);
    if (!isFinite(n)) return 0;
    return Math.round(n * s) / s;
  }

  function createRng(seed) {
    var state = (Number(seed) >>> 0) || 123456789;
    function next() {
      state = (state + 0x6d2b79f5) >>> 0;
      var t = state ^ (state >>> 15);
      t = Math.imul ? Math.imul(t, 1 | state) : ((t * (1 | state)) | 0);
      var t2 = t ^ (t >>> 7);
      t2 = Math.imul ? Math.imul(t2, 61 | t) : ((t2 * (61 | t)) | 0);
      t = (t2 ^ t) >>> 0;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    function nextInt(max) {
      var m = Math.floor(Number(max) || 0);
      if (m <= 0) return 0;
      return Math.floor(next() * m);
    }
    function nextRange(min, max) {
      var lo = Number(min) || 0;
      var hi = Number(max) || 0;
      return lo + next() * (hi - lo);
    }
    function getState() {
      return state >>> 0;
    }
    function setState(nextState) {
      state = (Number(nextState) >>> 0) || 123456789;
    }
    return {
      next: next,
      nextInt: nextInt,
      nextRange: nextRange,
      getState: getState,
      setState: setState,
    };
  }

  function createFixedClock(opts) {
    var o = opts || {};
    var fixedDt = typeof o.fixedDt === "number" && o.fixedDt > 0 ? o.fixedDt : DEFAULT_FIXED_DT;
    var maxFrameDt = typeof o.maxFrameDt === "number" && o.maxFrameDt > 0 ? o.maxFrameDt : DEFAULT_MAX_FRAME_DT;
    var maxSubSteps = typeof o.maxSubSteps === "number" && o.maxSubSteps >= 1 ? Math.floor(o.maxSubSteps) : DEFAULT_MAX_SUB_STEPS;
    var snapLow = typeof o.snapLow === "number" && o.snapLow > 0 ? o.snapLow : DEFAULT_SNAP_LOW;
    var snapHigh = typeof o.snapHigh === "number" && o.snapHigh > snapLow ? o.snapHigh : DEFAULT_SNAP_HIGH;

    var tick = 0;
    var accumulator = 0;
    var droppedSteps = 0;
    var totalFrameCount = 0;

    function advance(rawDt, stepFn) {
      var dt = Number(rawDt);
      if (!isFinite(dt) || dt < 0) dt = 0;
      if (dt > maxFrameDt) dt = maxFrameDt;
      if (dt >= snapLow && dt <= snapHigh) dt = fixedDt;

      totalFrameCount += 1;
      accumulator += dt;
      var steps = 0;
      var dropped = 0;
      var eps = fixedDt * 1e-6;

      while (accumulator + eps >= fixedDt && steps < maxSubSteps) {
        accumulator -= fixedDt;
        if (accumulator < 0) accumulator = 0;
        tick += 1;
        steps += 1;
        if (typeof stepFn === "function") {
          stepFn(fixedDt, tick, tick * fixedDt);
        }
      }

      if (steps >= maxSubSteps && accumulator > fixedDt) {
        dropped = Math.floor(accumulator / fixedDt);
        droppedSteps += dropped;
        accumulator = accumulator % fixedDt;
      }

      return {
        steps: steps,
        tick: tick,
        simTime: tick * fixedDt,
        alpha: clamp(accumulator / fixedDt, 0, 1),
        accumulator: accumulator,
        dropped: dropped,
      };
    }

    function stepTicks(count, stepFn) {
      var n = Math.floor(Number(count) || 0);
      var i;
      for (i = 0; i < n; i += 1) {
        tick += 1;
        if (typeof stepFn === "function") {
          stepFn(fixedDt, tick, tick * fixedDt);
        }
      }
      return {
        steps: n > 0 ? n : 0,
        tick: tick,
        simTime: tick * fixedDt,
        alpha: clamp(accumulator / fixedDt, 0, 1),
        accumulator: accumulator,
        dropped: 0,
      };
    }

    function getSnapshot() {
      return {
        tick: tick,
        fixedDt: fixedDt,
        simTime: tick * fixedDt,
        accumulator: accumulator,
        droppedSteps: droppedSteps,
        totalFrameCount: totalFrameCount,
      };
    }

    function restoreSnapshot(snap) {
      var s = snap || {};
      tick = Math.max(0, Math.floor(Number(s.tick) || 0));
      accumulator = Math.max(0, Number(s.accumulator) || 0);
      droppedSteps = Math.max(0, Math.floor(Number(s.droppedSteps) || 0));
      totalFrameCount = Math.max(0, Math.floor(Number(s.totalFrameCount) || 0));
    }

    function reset() {
      tick = 0;
      accumulator = 0;
      droppedSteps = 0;
      totalFrameCount = 0;
    }

    return {
      fixedDt: fixedDt,
      advance: advance,
      stepTicks: stepTicks,
      getSnapshot: getSnapshot,
      restoreSnapshot: restoreSnapshot,
      reset: reset,
      getTick: function () { return tick; },
      getSimTime: function () { return tick * fixedDt; },
    };
  }

  function stepBody25d(body, input, dt, cfg) {
    var b = body || {};
    var inp = input || {};
    var c = cfg || {};
    var stepDt = typeof dt === "number" && dt > 0 && isFinite(dt) ? dt : DEFAULT_FIXED_DT;
    var accel = typeof c.accel === "number" ? c.accel : 1800;
    var maxSpeed = typeof c.maxSpeed === "number" ? c.maxSpeed : 340;
    var damping = typeof c.damping === "number" ? c.damping : 10;
    var gravity = typeof c.gravity === "number" ? c.gravity : 1450;
    var jumpVel = typeof c.jumpVel === "number" ? c.jumpVel : 520;
    var qScale = typeof c.quantizeScale === "number" ? c.quantizeScale : 1000;

    var x = Number(b.x) || 0;
    var y = Number(b.y) || 0;
    var z = Number(b.z) || 0;
    var vx = Number(b.vx) || 0;
    var vy = Number(b.vy) || 0;
    var vz = Number(b.vz) || 0;
    var grounded = b.grounded !== undefined ? Boolean(b.grounded) : z <= 0;

    var mx = Number(inp.moveX) || 0;
    var my = Number(inp.moveY) || 0;
    var mag = Math.sqrt(mx * mx + my * my);
    if (mag > 1) {
      mx /= mag;
      my /= mag;
    }

    if (mag > 0.001) {
      vx += mx * accel * stepDt;
      vy += my * accel * stepDt;
    } else {
      var decay = clamp(1 - damping * stepDt, 0, 1);
      vx *= decay;
      vy *= decay;
      if (Math.abs(vx) < 0.05) vx = 0;
      if (Math.abs(vy) < 0.05) vy = 0;
    }

    var spd = Math.sqrt(vx * vx + vy * vy);
    if (spd > maxSpeed && spd > 0) {
      var ratio = maxSpeed / spd;
      vx *= ratio;
      vy *= ratio;
    }

    if (inp.jump && grounded) {
      vz = jumpVel;
      grounded = false;
    }

    if (!grounded || vz > 0) {
      vz -= gravity * stepDt;
      z += vz * stepDt;
      if (z <= 0) {
        z = 0;
        vz = 0;
        grounded = true;
      }
    } else {
      z = 0;
      vz = 0;
    }

    x += vx * stepDt;
    y += vy * stepDt;

    var bounds = c.bounds;
    if (bounds) {
      if (typeof bounds.minX === "number" && x < bounds.minX) {
        x = bounds.minX;
        if (vx < 0) vx = 0;
      }
      if (typeof bounds.maxX === "number" && x > bounds.maxX) {
        x = bounds.maxX;
        if (vx > 0) vx = 0;
      }
      if (typeof bounds.minY === "number" && y < bounds.minY) {
        y = bounds.minY;
        if (vy < 0) vy = 0;
      }
      if (typeof bounds.maxY === "number" && y > bounds.maxY) {
        y = bounds.maxY;
        if (vy > 0) vy = 0;
      }
    }

    return {
      x: quantize(x, qScale),
      y: quantize(y, qScale),
      z: quantize(z, qScale),
      vx: quantize(vx, qScale),
      vy: quantize(vy, qScale),
      vz: quantize(vz, qScale),
      grounded: grounded,
    };
  }

  function cloneEntity(ent) {
    var out = {};
    var keys = Object.keys(ent || {});
    var i;
    for (i = 0; i < keys.length; i += 1) {
      out[keys[i]] = ent[keys[i]];
    }
    return out;
  }

  function cloneEntitiesMap(map) {
    var out = {};
    var keys = Object.keys(map || {});
    var i;
    for (i = 0; i < keys.length; i += 1) {
      if (map[keys[i]] && typeof map[keys[i]] === "object") {
        out[keys[i]] = cloneEntity(map[keys[i]]);
      }
    }
    return out;
  }

  function createSnapshotBuffer(opts) {
    var o = opts || {};
    var interpDelayMs = typeof o.interpDelayMs === "number" && o.interpDelayMs >= 0 ? o.interpDelayMs : DEFAULT_INTERP_DELAY_MS;
    var maxBufferSize = typeof o.maxBufferSize === "number" && o.maxBufferSize >= 2 ? Math.floor(o.maxBufferSize) : DEFAULT_MAX_BUFFER_SIZE;
    var maxExtrapolateMs = typeof o.maxExtrapolateMs === "number" && o.maxExtrapolateMs >= 0 ? o.maxExtrapolateMs : DEFAULT_MAX_EXTRAPOLATE_MS;
    var snapThreshold = typeof o.snapThreshold === "number" && o.snapThreshold > 0 ? o.snapThreshold : DEFAULT_SNAP_THRESHOLD;
    var numericFields = Array.isArray(o.numericFields) && o.numericFields.length ? o.numericFields.slice() : DEFAULT_NUMERIC_FIELDS.slice();

    var numSet = {};
    var ni;
    for (ni = 0; ni < numericFields.length; ni += 1) {
      numSet[numericFields[ni]] = true;
    }

    var buffer = [];
    var latestTick = -1;
    var latestServerTimeMs = -Infinity;
    var lastRecvDeltaMs = -1;
    var lastRecvTimeMs = -1;
    var jitterMs = 0;
    var outOfOrderCount = 0;
    var duplicateCount = 0;
    var snappedCount = 0;
    var extrapolatedCount = 0;
    var pushedCount = 0;

    function push(snapshot) {
      if (!snapshot || typeof snapshot !== "object") return false;
      var tick = typeof snapshot.tick === "number" && isFinite(snapshot.tick) ? Math.floor(snapshot.tick) : -1;
      var serverTimeMs = typeof snapshot.serverTimeMs === "number" && isFinite(snapshot.serverTimeMs)
        ? snapshot.serverTimeMs
        : (typeof snapshot.recvTimeMs === "number" ? snapshot.recvTimeMs : Date.now());
      var recvTimeMs = typeof snapshot.recvTimeMs === "number" && isFinite(snapshot.recvTimeMs)
        ? snapshot.recvTimeMs
        : serverTimeMs;

      var i;
      for (i = 0; i < buffer.length; i += 1) {
        if (tick >= 0 && buffer[i].tick === tick) {
          duplicateCount += 1;
          return false;
        }
        if (tick < 0 && buffer[i].serverTimeMs === serverTimeMs) {
          duplicateCount += 1;
          return false;
        }
      }

      if ((tick >= 0 && latestTick >= 0 && tick < latestTick) || serverTimeMs < latestServerTimeMs) {
        outOfOrderCount += 1;
        if (buffer.length && serverTimeMs < buffer[0].serverTimeMs) {
          return false;
        }
      }

      if (lastRecvTimeMs >= 0) {
        var recvDelta = Math.abs(recvTimeMs - lastRecvTimeMs);
        if (lastRecvDeltaMs >= 0) {
          var instJitter = Math.abs(recvDelta - lastRecvDeltaMs);
          jitterMs = jitterMs + (instJitter - jitterMs) * 0.25;
        }
        lastRecvDeltaMs = recvDelta;
      }
      lastRecvTimeMs = recvTimeMs;

      var entry = {
        tick: tick,
        serverTimeMs: serverTimeMs,
        recvTimeMs: recvTimeMs,
        entities: cloneEntitiesMap(snapshot.entities),
      };

      buffer.push(entry);
      buffer.sort(function (a, b) {
        if (a.serverTimeMs !== b.serverTimeMs) return a.serverTimeMs - b.serverTimeMs;
        return a.tick - b.tick;
      });

      if (buffer.length > maxBufferSize) {
        buffer.splice(0, buffer.length - maxBufferSize);
      }

      if (tick > latestTick) latestTick = tick;
      if (serverTimeMs > latestServerTimeMs) latestServerTimeMs = serverTimeMs;
      pushedCount += 1;
      return true;
    }

    function sample(renderTimeMs) {
      if (!buffer.length) return null;
      var now = typeof renderTimeMs === "number" && isFinite(renderTimeMs) ? renderTimeMs : Date.now();
      var targetTime = now - interpDelayMs;
      var first = buffer[0];
      var last = buffer[buffer.length - 1];

      if (buffer.length === 1 || targetTime <= first.serverTimeMs) {
        return {
          mode: "hold",
          tick: first.tick,
          serverTimeMs: first.serverTimeMs,
          targetTimeMs: targetTime,
          alpha: 0,
          entities: cloneEntitiesMap(first.entities),
        };
      }

      if (targetTime > last.serverTimeMs) {
        var overSec = Math.min(maxExtrapolateMs, targetTime - last.serverTimeMs) / 1000;
        var extEntities = {};
        var eKeys = Object.keys(last.entities);
        var ek;
        for (ek = 0; ek < eKeys.length; ek += 1) {
          var id = eKeys[ek];
          var src = last.entities[id];
          var ext = cloneEntity(src);
          if (typeof src.x === "number" && typeof src.vx === "number") {
            ext.x = src.x + src.vx * overSec;
          }
          if (typeof src.y === "number" && typeof src.vy === "number") {
            ext.y = src.y + src.vy * overSec;
          }
          extEntities[id] = ext;
        }
        extrapolatedCount += 1;
        return {
          mode: "extrapolate",
          tick: last.tick,
          serverTimeMs: last.serverTimeMs,
          targetTimeMs: targetTime,
          alpha: 1,
          extrapolateSec: overSec,
          entities: extEntities,
        };
      }

      var prev = first;
      var next = last;
      var i;
      for (i = 0; i < buffer.length - 1; i += 1) {
        if (targetTime >= buffer[i].serverTimeMs && targetTime <= buffer[i + 1].serverTimeMs) {
          prev = buffer[i];
          next = buffer[i + 1];
          break;
        }
      }

      var span = next.serverTimeMs - prev.serverTimeMs;
      var t = span > 0 ? clamp((targetTime - prev.serverTimeMs) / span, 0, 1) : 1;
      var out = {};
      var nextKeys = Object.keys(next.entities);
      var k;
      for (k = 0; k < nextKeys.length; k += 1) {
        var eid = nextKeys[k];
        var entB = next.entities[eid];
        var entA = prev.entities[eid];
        if (!entA) {
          out[eid] = cloneEntity(entB);
          continue;
        }
        var dx = (Number(entB.x) || 0) - (Number(entA.x) || 0);
        var dy = (Number(entB.y) || 0) - (Number(entA.y) || 0);
        var dist = Math.sqrt(dx * dx + dy * dy);
        if (dist > snapThreshold) {
          snappedCount += 1;
          out[eid] = cloneEntity(entB);
          continue;
        }
        var blended = {};
        var fKeys = Object.keys(entB);
        var fk;
        for (fk = 0; fk < fKeys.length; fk += 1) {
          var field = fKeys[fk];
          if (numSet[field] && typeof entA[field] === "number" && typeof entB[field] === "number") {
            blended[field] = entA[field] + (entB[field] - entA[field]) * t;
          } else {
            blended[field] = t < 0.5 && entA[field] !== undefined ? entA[field] : entB[field];
          }
        }
        out[eid] = blended;
      }

      return {
        mode: "interpolate",
        tick: prev.tick,
        nextTick: next.tick,
        serverTimeMs: targetTime,
        targetTimeMs: targetTime,
        alpha: t,
        entities: out,
      };
    }

    function clear() {
      buffer = [];
      latestTick = -1;
      latestServerTimeMs = -Infinity;
      lastRecvDeltaMs = -1;
      lastRecvTimeMs = -1;
      jitterMs = 0;
      outOfOrderCount = 0;
      duplicateCount = 0;
      snappedCount = 0;
      extrapolatedCount = 0;
      pushedCount = 0;
    }

    function getStats() {
      return {
        bufferedCount: buffer.length,
        pushedCount: pushedCount,
        latestTick: latestTick,
        jitterMs: Math.round(jitterMs * 100) / 100,
        outOfOrderCount: outOfOrderCount,
        duplicateCount: duplicateCount,
        snappedCount: snappedCount,
        extrapolatedCount: extrapolatedCount,
        interpDelayMs: interpDelayMs,
      };
    }

    return {
      push: push,
      sample: sample,
      clear: clear,
      getStats: getStats,
    };
  }

  return {
    DEFAULT_FIXED_DT: DEFAULT_FIXED_DT,
    DEFAULT_MAX_FRAME_DT: DEFAULT_MAX_FRAME_DT,
    DEFAULT_MAX_SUB_STEPS: DEFAULT_MAX_SUB_STEPS,
    DEFAULT_INTERP_DELAY_MS: DEFAULT_INTERP_DELAY_MS,
    DEFAULT_MAX_EXTRAPOLATE_MS: DEFAULT_MAX_EXTRAPOLATE_MS,
    DEFAULT_SNAP_THRESHOLD: DEFAULT_SNAP_THRESHOLD,
    quantize: quantize,
    createRng: createRng,
    createFixedClock: createFixedClock,
    stepBody25d: stepBody25d,
    createSnapshotBuffer: createSnapshotBuffer,
  };
});
