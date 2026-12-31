(function (root, factory) {
  var api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.B2eWaymarkAuth = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";

  // WebView 74 safe: ES5-compatible syntax only.
  // First-class Waymark OAuth & session client for B2E Engine games:
  //   1. Same-origin Waymark cookie refresh (/waymark/auth/refresh)
  //   2. Cross-origin web bridge (#waymark_blob + /waymark/auth/mobile-refresh)
  //   3. Native iOS/Android PocketWaymark bridge (refreshBlob + blob rotation)
  // Exposes ready-made adapters for Google Sheets signaling and Drive snapshots.

  var WAYMARK_PUBLIC_ORIGIN = "https://waymark.example.com";
  var SHEETS_API_BASE = "https://sheets.googleapis.com/v4/spreadsheets";
  var DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
  var DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
  var USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";
  var DEFAULT_BLOB_KEY = "b2e.waymarkBlob.v1";

  function createAuthClient(opts) {
    var o = opts || {};
    var origin = String(o.origin || WAYMARK_PUBLIC_ORIGIN).replace(/\/+$/, "");
    var mobileRefreshUrl = origin + "/waymark/auth/mobile-refresh";
    var blobStorageKey = String(o.blobStorageKey || DEFAULT_BLOB_KEY);
    var nativeBridgeKey = String(o.nativeBridgeKey || "PocketWaymark");
    var defaultReturnPath = String(o.defaultReturnPath || "/");
    var sheetsApiBase = String(o.sheetsApiBase || SHEETS_API_BASE).replace(/\/+$/, "");
    var driveApiBase = String(o.driveApiBase || DRIVE_API_BASE).replace(/\/+$/, "");
    var driveUploadBase = String(o.driveUploadBase || DRIVE_UPLOAD_BASE).replace(/\/+$/, "");
    var userinfoUrl = String(o.userinfoUrl || USERINFO_URL);

    var accessToken = null;
    var tokenExpiry = 0;
    var currentUser = null;
    var lastError = "";
    var refreshInFlight = null;
    var listeners = [];

    if (typeof o.onAuthChange === "function") {
      listeners.push(o.onAuthChange);
    }

    // Dynamic global lookups so tests mocking globalThis.* work cleanly.
    function getFetch() {
      if (typeof o.fetchImpl === "function") return o.fetchImpl;
      return (root && typeof root.fetch === "function") ? root.fetch.bind(root) : null;
    }

    function getStorage() {
      if (o.storage) return o.storage;
      return (root && root.localStorage) ? root.localStorage : null;
    }

    function getLocation() {
      return (root && root.location) ? root.location : null;
    }

    function getHistory() {
      return (root && root.history) ? root.history : null;
    }

    function getNativeBridge() {
      var b = root && root[nativeBridgeKey];
      return (b && typeof b.startLogin === "function" && typeof b.getBlob === "function") ? b : null;
    }

    function isSameOriginWaymark() {
      var loc = getLocation();
      return Boolean(loc && loc.origin === origin);
    }

    function readStoredBlob() {
      try {
        var st = getStorage();
        return (st && st.getItem(blobStorageKey)) || "";
      } catch (e) {
        return "";
      }
    }

    function writeStoredBlob(blob) {
      try {
        var st = getStorage();
        if (st && blob) st.setItem(blobStorageKey, String(blob));
      } catch (e) {}
    }

    function clearStoredBlob() {
      try {
        var st = getStorage();
        if (st) st.removeItem(blobStorageKey);
      } catch (e) {}
    }

    function getStatus() {
      return {
        signedIn: Boolean(accessToken && Date.now() < tokenExpiry),
        user: currentUser,
        sameOrigin: isSameOriginWaymark(),
        hasNativeBridge: Boolean(getNativeBridge()),
        origin: origin,
        lastError: lastError,
        tokenExpiresAt: tokenExpiry || 0,
      };
    }

    function notify() {
      var snap = getStatus();
      var copy = listeners.slice();
      var i;
      for (i = 0; i < copy.length; i += 1) {
        try { copy[i](snap); } catch (e) {}
      }
    }

    function onChange(fn) {
      if (typeof fn !== "function") return function () {};
      listeners.push(fn);
      return function unsubscribe() {
        var idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    }

    function invalidateToken() {
      accessToken = null;
      tokenExpiry = 0;
    }

    function getCachedToken() {
      if (accessToken && Date.now() < tokenExpiry) return accessToken;
      return null;
    }

    function setTokenFromData(data) {
      if (!data || !data.access_token) return false;
      accessToken = String(data.access_token);
      var expiresIn = Number(data.expires_in) || 3600;
      tokenExpiry = Date.now() + expiresIn * 1000 - 60000;
      lastError = "";
      return true;
    }

    function fetchUserInfo(token) {
      var f = getFetch();
      if (!f || !token) return Promise.resolve(null);
      return f(userinfoUrl, {
        headers: { Authorization: "Bearer " + token },
      }).then(function (res) {
        if (!res || !res.ok) return null;
        return res.json();
      }).catch(function () {
        return null;
      });
    }

    function refreshSameOrigin() {
      if (!isSameOriginWaymark()) return Promise.resolve(false);
      var f = getFetch();
      if (!f) return Promise.resolve(false);
      return f("/waymark/auth/refresh", {
        method: "POST",
        credentials: "include",
      }).then(function (res) {
        if (!res || !res.ok) {
          invalidateToken();
          return false;
        }
        return res.json().then(function (data) {
          return setTokenFromData(data);
        });
      }).catch(function () {
        return false;
      });
    }

    function refreshMobileBlob(blobOverride) {
      var native = getNativeBridge();
      var blob = typeof blobOverride === "string"
        ? blobOverride
        : (native ? (native.getBlob() || "") : readStoredBlob());
      if (!blob) return Promise.resolve(false);

      var exchange;
      if (native && typeof native.refreshBlob === "function") {
        exchange = Promise.resolve().then(function () {
          return native.refreshBlob(blob);
        }).then(function (out) {
          return {
            status: (out && out.status) || 0,
            data: (out && out.ok) ? out : null,
          };
        });
      } else {
        var f = getFetch();
        if (!f) return Promise.resolve(false);
        exchange = f(mobileRefreshUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ blob: blob }),
        }).then(function (res) {
          var status = res ? res.status : 0;
          if (!res || !res.ok) return { status: status, data: null };
          return res.json().then(function (data) {
            return { status: status, data: data };
          });
        });
      }

      return exchange.then(function (result) {
        if (!result.data || !result.data.access_token) {
          if (result.status === 401) {
            if (native && typeof native.clearBlob === "function") native.clearBlob();
            else clearStoredBlob();
          }
          invalidateToken();
          return false;
        }
        setTokenFromData(result.data);
        if (result.data.blob) {
          if (native && typeof native.setBlob === "function") native.setBlob(result.data.blob);
          else writeStoredBlob(result.data.blob);
        }
        return true;
      }).catch(function () {
        return false;
      });
    }

    function ensureToken(ensureOpts) {
      var forceRefresh = Boolean(ensureOpts && ensureOpts.forceRefresh);
      if (!forceRefresh && accessToken && Date.now() < tokenExpiry) {
        return Promise.resolve(accessToken);
      }
      if (forceRefresh) invalidateToken();
      if (refreshInFlight) return refreshInFlight;

      refreshInFlight = refreshSameOrigin().then(function (ok) {
        if (ok && accessToken) return true;
        return refreshMobileBlob();
      }).then(function (ok) {
        if (!ok || !accessToken) return null;
        if (!currentUser) {
          return fetchUserInfo(accessToken).then(function (info) {
            currentUser = info;
            notify();
            return accessToken;
          });
        }
        notify();
        return accessToken;
      }).then(function (tok) {
        refreshInFlight = null;
        return tok;
      }, function () {
        refreshInFlight = null;
        return null;
      });

      return refreshInFlight;
    }

    function cleanAuthHash() {
      try {
        var loc = getLocation();
        var hist = getHistory();
        if (!loc || !hist || typeof hist.replaceState !== "function") return;
        var h = loc.hash || "";
        if (h === "#waymark_auth_success" || h === "#waymark_auth_error" || h.indexOf("#waymark_blob=") === 0) {
          var clean = (loc.pathname || "/") + (loc.search || "");
          hist.replaceState(null, "", clean);
        }
      } catch (e) {}
    }

    function handleNativeBlob(blob) {
      return refreshMobileBlob(blob).then(function (ok) {
        if (ok && accessToken) {
          return fetchUserInfo(accessToken).then(function (info) {
            currentUser = info;
            lastError = "";
            notify();
            return { ok: true, user: currentUser };
          });
        }
        lastError = "Google Waymark sign-in failed to exchange session.";
        notify();
        return { ok: false, error: lastError };
      });
    }

    function init() {
      if (root) {
        root.__POCKET_WAYMARK_BLOB__ = function (blob) {
          handleNativeBlob(blob).catch(function () {});
        };
        root.__POCKET_WAYMARK_ERROR__ = function (msg) {
          lastError = msg || "Google Waymark sign-in failed or was cancelled.";
          notify();
        };
      }
      var loc = getLocation();
      var h = (loc && loc.hash) || "";
      var hadSuccessHash = h === "#waymark_auth_success";
      var hadBlobHash = h.indexOf("#waymark_blob=") === 0;
      if (hadBlobHash) {
        var incoming = decodeURIComponent(h.slice("#waymark_blob=".length));
        if (incoming) writeStoredBlob(incoming);
      } else if (h === "#waymark_auth_error") {
        lastError = "Google Waymark sign-in was cancelled or failed.";
      }
      cleanAuthHash();

      return ensureToken().then(function (tok) {
        if (tok) {
          if (!currentUser) {
            return fetchUserInfo(tok).then(function (info) {
              currentUser = info;
              notify();
              return currentUser;
            });
          }
          notify();
          return currentUser;
        }
        if (hadSuccessHash) {
          lastError = "Signed in at Google, but browser blocked session cookie — tap Sign In again.";
        } else if (hadBlobHash) {
          lastError = "Google Waymark sign-in returned an expired session — tap Sign In again.";
        }
        notify();
        return null;
      });
    }

    function login() {
      lastError = "";
      var native = getNativeBridge();
      if (native) {
        return new Promise(function (resolve) {
          var settled = false;
          var timer = null;
          function finish(r) {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(r);
          }
          timer = setTimeout(function () {
            lastError = "Sign-in timed out.";
            notify();
            finish({ ok: false, error: lastError });
          }, 180000);
          root.__POCKET_WAYMARK_BLOB__ = function (blob) {
            handleNativeBlob(blob).then(finish);
          };
          root.__POCKET_WAYMARK_ERROR__ = function (msg) {
            lastError = msg || "Google Waymark sign-in failed or was cancelled.";
            notify();
            finish({ ok: false, error: lastError });
          };
          try {
            native.startLogin();
          } catch (e) {
            lastError = "Could not launch browser sign-in.";
            notify();
            finish({ ok: false, error: lastError });
          }
        });
      }
      var loc = getLocation();
      if (isSameOriginWaymark() && loc) {
        var ret = loc.pathname || defaultReturnPath;
        loc.href = "/waymark/auth/login?returnTo=" + encodeURIComponent(ret);
        return Promise.resolve({ ok: true, redirecting: true });
      }
      var reqOrigin = loc ? (loc.origin || "") : "";
      var returnUrl = loc ? (reqOrigin + (loc.pathname || defaultReturnPath) + (loc.search || "")) : "";
      if (loc) {
        loc.href = origin + "/waymark/auth/bridge?origin=" + encodeURIComponent(reqOrigin) +
          "&returnUrl=" + encodeURIComponent(returnUrl) + "&mode=redirect";
      }
      return Promise.resolve({ ok: true, redirecting: true });
    }

    function logout() {
      invalidateToken();
      currentUser = null;
      lastError = "";
      clearStoredBlob();
      var native = getNativeBridge();
      if (native && typeof native.clearBlob === "function") {
        try { native.clearBlob(); } catch (e) {}
      }
      var f = getFetch();
      var p = (isSameOriginWaymark() && f)
        ? f("/waymark/auth/logout", { method: "POST", credentials: "include" }).catch(function () {})
        : Promise.resolve();
      return p.then(function () {
        notify();
      });
    }

    function buildAuthHeaders(rawHeaders, token) {
      var out = {};
      if (rawHeaders && typeof rawHeaders === "object") {
        var keys = Object.keys(rawHeaders);
        var i;
        for (i = 0; i < keys.length; i += 1) {
          out[keys[i]] = rawHeaders[keys[i]];
        }
      }
      out.Authorization = "Bearer " + token;
      return out;
    }

    function cloneInitWithToken(init, token) {
      var out = {};
      if (init && typeof init === "object") {
        var keys = Object.keys(init);
        var i;
        for (i = 0; i < keys.length; i += 1) {
          out[keys[i]] = init[keys[i]];
        }
      }
      out.headers = buildAuthHeaders(init && init.headers, token);
      return out;
    }

    function fetchAuthorized(url, init) {
      var f = getFetch();
      if (!f) return Promise.reject(new Error("fetch unavailable"));
      return ensureToken().then(function (tok) {
        if (!tok) {
          var err = new Error("Waymark authentication required");
          err.code = "AUTH_REQUIRED";
          throw err;
        }
        return f(url, cloneInitWithToken(init, tok)).then(function (res) {
          if (!res || res.status !== 401) return res;
          invalidateToken();
          return ensureToken({ forceRefresh: true }).then(function (retryTok) {
            if (!retryTok) return res;
            return f(url, cloneInitWithToken(init, retryTok));
          });
        });
      });
    }

    function createSheetSignalAdapter() {
      return {
        readRange: function (sheetId, range) {
          var url = sheetsApiBase + "/" + encodeURIComponent(sheetId) + "/values/" + encodeURIComponent(range);
          return fetchAuthorized(url, { method: "GET" }).then(function (r) {
            if (!r || !r.ok) throw new Error("Sheets read HTTP " + String(r ? r.status : 0));
            return r.json();
          }).then(function (d) {
            return (d && Array.isArray(d.values)) ? d.values : [];
          });
        },
        writeCell: function (sheetId, cellA1, value) {
          var url = sheetsApiBase + "/" + encodeURIComponent(sheetId) + "/values/" + encodeURIComponent(cellA1) + "?valueInputOption=RAW";
          return fetchAuthorized(url, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              range: cellA1,
              majorDimension: "ROWS",
              values: [[String(value == null ? "" : value)]],
            }),
          }).then(function (r) {
            if (!r || !r.ok) throw new Error("Sheets write HTTP " + String(r ? r.status : 0));
            return true;
          });
        },
      };
    }

    function createCoopSheet(title) {
      var sheetTitle = String(title || "B2E Engine Co-op Room").slice(0, 120);
      return fetchAuthorized(sheetsApiBase, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ properties: { title: sheetTitle } }),
      }).then(function (r) {
        if (!r || !r.ok) throw new Error("Create sheet HTTP " + String(r ? r.status : 0));
        return r.json();
      }).then(function (d) {
        var id = d && d.spreadsheetId ? String(d.spreadsheetId) : "";
        if (!id) throw new Error("Missing spreadsheetId in response");
        return {
          spreadsheetId: id,
          spreadsheetUrl: (d && d.spreadsheetUrl) || ("https://docs.google.com/spreadsheets/d/" + id + "/edit"),
          waymarkUrl: origin + "/waymark/#/sheet/" + id,
        };
      });
    }

    function createDriveTransport() {
      return {
        fetchAuthorized: fetchAuthorized,
        ensureToken: ensureToken,
        getCachedToken: getCachedToken,
        getStatus: getStatus,
        apiBase: driveApiBase,
        uploadBase: driveUploadBase,
      };
    }

    return {
      init: init,
      login: login,
      startLogin: login,
      logout: logout,
      ensureToken: ensureToken,
      getCachedToken: getCachedToken,
      invalidateToken: invalidateToken,
      getStatus: getStatus,
      onChange: onChange,
      fetchAuthorized: fetchAuthorized,
      createSheetSignalAdapter: createSheetSignalAdapter,
      createCoopSheet: createCoopSheet,
      createDriveTransport: createDriveTransport,
      handleNativeBlob: handleNativeBlob,
    };
  }

  return {
    WAYMARK_PUBLIC_ORIGIN: WAYMARK_PUBLIC_ORIGIN,
    SHEETS_API_BASE: SHEETS_API_BASE,
    DRIVE_API_BASE: DRIVE_API_BASE,
    DRIVE_UPLOAD_BASE: DRIVE_UPLOAD_BASE,
    USERINFO_URL: USERINFO_URL,
    DEFAULT_BLOB_KEY: DEFAULT_BLOB_KEY,
    createAuthClient: createAuthClient,
  };
});
