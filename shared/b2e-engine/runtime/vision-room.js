(function (root) {
  "use strict";
  root.BlinkClient = root.BlinkClient || {};

  var BASE_URL = "./assets/vision-rooms";
  var DEFAULT_ROOM_ORDER = ["vision-bay3-foundry", "vision-mbta-courtyard", "vision-glass-conservatory"];
  function cloneJson(obj) { return obj ? JSON.parse(JSON.stringify(obj)) : obj; }
  function loadImg(url) {
    return new Promise(function (resolve) {
      if (typeof Image !== "function") { resolve(null); return; }
      var img = new Image(); img.decoding = "async";
      img.onload = function () { resolve(img); };
      img.onerror = function () { resolve(null); };
      img.src = url;
    });
  }
  function findNavPath(navGrid, startX, startY, goalX, goalY) {
    if (!navGrid || !Array.isArray(navGrid.walkable) || !navGrid.cellSize) return [];
    var cs = navGrid.cellSize, gw = navGrid.width || navGrid.walkable[0].length, gh = navGrid.height || navGrid.walkable.length;
    var clampI = function (v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); };
    var sx = clampI(Math.floor(startX / cs), 0, gw - 1), sy = clampI(Math.floor(startY / cs), 0, gh - 1);
    var gx = clampI(Math.floor(goalX / cs), 0, gw - 1), gy = clampI(Math.floor(goalY / cs), 0, gh - 1);
    var isWalk = function (x, y) { return x >= 0 && y >= 0 && x < gw && y < gh && navGrid.walkable[y] && navGrid.walkable[y][x] === 1; };
    var nearestWalk = function (ox, oy) {
      if (isWalk(ox, oy)) return [ox, oy];
      for (var rad = 1; rad <= 4; rad += 1) {
        for (var dy = -rad; dy <= rad; dy += 1) {
          for (var dx = -rad; dx <= rad; dx += 1) { if (isWalk(ox + dx, oy + dy)) return [ox + dx, oy + dy]; }
        }
      }
      return [ox, oy];
    };
    var sn = nearestWalk(sx, sy); sx = sn[0]; sy = sn[1];
    var gn = nearestWalk(gx, gy); gx = gn[0]; gy = gn[1];
    if (sx === gx && sy === gy) return [{ x: goalX, y: goalY }];
    var jumpMap = {}, links = Array.isArray(navGrid.jumpLinks) ? navGrid.jumpLinks : [];
    for (var li = 0; li < links.length; li += 1) {
      var lk = links[li], fKey = lk.fromGx + "," + lk.fromGy;
      if (!jumpMap[fKey]) jumpMap[fKey] = [];
      jumpMap[fKey].push({ x: lk.toGx, y: lk.toGy });
    }
    var key = function (x, y) { return y * gw + x; };
    var startK = key(sx, sy), goalK = key(gx, gy);
    var open = [startK], inOpen = {}; inOpen[startK] = 1;
    var closed = {}, came = {}, gScore = {}; gScore[startK] = 0;
    var fScore = {}; fScore[startK] = Math.hypot(gx - sx, gy - sy);
    var dirs = [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [1, 1, 1.41], [-1, 1, 1.41], [1, -1, 1.41], [-1, -1, 1.41]];
    var iters = 0, bestK = startK, bestH = Math.hypot(gx - sx, gy - sy);
    while (open.length > 0 && iters < 600) {
      iters += 1;
      var bestIdx = 0, curK = open[0], curF = fScore[curK] != null ? fScore[curK] : 1e9;
      for (var oi = 1; oi < open.length; oi += 1) {
        var tk = open[oi], tf = fScore[tk] != null ? fScore[tk] : 1e9;
        if (tf < curF) { curF = tf; curK = tk; bestIdx = oi; }
      }
      if (curK === goalK) { bestK = curK; break; }
      open.splice(bestIdx, 1); delete inOpen[curK]; closed[curK] = 1;
      var cx = curK % gw, cy = Math.floor(curK / gw), ch = Math.hypot(gx - cx, gy - cy);
      if (ch < bestH) { bestH = ch; bestK = curK; }
      var nbrs = [];
      for (var di = 0; di < dirs.length; di += 1) {
        var nx = cx + dirs[di][0], ny = cy + dirs[di][1];
        if (!isWalk(nx, ny)) continue;
        if (dirs[di][0] !== 0 && dirs[di][1] !== 0 && (!isWalk(cx + dirs[di][0], cy) || !isWalk(cx, cy + dirs[di][1]))) continue;
        nbrs.push({ x: nx, y: ny, cost: dirs[di][2] });
      }
      var jList = jumpMap[cx + "," + cy];
      if (jList) { for (var ji = 0; ji < jList.length; ji += 1) nbrs.push({ x: jList[ji].x, y: jList[ji].y, cost: 1.5 }); }
      for (var ni = 0; ni < nbrs.length; ni += 1) {
        var nb = nbrs[ni], nk = key(nb.x, nb.y);
        if (closed[nk]) continue;
        var tg = (gScore[curK] || 0) + nb.cost;
        if (gScore[nk] == null || tg < gScore[nk]) {
          came[nk] = curK; gScore[nk] = tg; fScore[nk] = tg + Math.hypot(gx - nb.x, gy - nb.y);
          if (!inOpen[nk]) { open.push(nk); inOpen[nk] = 1; }
        }
      }
    }
    var pts = [], trace = bestK, guard = 0;
    while (trace !== startK && came[trace] != null && guard < 120) {
      guard += 1;
      pts.unshift({ x: (trace % gw) * cs + cs * 0.5, y: Math.floor(trace / gw) * cs + cs * 0.5 });
      trace = came[trace];
    }
    return pts;
  }

  root.BlinkClient.attachAbVisionRoom = function attachAbVisionRoom(A) {
    var registry = null;
    var roomOrder = DEFAULT_ROOM_ORDER.slice();
    var rooms = {}; // id -> { id, label, map, bgImg, normalImg, elevImg, occImg, ready, loading }
    var props = {}; // propId -> { id, label, img, normalImg, ready }
    var spriteNormals = {}; // celId -> Image
    var activeRoomId = DEFAULT_ROOM_ORDER[0], qaOverlay = false, roomFadeT = 0, lastFadeMs = 0;
    var navPaths = new Map(), regPromise = null;

    function loadRegistry() {
      if (regPromise) return regPromise;
      if (typeof fetch !== "function") return Promise.resolve(null);
      regPromise = fetch(BASE_URL + "/registry.json", { cache: "no-cache" })
        .then(function (r) { return r && r.ok ? r.json() : null; })
        .then(function (reg) {
          if (!reg) return null;
          registry = reg;
          if (reg.rooms && typeof reg.rooms === "object") {
            var ids = Object.keys(reg.rooms);
            if (ids.length) {
              // Keep canonical foundry first for instant wow-factor
              ids.sort(function (a, b) {
                var ia = DEFAULT_ROOM_ORDER.indexOf(a);
                var ib = DEFAULT_ROOM_ORDER.indexOf(b);
                if (ia < 0) ia = 99;
                if (ib < 0) ib = 99;
                return ia - ib || a.localeCompare(b);
              });
              roomOrder = ids;
              if (!reg.rooms[activeRoomId]) activeRoomId = ids[0];
            }
          }
          // Preload sprite normal maps
          if (reg.normals && typeof reg.normals === "object") {
            var nKeys = Object.keys(reg.normals);
            for (var i = 0; i < nKeys.length; i += 1) {
              (function (cid, rel) {
                loadImg(BASE_URL + "/" + rel).then(function (im) {
                  if (im) spriteNormals[cid] = im;
                });
              })(nKeys[i], reg.normals[nKeys[i]]);
            }
          }
          // Preload CAD-baked oblique props
          if (reg.props && typeof reg.props === "object") {
            var pKeys = Object.keys(reg.props);
            for (var j = 0; j < pKeys.length; j += 1) {
              (function (pid, meta) {
                var rec = { id: pid, label: meta.label || pid, cadProjectId: meta.cadProjectId || "", printCheck: meta.printCheck || "", img: null, normalImg: null, ready: false };
                props[pid] = rec;
                Promise.all([
                  meta.file ? loadImg(BASE_URL + "/" + meta.file) : Promise.resolve(null),
                  meta.normalFile ? loadImg(BASE_URL + "/" + meta.normalFile) : Promise.resolve(null),
                ]).then(function (arr) {
                  rec.img = arr[0];
                  rec.normalImg = arr[1];
                  rec.ready = Boolean(arr[0]);
                });
              })(pKeys[j], reg.props[pKeys[j]]);
            }
          }
          return reg;
        })
        .catch(function () { return null; });
      return regPromise;
    }

    function ensureRoomLoaded(roomId) {
      var id = roomId || activeRoomId;
      if (rooms[id] && (rooms[id].ready || rooms[id].loading)) return Promise.resolve(rooms[id]);
      var rec = { id: id, label: id, map: null, bgImg: null, normalImg: null, depthImg: null, elevImg: null, occImg: null, ready: false, loading: true };
      rooms[id] = rec;
      return loadRegistry().then(function (reg) {
        var meta = (reg && reg.rooms && reg.rooms[id]) || {
          mapFile: id + "/room-map.json",
          bgFile: id + "/bg.webp",
          normalFile: id + "/normal.webp",
          depthFile: id + "/depth.webp",
          elevatedFile: id + "/elevated.png",
          occludersFile: id + "/occluders.png",
        };
        return fetch(BASE_URL + "/" + meta.mapFile, { cache: "no-cache" })
          .then(function (r) { return r && r.ok ? r.json() : null; })
          .then(function (mapData) {
            if (!mapData) { rec.loading = false; return rec; }
            rec.map = mapData;
            rec.label = mapData.label || id;
            return Promise.all([
              loadImg(BASE_URL + "/" + meta.bgFile),
              loadImg(BASE_URL + "/" + meta.normalFile),
              meta.depthFile ? loadImg(BASE_URL + "/" + meta.depthFile) : Promise.resolve(null),
              loadImg(BASE_URL + "/" + meta.elevatedFile),
              loadImg(BASE_URL + "/" + meta.occludersFile),
            ]).then(function (imgs) {
              rec.bgImg = imgs[0];
              rec.normalImg = imgs[1];
              rec.depthImg = imgs[2];
              rec.elevImg = imgs[3];
              rec.occImg = imgs[4];
              rec.ready = Boolean(rec.map && rec.bgImg);
              rec.loading = false;
              // Re-apply physics immediately when active room finishes loading
              if (rec.ready && id === activeRoomId && A.abTestCell && A.abTestCell.active) {
                var st = A.abTestCell.getState ? A.abTestCell.getState() : null;
                if (st && (st.expId === "vision-hd2d" || st.variantA === "vision-hd2d" || st.variantB === "vision-hd2d")) {
                  applyActiveRoomToEngine();
                }
              }
              return rec;
            });
          });
      }).catch(function () {
        rec.loading = false;
        return rec;
      });
    }

    function getActiveRoom() {
      var rec = rooms[activeRoomId];
      if (!rec) { ensureRoomLoaded(activeRoomId); return null; }
      return rec;
    }

    function decodeLocalGrid(map) {
      if (!map || !map.collisionGrid || !map.collisionGrid.dataB64 || typeof atob !== "function") return null;
      if (map._decodedGrid) return map._decodedGrid;
      var cg = map.collisionGrid, bin = atob(cg.dataB64), bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i) & 255;
      var dg = { width: cg.width || 160, height: cg.height || 90, cellSize: cg.cellSize || 12, data: bytes, walkBounds: map.walkBounds || null };
      map._decodedGrid = dg;
      return dg;
    }

    function applyActiveRoomToEngine(opts) {
      if (!A.engine || !A.engine.curRoom) return false;
      var rm = A.engine.curRoom();
      var rec = rooms[activeRoomId];
      if (!rm || !rec || !rec.map) return false;
      var o = opts || {};
      var m = rec.map;
      rm.plats = cloneJson(m.plats || []);
      rm.ramps = cloneJson(m.ramps || []);
      rm.pillars = cloneJson(m.pillars || []);
      rm.gaps = cloneJson(m.gaps || []);
      rm.pads = cloneJson(m.pads || []);
      rm.skyAnchors = cloneJson(m.skyAnchors || []);
      rm.visionMap = m;
      rm.visionGrid = (A.engine.decodeVisionGrid ? A.engine.decodeVisionGrid(m) : decodeLocalGrid(m));
      rm.visionDoorBounds = true;
      if (o.keepCleared !== false) rm.cleared = true;
      var g = A.engine.state;
      if (g) {
        if (typeof m.floorNum === "number" && !o.preserveFloor) g.floorNum = m.floorNum;
        var wb = m.walkBounds || { minX: 92, maxX: 1828, minY: 112, maxY: 988 };
        var vCx = (m.roomW || 1920) * 0.5, vCy = (m.roomH || 1080) * 0.5;
        if (typeof o.fromDir === "number" && o.fromDir >= 0 && o.fromDir <= 3) {
          if (o.fromDir === 0) { g.px = vCx; g.py = wb.maxY - 62; }
          else if (o.fromDir === 2) { g.px = vCx; g.py = wb.minY + 62; }
          else if (o.fromDir === 1) { g.px = wb.minX + 62; g.py = vCy; }
          else if (o.fromDir === 3) { g.px = wb.maxX - 62; g.py = vCy; }
          g.pz = 0; g.pvz = 0; g.pvx = 0; g.pvy = 0; g.groundZ = 0; g.airHeight = 0; g.onGround = true;
        }
        var sp = m.spawnPoint || m.spawn || { x: 960, y: 630 };
        var pCell = (rm.visionGrid && rm.visionGrid.data)
          ? rm.visionGrid.data[Math.max(0, Math.min(rm.visionGrid.height - 1, Math.floor(g.py / rm.visionGrid.cellSize))) * rm.visionGrid.width + Math.max(0, Math.min(rm.visionGrid.width - 1, Math.floor(g.px / rm.visionGrid.cellSize)))]
          : 1;
        if (pCell === 0 || !Number.isFinite(g.px) || !Number.isFinite(g.py)) {
          g.px = sp.x; g.py = sp.y; g.pvx = 0; g.pvy = 0; g.pz = 0; g.pvz = 0; g.groundZ = 0; g.airHeight = 0; g.onGround = true;
        } else if (A.engine.resolveVisionGridPush) {
          var hRef = { x: g.px, y: g.py };
          A.engine.resolveVisionGridPush(rm, hRef, g.pz || 0, 22);
          g.px = hRef.x; g.py = hRef.y;
          g.groundZ = A.engine.groundZAt ? A.engine.groundZAt(rm, g.px, g.py, g.pz || 0) : 0;
        }
        g.lastSafeX = g.px; g.lastSafeY = g.py;
        if (Array.isArray(g.enemies) && A.engine.resolveVisionGridPush) {
          for (var ei = 0; ei < g.enemies.length; ei += 1) {
            var en = g.enemies[ei];
            if (!en || en.isFlying) continue;
            A.engine.resolveVisionGridPush(rm, en, en.z || 0, en.radius || 22);
          }
        }
      }
      navPaths.clear();
      syncVisionHud();
      return true;
    }

    function pickVisionRoomForCoords(rx, ry, rz, curId) {
      if (!roomOrder.length) return curId;
      if (roomOrder.length === 1) return roomOrder[0];
      var h = Math.abs(((rx || 0) * 7 + (ry || 0) * 13 + (rz || 0) * 31) % roomOrder.length);
      var next = roomOrder[h];
      if (next === curId) next = roomOrder[(h + 1) % roomOrder.length];
      return next;
    }

    function onEngineRoomEnter(rm, fromDir, prevRm) {
      var st = A.abTestCell && A.abTestCell.getState ? A.abTestCell.getState() : null;
      var inVision = A._abVisionRoomMode === "vision-hd2d" || Boolean(st && A.abTestCell.active && (st.expId === "vision-hd2d" || st.variantB === "vision-hd2d")) || Boolean(prevRm && prevRm.visionMap);
      if (!inVision || !rm) return;
      var g = A.engine && A.engine.state;
      var nextId = pickVisionRoomForCoords(g ? g.roomX : 0, g ? g.roomY : 0, g ? g.roomZ : 0, activeRoomId);
      activeRoomId = nextId;
      roomFadeT = 0.28;
      lastFadeMs = Date.now();
      var rec = rooms[nextId];
      if (rec && rec.ready) {
        applyActiveRoomToEngine({ fromDir: fromDir, preserveFloor: true, keepCleared: false });
      } else {
        ensureRoomLoaded(nextId).then(function () {
          if (activeRoomId === nextId) applyActiveRoomToEngine({ fromDir: fromDir, preserveFloor: true, keepCleared: false });
        });
      }
      if (A.abP2pCoop && A.abP2pCoop.broadcastRoomSync) A.abP2pCoop.broadcastRoomSync({ visionRoomId: nextId });
      syncVisionHud();
    }

    function setRoom(roomId, fromNet) {
      if (!roomId) return activeRoomId;
      activeRoomId = roomId;
      ensureRoomLoaded(roomId).then(function () {
        if (activeRoomId === roomId) {
          applyActiveRoomToEngine();
          if (!fromNet && A.abP2pCoop && A.abP2pCoop.broadcastRoomSync) {
            A.abP2pCoop.broadcastRoomSync({ visionRoomId: roomId });
          }
        }
      });
      syncVisionHud();
      return activeRoomId;
    }

    function cycleRoom() {
      var idx = roomOrder.indexOf(activeRoomId);
      var next = roomOrder[(idx + 1) % roomOrder.length];
      return setRoom(next, false);
    }

    function toggleQa() {
      qaOverlay = !qaOverlay;
      syncVisionHud();
      return qaOverlay;
    }

    function toggleLights() {
      var next = true;
      if (A.abHd2dLighting) next = A.abHd2dLighting.setEnabled(!A.abHd2dLighting.isEnabled());
      syncVisionHud();
      return next;
    }

    function enterPlayableWithAi() {
      if (!A.abTestCell) return false;
      if (!A.abTestCell.active) A.abTestCell.open({ expId: "vision-hd2d" });
      if (A.abTestCell.setVariantB) A.abTestCell.setVariantB("vision-hd2d");
      if (A.abTestCell.setActionA) A.abTestCell.setActionA("playable");
      if (A.abTestCell.setViewMode) A.abTestCell.setViewMode("full");
      applyActiveRoomToEngine();
      if (A.abSandbox && A.abSandbox.spawnEcosystemPreset) {
        A.abSandbox.spawnEcosystemPreset(activeRoomId === "vision-glass-conservatory" ? "woodland" : "desert");
      }
      syncVisionHud();
      return true;
    }

    // Steering helper called by Ecosystem AI / Test Cell enemies when rm.visionMap.navGrid is present
    function steerOnNavGrid(entity, targetX, targetY, nowMs) {
      var rec = rooms[activeRoomId];
      var nav = rec && rec.map && rec.map.navGrid;
      if (!nav || !entity) return null;
      var uid = entity.uid || 0;
      var cached = navPaths.get(uid);
      if (!cached || (nowMs - cached.atMs) > 360 || !cached.pts.length) {
        var pts = findNavPath(nav, entity.x, entity.y, targetX, targetY);
        cached = { pts: pts, atMs: nowMs };
        navPaths.set(uid, cached);
      }
      if (!cached.pts.length) return null;
      while (cached.pts.length > 1 && Math.hypot(cached.pts[0].x - entity.x, cached.pts[0].y - entity.y) < 34) {
        cached.pts.shift();
      }
      var wp = cached.pts[0];
      var dx = wp.x - entity.x;
      var dy = wp.y - entity.y;
      var d = Math.hypot(dx, dy);
      if (d < 4) return null;
      return { dx: dx / d, dy: dy / d, dist: d, waypoint: wp };
    }

    function drawVisionRoomBg(rc) {
      var rec = getActiveRoom();
      if (!rec || !rec.ready || !rec.bgImg) return false;
      var m = rec.map || {};
      var rw = m.roomW || rc.ROOM_W || 1920;
      var rh = m.roomH || rc.ROOM_H || 1080;
      var camInfo = { cx: (rc.rCamX || 0) + (rc.effViewW || rw) * 0.5, cy: (rc.rCamY || 0) + (rc.effViewH || rh) * 0.5 };
      var src = (A.abHd2dLighting && A.abHd2dLighting.isEnabled())
        ? A.abHd2dLighting.renderLitRoomToCanvas(rec, rc.g, (rc.g && rc.g.time) || 0, camInfo)
        : rec.bgImg;
      if (!src) src = rec.bgImg;
      A.ctx.drawImage(src, rc.WX(0), rc.WY(0), rw * rc.sxScale, rh * rc.syScale);
      if (A.abHd2dLighting && A.abHd2dLighting.isEnabled()) {
        A.abHd2dLighting.drawAtmosphericLightBlooms(A.ctx, m, rc.WX, rc.WY, rc.sc, (rc.g && rc.g.time) || 0);
      }
      return true;
    }

    function drawVisionDoorways(rc) {
      var rec = getActiveRoom();
      if (!rec || !rec.ready || !rec.map || !rc.rm) return;
      var m = rec.map, rm = rc.rm, wb = m.walkBounds || { minX: 92, maxX: 1828, minY: 112, maxY: 988 };
      var vCx = (m.roomW || 1920) * 0.5, vCy = (m.roomH || 1080) * 0.5;
      var ctx = A.ctx, sc = rc.sc || 1, t = (rc.g && rc.g.time) || 0;
      var pulse = 0.5 + 0.5 * Math.sin(t * 4.2);
      var open = Boolean(rm.cleared);
      var col = open ? "#38bdf8" : "#ef4444";
      var dirs = [
        { bit: 1, x: vCx, y: wb.minY, horiz: true, label: "NORTH" },
        { bit: 2, x: wb.maxX, y: vCy, horiz: false, label: "EAST" },
        { bit: 4, x: vCx, y: wb.maxY, horiz: true, label: "SOUTH" },
        { bit: 8, x: wb.minX, y: vCy, horiz: false, label: "WEST" },
      ];
      ctx.save();
      for (var i = 0; i < dirs.length; i += 1) {
        var d = dirs[i];
        if (!(rm.doors & d.bit)) continue;
        var sx = rc.WX(d.x), sy = rc.WY(d.y);
        var dw = (d.horiz ? 148 : 26) * rc.sxScale, dh = (d.horiz ? 26 : 148) * rc.syScale;
        ctx.fillStyle = open ? "rgba(56, 189, 248, " + (0.22 + pulse * 0.18).toFixed(2) + ")" : "rgba(220, 38, 38, 0.28)";
        ctx.strokeStyle = col;
        ctx.lineWidth = Math.max(2, 2.5 * sc);
        ctx.fillRect(sx - dw * 0.5, sy - dh * 0.5, dw, dh);
        ctx.strokeRect(sx - dw * 0.5, sy - dh * 0.5, dw, dh);
        if (open) {
          ctx.font = "800 " + Math.max(10, Math.round(11 * sc)) + "px ui-sans-serif, system-ui, sans-serif";
          ctx.textAlign = "center"; ctx.textBaseline = "middle";
          ctx.fillStyle = "rgba(8, 12, 22, 0.84)";
          var py = d.bit === 1 ? sy + 24 * sc : (d.bit === 4 ? sy - 24 * sc : sy);
          var px = d.bit === 2 ? sx - 44 * sc : (d.bit === 8 ? sx + 44 * sc : sx);
          ctx.fillRect(px - 38 * sc, py - 10 * sc, 76 * sc, 20 * sc);
          ctx.fillStyle = "#e0f2fe";
          ctx.fillText(d.label + " →", px, py + 0.5);
        }
      }
      if (roomFadeT > 0) {
        var now = Date.now(), dt = Math.min(0.08, Math.max(0.001, (now - (lastFadeMs || now)) / 1000));
        lastFadeMs = now;
        roomFadeT = Math.max(0, roomFadeT - dt);
        ctx.fillStyle = "rgba(6, 10, 18, " + (roomFadeT / 0.28 * 0.72).toFixed(2) + ")";
        ctx.fillRect(0, 0, rc.W || 1920, rc.H || 1080);
      }
      ctx.restore();
    }

    function drawVisionPlatforms(rc) {
      var rec = getActiveRoom();
      if (!rec || !rec.ready || !rc.rm || !rc.rm.plats) return false;
      var rw = (rec.map && rec.map.roomW) || 1920;
      var rh = (rec.map && rec.map.roomH) || 1080;
      var camCx = (rc.rCamX || 0) + (rc.effViewW || rw) * 0.5;
      var camCy = (rc.rCamY || 0) + (rc.effViewH || rh) * 0.5;
      for (var i = 0; i < rc.rm.plats.length; i += 1) {
        (function (pl) {
          rc.depthItems.push({
            kind: "box", x0: pl.x, y0: pl.y, x1: pl.x + pl.w, y1: pl.y + pl.h, z0: 0, z1: pl.z,
            sxMin: rc.WX(pl.x), sxMax: rc.WX(pl.x + pl.w),
            syMin: rc.WY(pl.y - pl.z * 0.5), syMax: rc.WY(pl.y + pl.h + 18), order: rc.orderSeq++,
            draw: function () {
              var dx = rc.WX(pl.x), dy = rc.WY(pl.y), dw = pl.w * rc.sxScale, dh = pl.h * rc.syScale;
              if (rec.elevImg) {
                var pxShift = Math.max(-14, Math.min(14, (camCx - (pl.x + pl.w * 0.5)) * 0.012)) * rc.sc;
                var pyShift = Math.max(-10, Math.min(10, (camCy - (pl.y + pl.h * 0.5)) * 0.010)) * rc.sc;
                A.ctx.save();
                A.ctx.fillStyle = "rgba(4, 7, 15, 0.36)";
                A.ctx.fillRect(dx + pxShift * 0.4, dy + dh - 2 * rc.sc, dw, 14 * rc.sc);
                A.ctx.drawImage(rec.elevImg, pl.x, pl.y, pl.w, pl.h, dx + pxShift, dy + pyShift, dw, dh);
                A.ctx.strokeStyle = "rgba(226, 232, 240, 0.24)";
                A.ctx.lineWidth = Math.max(1, 1.5 * rc.sc);
                A.ctx.beginPath(); A.ctx.moveTo(dx + pxShift, dy + pyShift); A.ctx.lineTo(dx + pxShift + dw, dy + pyShift); A.ctx.stroke();
                A.ctx.restore();
              }
              if (qaOverlay) {
                A.ctx.save();
                A.ctx.fillStyle = "rgba(59, 130, 246, 0.14)";
                A.ctx.strokeStyle = "rgba(96, 165, 250, 0.9)";
                A.ctx.lineWidth = Math.max(1.5, 2.2 * rc.sc);
                A.ctx.fillRect(dx, dy, dw, dh);
                A.ctx.strokeRect(dx, dy, dw, dh);
                A.ctx.restore();
              }
            },
          });
        })(rc.rm.plats[i]);
      }
      return true;
    }

    function pushVisionWorldItems(rc, depthItems, orderSeq) {
      var seq = orderSeq || 0;
      var rec = getActiveRoom();
      if (!rec || !rec.ready || !rec.map) return seq;
      var m = rec.map;

      // 1. CAD-baked oblique props sitting on compiled cadSockets[]
      var sockets = Array.isArray(m.cadSockets) ? m.cadSockets : [];
      for (var si = 0; si < sockets.length; si += 1) {
        var sk = sockets[si];
        var pr = sk.propId ? props[sk.propId] : null;
        if (pr && pr.ready && pr.img) {
          (function (sock, prop) {
            var pos = rc.P3(sock.x, sock.y, sock.z || 0);
            var drawW = 162 * (sock.scale || 1.0) * rc.sc;
            var drawH = drawW;
            depthItems.push({
              kind: "entity", y: sock.y + 8, z: sock.z || 0,
              sxMin: pos[0] - drawW * 0.5, sxMax: pos[0] + drawW * 0.5,
              syMin: pos[1] - drawH, syMax: pos[1] + 24 * rc.sc, order: seq++,
              draw: function () {
                A.ctx.save();
                var li = (A.abHd2dLighting && A.abHd2dLighting.getDominantLightVec) ? A.abHd2dLighting.getDominantLightVec(m, sock.x, sock.y, sock.z || 0, (rc.g && rc.g.time) || 0) : null;
                if (A.abSpriteLighting && A.abSpriteLighting.drawProjectedShadow) {
                  A.abSpriteLighting.drawProjectedShadow(A.ctx, pos[0], pos[1] + 4 * rc.sc, drawW * 0.34, sock.z || 0, rc.sc, li);
                } else {
                  A.ctx.fillStyle = "rgba(4, 6, 12, 0.52)";
                  A.ctx.beginPath();
                  A.ctx.ellipse(pos[0], pos[1] + 4 * rc.sc, drawW * 0.36, drawW * 0.13, 0, 0, Math.PI * 2);
                  A.ctx.fill();
                }
                var relit = (A.abSpriteLighting && A.abHd2dLighting && A.abHd2dLighting.isEnabled())
                  ? A.abSpriteLighting.relightSpriteFrame("prop:" + prop.id, prop.img, prop.normalImg, 0, 0, prop.img.naturalWidth || prop.img.width || 256, prop.img.naturalHeight || prop.img.height || 256, { wx: sock.x, wy: sock.y, wz: sock.z || 0, roomMap: m, timeSec: (rc.g && rc.g.time) || 0, facing: 1 })
                  : null;
                A.ctx.drawImage(relit || prop.img, pos[0] - drawW * 0.5, pos[1] - drawH * 0.82, drawW, drawH);
                var pulse = 0.55 + 0.45 * Math.sin(((rc.g && rc.g.time) || 0) * 3.8);
                if (A.drawGlowOn) {
                  A.drawGlowOn(A.ctx, pos[0] - drawW * 0.05, pos[1] - drawH * 0.62, 28 * rc.sc * (0.9 + 0.1 * pulse), "#f59e0b", 0.32 * pulse);
                }
                A.ctx.restore();
              },
            });
          })(sk, pr);
        }
      }

      // 2. Foreground occluder pillar tops (so characters visibly pass BEHIND painted architecture!)
      if (rec.occImg && Array.isArray(m.occluderBoxes)) {
        for (var oi = 0; oi < m.occluderBoxes.length; oi += 1) {
          (function (ob) {
            depthItems.push({
              kind: "entity", y: ob.sortY || (ob.y + ob.h), z: 40,
              sxMin: rc.WX(ob.x), sxMax: rc.WX(ob.x + ob.w),
              syMin: rc.WY(ob.y), syMax: rc.WY(ob.y + ob.h), order: seq++,
              draw: function () {
                A.ctx.drawImage(
                  rec.occImg, ob.x, ob.y, ob.w, ob.h,
                  rc.WX(ob.x), rc.WY(ob.y), ob.w * rc.sxScale, ob.h * rc.syScale
                );
              },
            });
          })(m.occluderBoxes[oi]);
        }
      }

      // 3. Live [QA] wireframe overlay (NavGrid + Colliders + Lights + AI A* Paths)
      if (qaOverlay && root.BlinkClient.drawVisionQaOverlay) {
        depthItems.push({
          kind: "entity", y: 2000, z: 200, order: seq++,
          draw: function () { root.BlinkClient.drawVisionQaOverlay(A, A.ctx, rc, m, navPaths); },
        });
      }
      return seq;
    }

    function syncVisionHud() {
      if (typeof document === "undefined") return;
      var rmBtn = document.getElementById("btnAbVisionRoom");
      if (rmBtn) {
        var rec = rooms[activeRoomId];
        var lbl = (rec && rec.label) || activeRoomId.replace(/^vision-/, "").toUpperCase();
        rmBtn.textContent = "MAP: " + lbl.toUpperCase();
      }
      var qaBtn = document.getElementById("btnAbVisionQa");
      if (qaBtn) qaBtn.classList.toggle("bb-ab-on", qaOverlay);
      var ltBtn = document.getElementById("btnAbVisionLights");
      if (ltBtn && A.abHd2dLighting) ltBtn.classList.toggle("bb-ab-on", A.abHd2dLighting.isEnabled());
    }

    // Register Vision HD-2D variant & experiment with A/B Test Cell
    if (A.abTestCell && A.abTestCell.registerVariant) {
      A.abTestCell.registerVariant({
        id: "vision-hd2d",
        label: "VISION HD-2D",
        apply: function (c) { c._abRenderEra = ""; c._abVisionRoomMode = "vision-hd2d"; },
        restore: function (c) { c._abVisionRoomMode = ""; },
      });
    }
    if (A.abTestCell && A.abTestCell.registerExperiment) {
      A.abTestCell.registerExperiment({
        id: "vision-hd2d",
        label: "VISION HD-2D",
        labelA: "A · STANDARD (BOXES)",
        labelB: "B · VISION HD-2D",
        applyA: function (c) { c._abRenderEra = ""; c._abVisionRoomMode = ""; c.paperRimEnabled = false; },
        applyB: function (c) { c._abRenderEra = ""; c._abVisionRoomMode = "vision-hd2d"; c.paperRimEnabled = false; },
        restore: function (c) { c._abVisionRoomMode = ""; },
      });
    }

    // Bind compact HUD buttons
    if (typeof document !== "undefined") {
      var bind = function (id, fn) {
        var b = document.getElementById(id);
        if (b) b.addEventListener("click", function (ev) { ev.stopPropagation(); fn(); });
      };
      bind("btnAbVisionRoom", cycleRoom);
      bind("btnAbVisionQa", toggleQa);
      bind("btnAbVisionLights", toggleLights);
      bind("btnAbVisionPlayAi", enterPlayableWithAi);
    }

    // Preload registry + all 3 rooms eagerly in background when Test Cell opens
    function preloadAll() {
      return loadRegistry().then(function () {
        return Promise.all(roomOrder.map(function (id) { return ensureRoomLoaded(id); }));
      });
    }

    if (A.engine && A.engine.setRoomEnterHook) A.engine.setRoomEnterHook(onEngineRoomEnter);

    A.abVisionRoom = {
      preloadAll: preloadAll,
      ensureRoomLoaded: ensureRoomLoaded,
      getActiveRoom: getActiveRoom,
      isActiveRoomReady: function () { var r = rooms[activeRoomId]; return Boolean(r && r.ready && r.bgImg && r.map); },
      getActiveRoomId: function () { return activeRoomId; },
      listRoomIds: function () { return roomOrder.slice(); },
      setRoom: setRoom,
      cycleRoom: cycleRoom,
      applyActiveRoomToEngine: applyActiveRoomToEngine,
      onEngineRoomEnter: onEngineRoomEnter,
      toggleQa: toggleQa,
      toggleLights: toggleLights,
      enterPlayableWithAi: enterPlayableWithAi,
      steerOnNavGrid: steerOnNavGrid,
      findNavPath: findNavPath,
      drawVisionRoomBg: drawVisionRoomBg,
      drawVisionDoorways: drawVisionDoorways,
      drawVisionPlatforms: drawVisionPlatforms,
      pushVisionWorldItems: pushVisionWorldItems,
      getSpriteNormal: function (celId) { return spriteNormals[celId] || null; },
      getProp: function (propId) { return props[propId] || null; },
      isQaEnabled: function () { return qaOverlay; },
      syncVisionHud: syncVisionHud,
    };
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
