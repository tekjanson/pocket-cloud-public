(function (root) {
  "use strict";
  root.BlinkClient = root.BlinkClient || {};

  var BOUNDS = { xMin: 380, xMax: 1540, yMin: 295, yMax: 830 };
  var ECO_EDGE_TYPES = ["HUNTS", "FEARS", "HERDS_WITH", "TERRITORIAL_AGAINST", "CURIOUS_OF"];

  var MOOD_COLORS = {
    STALK: "#a78bfa",
    HUNT: "#fb923c",
    STRIKE: "#f87171",
    FLEE: "#38bdf8",
    CHARGE: "#facc15",
    GRAZE: "#4ade80",
    HERD: "#34d399",
    CURIOUS: "#67e8f9",
    PATROL: "#94a3b8",
    FEARLESS: "#f472b6",
    SWARM: "#f97316",
    FLARE: "#fde047",
    KO: "#f43f5e",
  };

  var DEFAULT_FAMILY_TRAITS = {
    quadruped: { role: "grazer", maxHp: 125, damage: 22, speed: 156, sight: 400, attack: 85, flee: 280, territorial: false, scaleMult: 1.12, hitRadius: 30 },
    serpentine: { role: "ambush", maxHp: 95, damage: 26, speed: 138, sight: 390, attack: 95, flee: 260, territorial: false, scaleMult: 0.80, hitRadius: 25 },
    arachnid: { role: "ambush", maxHp: 85, damage: 24, speed: 136, sight: 370, attack: 90, flee: 250, territorial: false, scaleMult: 0.56, hitRadius: 20 },
    insect: { role: "small_prey", maxHp: 60, damage: 14, speed: 162, sight: 350, attack: 60, flee: 270, territorial: false, scaleMult: 0.46, hitRadius: 18 },
    crustacean: { role: "territorial", maxHp: 110, damage: 24, speed: 126, sight: 360, attack: 88, flee: 220, territorial: true, scaleMult: 0.68, hitRadius: 22 },
    cephalopod: { role: "ambush", maxHp: 115, damage: 24, speed: 148, sight: 390, attack: 90, flee: 260, territorial: false, scaleMult: 1.05, hitRadius: 29 },
    aquatic: { role: "marine_prey", maxHp: 80, damage: 16, speed: 140, sight: 370, attack: 70, flee: 260, territorial: false, scaleMult: 0.62, hitRadius: 21 },
    avian: { role: "companion", maxHp: 80, damage: 18, speed: 185, sight: 440, attack: 88, flee: 240, territorial: false, scaleMult: 0.52, hitRadius: 19 },
    hopper: { role: "small_prey", maxHp: 65, damage: 14, speed: 168, sight: 380, attack: 62, flee: 290, territorial: false, scaleMult: 0.48, hitRadius: 18 },
    mech: { role: "mech_guard", maxHp: 220, damage: 34, speed: 148, sight: 460, attack: 112, flee: 0, territorial: false, scaleMult: 1.55, hitRadius: 42 },
    biped: { role: "companion", maxHp: 145, damage: 26, speed: 158, sight: 420, attack: 96, flee: 220, territorial: false, scaleMult: 1.00, hitRadius: 28 },
    vfx: { role: "vfx", maxHp: 40, damage: 0, speed: 0, sight: 0, attack: 0, flee: 0, territorial: false, scaleMult: 1.00, hitRadius: 24 },
  };

  var DEFAULT_PRESETS = [
    { id: "woodland", label: "WOODLAND", biomeId: "new-england-autumn", packs: ["glb-wolf", "glb-deer", "glb-fox", "glb-rat", "glb-cobra", "glb-frog"] },
    { id: "dino", label: "DINO", biomeId: "desert-ruins", packs: ["glb-trex", "glb-triceratops", "glb-velociraptor", "glb-apatosaurus", "glb-stegosaurus"] },
    { id: "desert", label: "DESERT", biomeId: "desert-ruins", packs: ["grasshopper-mouse", "bark-scorpion", "glb-cobra", "sparrow-pip", "cat-milo"] },
    { id: "ocean", label: "OCEAN", biomeId: "coastal-reef", packs: ["glb-great-shark", "glb-dolphin", "glb-whale", "glb-clownfish", "glb-piranha", "glb-manta-ray"] },
  ];

  // Minimal offline fallback used ONLY before live /video-studio/api/animation-graph loads
  var OFFLINE_SEED_TRAITS = {
    "grasshopper-mouse": { role: "fearless_hunter", maxHp: 95, damage: 28, speed: 175, sight: 460, attack: 95, flee: 230, territorial: false, scaleMult: 0.54, hitRadius: 20 },
    "cat-milo": { role: "ambush", maxHp: 115, damage: 28, speed: 168, sight: 430, attack: 95, flee: 250, territorial: false, scaleMult: 0.72, hitRadius: 23 },
    "bark-scorpion": { role: "ambush", maxHp: 90, damage: 26, speed: 125, sight: 370, attack: 88, flee: 250, territorial: false, scaleMult: 0.52, hitRadius: 19 },
    "glb-wolf": { role: "pack_hunter", maxHp: 165, damage: 34, speed: 185, sight: 500, attack: 105, flee: 240, territorial: false, scaleMult: 1.10, hitRadius: 30 },
    "glb-deer": { role: "grazer", maxHp: 110, damage: 16, speed: 195, sight: 440, attack: 75, flee: 340, territorial: false, scaleMult: 1.20, hitRadius: 33 },
    "glb-trex": { role: "apex", maxHp: 380, damage: 58, speed: 155, sight: 560, attack: 130, flee: 0, territorial: false, scaleMult: 2.32, hitRadius: 64 },
    "glb-triceratops": { role: "territorial", maxHp: 310, damage: 44, speed: 138, sight: 420, attack: 120, flee: 240, territorial: true, scaleMult: 2.18, hitRadius: 60 },
    "glb-whale": { role: "marine_gentle", maxHp: 460, damage: 42, speed: 94, sight: 460, attack: 130, flee: 0, territorial: false, scaleMult: 2.80, hitRadius: 78 },
    "glb-rat": { role: "small_prey", maxHp: 55, damage: 12, speed: 192, sight: 390, attack: 60, flee: 320, territorial: false, scaleMult: 0.48, hitRadius: 18 },
    "glb-great-shark": { role: "marine_apex", maxHp: 300, damage: 46, speed: 185, sight: 540, attack: 122, flee: 190, territorial: false, scaleMult: 1.96, hitRadius: 52 },
    "glb-clownfish": { role: "marine_prey", maxHp: 45, damage: 8, speed: 162, sight: 360, attack: 55, flee: 280, territorial: false, scaleMult: 0.42, hitRadius: 16 },
  };
  var OFFLINE_SEED_EDGES = [
    ["cel:grasshopper-mouse", "HUNTS", "cel:bark-scorpion"],
    ["cel:bark-scorpion", "FEARS", "cel:grasshopper-mouse"],
    ["cel:cat-milo", "HUNTS", "cel:glb-rat"],
    ["cel:glb-rat", "FEARS", "cel:cat-milo"],
    ["cel:glb-wolf", "HUNTS", "cel:glb-deer"],
    ["cel:glb-deer", "FEARS", "cel:glb-wolf"],
    ["cel:cat-milo", "FEARS", "cel:glb-wolf"],
    ["cel:glb-trex", "HUNTS", "cel:glb-triceratops"],
    ["cel:glb-triceratops", "TERRITORIAL_AGAINST", "cel:glb-trex"],
    ["cel:glb-triceratops", "FEARS", "cel:glb-trex"],
    ["cel:glb-great-shark", "HUNTS", "cel:glb-clownfish"],
    ["cel:glb-clownfish", "FEARS", "cel:glb-great-shark"],
    ["anim_family:serpentine", "HUNTS", "cel:glb-rat"],
    ["anim_family:arachnid", "FEARS", "cel:grasshopper-mouse"],
  ];

  function shortName(label, id) {
    var s = String(label || id || "").replace(/\s*\(GLB[^)]*\)/i, "").replace(/^CC0\s+/i, "");
    var parts = s.trim().split(/\s+/);
    var out = parts.length > 2 ? parts[parts.length - 1] : s;
    return out.toUpperCase().slice(0, 14);
  }

  function createAbEcosystemAi() {
    var clashSparks = [];
    var killFeed = [];
    var outEdges = new Map();
    var traitsById = {};
    var familyTraits = {};
    var presets = DEFAULT_PRESETS.slice();
    var kgLive = false;
    var kgEdgeCount = 0;
    var kgFetchStarted = false;
    var killCount = 0;

    function resetEdgeIndex() {
      outEdges = new Map();
      kgEdgeCount = 0;
    }

    function addEdgeToIndex(from, type, to, weight, reason) {
      if (!from || !to || !type || ECO_EDGE_TYPES.indexOf(type) < 0) return;
      var byType = outEdges.get(from);
      if (!byType) { byType = new Map(); outEdges.set(from, byType); }
      var targets = byType.get(type);
      if (!targets) { targets = new Map(); byType.set(type, targets); }
      targets.set(to, { weight: Number(weight) || 1, reason: reason || type });
      kgEdgeCount += 1;
    }

    function loadOfflineSeed() {
      resetEdgeIndex();
      traitsById = Object.assign({}, OFFLINE_SEED_TRAITS);
      familyTraits = Object.assign({}, DEFAULT_FAMILY_TRAITS);
      for (var i = 0; i < OFFLINE_SEED_EDGES.length; i += 1) {
        var r = OFFLINE_SEED_EDGES[i];
        addEdgeToIndex(r[0], r[1], r[2], 1, "offline seed");
      }
      kgLive = false;
    }

    function setKnowledgeGraph(graphData) {
      if (!graphData || typeof graphData !== "object") return false;
      var eco = graphData.ecology || null;
      var rawEdges = (eco && Array.isArray(eco.edges)) ? eco.edges : (Array.isArray(graphData.edges) ? graphData.edges : []);
      var ecoCount = 0;
      resetEdgeIndex();
      if (eco && eco.familyTraits && typeof eco.familyTraits === "object") {
        familyTraits = Object.assign({}, DEFAULT_FAMILY_TRAITS, eco.familyTraits);
      } else {
        familyTraits = Object.assign({}, DEFAULT_FAMILY_TRAITS);
      }
      traitsById = {};
      if (eco && eco.traitsById && typeof eco.traitsById === "object") {
        Object.assign(traitsById, eco.traitsById);
      }
      if (Array.isArray(graphData.packs)) {
        for (var p = 0; p < graphData.packs.length; p += 1) {
          var pk = graphData.packs[p];
          if (pk && pk.id && pk.ecology) traitsById[pk.id] = pk.ecology;
        }
      }
      if (eco && Array.isArray(eco.presets) && eco.presets.length) {
        presets = eco.presets.slice();
      }
      for (var i = 0; i < rawEdges.length; i += 1) {
        var e = rawEdges[i];
        if (!e || !e.from || !e.to || !e.type) continue;
        if (ECO_EDGE_TYPES.indexOf(e.type) < 0) continue;
        addEdgeToIndex(e.from, e.type, e.to, e.weight, e.reason || e.type);
        ecoCount += 1;
      }
      kgLive = ecoCount > 0;
      return kgLive;
    }

    function ensureKnowledgeGraphLoaded(onLoaded) {
      if (kgLive || kgFetchStarted || typeof fetch !== "function") return;
      kgFetchStarted = true;
      fetch("/video-studio/api/animation-graph", { cache: "no-cache" })
        .then(function (r) { return r && r.ok ? r.json() : null; })
        .then(function (g) {
          if (g && setKnowledgeGraph(g) && typeof onLoaded === "function") onLoaded(g);
        })
        .catch(function () {});
    }

    function hasEdge(fromId, edgeType, toId) {
      var byType = outEdges.get(fromId);
      if (!byType) return null;
      var targets = byType.get(edgeType);
      if (!targets) return null;
      return targets.get(toId) || null;
    }

    function resolveEdge(srcId, srcFam, dstId, dstFam, edgeType) {
      var srcPack = "cel:" + String(srcId || "");
      var srcFamily = "anim_family:" + String(srcFam || "quadruped").toLowerCase();
      var dstNodes = dstId === "player"
        ? ["entity:player"]
        : ["cel:" + String(dstId || ""), "anim_family:" + String(dstFam || "").toLowerCase()];
      var srcNodes = [srcPack, srcFamily];
      for (var s = 0; s < srcNodes.length; s += 1) {
        for (var d = 0; d < dstNodes.length; d += 1) {
          if (!dstNodes[d] || dstNodes[d] === "anim_family:") continue;
          var hit = hasEdge(srcNodes[s], edgeType, dstNodes[d]);
          if (hit) return hit;
        }
      }
      return null;
    }

    function getTraits(packId, family) {
      var id = String(packId || "");
      var fam = String(family || "quadruped").toLowerCase();
      var HS = root.BlinkHeightScale || null;
      var sp = traitsById[id];
      var base = sp || familyTraits[fam] || DEFAULT_FAMILY_TRAITS[fam] || DEFAULT_FAMILY_TRAITS.quadruped;
      var out = Object.assign({ id: id, family: fam }, base);
      if (HS) {
        var m = HS.getSpriteScaleMetrics(id, fam);
        out.heightM = m.heightM;
        out.relativeToMainChar = m.relativeToMainChar;
        out.scaleMult = m.scaleMult;
        out.hitRadius = m.hitRadius;
        out.sizeTier = m.sizeTier;
      }
      return out;
    }

    function emitSpark(x, y, col, maxR) {
      if (clashSparks.length > 24) clashSparks.shift();
      clashSparks.push({ x: x, y: y, t: 0, dur: 0.38, color: col || "#fef08a", maxR: maxR || 40 });
    }

    function pushKillEvent(msg) {
      killCount += 1;
      killFeed.push({ text: msg, t: 0, dur: 3.4 });
      if (killFeed.length > 4) killFeed.shift();
    }

    function markDead(ent, killerLabel, killEvents) {
      if (!ent || ent._ecoDead) return;
      ent.hp = 0;
      ent._ecoDead = true;
      ent._ecoDeadT = 0;
      ent._ecoMood = "KO";
      ent._ecoMoodCol = MOOD_COLORS.KO;
      ent._ecoAnimState = "death";
      ent._ecoLink = "KO";
      ent.vx = 0;
      ent.vy = 0;
      var victim = ent._sbPack ? shortName(ent._sbPack.label, ent._sbPack.id) : "NPC";
      var msg = killerLabel ? (killerLabel + " KO'D " + victim) : (victim + " KO'D");
      emitSpark(ent.x, ent.y, MOOD_COLORS.KO, 68);
      pushKillEvent(msg);
      if (Array.isArray(killEvents)) killEvents.push(msg);
    }

    function stepEcosystem(dt, g, playerHeroInfo) {
      var removedUids = [];
      var killEvents = [];
      if (!g || !Array.isArray(g.enemies)) return { removedUids: removedUids, killEvents: killEvents };
      var i, j, e, o;
      for (i = clashSparks.length - 1; i >= 0; i -= 1) {
        clashSparks[i].t += dt;
        if (clashSparks[i].t >= clashSparks[i].dur) clashSparks.splice(i, 1);
      }
      for (i = killFeed.length - 1; i >= 0; i -= 1) {
        killFeed[i].t += dt;
        if (killFeed[i].t >= killFeed[i].dur) killFeed.splice(i, 1);
      }

      // Advance dead NPC death timers and collect expired UIDs for removal
      var living = [];
      for (i = 0; i < g.enemies.length; i += 1) {
        e = g.enemies[i];
        if (!e || !e._sbPack || !e._sbPack.id) continue;
        if (e.hp <= 0 && !e._ecoDead) markDead(e, "", killEvents);
        if (e._ecoDead) {
          e._ecoDeadT = (e._ecoDeadT || 0) + dt;
          e._ecoMood = "KO";
          e._ecoMoodCol = MOOD_COLORS.KO;
          e._ecoAnimState = "death";
          e.vx = 0;
          e.vy = 0;
          if (e._ecoDeadT >= 1.5) removedUids.push(e.uid);
          continue;
        }
        living.push({ ent: e, id: e._sbPack.id, fam: e._sbPack.family, tr: getTraits(e._sbPack.id, e._sbPack.family) });
      }

      if (removedUids.length) {
        var rmSet = new Set(removedUids);
        g.enemies = g.enemies.filter(function (en) { return !en || !rmSet.has(en.uid); });
      }
      if (!living.length) return { removedUids: removedUids, killEvents: killEvents };

      var playerId = (playerHeroInfo && playerHeroInfo.id) || "player";
      var playerFam = (playerHeroInfo && playerHeroInfo.family) || "biped";

      for (i = 0; i < living.length; i += 1) {
        var A = living[i];
        e = A.ent;
        if (e._ecoDead) continue;
        var tr = A.tr;
        if (typeof e._ecoCd !== "number") e._ecoCd = 0;
        if (typeof e._ecoWanderT !== "number") e._ecoWanderT = 0;
        if (typeof e.z !== "number") e.z = 0;
        if (typeof e.vz !== "number") e.vz = 0;
        e._ecoCd = Math.max(0, e._ecoCd - dt);
        e._ecoWanderT = Math.max(0, e._ecoWanderT - dt);
        if (e.hitFlash > 0) e.hitFlash = Math.max(0, e.hitFlash - dt);

        if (e.z > 0 || e.vz > 0) {
          e.vz -= 1250 * dt;
          e.z += e.vz * dt;
          if (e.z <= 0) { e.z = 0; e.vz = 0; }
        }
        if (e.kbX || e.kbY) {
          e.x += (e.kbX || 0) * dt;
          e.y += (e.kbY || 0) * dt;
          e.kbX = (e.kbX || 0) * 0.84;
          e.kbY = (e.kbY || 0) * 0.84;
        }
        if (e.stunT > 0) {
          e.stunT = Math.max(0, e.stunT - dt);
          e._ecoAnimState = "hurt";
          if (!e._ecoMood) e._ecoMood = "STUN";
          e.x = Math.max(BOUNDS.xMin, Math.min(BOUNDS.xMax, e.x));
          e.y = Math.max(BOUNDS.yMin, Math.min(BOUNDS.yMax, e.y));
          continue;
        }

        var threat = null, threatD = Infinity, threatTerr = false;
        var prey = null, preyD = Infinity;
        var herdX = 0, herdY = 0, herdCnt = 0;
        var curious = null;
        var sepX = 0, sepY = 0;

        for (j = 0; j < living.length; j += 1) {
          if (i === j) continue;
          var B = living[j];
          o = B.ent;
          if (o._ecoDead) continue;
          var dx = o.x - e.x;
          var dy = o.y - e.y;
          var d = Math.hypot(dx, dy) || 0.01;
          var isHunted = Boolean(resolveEdge(A.id, A.fam, B.id, B.fam, "HUNTS"));
          var isTerr = Boolean(resolveEdge(A.id, A.fam, B.id, B.fam, "TERRITORIAL_AGAINST"));
          var isFear = Boolean(resolveEdge(A.id, A.fam, B.id, B.fam, "FEARS"));
          var isHerd = Boolean(resolveEdge(A.id, A.fam, B.id, B.fam, "HERDS_WITH"));
          var sepR = Math.max(isHunted ? 75 : 110, ((e.radius || 28) + (o.radius || 28)) * (isHunted ? 1.35 : 2.2));
          if (d < sepR) {
            var push = (sepR - d) / sepR;
            sepX -= (dx / d) * push * 235;
            sepY -= (dy / d) * push * 235;
          }
          if (d <= tr.sight) {
            if ((isFear || isTerr) && d < threatD) {
              threatD = d;
              threat = { x: o.x, y: o.y, ent: o, id: B.id, label: shortName(o._sbPack.label, B.id), d: d };
              threatTerr = isTerr || Boolean(tr.territorial);
            }
            if (isHunted && d < preyD) {
              preyD = d;
              prey = { x: o.x, y: o.y, ent: o, id: B.id, label: shortName(o._sbPack.label, B.id), d: d };
            }
            if (isHerd) { herdX += o.x; herdY += o.y; herdCnt += 1; }
          }
        }

        // Player interaction governed by KG entity:player / hero pack edges
        var pdx = g.px - e.x;
        var pdy = g.py - e.y;
        var pd = Math.hypot(pdx, pdy) || 0.01;
        if (pd < 125) {
          sepX -= (pdx / pd) * ((125 - pd) / 125) * 160;
          sepY -= (pdy / pd) * ((125 - pd) / 125) * 160;
        }
        if (pd <= tr.sight) {
          if ((resolveEdge(A.id, A.fam, "player", "", "FEARS") || resolveEdge(A.id, A.fam, playerId, playerFam, "FEARS")) && pd < threatD) {
            threatD = pd;
            threat = { x: g.px, y: g.py, ent: null, id: playerId, label: "HERO", d: pd };
            threatTerr = Boolean(tr.territorial);
          }
          if ((resolveEdge(A.id, A.fam, "player", "", "HUNTS") || resolveEdge(A.id, A.fam, playerId, playerFam, "HUNTS")) && pd < preyD) {
            preyD = pd;
            prey = { x: g.px, y: g.py, ent: null, id: playerId, label: "HERO", d: pd };
          }
          if (resolveEdge(A.id, A.fam, "player", "", "CURIOUS_OF") && pd > 165 && pd < 480) {
            curious = { x: g.px, y: g.py, d: pd };
          }
        }

        var tvx = 0, tvy = 0;
        var mood = "PATROL";
        var anim = "walk";
        var linkNote = "";
        var myName = shortName(e._sbPack.label, A.id);

        if (threat && (threatTerr || (tr.flee > 0 && threatD < tr.flee))) {
          if (threatTerr && threatD < tr.attack * 1.65) {
            mood = tr.id === "glb-pufferfish" ? "FLARE" : "CHARGE";
            anim = "attack";
            linkNote = "VS " + threat.label;
            var cdx = threat.x - e.x, cdy = threat.y - e.y;
            var cd = Math.hypot(cdx, cdy) || 1;
            tvx = (cdx / cd) * tr.speed * 1.25;
            tvy = (cdy / cd) * tr.speed * 1.25;
            if (threat.ent && !threat.ent._ecoDead && cd < tr.attack && e._ecoCd <= 0) {
              e._ecoCd = 1.15;
              threat.ent.hp -= Math.max(12, tr.damage || 26);
              threat.ent.hitFlash = 0.24;
              threat.ent.stunT = 0.24;
              threat.ent.kbX = (cdx / cd) * 260;
              threat.ent.kbY = (cdy / cd) * 120;
              emitSpark((e.x + threat.x) * 0.5, (e.y + threat.y) * 0.5, MOOD_COLORS[mood], 44);
              if (threat.ent.hp <= 0) markDead(threat.ent, myName, killEvents);
            }
          } else {
            mood = "FLEE";
            anim = "run";
            linkNote = "FEARS " + threat.label;
            var fdx = e.x - threat.x, fdy = e.y - threat.y;
            var fd = Math.hypot(fdx, fdy) || 1;
            tvx = (fdx / fd) * tr.speed * 1.38;
            tvy = (fdy / fd) * tr.speed * 1.38;
            if (e.z <= 0 && e._ecoCd <= 0 && A.fam === "hopper" && threatD < 180) {
              e.vz = 380; e._ecoCd = 1.4; anim = "jump";
            }
          }
        } else if (prey) {
          var adx = prey.x - e.x, ady = prey.y - e.y;
          var ad = Math.hypot(adx, ady) || 1;
          var ux = adx / ad, uy = ady / ad;
          linkNote = "HUNTS " + prey.label;
          if (ad <= tr.attack) {
            mood = "STRIKE";
            anim = "attack";
            tvx = ux * tr.speed * 0.5;
            tvy = uy * tr.speed * 0.5;
            if (e._ecoCd <= 0) {
              e._ecoCd = tr.role === "fearless_hunter" ? 0.9 : 1.25;
              if (prey.ent && !prey.ent._ecoDead) {
                prey.ent.hp -= Math.max(12, tr.damage || 22);
                prey.ent.hitFlash = 0.26;
                prey.ent.stunT = 0.22;
                prey.ent.kbX = ux * 230;
                prey.ent.kbY = uy * 110;
                if (prey.ent.hp <= 0) markDead(prey.ent, myName, killEvents);
              }
              emitSpark((e.x + prey.x) * 0.5, (e.y + prey.y) * 0.5, tr.role === "fearless_hunter" ? MOOD_COLORS.FEARLESS : MOOD_COLORS.STRIKE, 42);
            }
          } else {
            mood = tr.role === "fearless_hunter" ? "FEARLESS" : (tr.role === "marine_pack" ? "SWARM" : (tr.role === "ambush" && ad > 190 ? "STALK" : "HUNT"));
            var mult = mood === "STALK" ? 0.62 : (tr.role === "pack_hunter" ? 1.18 : 1.08);
            anim = mood === "STALK" ? "walk" : "run";
            var flank = (tr.role === "pack_hunter" || tr.role === "marine_pack") ? ((i % 2 === 0 ? 1 : -1) * 0.32) : 0;
            var nvH = (typeof globalThis !== "undefined" && globalThis.__BLINK_APP_CTX__ && globalThis.__BLINK_APP_CTX__.abVisionRoom && globalThis.__BLINK_APP_CTX__.abVisionRoom.steerOnNavGrid)
              ? globalThis.__BLINK_APP_CTX__.abVisionRoom.steerOnNavGrid(e, prey.x, prey.y, Date.now())
              : null;
            var sx = nvH ? nvH.dx : ux;
            var sy = nvH ? nvH.dy : uy;
            tvx = (sx - sy * flank) * tr.speed * mult;
            tvy = (sy + sx * flank) * tr.speed * mult;
          }
        } else if (herdCnt > 0 && Math.hypot((herdX / herdCnt) - e.x, (herdY / herdCnt) - e.y) > 125) {
          mood = "HERD";
          anim = "walk";
          var hx = (herdX / herdCnt) - e.x, hy = (herdY / herdCnt) - e.y;
          var hd = Math.hypot(hx, hy) || 1;
          tvx = (hx / hd) * tr.speed * 0.72;
          tvy = (hy / hd) * tr.speed * 0.72;
        } else if (curious) {
          mood = "CURIOUS";
          anim = "walk";
          tvx = (pdx / pd) * tr.speed * 0.78;
          tvy = (pdy / pd) * tr.speed * 0.78;
        } else {
          if (e._ecoWanderT <= 0) {
            e._ecoWanderT = 1.6 + Math.random() * 2.6;
            if ((tr.role === "grazer" || tr.role === "territorial") && Math.random() < 0.45) {
              e._ecoWx = 0; e._ecoWy = 0; e._ecoRest = true;
            } else {
              var ang = Math.random() * Math.PI * 2;
              e._ecoWx = Math.cos(ang) * tr.speed * 0.55;
              e._ecoWy = Math.sin(ang) * tr.speed * 0.45;
              e._ecoRest = false;
            }
          }
          tvx = e._ecoWx || 0;
          tvy = e._ecoWy || 0;
          mood = e._ecoRest && (tr.role === "grazer" || tr.role === "territorial") ? "GRAZE" : "PATROL";
          anim = mood === "GRAZE" ? "eat" : "walk";
        }

        e.vx = (e.vx || 0) * 0.76 + (tvx + sepX) * 0.24;
        e.vy = (e.vy || 0) * 0.76 + (tvy + sepY) * 0.24;
        e.x += e.vx * dt;
        e.y += e.vy * dt;
        if (e.x < BOUNDS.xMin) { e.x = BOUNDS.xMin; e.vx = Math.abs(e.vx) * 0.7; }
        if (e.x > BOUNDS.xMax) { e.x = BOUNDS.xMax; e.vx = -Math.abs(e.vx) * 0.7; }
        if (e.y < BOUNDS.yMin) { e.y = BOUNDS.yMin; e.vy = Math.abs(e.vy) * 0.7; }
        if (e.y > BOUNDS.yMax) { e.y = BOUNDS.yMax; e.vy = -Math.abs(e.vy) * 0.7; }
        if (Math.hypot(e.vx, e.vy) > 10) e.facingAng = Math.atan2(e.vy, e.vx);

        e._ecoMood = mood;
        e._ecoMoodCol = MOOD_COLORS[mood] || "#94a3b8";
        e._ecoAnimState = e.z > 6 ? "jump" : anim;
        e._ecoLink = linkNote;
      }

      return { removedUids: removedUids, killEvents: killEvents };
    }

    function drawNpcBadges(ctx, rc, enemies) {
      if (!ctx || !rc) return;
      var i, sp, e;
      for (i = 0; i < clashSparks.length; i += 1) {
        sp = clashSparks[i];
        var u = sp.t / Math.max(0.01, sp.dur);
        ctx.save();
        ctx.globalAlpha = Math.max(0, 1 - u);
        ctx.strokeStyle = sp.color;
        ctx.lineWidth = Math.max(2, 3.5 * rc.sc);
        ctx.beginPath();
        ctx.arc(rc.WX(sp.x), rc.WY(sp.y) - 18 * rc.sc, (8 + u * (sp.maxR || 40)) * rc.sc, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
      if (!Array.isArray(enemies)) return;
      ctx.save();
      ctx.font = "800 " + Math.max(9, Math.round(10 * rc.sc)) + "px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      var placed = [];
      for (i = 0; i < enemies.length; i += 1) {
        e = enemies[i];
        if (!e || !e._sbPack || !e._ecoMood) continue;
        var label = shortName(e._sbPack.label, e._sbPack.id) + " · " + e._ecoMood;
        if (e._ecoLink && !e._ecoDead) label += " (" + e._ecoLink.replace(/^HUNTS |^FEARS /, "") + ")";
        var bx = rc.WX(e.x);
        var HS = root.BlinkHeightScale || null;
        var scM = (e._sbPack && e._sbPack.scaleMult) || 1.0;
        var paintedH = HS ? HS.heightMetersToPaintedPx((e._sbPack && e._sbPack.heightM) || 1.65, 1) : (80 * scM);
        var by = rc.WY(e.y) - Math.max(36, Math.round(paintedH + 18)) * rc.sc;
        if (bx < -40 || bx > (rc.W || 1280) + 40 || by < 60 || by > (rc.H || 800) + 20) continue;
        by = Math.max(112, by);
        var tw = ctx.measureText(label).width + 10;
        var th = Math.max(15, Math.round(16 * rc.sc));
        for (var bump = 0; bump < 2; bump += 1) {
          var hit = false;
          for (var pk = 0; pk < placed.length; pk += 1) {
            var p = placed[pk];
            if (Math.abs(bx - p.x) < (tw + p.w) * 0.5 && Math.abs(by - p.y) < th + 3) {
              hit = true;
              break;
            }
          }
          if (!hit) break;
          by = Math.max(112, by - (th + 3));
        }
        placed.push({ x: bx, y: by, w: tw, h: th });
        ctx.fillStyle = e._ecoDead ? "rgba(76, 5, 25, 0.9)" : "rgba(6, 10, 20, 0.80)";
        ctx.fillRect(bx - tw * 0.5, by - th * 0.5, tw, th);
        ctx.strokeStyle = e._ecoMoodCol || "#94a3b8";
        ctx.lineWidth = 1.2;
        ctx.strokeRect(bx - tw * 0.5, by - th * 0.5, tw, th);
        ctx.fillStyle = e._ecoMoodCol || "#e2e8f0";
        ctx.fillText(label, bx, by + 0.5);
      }

      if (killFeed.length > 0 && rc.W) {
        var latest = killFeed[killFeed.length - 1];
        var a = Math.min(1, (latest.dur - latest.t) * 1.4);
        ctx.globalAlpha = Math.max(0, a);
        ctx.font = "900 12px ui-monospace, monospace";
        var kw = ctx.measureText(latest.text).width + 18;
        var kx = rc.W * 0.5;
        var ky = Math.max(128, (rc.H || 600) - 96);
        ctx.fillStyle = "rgba(127, 29, 29, 0.92)";
        ctx.fillRect(kx - kw * 0.5, ky - 11, kw, 22);
        ctx.strokeStyle = "#fda4af";
        ctx.strokeRect(kx - kw * 0.5, ky - 11, kw, 22);
        ctx.fillStyle = "#fff1f2";
        ctx.fillText(latest.text, kx, ky + 0.5);
      }
      ctx.restore();
    }

    loadOfflineSeed();

    return {
      stepEcosystem: stepEcosystem,
      drawNpcBadges: drawNpcBadges,
      setKnowledgeGraph: setKnowledgeGraph,
      ensureKnowledgeGraphLoaded: ensureKnowledgeGraphLoaded,
      resolveEdge: resolveEdge,
      getTraits: getTraits,
      markDead: markDead,
      getStats: function () { return { kgLive: kgLive, kgEdgeCount: kgEdgeCount, killCount: killCount }; },
      get ECOSYSTEM_PRESETS() { return presets; },
    };
  }

  root.BlinkClient.EcosystemAi = {
    BOUNDS: BOUNDS,
    MOOD_COLORS: MOOD_COLORS,
    ECO_EDGE_TYPES: ECO_EDGE_TYPES,
    ECOSYSTEM_PRESETS: DEFAULT_PRESETS,
    createAbEcosystemAi: createAbEcosystemAi,
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
