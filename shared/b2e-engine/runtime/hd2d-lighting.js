(function (root) {
  "use strict";
  root.BlinkClient = root.BlinkClient || {};

  // WebView 74 safe: ES5-compatible syntax only.
  // Provides:
  //   1) Offscreen WebGL2 2.75D normal + depth parallax + contact AO + light-projected shadow
  //      shader for Vision Rooms (seamless Canvas 2D fallback when WebGL2 is unavailable).
  //   2) Dominant directional light vector math shared with sprite relighter & ground shadows.

  var VS_SRC =
    "#version 300 es\n" +
    "in vec2 aPos;\n" +
    "out vec2 vUv;\n" +
    "void main() {\n" +
    "  vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);\n" +
    "  gl_Position = vec4(aPos, 0.0, 1.0);\n" +
    "}\n";

  var FS_SRC =
    "#version 300 es\n" +
    "precision mediump float;\n" +
    "in vec2 vUv;\n" +
    "uniform sampler2D uAlbedo;\n" +
    "uniform sampler2D uNormal;\n" +
    "uniform sampler2D uDepth;\n" +
    "uniform vec2 uCamNorm;\n" +
    "uniform vec3 uAmbient;\n" +
    "uniform float uAmbientStr;\n" +
    "uniform vec2 uRoomSize;\n" +
    "uniform int uLightCount;\n" +
    "uniform vec4 uLightPos[8];\n" +
    "uniform vec4 uLightCol[8];\n" +
    "uniform int uCasterCount;\n" +
    "uniform vec4 uCasterPos[8];\n" +
    "uniform float uVignette;\n" +
    "out vec4 fragColor;\n" +
    "void main() {\n" +
    "  // Keep floor & pillar UVs pixel-locked to occluders.png & collision (zero seam)\n" +
    "  // while driving 3D height elevation, crevice AO, specular & depth haze from uDepth\n" +
    "  vec2 pUv = vUv;\n" +
    "  float d0 = texture(uDepth, pUv).r;\n" +
    "  vec4 base = texture(uAlbedo, pUv);\n" +
    "  vec3 n = texture(uNormal, pUv).xyz * 2.0 - 1.0;\n" +
    "  n.z = max(0.28, n.z);\n" +
    "  n = normalize(n);\n" +
    "  float dp = d0;\n" +
    "  // 4-tap depth crevice contact AO grounds walls, pillars & fire drums\n" +
    "  vec2 texel = vec2(2.5 / 480.0, 2.5 / 270.0);\n" +
    "  float dAvg = 0.25 * (texture(uDepth, pUv + vec2(texel.x, 0.0)).r + texture(uDepth, pUv - vec2(texel.x, 0.0)).r + texture(uDepth, pUv + vec2(0.0, texel.y)).r + texture(uDepth, pUv - vec2(0.0, texel.y)).r);\n" +
    "  float ao = clamp(1.0 - max(0.0, dAvg - dp) * 1.85, 0.54, 1.0);\n" +
    "  vec3 wp = vec3(pUv.x * uRoomSize.x, pUv.y * uRoomSize.y, dp * 155.0);\n" +
    "  // Warm/cool split hemisphere ambient for cinematic HD-2D separation\n" +
    "  vec3 skyFill = vec3(0.32, 0.40, 0.52) * max(0.0, -n.y * 0.5 + 0.5);\n" +
    "  vec3 bounceFill = vec3(0.28, 0.20, 0.14) * max(0.0, n.y * 0.5 + 0.5);\n" +
    "  vec3 accum = uAmbient * uAmbientStr + (skyFill + bounceFill) * 0.65;\n" +
    "  vec3 sunDir = normalize(vec3(-0.22, -0.55, 0.80));\n" +
    "  float sunNdl = max(0.0, dot(n, sunDir));\n" +
    "  accum += vec3(0.48, 0.50, 0.55) * (0.38 + 0.62 * sunNdl);\n" +
    "  vec3 specAccum = vec3(0.0);\n" +
    "  for (int i = 0; i < 8; i++) {\n" +
    "    if (i >= uLightCount) break;\n" +
    "    vec3 lp = uLightPos[i].xyz;\n" +
    "    float rad = max(40.0, uLightPos[i].w);\n" +
    "    vec3 toL = lp - wp;\n" +
    "    float dist = length(toL);\n" +
    "    float att = clamp(1.0 - dist / rad, 0.0, 1.0);\n" +
    "    att = att * att;\n" +
    "    vec3 ld = toL / max(1.0, dist);\n" +
    "    float ndl = max(0.14, dot(n, ld));\n" +
    "    vec3 lc = uLightCol[i].rgb * uLightCol[i].a;\n" +
    "    accum += lc * att * ndl * 1.28;\n" +
    "    vec3 hv = normalize(ld + vec3(0.0, 0.0, 1.0));\n" +
    "    float sp = pow(max(0.0, dot(n, hv)), 22.0);\n" +
    "    specAccum += lc * att * sp * 0.36;\n" +
    "  }\n" +
    "  // Subtle centered floor AO beneath actors (single clean directional shadow comes from drawProjectedShadow)\n" +
    "  float shMask = 1.0;\n" +
    "  for (int c = 0; c < 8; c++) {\n" +
    "    if (c >= uCasterCount) break;\n" +
    "    vec4 ca = uCasterPos[c];\n" +
    "    float alt = max(0.0, ca.w);\n" +
    "    float scA = clamp(1.0 - alt / 220.0, 0.35, 1.0);\n" +
    "    vec2 off = wp.xy - ca.xy;\n" +
    "    float ell = length(vec2(off.x / max(12.0, ca.z * 1.05 * scA), off.y / max(6.0, ca.z * 0.36 * scA)));\n" +
    "    shMask = min(shMask, mix(0.76, 1.0, smoothstep(0.35, 1.08, ell)));\n" +
    "  }\n" +
    "  vec3 lit = base.rgb * clamp(accum, vec3(0.26), vec3(1.58)) * ao * shMask + specAccum;\n" +
    "  // Subtle north-wall atmospheric depth haze (Octopath HD-2D feel)\n" +
    "  float haze = smoothstep(0.34, 0.0, pUv.y) * 0.16;\n" +
    "  lit = mix(lit, mix(uAmbient, vec3(0.62, 0.72, 0.85), 0.35), haze);\n" +
    "  vec2 dv = vUv - vec2(0.5, 0.52);\n" +
    "  float vig = 1.0 - smoothstep(0.38, 0.82, length(dv)) * uVignette;\n" +
    "  fragColor = vec4(lit * vig, 1.0);\n" +
    "}\n";

  function hexToRgb01(hex) {
    var s = String(hex || "#f59e0b").replace("#", "");
    if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
    var n = parseInt(s, 16);
    if (isNaN(n)) return [0.96, 0.62, 0.04];
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }

  root.BlinkClient.attachAbHd2dLighting = function attachAbHd2dLighting(A) {
    var glCanvas = null;
    var gl = null;
    var prog = null;
    var vao = null;
    var uniforms = {};
    var texCache = new Map();
    var glFailed = false;
    var enabled = true;
    var isSoftGl = false;
    var lastRoomRenderMs = 0;
    var lastRoomKey = "";
    var OUT_W = 1280;
    var OUT_H = 720;

    function compile(type, src) {
      var s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        gl.deleteShader(s);
        return null;
      }
      return s;
    }

    function ensureGl() {
      if (glFailed) return false;
      if (gl && prog) return true;
      if (typeof document === "undefined") { glFailed = true; return false; }
      try {
        glCanvas = document.createElement("canvas");
        glCanvas.width = OUT_W;
        glCanvas.height = OUT_H;
        gl = glCanvas.getContext("webgl2", { antialias: false, alpha: false, depth: false, preserveDrawingBuffer: true });
        if (!gl) { glFailed = true; return false; }
        var vs = compile(gl.VERTEX_SHADER, VS_SRC);
        var fs = compile(gl.FRAGMENT_SHADER, FS_SRC);
        if (!vs || !fs) { glFailed = true; return false; }
        prog = gl.createProgram();
        gl.attachShader(prog, vs);
        gl.attachShader(prog, fs);
        gl.linkProgram(prog);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { glFailed = true; return false; }
        vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        var buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
        var loc = gl.getAttribLocation(prog, "aPos");
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        gl.bindVertexArray(null);
        var names = ["uAlbedo", "uNormal", "uDepth", "uCamNorm", "uAmbient", "uAmbientStr", "uRoomSize", "uLightCount", "uLightPos", "uLightCol", "uCasterCount", "uCasterPos", "uVignette"];
        for (var i = 0; i < names.length; i += 1) {
          uniforms[names[i]] = gl.getUniformLocation(prog, names[i]);
        }
        try {
          var dbg = gl.getExtension("WEBGL_debug_renderer_info");
          var rend = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || "") : String(gl.getParameter(gl.RENDERER) || "");
          isSoftGl = /swiftshader|llvmpipe|software|subzero/i.test(rend);
        } catch (e2) { isSoftGl = false; }
        return true;
      } catch (e) {
        glFailed = true;
        return false;
      }
    }

    function getTex(key, img, isNormal) {
      if (texCache.has(key)) return texCache.get(key);
      var tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      if (img) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      } else {
        var flat = isNormal ? new Uint8Array([128, 128, 255, 255]) : new Uint8Array([32, 36, 46, 255]);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, flat);
      }
      texCache.set(key, tex);
      return tex;
    }

    function collectLights(roomMap, g, timeSec) {
      var list = [];
      var rLights = (roomMap && Array.isArray(roomMap.lights)) ? roomMap.lights : [];
      for (var i = 0; i < rLights.length && list.length < 6; i += 1) {
        var l = rLights[i];
        var flk = l.flicker ? (0.86 + 0.14 * Math.sin(timeSec * 6.8 + i * 2.1) + 0.06 * Math.sin(timeSec * 14.3 + i)) : 1.0;
        list.push({
          x: l.x, y: l.y, z: l.z || 72,
          radius: (l.radius || 440) * (l.flicker ? (0.94 + 0.06 * flk) : 1.0),
          color: l.color || "#f59e0b",
          intensity: (l.intensity || 1.1) * flk,
        });
      }
      // Hero dynamic light (warms up on slash, blazes cyan on Blink!)
      if (g) {
        var blinkHot = (g.blinkFlashT || 0) > 0 || Boolean(g.blinkAiming);
        list.push({
          x: g.px || 960,
          y: g.py || 620,
          z: (g.pz || 0) + 64,
          radius: blinkHot ? 520 : 340,
          color: blinkHot ? "#38bdf8" : "#fde68a",
          intensity: blinkHot ? 1.55 : 0.72,
        });
        // Add strongest active shockwave or projectile flash as 8th light
        if (list.length < 8 && g.shocks && g.shocks.length > 0) {
          var sw = g.shocks[g.shocks.length - 1];
          list.push({ x: sw.x, y: sw.y, z: 50, radius: 420, color: sw.color || "#67e8f9", intensity: 1.35 });
        } else if (list.length < 8 && A.abP2pCoop && A.abP2pCoop.getPrimaryRemoteLight) {
          var rl = A.abP2pCoop.getPrimaryRemoteLight();
          if (rl) list.push(rl);
        }
      }
      return list.slice(0, 8);
    }

    function renderLitRoomToCanvas(roomEntry, g, timeSec, camInfo) {
      var bgImg = roomEntry && roomEntry.bgImg;
      if (!bgImg) return null;
      if (!enabled || !ensureGl()) return bgImg;
      var nowMs = Date.now();
      var rk = String(roomEntry.id || "");
      // Avoid saturating main thread on software WebGL2 (SwiftShader/llvmpipe) while keeping hardware GPUs crisp
      if (lastRoomKey === rk && (nowMs - lastRoomRenderMs) < (isSoftGl ? 1000 : 16)) {
        return glCanvas;
      }
      lastRoomKey = rk;
      lastRoomRenderMs = nowMs;
      var rm = roomEntry.map || {};
      var rw = rm.roomW || 1920;
      var rh = rm.roomH || 1080;
      var lights = collectLights(rm, g, timeSec || 0);
      var posArr = new Float32Array(32);
      var colArr = new Float32Array(32);
      for (var i = 0; i < lights.length; i += 1) {
        var l = lights[i];
        var rgb = hexToRgb01(l.color);
        posArr[i * 4] = l.x; posArr[i * 4 + 1] = l.y; posArr[i * 4 + 2] = l.z; posArr[i * 4 + 3] = l.radius;
        colArr[i * 4] = rgb[0]; colArr[i * 4 + 1] = rgb[1]; colArr[i * 4 + 2] = rgb[2]; colArr[i * 4 + 3] = l.intensity;
      }
      var casterArr = new Float32Array(32);
      var cCount = 0;
      if (g) {
        casterArr[0] = g.px || 960; casterArr[1] = g.py || 620; casterArr[2] = 30; casterArr[3] = g.pz || 0;
        cCount = 1;
        var ens = Array.isArray(g.enemies) ? g.enemies : [];
        for (var ei = 0; ei < ens.length && cCount < 7; ei += 1) {
          var en = ens[ei];
          if (!en || en.hp <= 0) continue;
          casterArr[cCount * 4] = en.x; casterArr[cCount * 4 + 1] = en.y;
          casterArr[cCount * 4 + 2] = en.radius || 24; casterArr[cCount * 4 + 3] = en.z || 0;
          cCount += 1;
        }
        if (cCount < 8 && A.abP2pCoop && A.abP2pCoop.getPrimaryRemoteLight) {
          var rPeer = A.abP2pCoop.getPrimaryRemoteLight();
          if (rPeer) {
            casterArr[cCount * 4] = rPeer.x; casterArr[cCount * 4 + 1] = rPeer.y;
            casterArr[cCount * 4 + 2] = 28; casterArr[cCount * 4 + 3] = Math.max(0, (rPeer.z || 60) - 60);
            cCount += 1;
          }
        }
      }
      var cxN = camInfo ? ((camInfo.cx || rw * 0.5) / rw - 0.5) : 0;
      var cyN = camInfo ? ((camInfo.cy || rh * 0.5) / rh - 0.5) : 0;

      var amb = hexToRgb01(rm.ambient || "#6f7d94");
      gl.viewport(0, 0, OUT_W, OUT_H);
      gl.useProgram(prog);
      gl.bindVertexArray(vao);

      var tBg = getTex(roomEntry.id + "::bg", bgImg, false);
      var tNorm = getTex(roomEntry.id + "::norm", roomEntry.normalImg || null, true);
      var tDepth = getTex(roomEntry.id + "::depth", roomEntry.depthImg || null, false);

      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tBg); gl.uniform1i(uniforms.uAlbedo, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, tNorm); gl.uniform1i(uniforms.uNormal, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, tDepth); gl.uniform1i(uniforms.uDepth, 2);

      gl.uniform2f(uniforms.uCamNorm, cxN, cyN);
      gl.uniform3f(uniforms.uAmbient, amb[0], amb[1], amb[2]);
      gl.uniform1f(uniforms.uAmbientStr, typeof rm.ambientStrength === "number" ? rm.ambientStrength : 0.62);
      gl.uniform2f(uniforms.uRoomSize, rw, rh);
      gl.uniform1i(uniforms.uLightCount, lights.length);
      gl.uniform4fv(uniforms.uLightPos, posArr);
      gl.uniform4fv(uniforms.uLightCol, colArr);
      gl.uniform1i(uniforms.uCasterCount, cCount);
      gl.uniform4fv(uniforms.uCasterPos, casterArr);
      gl.uniform1f(uniforms.uVignette, 0.22);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.bindVertexArray(null);
      return glCanvas;
    }

    // Shared directional light + projected ground shadow vector for sprites & props
    function getDominantLightVec(roomMap, wx, wy, wz, timeSec) {
      var lights = collectLights(roomMap, null, timeSec || 0);
      var bestW = 0, bestRgb = [0.98, 0.85, 0.65], dx = -12, dy = -40, dz = 90;
      for (var i = 0; i < lights.length; i += 1) {
        var l = lights[i];
        var lx = l.x - wx, ly = l.y - wy, lz = (l.z || 72) - (wz || 0);
        var d = Math.hypot(lx, ly, lz);
        var rad = Math.max(120, l.radius || 460);
        var att = Math.max(0.08, 1 - d / rad);
        var w = att * att * (l.intensity || 1);
        if (w > bestW) {
          bestW = w; bestRgb = hexToRgb01(l.color); dx = lx; dy = ly; dz = lz;
        }
      }
      var len = Math.max(1, Math.hypot(dx, dy, dz));
      var ux = dx / len, uy = dy / len, uz = dz / len;
      return {
        color: "rgb(" + Math.round(bestRgb[0] * 255) + "," + Math.round(bestRgb[1] * 255) + "," + Math.round(bestRgb[2] * 255) + ")",
        rgb: bestRgb,
        strength: Math.min(0.85, bestW * 0.72),
        dirX: ux, dirY: uy, dirZ: uz,
        shadowDx: Math.max(-28, Math.min(28, -ux * 22)),
        shadowDy: Math.max(-10, Math.min(18, -uy * 14 + 4)),
        shadowAlpha: 0.24 + Math.min(0.18, bestW * 0.16),
      };
    }

    // Compute closest light contribution tint for a world-space actor (for dynamic 2.5D character rim/relief!)
    function sampleLightAt(roomMap, wx, wy, wz, timeSec) {
      var lights = collectLights(roomMap, null, timeSec || 0);
      var r = 0, g = 0, b = 0, totalW = 0, dirX = 0, dirY = -0.3;
      for (var i = 0; i < lights.length; i += 1) {
        var l = lights[i];
        var dx = l.x - wx, dy = l.y - wy, dz = (l.z || 60) - (wz || 0);
        var d = Math.hypot(dx, dy, dz);
        var rad = Math.max(80, l.radius || 420);
        if (d >= rad) continue;
        var att = 1 - d / rad;
        att = att * att * (l.intensity || 1);
        var rgb = hexToRgb01(l.color);
        r += rgb[0] * att; g += rgb[1] * att; b += rgb[2] * att;
        dirX += (dx / Math.max(1, d)) * att;
        dirY += (dy / Math.max(1, d)) * att;
        totalW += att;
      }
      if (totalW <= 0.02) return null;
      var inv = 1 / Math.max(0.01, totalW);
      return {
        color: "rgb(" + Math.round(Math.min(255, r * inv * 255)) + "," + Math.round(Math.min(255, g * inv * 255)) + "," + Math.round(Math.min(255, b * inv * 255)) + ")",
        strength: Math.min(0.45, totalW * 0.28),
        dirX: dirX * inv,
        dirY: dirY * inv,
      };
    }

    // Lightweight Canvas 2D fallback light glow halos (used if WebGL2 unavailable OR as additive atmospheric bloom)
    function drawAtmosphericLightBlooms(ctx, roomMap, WX, WY, sc, timeSec) {
      if (!enabled || !roomMap || !Array.isArray(roomMap.lights)) return;
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      for (var i = 0; i < roomMap.lights.length; i += 1) {
        var l = roomMap.lights[i];
        var flk = l.flicker ? (0.86 + 0.14 * Math.sin((timeSec || 0) * 7.2 + i * 2.3)) : 1.0;
        var rad = Math.max(60, (l.radius || 420) * 0.34) * sc * (0.95 + 0.05 * flk);
        var lx = WX(l.x), ly = WY(l.y);
        var stamp = A.sprites && A.sprites.getGlowStamp ? A.sprites.getGlowStamp(l.color || "#f59e0b") : null;
        if (stamp) {
          ctx.globalAlpha = Math.min(0.32, (l.intensity || 1) * 0.18 * flk);
          ctx.drawImage(stamp, lx - rad, ly - rad, rad * 2, rad * 2);
        }
      }
      ctx.restore();
    }

    // Draws a 2D sprite with tactile 3D relief thickness edge + dynamic light rim halo
    function drawReliefTint(ctx, dx, dy, dw, dh, wx, wy, wz, roomMap, timeSec) {
      if (!enabled || !roomMap) return;
      var s = sampleLightAt(roomMap, wx, wy, wz, timeSec);
      if (!s) return;
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = s.strength * 0.42;
      var gr = ctx.createRadialGradient(
        dx + dw * (0.5 + s.dirX * 0.32),
        dy + dh * (0.38 + s.dirY * 0.25),
        dw * 0.08,
        dx + dw * 0.5,
        dy + dh * 0.45,
        Math.max(dw, dh) * 0.62
      );
      gr.addColorStop(0, s.color);
      gr.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = gr;
      ctx.fillRect(dx - 8, dy - 8, dw + 16, dh + 16);
      ctx.restore();
    }

    function setEnabled(v) { enabled = Boolean(v); return enabled; }
    function isEnabled() { return enabled; }
    function isWebGl2() { return Boolean(!glFailed && ensureGl()); }

    A.abHd2dLighting = {
      renderLitRoomToCanvas: renderLitRoomToCanvas,
      drawAtmosphericLightBlooms: drawAtmosphericLightBlooms,
      drawReliefTint: drawReliefTint,
      sampleLightAt: sampleLightAt,
      getDominantLightVec: getDominantLightVec,
      setEnabled: setEnabled,
      isEnabled: isEnabled,
      isWebGl2: isWebGl2,
    };
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
