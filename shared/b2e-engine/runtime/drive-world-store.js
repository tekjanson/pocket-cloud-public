(function (root, factory) {
  var api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.B2eDriveWorldStore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";

  // WebView 74 safe: ES5-compatible syntax only.
  // Optional Google Drive cold-storage JSON world/chunk snapshot persistence:
  //   - Elected-host-only Drive writes on checkpoint/unload
  //   - Versioned revisions with deterministic FNV-1a checksum & conflict guard
  //   - Automatic local storage / in-memory fallback when offline or signed out
  // Strictly for JSON world/chunk state — NOT for Drive skinning/content packs.

  var SCHEMA_VERSION = 1;
  var DEFAULT_FOLDER_NAME = "B2E Engine World Snapshots";
  var DEFAULT_MAX_REVISIONS = 5;
  var DEFAULT_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
  var DEFAULT_DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
  var DEFAULT_DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";

  function sanitizeId(raw, fallback) {
    var clean = String(raw || "").trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
    return clean || String(fallback || "default");
  }

  function canonicalize(val) {
    if (val === null || val === undefined || typeof val !== "object") return val;
    if (Array.isArray(val)) return val.map(canonicalize);
    var keys = Object.keys(val).sort(), out = {}, i;
    for (i = 0; i < keys.length; i += 1) if (val[keys[i]] !== undefined) out[keys[i]] = canonicalize(val[keys[i]]);
    return out;
  }

  function canonicalStringify(val) { return JSON.stringify(canonicalize(val)); }

  function toHex8(num) {
    var h = (num >>> 0).toString(16);
    while (h.length < 8) h = "0" + h;
    return h;
  }

  function computeChecksum(val) {
    var str = typeof val === "string" ? val : canonicalStringify(val);
    var h1 = 0x811c9dc5, h2 = 0x01000193, i;
    for (i = 0; i < str.length; i += 1) {
      var c = str.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul ? Math.imul(h1, 0x01000193) : ((h1 * 0x01000193) | 0);
      h2 ^= (c + i) & 0xff;
      h2 = Math.imul ? Math.imul(h2, 0x85ebca6b) : ((h2 * 0x85ebca6b) | 0);
    }
    return toHex8(h1) + toHex8(h2);
  }

  function byteLengthUtf8(str) {
    var s = String(str || "");
    if (typeof Buffer === "function" && typeof Buffer.byteLength === "function") return Buffer.byteLength(s, "utf8");
    var bytes = 0, i;
    for (i = 0; i < s.length; i += 1) {
      var code = s.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code < 0xd800 || code >= 0xe000) bytes += 3;
      else { i += 1; bytes += 4; }
    }
    return bytes;
  }

  function buildChunkFileName(worldId, chunkId, revision) {
    var r = typeof revision === "number" && revision > 0 ? ("__r" + String(Math.floor(revision))) : "";
    return "b2e-world-" + sanitizeId(worldId, "world") + "__chunk-" + sanitizeId(chunkId, "main") + r + ".json";
  }

  function createMemoryStorage() {
    var map = new Map();
    return {
      getItem: function (k) { return map.has(k) ? map.get(k) : null; },
      setItem: function (k, v) { map.set(k, String(v)); },
      removeItem: function (k) { map.delete(k); },
    };
  }

  function escapeDriveQuery(val) { return String(val || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'"); }

  function buildMultipartBody(boundary, meta, jsonBody) {
    return "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" +
      JSON.stringify(meta) + "\r\n--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" +
      jsonBody + "\r\n--" + boundary + "--";
  }

  function createWorldStore(opts) {
    var o = opts || {};
    var worldId = sanitizeId(o.worldId, "default-world");
    var engineVersion = String(o.engineVersion || "1.1.0");
    var auth = o.auth || null;
    var isHostFn = typeof o.isHost === "function" ? o.isHost : function () { return true; };
    var getPeerIdFn = typeof o.getPeerId === "function" ? o.getPeerId : function () { return "local"; };
    var folderName = String(o.folderName || DEFAULT_FOLDER_NAME);
    var folderId = o.folderId ? String(o.folderId) : "";
    var maxRevisions = typeof o.maxRevisions === "number" && o.maxRevisions >= 1 ? Math.floor(o.maxRevisions) : DEFAULT_MAX_REVISIONS;
    var maxPayloadBytes = typeof o.maxPayloadBytes === "number" && o.maxPayloadBytes > 0 ? Math.floor(o.maxPayloadBytes) : DEFAULT_MAX_PAYLOAD_BYTES;
    var driveApiBase = String(o.driveApiBase || (auth && auth.apiBase) || DEFAULT_DRIVE_API_BASE).replace(/\/+$/, "");
    var driveUploadBase = String(o.driveUploadBase || (auth && auth.uploadBase) || DEFAULT_DRIVE_UPLOAD_BASE).replace(/\/+$/, "");
    var storage = o.storage || ((root && root.localStorage) ? root.localStorage : createMemoryStorage());

    var keyPrefix = "b2e.world." + worldId + ".chunk.";
    var lastError = "", fileIdByChunk = {}, dirtySet = {};

    function getFetch() {
      if (typeof o.fetchImpl === "function") return o.fetchImpl;
      return (root && typeof root.fetch === "function") ? root.fetch.bind(root) : null;
    }

    function readLocalRecord(chunkId) {
      var cid = sanitizeId(chunkId, "main");
      try {
        var raw = storage.getItem(keyPrefix + cid);
        if (!raw) return { latest: null, revisions: [], dirtyLocal: false, fileId: "" };
        var parsed = JSON.parse(raw);
        return {
          latest: parsed.latest || null,
          revisions: Array.isArray(parsed.revisions) ? parsed.revisions : [],
          dirtyLocal: Boolean(parsed.dirtyLocal),
          fileId: parsed.fileId ? String(parsed.fileId) : "",
        };
      } catch (e) { return { latest: null, revisions: [], dirtyLocal: false, fileId: "" }; }
    }

    function writeLocalRecord(chunkId, rec) {
      var cid = sanitizeId(chunkId, "main");
      var stored = {
        latest: rec.latest || null,
        revisions: Array.isArray(rec.revisions) ? rec.revisions.slice(-maxRevisions) : [],
        dirtyLocal: Boolean(rec.dirtyLocal),
        fileId: rec.fileId ? String(rec.fileId) : "",
      };
      storage.setItem(keyPrefix + cid, JSON.stringify(stored));
      if (stored.fileId) fileIdByChunk[cid] = stored.fileId;
      if (stored.dirtyLocal) dirtySet[cid] = true; else delete dirtySet[cid];
      return stored;
    }

    function verifyEnvelope(env) {
      return Boolean(env && typeof env === "object" && env.state !== undefined && env.checksum && computeChecksum(env.state) === String(env.checksum));
    }

    function makeEnvelope(cid, parentRev, rawStateJson, checksum, reason) {
      return {
        schemaVersion: SCHEMA_VERSION, engineVersion: engineVersion, worldId: worldId, chunkId: cid,
        revision: parentRev + 1, parentRevision: parentRev, savedAt: new Date().toISOString(),
        savedByPeerId: String(getPeerIdFn() || "local"), reason: String(reason || "checkpoint"),
        checksum: checksum, state: JSON.parse(rawStateJson),
      };
    }

    function authFetch(url, init) {
      if (auth && typeof auth.fetchAuthorized === "function") return auth.fetchAuthorized(url, init);
      var f = getFetch();
      if (!f) return Promise.reject(new Error("fetch unavailable"));
      var tokPromise = (auth && typeof auth.ensureToken === "function") ? auth.ensureToken() : Promise.resolve(null);
      return tokPromise.then(function (tok) {
        if (!tok) { var err = new Error("Drive auth token unavailable"); err.code = "AUTH_REQUIRED"; throw err; }
        var nextInit = Object.assign({}, init || {});
        nextInit.headers = Object.assign({}, nextInit.headers || {}, { Authorization: "Bearer " + tok });
        return f(url, nextInit);
      });
    }

    function hasAuthToken() {
      if (!auth) return Promise.resolve(false);
      if (typeof auth.ensureToken === "function") return auth.ensureToken().then(Boolean).catch(function () { return false; });
      if (typeof auth.getCachedToken === "function") return Promise.resolve(Boolean(auth.getCachedToken()));
      return Promise.resolve(false);
    }

    function ensureFolder() {
      if (folderId) return Promise.resolve(folderId);
      var q = "name = '" + escapeDriveQuery(folderName) + "' and mimeType = 'application/vnd.google-apps.folder' and trashed = false";
      var listUrl = driveApiBase + "/files?q=" + encodeURIComponent(q) + "&fields=" + encodeURIComponent("files(id,name)") + "&pageSize=5";
      return authFetch(listUrl, { method: "GET" }).then(function (r) {
        if (!r || !r.ok) throw new Error("Drive folder lookup HTTP " + String(r ? r.status : 0));
        return r.json();
      }).then(function (d) {
        if (d && Array.isArray(d.files) && d.files.length && d.files[0].id) { folderId = String(d.files[0].id); return folderId; }
        return authFetch(driveApiBase + "/files?fields=id", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: folderName, mimeType: "application/vnd.google-apps.folder", appProperties: { b2eStore: "world-snapshots" } }),
        }).then(function (cr) {
          if (!cr || !cr.ok) throw new Error("Drive folder create HTTP " + String(cr ? cr.status : 0));
          return cr.json();
        }).then(function (cd) {
          if (!cd || !cd.id) throw new Error("Drive folder create missing id");
          folderId = String(cd.id);
          return folderId;
        });
      });
    }

    function findRemoteChunkFile(cid) {
      if (fileIdByChunk[cid]) return Promise.resolve(fileIdByChunk[cid]);
      var q = "appProperties has { key='b2eWorldId' and value='" + escapeDriveQuery(worldId) + "' } and appProperties has { key='b2eChunkId' and value='" + escapeDriveQuery(cid) + "' } and trashed = false";
      var url = driveApiBase + "/files?q=" + encodeURIComponent(q) + "&fields=" + encodeURIComponent("files(id,name,appProperties,modifiedTime)") + "&pageSize=5";
      return authFetch(url, { method: "GET" }).then(function (r) {
        if (!r || !r.ok) return "";
        return r.json().then(function (d) {
          if (d && Array.isArray(d.files) && d.files.length && d.files[0].id) { fileIdByChunk[cid] = String(d.files[0].id); return fileIdByChunk[cid]; }
          return "";
        });
      }).catch(function () { return ""; });
    }

    function uploadEnvelopeToDrive(cid, envelope, existingFileId) {
      var jsonBody = JSON.stringify(envelope);
      var appProps = { b2eWorldId: worldId, b2eChunkId: cid, b2eRevision: String(envelope.revision), b2eChecksum: String(envelope.checksum) };
      return ensureFolder().then(function (fid) {
        if (existingFileId) {
          var patchUrl = driveUploadBase + "/files/" + encodeURIComponent(existingFileId) + "?uploadType=media&fields=id,modifiedTime";
          return authFetch(patchUrl, { method: "PATCH", headers: { "Content-Type": "application/json; charset=UTF-8" }, body: jsonBody }).then(function (r) {
            if (!r || !r.ok) throw new Error("Drive patch HTTP " + String(r ? r.status : 0));
            return r.json().then(function (d) {
              var outId = (d && d.id) ? String(d.id) : existingFileId;
              authFetch(driveApiBase + "/files/" + encodeURIComponent(outId), { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ appProperties: appProps }) }).catch(function () {});
              return outId;
            });
          });
        }
        var boundary = "b2e_snap_" + String(Date.now());
        var body = buildMultipartBody(boundary, { name: buildChunkFileName(worldId, cid, 0), mimeType: "application/json", parents: [fid], appProperties: appProps }, jsonBody);
        return authFetch(driveUploadBase + "/files?uploadType=multipart&fields=id,modifiedTime", {
          method: "POST", headers: { "Content-Type": "multipart/related; boundary=" + boundary }, body: body,
        }).then(function (r) {
          if (!r || !r.ok) throw new Error("Drive create HTTP " + String(r ? r.status : 0));
          return r.json().then(function (d) { if (!d || !d.id) throw new Error("Drive create missing id"); return String(d.id); });
        });
      });
    }

    function saveChunk(chunkId, state, saveOpts) {
      var sOpts = saveOpts || {}, cid = sanitizeId(chunkId, "main"), localOnly = Boolean(sOpts.localOnly);
      if (!localOnly && !isHostFn()) return Promise.resolve({ ok: false, skipped: true, reason: "not-host", chunkId: cid });
      var rawStateJson = "";
      try { rawStateJson = JSON.stringify(state); } catch (e) { return Promise.resolve({ ok: false, reason: "serialize-error", chunkId: cid, error: String((e && e.message) || e) }); }
      if (byteLengthUtf8(rawStateJson) > maxPayloadBytes) return Promise.resolve({ ok: false, reason: "payload-too-large", chunkId: cid, maxPayloadBytes: maxPayloadBytes });

      var checksum = computeChecksum(state), rec = readLocalRecord(cid), currentRev = rec.latest ? (Number(rec.latest.revision) || 0) : 0;
      if (sOpts.expectedRevision !== undefined && sOpts.expectedRevision !== null && currentRev !== Number(sOpts.expectedRevision)) {
        return Promise.resolve({ ok: false, conflict: true, reason: "revision-conflict", chunkId: cid, expectedRevision: Number(sOpts.expectedRevision), actualRevision: currentRev });
      }
      if (!sOpts.force && rec.latest && rec.latest.checksum === checksum && (!rec.dirtyLocal || localOnly)) {
        return Promise.resolve({ ok: true, unchanged: true, source: rec.dirtyLocal ? "local-fallback" : "cached", chunkId: cid, revision: currentRev, checksum: checksum, envelope: rec.latest });
      }

      var envelope = makeEnvelope(cid, currentRev, rawStateJson, checksum, sOpts.reason || "checkpoint");
      var savedLocal = writeLocalRecord(cid, { latest: envelope, revisions: rec.revisions.concat([envelope]), dirtyLocal: !localOnly, fileId: rec.fileId || fileIdByChunk[cid] || "" });
      if (localOnly) return Promise.resolve({ ok: true, source: "local-only", chunkId: cid, revision: envelope.revision, checksum: checksum, envelope: envelope });

      return hasAuthToken().then(function (signedIn) {
        if (!signedIn) return { ok: true, source: "local-fallback", dirtyLocal: true, chunkId: cid, revision: envelope.revision, checksum: checksum, envelope: envelope };
        var knownId = savedLocal.fileId || fileIdByChunk[cid] || "";
        return (knownId ? Promise.resolve(knownId) : findRemoteChunkFile(cid))
          .then(function (existingId) { return uploadEnvelopeToDrive(cid, envelope, existingId); })
          .then(function (newFileId) {
            lastError = "";
            writeLocalRecord(cid, { latest: envelope, revisions: savedLocal.revisions, dirtyLocal: false, fileId: newFileId });
            return { ok: true, source: "drive", dirtyLocal: false, chunkId: cid, revision: envelope.revision, checksum: checksum, fileId: newFileId, envelope: envelope };
          })
          .catch(function (err) {
            lastError = String((err && err.message) || err);
            return { ok: true, source: "local-fallback", dirtyLocal: true, chunkId: cid, revision: envelope.revision, checksum: checksum, error: lastError, envelope: envelope };
          });
      });
    }

    function saveCheckpoint(chunksMap, cpOpts) {
      var map = chunksMap || {}, keys = Object.keys(map), results = {}, chain = Promise.resolve();
      var optsCopy = Object.assign({}, cpOpts || {}, { reason: (cpOpts && cpOpts.reason) || "checkpoint" });
      keys.forEach(function (cid) {
        chain = chain.then(function () { return saveChunk(cid, map[cid], optsCopy).then(function (r) { results[cid] = r; }); });
      });
      return chain.then(function () { return { ok: true, results: results }; });
    }

    function saveOnUnload(chunkId, state) {
      var cid = sanitizeId(chunkId, "main");
      if (!isHostFn()) return { ok: false, skipped: true, reason: "not-host", chunkId: cid };
      var rec = readLocalRecord(cid), currentRev = rec.latest ? (Number(rec.latest.revision) || 0) : 0;
      var checksum = computeChecksum(state);
      var envelope = makeEnvelope(cid, currentRev, JSON.stringify(state), checksum, "unload");
      writeLocalRecord(cid, { latest: envelope, revisions: rec.revisions.concat([envelope]), dirtyLocal: true, fileId: rec.fileId || fileIdByChunk[cid] || "" });

      var tok = (auth && typeof auth.getCachedToken === "function") ? auth.getCachedToken() : null;
      var f = getFetch(), fid = rec.fileId || fileIdByChunk[cid] || "", keepaliveSent = false;
      if (tok && f && fid) {
        try {
          f(driveUploadBase + "/files/" + encodeURIComponent(fid) + "?uploadType=media", {
            method: "PATCH", keepalive: true,
            headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json; charset=UTF-8" },
            body: JSON.stringify(envelope),
          }).catch(function () {});
          keepaliveSent = true;
        } catch (e) {}
      }
      return { ok: true, source: keepaliveSent ? "local+keepalive" : "local-fallback", keepaliveSent: keepaliveSent, chunkId: cid, revision: envelope.revision, checksum: checksum, envelope: envelope };
    }

    function attachLifecycleHooks(hookOpts) {
      var getDirtyChunks = (hookOpts && typeof hookOpts.getDirtyChunks === "function") ? hookOpts.getDirtyChunks : function () { return {}; };
      if (!root || typeof root.addEventListener !== "function") return function () {};
      function flushAll() {
        if (!isHostFn()) return;
        var chunks = getDirtyChunks() || {}, keys = Object.keys(chunks), i;
        for (i = 0; i < keys.length; i += 1) saveOnUnload(keys[i], chunks[keys[i]]);
      }
      function onVis() { if (root.document && root.document.visibilityState === "hidden") flushAll(); }
      root.addEventListener("pagehide", flushAll);
      if (root.document && typeof root.document.addEventListener === "function") root.document.addEventListener("visibilitychange", onVis);
      return function detach() {
        if (typeof root.removeEventListener === "function") root.removeEventListener("pagehide", flushAll);
        if (root.document && typeof root.document.removeEventListener === "function") root.document.removeEventListener("visibilitychange", onVis);
      };
    }

    function loadChunk(chunkId, loadOpts) {
      var lOpts = loadOpts || {}, cid = sanitizeId(chunkId, "main"), localRec = readLocalRecord(cid);
      var targetRev = lOpts.revision !== undefined && lOpts.revision !== null ? Number(lOpts.revision) : null;
      var localCandidate = localRec.latest, i;
      if (targetRev !== null) {
        localCandidate = null;
        for (i = 0; i < localRec.revisions.length; i += 1) if (Number(localRec.revisions[i].revision) === targetRev) { localCandidate = localRec.revisions[i]; break; }
      }
      if (lOpts.localOnly || targetRev !== null) {
        return Promise.resolve((localCandidate && verifyEnvelope(localCandidate))
          ? { ok: true, source: "local", chunkId: cid, revision: localCandidate.revision, envelope: localCandidate, state: localCandidate.state }
          : { ok: false, reason: localCandidate ? "checksum-mismatch" : "not-found", chunkId: cid });
      }
      return hasAuthToken().then(function (signedIn) {
        if (!signedIn) {
          return (localCandidate && verifyEnvelope(localCandidate))
            ? { ok: true, source: "local-fallback", chunkId: cid, revision: localCandidate.revision, envelope: localCandidate, state: localCandidate.state }
            : { ok: false, reason: localCandidate ? "checksum-mismatch" : "not-found", chunkId: cid };
        }
        return findRemoteChunkFile(cid).then(function (fid) {
          if (!fid) return null;
          return authFetch(driveApiBase + "/files/" + encodeURIComponent(fid) + "?alt=media", { method: "GET" })
            .then(function (r) { return r && r.ok ? r.json().then(function (env) { return { fid: fid, env: env }; }) : null; })
            .catch(function () { return null; });
        }).then(function (remote) {
          var validRemote = remote && verifyEnvelope(remote.env) ? remote.env : null;
          var validLocal = localCandidate && verifyEnvelope(localCandidate) ? localCandidate : null;
          if (validRemote && (!validLocal || Number(validRemote.revision) >= Number(validLocal.revision))) {
            var nextRevs = localRec.revisions.slice(), exists = false, ri;
            for (ri = 0; ri < nextRevs.length; ri += 1) if (nextRevs[ri].revision === validRemote.revision) { exists = true; break; }
            if (!exists) nextRevs.push(validRemote);
            writeLocalRecord(cid, { latest: validRemote, revisions: nextRevs, dirtyLocal: false, fileId: remote.fid });
            return { ok: true, source: "drive", chunkId: cid, revision: validRemote.revision, fileId: remote.fid, envelope: validRemote, state: validRemote.state };
          }
          if (validLocal) return { ok: true, source: "local-fallback", chunkId: cid, revision: validLocal.revision, envelope: validLocal, state: validLocal.state };
          return { ok: false, reason: "not-found", chunkId: cid };
        });
      });
    }

    function listRevisions(chunkId) {
      return readLocalRecord(chunkId).revisions.map(function (env) {
        return { revision: env.revision, parentRevision: env.parentRevision, savedAt: env.savedAt, savedByPeerId: env.savedByPeerId, reason: env.reason, checksum: env.checksum };
      });
    }

    function rollbackChunk(chunkId, targetRevision) {
      var cid = sanitizeId(chunkId, "main"), revs = readLocalRecord(cid).revisions, target = null, i;
      for (i = 0; i < revs.length; i += 1) if (Number(revs[i].revision) === Number(targetRevision)) { target = revs[i]; break; }
      if (!target || !verifyEnvelope(target)) return Promise.resolve({ ok: false, reason: "revision-not-found", chunkId: cid, targetRevision: targetRevision });
      return saveChunk(cid, target.state, { reason: "rollback-to-r" + String(targetRevision), force: true });
    }

    function getStatus() {
      var authSt = (auth && typeof auth.getStatus === "function") ? auth.getStatus() : { signedIn: false };
      return { worldId: worldId, isHost: Boolean(isHostFn()), signedIn: Boolean(authSt.signedIn), mode: authSt.signedIn ? "drive+local" : "local-fallback", folderId: folderId, folderName: folderName, maxRevisions: maxRevisions, dirtyChunks: Object.keys(dirtySet), lastError: lastError };
    }

    return {
      saveChunk: saveChunk, saveCheckpoint: saveCheckpoint, saveOnUnload: saveOnUnload,
      attachLifecycleHooks: attachLifecycleHooks, loadChunk: loadChunk, listRevisions: listRevisions,
      rollbackChunk: rollbackChunk, getStatus: getStatus, ensureFolder: ensureFolder,
    };
  }

  return {
    SCHEMA_VERSION: SCHEMA_VERSION, DEFAULT_FOLDER_NAME: DEFAULT_FOLDER_NAME,
    DEFAULT_MAX_REVISIONS: DEFAULT_MAX_REVISIONS, DEFAULT_MAX_PAYLOAD_BYTES: DEFAULT_MAX_PAYLOAD_BYTES,
    sanitizeId: sanitizeId, canonicalStringify: canonicalStringify, computeChecksum: computeChecksum,
    buildChunkFileName: buildChunkFileName, createWorldStore: createWorldStore,
  };
});
