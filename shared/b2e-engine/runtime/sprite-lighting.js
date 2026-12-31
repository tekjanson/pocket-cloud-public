(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.BlinkSpriteLighting = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // WebView 74 safe: ES5-compatible syntax only.
  // Genuine 2.75D character & prop lighting:
  //   1) Single reusable WebGL2 256x256 normal-mapped sprite relighter (with synthetic
  //      cylindrical-dome + bevel normals when a sheet has no dedicated normal map).
  //   2) Alpha-edge Fresnel rim highlight facing dominant room light.
  //   3) Light-projected directional ground shadows + contact AO core.
  //   4) Subtle Y-depth perspective scale helper for 2.75D room presence.

  var S_VS =
    "#version 300 es\n" +
    "in vec2 aPos;\n" +
    "out vec2 vUv;\n" +
    "void main() {\n" +
    "  vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);\n" +
    "  gl_Position = vec4(aPos, 0.0, 1.0);\n" +
    "}\n";

  var S_FS =
    "#version 300 es\n" +
    "precision mediump float;\n" +
    "in vec2 vUv;\n" +
    "uniform sampler2D uAlbedo;\n" +
    "uniform sampler2D uNormal;\n" +
    "uniform vec4 uFrameUv;\n" +
    "uniform vec4 uNormUv;\n" +
    "uniform float uHasNormal;\n" +
    "uniform float uFlipX;\n" +
    "uniform vec3 uActorPos;\n" +
    "uniform vec3 uAmbient;\n" +
    "uniform int uLightCount;\n" +
    "uniform vec4 uLightPos[4];\n" +
    "uniform vec4 uLightCol[4];\n" +
    "uniform float uRimStrength;\n" +
    "out vec4 fragColor;\n" +
    "void main() {\n" +
    "  vec2 uv = mix(uFrameUv.xy, uFrameUv.zw, vUv);\n" +
    "  vec4 base = texture(uAlbedo, uv);\n" +
    "  if (base.a < 0.04) discard;\n" +
    "  vec3 n;\n" +
    "  if (uHasNormal > 0.5) {\n" +
    "    vec2 nuv = mix(uNormUv.xy, uNormUv.zw, vUv);\n" +
    "    n = texture(uNormal, nuv).xyz * 2.0 - 1.0;\n" +
    "    n.z = max(0.32, n.z);\n" +
    "  } else {\n" +
    "    // Synthetic 2.75D cylindrical-dome + subtle bevel normal so every cast member catches light\n" +
    "    vec2 centered = (vUv - vec2(0.5, 0.48)) * vec2(2.1, 1.9);\n" +
    "    float r2 = clamp(dot(centered, centered), 0.0, 0.92);\n" +
    "    n = vec3(centered.x * 0.72, -centered.y * 0.48, sqrt(max(0.12, 1.0 - r2)));\n" +
    "  }\n" +
    "  n.x *= uFlipX;\n" +
    "  n = normalize(n);\n" +
    "  vec3 accum = uAmbient * 0.72 + vec3(0.16, 0.19, 0.24) * max(0.0, -n.y * 0.5 + 0.5);\n" +
    "  vec3 rimAccum = vec3(0.0);\n" +
    "  vec3 specAccum = vec3(0.0);\n" +
    "  vec2 texStep = (uFrameUv.zw - uFrameUv.xy) * 0.016;\n" +
    "  float fresnel = pow(1.0 - clamp(n.z, 0.0, 1.0), 1.65);\n" +
    "  for (int i = 0; i < 4; i++) {\n" +
    "    if (i >= uLightCount) break;\n" +
    "    vec3 toL = uLightPos[i].xyz - uActorPos;\n" +
    "    float rad = max(80.0, uLightPos[i].w);\n" +
    "    float dist = length(toL);\n" +
    "    float att = clamp(1.0 - dist / rad, 0.0, 1.0);\n" +
    "    att = att * att;\n" +
    "    vec3 ld = toL / max(1.0, dist);\n" +
    "    float wrap = max(0.0, (dot(n, ld) + 0.32) / 1.32);\n" +
    "    vec3 lc = uLightCol[i].rgb * uLightCol[i].a;\n" +
    "    accum += lc * att * wrap * 1.18;\n" +
    "    // Specular sheen for leather, steel blades, and painted ceramic masks\n" +
    "    vec3 hv = normalize(ld + vec3(0.0, 0.0, 1.0));\n" +
    "    float sp = pow(max(0.0, dot(n, hv)), 18.0);\n" +
    "    specAccum += lc * att * sp * 0.28;\n" +
    "    // Alpha-edge 2.75D rim light toward light source\n" +
    "    vec2 off = vec2(ld.x * uFlipX, ld.y) * texStep;\n" +
    "    float aEdge = clamp(base.a - texture(uAlbedo, clamp(uv + off, uFrameUv.xy, uFrameUv.zw)).a, 0.0, 1.0);\n" +
    "    rimAccum += lc * att * (aEdge * 1.35 + fresnel * max(0.0, dot(n, ld)) * 0.55) * uRimStrength;\n" +
    "  }\n" +
    "  // Subtle vertical grounding AO near feet\n" +
    "  float footAo = mix(0.84, 1.0, smoothstep(1.0, 0.68, vUv.y));\n" +
    "  vec3 lit = base.rgb * clamp(accum, vec3(0.42), vec3(1.52)) * footAo + specAccum + rimAccum;\n" +
    "  fragColor = vec4(lit, base.a);\n" +
    "}\n";

  function hexToRgb01(hex) {
    var s = String(hex || "#f59e0b").replace("#", "");
    if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
    var n = parseInt(s, 16);
    if (isNaN(n)) return [0.96, 0.62, 0.04];
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function computeDepthScale(wy, roomMap) {
    if (!roomMap) return 1.0;
    var wb = roomMap.walkBounds || { minY: 112, maxY: 988 };
    var span = Math.max(200, (wb.maxY || 988) - (wb.minY || 112));
    var t = clamp(((Number(wy) || 540) - (wb.minY || 112)) / span, 0, 1);
    return 0.90 + 0.20 * t;
  }

  function drawProjectedShadow(ctx, x, y, radius, airH, sc, lightInfo) {
    if (!ctx) return;
    var h = Math.max(0, Number(airH) || 0);
    var s = Number(sc) || 1;
    var altScale = Math.max(0.42, 1 - h / 230);
    var r = Math.max(14, Number(radius) || 28) * s;
    var dx = lightInfo ? clamp(lightInfo.shadowDx || 0, -18, 18) : 3;
    var dy = lightInfo ? clamp(lightInfo.shadowDy || 2, -6, 10) : 2;
    var alpha = lightInfo ? clamp(lightInfo.shadowAlpha || 0.30, 0.16, 0.38) : 0.28;
    ctx.save();
    // 1. Perspective-flat elongated ground shadow shifted away from dominant light (no surfboard tilt!)
    var shW = r * (1.08 + Math.min(0.28, Math.abs(dx) * 0.015)) * altScale;
    var shH = r * 0.34 * altScale;
    ctx.fillStyle = "rgba(3, 6, 14, " + (alpha * altScale).toFixed(2) + ")";
    ctx.beginPath();
    ctx.ellipse(x + dx * s * (0.48 + h * 0.002), y + dy * s * 0.25, shW, shH, 0, 0, Math.PI * 2);
    ctx.fill();
    // 2. Tight contact-AO core directly beneath feet
    ctx.fillStyle = "rgba(2, 4, 10, " + (0.46 * altScale).toFixed(2) + ")";
    ctx.beginPath();
    ctx.ellipse(x, y, r * 0.68 * altScale, r * 0.21 * altScale, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function createSpriteRelighter() {
    var canvas = null;
    var gl = null;
    var prog = null;
    var vao = null;
    var u = {};
    var texCache = new Map();
    var failed = false;
    var isSoftGl = false;
    var OUT_SZ = 256;

    function compile(type, src) {
      var sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        gl.deleteShader(sh);
        return null;
      }
      return sh;
    }

    function ensureGl() {
      if (failed) return false;
      if (gl && prog) return true;
      if (typeof document === "undefined") { failed = true; return false; }
      try {
        canvas = document.createElement("canvas");
        canvas.width = OUT_SZ;
        canvas.height = OUT_SZ;
        gl = canvas.getContext("webgl2", { antialias: false, alpha: true, depth: false, premultipliedAlpha: false, preserveDrawingBuffer: true });
        if (!gl) { failed = true; return false; }
        var vs = compile(gl.VERTEX_SHADER, S_VS);
        var fs = compile(gl.FRAGMENT_SHADER, S_FS);
        if (!vs || !fs) { failed = true; return false; }
        prog = gl.createProgram();
        gl.attachShader(prog, vs);
        gl.attachShader(prog, fs);
        gl.linkProgram(prog);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { failed = true; return false; }
        vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        var buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
        var loc = gl.getAttribLocation(prog, "aPos");
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        gl.bindVertexArray(null);
        var names = ["uAlbedo", "uNormal", "uFrameUv", "uNormUv", "uHasNormal", "uFlipX", "uActorPos", "uAmbient", "uLightCount", "uLightPos", "uLightCol", "uRimStrength"];
        for (var i = 0; i < names.length; i += 1) u[names[i]] = gl.getUniformLocation(prog, names[i]);
        try {
          var dbg = gl.getExtension("WEBGL_debug_renderer_info");
          var rend = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || "") : String(gl.getParameter(gl.RENDERER) || "");
          isSoftGl = /swiftshader|llvmpipe|software|subzero/i.test(rend);
        } catch (e2) { isSoftGl = false; }
        return true;
      } catch (e) {
        failed = true;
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
        var flat = isNormal ? new Uint8Array([128, 128, 255, 255]) : new Uint8Array([0, 0, 0, 0]);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, flat);
      }
      texCache.set(key, tex);
      return tex;
    }

    function collectActorLights(roomMap, wx, wy, timeSec) {
      var list = [];
      var rLights = (roomMap && Array.isArray(roomMap.lights)) ? roomMap.lights : [];
      for (var i = 0; i < rLights.length; i += 1) {
        var l = rLights[i];
        var flk = l.flicker ? (0.86 + 0.14 * Math.sin((timeSec || 0) * 6.8 + i * 2.1)) : 1.0;
        list.push({
          x: l.x, y: l.y, z: l.z || 72,
          radius: (l.radius || 460) * 1.15,
          color: l.color || "#f59e0b",
          intensity: (l.intensity || 1.1) * flk,
          d2: (l.x - wx) * (l.x - wx) + (l.y - wy) * (l.y - wy),
        });
      }
      list.sort(function (a, b) { return a.d2 - b.d2; });
      return list.slice(0, 4);
    }

    function relightSpriteFrame(sheetId, sheetImg, normalImg, sx, sy, sw, sh, opts) {
      if (!sheetImg || !ensureGl() || isSoftGl) return null;
      var iw = sheetImg.naturalWidth || sheetImg.width || sw;
      var ih = sheetImg.naturalHeight || sheetImg.height || sh;
      if (iw < 1 || ih < 1 || sw < 1 || sh < 1) return null;
      var o = opts || {};
      var roomMap = o.roomMap || null;
      var wx = Number(o.wx) || 960;
      var wy = Number(o.wy) || 600;
      var wz = Number(o.wz) || 0;
      var flipX = (Number(o.facing) < 0) ? -1.0 : 1.0;
      var lights = collectActorLights(roomMap, wx, wy, o.timeSec || 0);
      var amb = hexToRgb01((roomMap && roomMap.ambient) || "#808c9e");

      var posArr = new Float32Array(16);
      var colArr = new Float32Array(16);
      for (var i = 0; i < lights.length; i += 1) {
        var l = lights[i];
        var rgb = hexToRgb01(l.color);
        posArr[i * 4] = l.x; posArr[i * 4 + 1] = l.y; posArr[i * 4 + 2] = l.z; posArr[i * 4 + 3] = l.radius;
        colArr[i * 4] = rgb[0]; colArr[i * 4 + 1] = rgb[1]; colArr[i * 4 + 2] = rgb[2]; colArr[i * 4 + 3] = l.intensity;
      }

      gl.viewport(0, 0, OUT_SZ, OUT_SZ);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(prog);
      gl.bindVertexArray(vao);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, getTex(String(sheetId) + "::albedo", sheetImg, false));
      gl.uniform1i(u.uAlbedo, 0);

      var hasN = Boolean(normalImg && (normalImg.naturalWidth || normalImg.width));
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, getTex(String(sheetId) + (hasN ? "::norm" : "::flat"), hasN ? normalImg : null, true));
      gl.uniform1i(u.uNormal, 1);

      var u0 = sx / iw, v0 = sy / ih, u1 = (sx + sw) / iw, v1 = (sy + sh) / ih;
      gl.uniform4f(u.uFrameUv, u0, v0, u1, v1);
      gl.uniform4f(u.uNormUv, u0, v0, u1, v1);
      gl.uniform1f(u.uHasNormal, hasN ? 1.0 : 0.0);
      gl.uniform1f(u.uFlipX, flipX);
      gl.uniform3f(u.uActorPos, wx, wy, wz + 36);
      gl.uniform3f(u.uAmbient, amb[0], amb[1], amb[2]);
      gl.uniform1i(u.uLightCount, lights.length);
      gl.uniform4fv(u.uLightPos, posArr);
      gl.uniform4fv(u.uLightCol, colArr);
      gl.uniform1f(u.uRimStrength, o.rimStrength !== undefined ? o.rimStrength : 0.92);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.bindVertexArray(null);
      return canvas;
    }

    return {
      relightSpriteFrame: relightSpriteFrame,
      isWebGl2: function () { return Boolean(!failed && ensureGl()); },
    };
  }

  function attachAbSpriteLighting(A) {
    var relighter = createSpriteRelighter();
    A.abSpriteLighting = {
      relightSpriteFrame: relighter.relightSpriteFrame,
      drawProjectedShadow: drawProjectedShadow,
      computeDepthScale: computeDepthScale,
      isWebGl2: relighter.isWebGl2,
    };
    return A.abSpriteLighting;
  }

  return {
    createSpriteRelighter: createSpriteRelighter,
    attachAbSpriteLighting: attachAbSpriteLighting,
    drawProjectedShadow: drawProjectedShadow,
    computeDepthScale: computeDepthScale,
  };
});
