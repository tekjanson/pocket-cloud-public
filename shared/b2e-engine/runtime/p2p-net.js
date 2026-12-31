(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.B2eP2pNet = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // WebView 74 safe: ES5-compatible syntax only.
  // Column-T 5-row-per-peer WebRTC P2P engine supporting:
  //   - "room": Fast LAN/server signaling via /api/coop/signal (1s poll)
  //   - "sheet": Waymark Google Sheets Column-T (T2:T41) signaling (5s poll)
  //   - "local": Zero-login same-browser BroadcastChannel relay
  //   - Automatic TURN relay fallback on ICE failure + active candidateType telemetry

  var STUN_SERVERS = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
  ];
  var SIG_COL = 19, SIG_RANGE = "T2:T41", BLOCK_SIZE = 5, MAX_SLOTS = 8;
  var OFF_PRESENCE = 0, OFF_OFFERS = 1, OFF_ANSWERS = 2;
  var SHEET_POLL_MS = 5000, ROOM_POLL_MS = 1000, HEART_MS = 12000, ALIVE_TTL = 50000;
  var ICE_WAIT_MS = 2000, RELAY_RETRY_DELAY_MS = 4000;
  var HANDSHAKE_ENC_PREFIX = "\uD83D\uDD10HND:";
  var MSG = {
    PRESENCE: "presence", HERO_STATE: "hero_state", WORLD_SNAP: "world_snap",
    ROOM_SYNC: "room_sync", PING: "ping", PONG: "pong", BYE: "bye",
  };

  function makePeerId() {
    var chars = "0123456789abcdef", out = "";
    for (var i = 0; i < 8; i += 1) out += chars.charAt(Math.floor(Math.random() * 16));
    return out;
  }
  function extractSheetId(input) {
    var raw = String(input || "").trim();
    if (!raw) return "";
    var mUrl = raw.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{15,})/);
    if (mUrl) return mUrl[1];
    var mWm = raw.match(/#\/sheet\/([a-zA-Z0-9_-]{15,})/);
    if (mWm) return mWm[1];
    return /^[a-zA-Z0-9_-]{20,}$/.test(raw) ? raw : "";
  }
  function sanitizeRoomCode(input) {
    var clean = String(input || "bay3-demo").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    return clean || "bay3-demo";
  }
  function normalizeQuickCode(input) {
    var clean = String(input || "").toUpperCase().replace(/[^A-Z0-9_-]+/g, "").slice(0, 24);
    return clean || "COOP1";
  }
  function safeJsonParse(str) {
    if (!str || typeof str !== "string") return null;
    try { return JSON.parse(str); } catch (e) { return null; }
  }
  function electHost(localPeerId, connectedPeerIds) {
    var all = [String(localPeerId || "")];
    var list = Array.isArray(connectedPeerIds) ? connectedPeerIds : [];
    for (var i = 0; i < list.length; i += 1) if (list[i]) all.push(String(list[i]));
    all.sort();
    var hostId = all[0] || String(localPeerId || "");
    return { hostId: hostId, isHost: hostId === String(localPeerId || "") };
  }
  function parseSignalColumn(colValues, nowMs) {
    var now = typeof nowMs === "number" ? nowMs : Date.now(), slots = [];
    for (var s = 0; s < MAX_SLOTS; s += 1) {
      var base = s * BLOCK_SIZE;
      var presRaw = (colValues && colValues[base + OFF_PRESENCE]) || "";
      var offRaw = (colValues && colValues[base + OFF_OFFERS]) || "";
      var ansRaw = (colValues && colValues[base + OFF_ANSWERS]) || "";
      var pres = safeJsonParse(presRaw);
      var alive = Boolean(pres && pres.peerId && typeof pres.ts === "number" && (now - pres.ts) < ALIVE_TTL);
      slots.push({
        slot: s, rowStart: 2 + base, presence: pres, alive: alive,
        offersRaw: offRaw, answersRaw: ansRaw,
        offers: offRaw.indexOf(HANDSHAKE_ENC_PREFIX) === 0 ? null : (safeJsonParse(offRaw) || {}),
        answers: ansRaw.indexOf(HANDSHAKE_ENC_PREFIX) === 0 ? null : (safeJsonParse(ansRaw) || {}),
      });
    }
    return slots;
  }
  function claimSlot(slots, myPeerId) {
    var i;
    for (i = 0; i < slots.length; i += 1) if (slots[i].presence && slots[i].presence.peerId === myPeerId) return slots[i].slot;
    for (i = 0; i < slots.length; i += 1) if (!slots[i].alive) return slots[i].slot;
    return -1;
  }
  function cellA1(slotIdx, offset) { return "T" + String(2 + slotIdx * BLOCK_SIZE + offset); }

  function bytesToB64(bytes) {
    var bin = "";
    for (var i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return typeof btoa === "function" ? btoa(bin) : Buffer.from(bytes).toString("base64");
  }
  function b64ToBytes(b64) {
    var bin = typeof atob === "function" ? atob(b64) : Buffer.from(b64, "base64").toString("binary");
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }
  function deriveKey(passphrase, saltStr) {
    var c = typeof globalThis !== "undefined" ? globalThis.crypto : null;
    if (!passphrase || !c || !c.subtle) return Promise.resolve(null);
    var enc = new TextEncoder();
    return c.subtle.importKey("raw", enc.encode(passphrase), { name: "PBKDF2" }, false, ["deriveKey"])
      .then(function (mat) {
        return c.subtle.deriveKey(
          { name: "PBKDF2", salt: enc.encode("waymark-hnd:" + saltStr), iterations: 10000, hash: "SHA-256" },
          mat, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]
        );
      }).catch(function () { return null; });
  }
  function encryptSignal(key, obj) {
    var json = JSON.stringify(obj);
    var c = typeof globalThis !== "undefined" ? globalThis.crypto : null;
    if (!key || !c || !c.subtle) return Promise.resolve(json);
    var iv = c.getRandomValues(new Uint8Array(12));
    return c.subtle.encrypt({ name: "AES-GCM", iv: iv }, key, new TextEncoder().encode(json))
      .then(function (ct) {
        var cBytes = new Uint8Array(ct), packed = new Uint8Array(12 + cBytes.length);
        packed.set(iv, 0); packed.set(cBytes, 12);
        return HANDSHAKE_ENC_PREFIX + bytesToB64(packed);
      });
  }
  function decryptSignal(key, raw) {
    if (!raw || typeof raw !== "string") return Promise.resolve(null);
    if (raw.indexOf(HANDSHAKE_ENC_PREFIX) !== 0) return Promise.resolve(safeJsonParse(raw));
    var c = typeof globalThis !== "undefined" ? globalThis.crypto : null;
    if (!key || !c || !c.subtle) return Promise.resolve(null);
    try {
      var packed = b64ToBytes(raw.slice(HANDSHAKE_ENC_PREFIX.length));
      return c.subtle.decrypt({ name: "AES-GCM", iv: packed.slice(0, 12) }, key, packed.slice(12))
        .then(function (pt) { return safeJsonParse(new TextDecoder().decode(pt)); })
        .catch(function () { return null; });
    } catch (e) { return Promise.resolve(null); }
  }
  function encodePacket(type, payload) { return JSON.stringify({ t: type, p: payload || {} }); }
  function decodePacket(raw) {
    var obj = typeof raw === "string" ? safeJsonParse(raw) : raw;
    return (!obj || typeof obj.t !== "string") ? null : { type: obj.t, payload: obj.p || {} };
  }
  function encodeSnapshot(tick, entities, meta) {
    var out = {
      tick: typeof tick === "number" ? Math.floor(tick) : 0,
      serverTimeMs: (meta && typeof meta.serverTimeMs === "number") ? meta.serverTimeMs : Date.now(),
      entities: (entities && typeof entities === "object") ? entities : {},
    };
    if (meta && meta.visionRoomId) out.visionRoomId = String(meta.visionRoomId);
    if (meta && meta.extra) out.meta = meta.extra;
    return out;
  }
  function decodeSnapshot(payload) {
    if (!payload || typeof payload !== "object") return null;
    return {
      tick: typeof payload.tick === "number" ? Math.floor(payload.tick) : 0,
      serverTimeMs: typeof payload.serverTimeMs === "number" ? payload.serverTimeMs : Date.now(),
      entities: (payload.entities && typeof payload.entities === "object") ? payload.entities : {},
      visionRoomId: payload.visionRoomId ? String(payload.visionRoomId) : "",
      meta: payload.meta || null,
    };
  }
  function isTurnEntry(s) {
    var u = Array.isArray(s && s.urls) ? s.urls.join(",") : String((s && s.urls) || "");
    return /\bturns?:/i.test(u);
  }
  function normalizeIceConfig(iceServers, turnServers) {
    var turn = Array.isArray(turnServers) ? turnServers.filter(isTurnEntry) : [];
    var base = Array.isArray(iceServers) && iceServers.length ? iceServers.slice() : STUN_SERVERS.slice();
    for (var i = 0; i < base.length; i += 1) {
      if (isTurnEntry(base[i]) && turn.indexOf(base[i]) < 0) turn.push(base[i]);
    }
    for (var j = 0; j < turn.length; j += 1) {
      if (base.indexOf(turn[j]) < 0) base.push(turn[j]);
    }
    return { iceServers: base, turnServers: turn };
  }

  function createSession(opts) {
    var o = opts || {};
    var mode = o.mode === "sheet" ? "sheet" : (o.mode === "room" ? "room" : "local");
    var roomId = mode === "sheet" ? extractSheetId(o.roomId) : (mode === "room" ? normalizeQuickCode(o.roomId) : sanitizeRoomCode(o.roomId));
    var peerId = o.peerId || makePeerId();
    var nonce = makePeerId();
    var displayName = String(o.displayName || "Player").slice(0, 20);
    var passphrase = String(o.passphrase || "");
    var waymarkAuth = o.waymarkAuth || null;
    var signal = o.signal || null;
    if (mode === "sheet" && !signal && waymarkAuth && typeof waymarkAuth.createSheetSignalAdapter === "function") {
      signal = waymarkAuth.createSheetSignalAdapter();
    }
    var iceCfg = normalizeIceConfig(o.iceServers, o.turnServers);
    var onStatus = typeof o.onStatus === "function" ? o.onStatus : function () {};
    var onPeers = typeof o.onPeers === "function" ? o.onPeers : function () {};
    var onHost = typeof o.onHost === "function" ? o.onHost : function () {};
    var onPacket = typeof o.onPacket === "function" ? o.onPacket : function () {};

    var active = false, mySlot = -1, lastHeartbeat = 0, polling = false;
    var pollTimer = null, pingTimer = null, hndKey = null, bc = null;
    var statusText = "READY", lastError = "", isHost = true, hostId = peerId;
    var connectionType = mode === "local" ? "local" : "direct";
    var myOffers = {}, myAnswers = {}, peers = new Map();
    var relayTried = {}, discTimers = {};

    function emitStatus(text, err) {
      statusText = text;
      if (err !== undefined) lastError = String(err || "");
      onStatus(getSnapshot());
    }
    function connectedPeerIds() {
      var out = [];
      peers.forEach(function (pr, pid) { if (pr.state === "connected") out.push(pid); });
      return out;
    }
    function updateElection() {
      var res = electHost(peerId, connectedPeerIds());
      var changed = res.isHost !== isHost || res.hostId !== hostId;
      isHost = res.isHost; hostId = res.hostId;
      if (changed) onHost(isHost, hostId);
    }
    function emitPeers() {
      updateElection();
      var list = [];
      peers.forEach(function (pr) {
        if (pr.state === "connected" || pr.state === "connecting") {
          list.push({ id: pr.id, name: pr.name, state: pr.state, rttMs: pr.rttMs || 0, connectionType: pr.connectionType || connectionType });
        }
      });
      onPeers(list);
      onStatus(getSnapshot());
    }
    function getSnapshot() {
      var conn = 0, bestRtt = 0, anyRelay = false;
      peers.forEach(function (pr) {
        if (pr.state === "connected") {
          conn += 1;
          if (pr.connectionType === "relay") anyRelay = true;
          if (!bestRtt || (pr.rttMs && pr.rttMs < bestRtt)) bestRtt = pr.rttMs || 0;
        }
      });
      var effType = mode === "local" ? "local" : (anyRelay ? "relay" : connectionType);
      return {
        active: active, mode: mode, roomId: roomId, peerId: peerId, displayName: displayName,
        isHost: isHost, hostId: hostId, slot: mySlot, connectedCount: conn,
        rttMs: bestRtt, status: statusText, lastError: lastError,
        connectionType: effType, hasTurn: iceCfg.turnServers.length > 0, hasWaymarkAuth: Boolean(waymarkAuth),
      };
    }

    function handleIncoming(fromPeerId, raw) {
      var pkt = decodePacket(raw);
      if (!pkt) return;
      var pr = peers.get(fromPeerId);
      if (pr) pr.lastSeen = Date.now();
      if (pkt.type === MSG.PING) { sendTo(fromPeerId, MSG.PONG, { ts: pkt.payload.ts }, true); return; }
      if (pkt.type === MSG.PONG) {
        if (pr && typeof pkt.payload.ts === "number") {
          pr.rttMs = Math.max(0, Math.round(Date.now() - pkt.payload.ts));
          emitStatus(statusText);
        }
        return;
      }
      if (pkt.type === MSG.PRESENCE) {
        if (!pr) {
          pr = { id: fromPeerId, name: String(pkt.payload.name || "Friend").slice(0, 20), nonce: pkt.payload.nonce || "", state: "connected", pc: null, rel: null, fast: null, rttMs: 1, lastSeen: Date.now(), connectionType: mode === "local" ? "local" : "direct" };
          peers.set(fromPeerId, pr);
          emitPeers();
        } else {
          pr.name = String(pkt.payload.name || pr.name).slice(0, 20);
          pr.state = "connected";
        }
        if (pkt.payload.reply && bc) {
          bc.postMessage({ from: peerId, to: fromPeerId, raw: encodePacket(MSG.PRESENCE, { name: displayName, nonce: nonce, reply: false }) });
        }
        return;
      }
      if (pkt.type === MSG.BYE) { closePeer(fromPeerId); return; }
      onPacket(fromPeerId, pkt.type, pkt.payload);
    }

    function sendTo(targetPeerId, type, payload, fast) {
      if (!active) return false;
      var raw = encodePacket(type, payload);
      if (mode === "local" && bc) { bc.postMessage({ from: peerId, to: targetPeerId, raw: raw }); return true; }
      var pr = peers.get(targetPeerId);
      if (!pr || pr.state !== "connected") return false;
      var ch = (fast && pr.fast && pr.fast.readyState === "open") ? pr.fast : pr.rel;
      if (ch && ch.readyState === "open") { try { ch.send(raw); return true; } catch (e) { return false; } }
      return false;
    }
    function broadcast(type, payload, fast) {
      if (!active) return 0;
      var raw = encodePacket(type, payload);
      if (mode === "local" && bc) { bc.postMessage({ from: peerId, to: "*", raw: raw }); return connectedPeerIds().length; }
      var sent = 0;
      peers.forEach(function (pr) {
        if (pr.state !== "connected") return;
        var ch = (fast && pr.fast && pr.fast.readyState === "open") ? pr.fast : pr.rel;
        if (ch && ch.readyState === "open") { try { ch.send(raw); sent += 1; } catch (e) {} }
      });
      return sent;
    }
    function clearDiscTimer(pid) { if (discTimers[pid]) { clearTimeout(discTimers[pid]); delete discTimers[pid]; } }
    function closePeer(pid) {
      clearDiscTimer(pid);
      var pr = peers.get(pid);
      if (!pr) return;
      try { if (pr.rel) pr.rel.close(); } catch (e) {}
      try { if (pr.fast) pr.fast.close(); } catch (e) {}
      try { if (pr.pc) pr.pc.close(); } catch (e) {}
      peers.delete(pid);
      emitPeers();
    }
    function detectConnType(pr) {
      if (!pr || !pr.pc || typeof pr.pc.getStats !== "function") return;
      pr.pc.getStats().then(function (stats) {
        if (!stats || !stats.forEach) return;
        var pair = null, cands = {};
        stats.forEach(function (rep) {
          if (rep.type === "local-candidate" || rep.type === "remote-candidate") cands[rep.id] = rep;
          else if (rep.type === "candidate-pair" && (rep.nominated || rep.state === "succeeded") && (!pair || rep.nominated)) pair = rep;
        });
        if (!pair) return;
        var loc = cands[pair.localCandidateId], rem = cands[pair.remoteCandidateId];
        var isRelay = (loc && loc.candidateType === "relay") || (rem && rem.candidateType === "relay");
        pr.connectionType = isRelay ? "relay" : "direct";
        connectionType = isRelay ? "relay" : "direct";
        emitStatus(isRelay ? "RELAY CO-OP" : "LIVE CO-OP");
      }).catch(function () {});
    }
    function wireDataChannel(pid, dc, kind) {
      var pr = peers.get(pid);
      if (!pr) return;
      pr[kind] = dc;
      dc.onopen = function () {
        if (kind === "rel") {
          clearDiscTimer(pid);
          pr.state = "connected";
          emitStatus(pr.connectionType === "relay" ? "RELAY CO-OP" : "LIVE CO-OP", "");
          emitPeers();
          sendTo(pid, MSG.PRESENCE, { name: displayName, nonce: nonce, reply: false }, false);
          detectConnType(pr);
        }
      };
      dc.onclose = function () { if (kind === "rel") closePeer(pid); };
      dc.onmessage = function (ev) { if (typeof ev.data === "string") handleIncoming(pid, ev.data); };
    }
    function waitIceComplete(pc) {
      if (pc.iceGatheringState === "complete") return Promise.resolve();
      return new Promise(function (resolve) {
        var done = false;
        var finish = function () { if (!done) { done = true; resolve(); } };
        var timer = setTimeout(finish, ICE_WAIT_MS);
        pc.onicegatheringstatechange = function () {
          if (pc.iceGatheringState === "complete") { clearTimeout(timer); finish(); }
        };
      });
    }
    function handleIceFailure(target, isInitiator) {
      var pid = target.peerId;
      clearDiscTimer(pid);
      if (iceCfg.turnServers.length > 0 && !relayTried[pid]) {
        relayTried[pid] = true;
        closePeer(pid);
        emitStatus("RETRYING RELAY...", "Trying relay server for " + (target.name || pid) + "...");
        if (isInitiator) createOfferFor(target, true);
        return;
      }
      emitStatus("NETWORK BLOCKED", "Direct link blocked by network firewall. Use same Wi-Fi or add a Relay (TURN) server in Advanced.");
      closePeer(pid);
    }
    function watchPeerState(pc, target, isInitiator) {
      var pid = target.peerId;
      var onState = function () {
        var st = pc.connectionState || pc.iceConnectionState || "";
        if (st === "failed") handleIceFailure(target, isInitiator);
        else if (st === "disconnected") {
          if (!discTimers[pid]) discTimers[pid] = setTimeout(function () { handleIceFailure(target, isInitiator); }, RELAY_RETRY_DELAY_MS);
        } else if (st === "connected" || st === "completed") clearDiscTimer(pid);
        else if (st === "closed") closePeer(pid);
      };
      pc.onconnectionstatechange = onState;
      pc.oniceconnectionstatechange = onState;
    }

    function createOfferFor(target, relayOnly) {
      if (typeof RTCPeerConnection !== "function") { emitStatus("NO WEBRTC", "Browser does not support live co-op."); return Promise.resolve(); }
      var cfg = relayOnly ? { iceServers: iceCfg.turnServers, iceTransportPolicy: "relay" } : { iceServers: iceCfg.iceServers };
      var pc = new RTCPeerConnection(cfg);
      var pr = { id: target.peerId, name: target.name || "Friend", nonce: target.nonce || "", state: "connecting", pc: pc, rel: null, fast: null, rttMs: 0, lastSeen: Date.now(), connectionType: relayOnly ? "relay" : "direct" };
      peers.set(target.peerId, pr);
      watchPeerState(pc, target, true);
      wireDataChannel(target.peerId, pc.createDataChannel("b2e-rel", { ordered: true }), "rel");
      wireDataChannel(target.peerId, pc.createDataChannel("b2e-fast", { ordered: false, maxRetransmits: 0 }), "fast");
      return pc.createOffer()
        .then(function (offer) { return pc.setLocalDescription(offer); })
        .then(function () { return waitIceComplete(pc); })
        .then(function () {
          myOffers[target.peerId] = { sdp: pc.localDescription.sdp, type: "offer", ts: Date.now(), nonce: nonce, relay: Boolean(relayOnly) };
          return encryptSignal(hndKey, myOffers);
        })
        .then(function (encVal) { return signal.writeCell(roomId, cellA1(mySlot, OFF_OFFERS), encVal); })
        .catch(function (err) { emitStatus("SIGNAL ERR", err && err.message ? err.message : String(err)); });
    }
    function handleRemoteOffer(remote, offerObj) {
      if (!offerObj || !offerObj.sdp || typeof RTCPeerConnection !== "function") return Promise.resolve();
      var existing = peers.get(remote.peerId);
      if (existing && existing.state === "connected" && existing.nonce === remote.nonce && !offerObj.relay) return Promise.resolve();
      if (existing && existing.lastOfferTs === offerObj.ts) return Promise.resolve();
      if (existing) closePeer(remote.peerId);
      var relayOnly = Boolean(offerObj.relay && iceCfg.turnServers.length > 0);
      var cfg = relayOnly ? { iceServers: iceCfg.turnServers, iceTransportPolicy: "relay" } : { iceServers: iceCfg.iceServers };
      var pc = new RTCPeerConnection(cfg);
      var pr = { id: remote.peerId, name: remote.name || "Friend", nonce: remote.nonce || "", state: "connecting", pc: pc, rel: null, fast: null, rttMs: 0, lastSeen: Date.now(), connectionType: relayOnly ? "relay" : "direct", lastOfferTs: offerObj.ts || 0 };
      peers.set(remote.peerId, pr);
      pc.ondatachannel = function (ev) {
        wireDataChannel(remote.peerId, ev.channel, ev.channel.label === "b2e-fast" ? "fast" : "rel");
      };
      watchPeerState(pc, remote, false);
      return pc.setRemoteDescription({ type: "offer", sdp: offerObj.sdp })
        .then(function () { return pc.createAnswer(); })
        .then(function (ans) { return pc.setLocalDescription(ans); })
        .then(function () { return waitIceComplete(pc); })
        .then(function () {
          myAnswers[remote.peerId] = { sdp: pc.localDescription.sdp, type: "answer", ts: Date.now(), nonce: nonce };
          return encryptSignal(hndKey, myAnswers);
        })
        .then(function (encVal) { return signal.writeCell(roomId, cellA1(mySlot, OFF_ANSWERS), encVal); })
        .catch(function (err) { emitStatus("SIGNAL ERR", err && err.message ? err.message : String(err)); });
    }
    function pollSignal() {
      if (!active || mode === "local" || !signal || polling) return Promise.resolve();
      polling = true;
      return signal.readRange(roomId, SIG_RANGE).then(function (rows) {
        var col = [];
        for (var i = 0; i < MAX_SLOTS * BLOCK_SIZE; i += 1) col.push(rows && rows[i] && rows[i][0] ? String(rows[i][0]) : "");
        var slots = parseSignalColumn(col, Date.now());
        if (mySlot < 0) {
          mySlot = claimSlot(slots, peerId);
          if (mySlot < 0) { emitStatus("ROOM FULL", "All 8 player slots are occupied."); return null; }
        }
        var now = Date.now(), work = Promise.resolve();
        if (now - lastHeartbeat > HEART_MS) {
          lastHeartbeat = now;
          var presJson = JSON.stringify({ peerId: peerId, name: displayName, nonce: nonce, ts: now });
          work = work.then(function () { return signal.writeCell(roomId, cellA1(mySlot, OFF_PRESENCE), presJson); });
        }
        for (var s = 0; s < slots.length; s += 1) {
          (function (sl) {
            if (!sl.alive || sl.slot === mySlot) return;
            var rem = sl.presence;
            if (!rem || rem.peerId === peerId) return;
            var weInitiate = peerId < rem.peerId;
            work = work.then(function () {
              if (weInitiate) {
                var pr = peers.get(rem.peerId);
                if (!pr) return createOfferFor(rem, Boolean(relayTried[rem.peerId]));
                if (pr.state === "connecting" && sl.answersRaw) {
                  return decryptSignal(hndKey, sl.answersRaw).then(function (ansMap) {
                    var ans = ansMap && ansMap[peerId];
                    if (ans && ans.sdp && pr.pc && pr.pc.signalingState === "have-local-offer") {
                      return pr.pc.setRemoteDescription({ type: "answer", sdp: ans.sdp });
                    }
                  });
                }
              } else if (sl.offersRaw) {
                return decryptSignal(hndKey, sl.offersRaw).then(function (offMap) {
                  var off = offMap && offMap[peerId];
                  if (off && off.sdp) return handleRemoteOffer(rem, off);
                });
              }
            });
          })(slots[s]);
        }
        return work.then(function () {
          if (connectedPeerIds().length === 0 && statusText !== "RETRYING RELAY...") emitStatus("WAITING FOR FRIENDS");
        });
      }).catch(function (err) { emitStatus("SIGNAL ERR", err && err.message ? err.message : String(err)); })
        .then(function () { polling = false; });
    }
    function start() {
      if (active) return Promise.resolve(getSnapshot());
      if (mode === "sheet" && !roomId) { emitStatus("CHECK LINK", "Paste a valid Google Sheet link or ID."); return Promise.resolve(getSnapshot()); }
      if (mode !== "local" && !signal) { emitStatus("SIGN IN REQ", mode === "sheet" ? "Sign in with Waymark to use Google Sheet rooms." : "Room signaling unavailable."); return Promise.resolve(getSnapshot()); }
      active = true; lastError = "";
      if (mode === "local") {
        if (typeof BroadcastChannel !== "function") { active = false; emitStatus("UNAVAILABLE", "Same-device relay unavailable."); return Promise.resolve(getSnapshot()); }
        bc = new BroadcastChannel("b2e-coop-" + roomId);
        bc.onmessage = function (ev) {
          var d = ev && ev.data;
          if (!d || d.from === peerId || (d.to && d.to !== "*" && d.to !== peerId)) return;
          handleIncoming(d.from, d.raw);
        };
        bc.postMessage({ from: peerId, to: "*", raw: encodePacket(MSG.PRESENCE, { name: displayName, nonce: nonce, reply: true }) });
        pingTimer = setInterval(function () {
          var now = Date.now();
          peers.forEach(function (pr, pid) { if (now - pr.lastSeen > 8000) closePeer(pid); else sendTo(pid, MSG.PING, { ts: now }, true); });
        }, 2500);
        emitStatus("WAITING FOR FRIENDS"); emitPeers();
        return Promise.resolve(getSnapshot());
      }
      emitStatus("CONNECTING...");
      var pollMs = mode === "room" ? ROOM_POLL_MS : SHEET_POLL_MS;
      return deriveKey(passphrase, roomId).then(function (key) {
        hndKey = key;
        return pollSignal();
      }).then(function () {
        if (!active) return getSnapshot();
        pollTimer = setInterval(pollSignal, pollMs);
        pingTimer = setInterval(function () {
          var now = Date.now();
          peers.forEach(function (pr, pid) { if (pr.state === "connected") sendTo(pid, MSG.PING, { ts: now }, true); });
        }, 3000);
        return getSnapshot();
      });
    }
    function stop() {
      if (!active) return;
      if (mode === "local" && bc) {
        try { bc.postMessage({ from: peerId, to: "*", raw: encodePacket(MSG.BYE, {}) }); } catch (e) {}
        try { bc.close(); } catch (e) {}
        bc = null;
      }
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      var ids = [];
      peers.forEach(function (_v, k) { ids.push(k); });
      for (var i = 0; i < ids.length; i += 1) closePeer(ids[i]);
      active = false; mySlot = -1; relayTried = {};
      emitStatus("READY", "");
    }
    return {
      start: start, stop: stop, broadcast: broadcast, sendTo: sendTo, getSnapshot: getSnapshot,
      getPeerId: function () { return peerId; }, isHost: function () { return isHost; }, isActive: function () { return active; },
    };
  }

  return {
    STUN_SERVERS: STUN_SERVERS, SIG_COL: SIG_COL, SIG_RANGE: SIG_RANGE, BLOCK_SIZE: BLOCK_SIZE,
    MAX_SLOTS: MAX_SLOTS, ALIVE_TTL: ALIVE_TTL, HANDSHAKE_ENC_PREFIX: HANDSHAKE_ENC_PREFIX,
    MSG: MSG, makePeerId: makePeerId, extractSheetId: extractSheetId,
    sanitizeRoomCode: sanitizeRoomCode, normalizeQuickCode: normalizeQuickCode,
    electHost: electHost, parseSignalColumn: parseSignalColumn, claimSlot: claimSlot,
    cellA1: cellA1, encodePacket: encodePacket, decodePacket: decodePacket,
    encodeSnapshot: encodeSnapshot, decodeSnapshot: decodeSnapshot,
    normalizeIceConfig: normalizeIceConfig, createSession: createSession,
  };
});
