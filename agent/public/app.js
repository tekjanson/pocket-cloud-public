let overview = null;
let selectedDetails = null;
let autoRefresh = true;
let lastUpdated = null;
let envModalTarget = null;
let lastAppsOut = "Ready.";
let appsUi = { filter: "all", query: "" };
let appDrawerState = null;
let lastAppDrawerMs = 0;
let lastBcastOut = "Ready.";
let lastMeshOut = "Ready.";
let lastCleanupMsg = "";

const SINGLETON_APP_NAMES = new Set(["node-red", "zigbee2mqtt", "mosquitto"]);

// Persistent UI disclosure, scroll, and draft state across 5s auto-refresh
const uiState = {
  open: {},
  resTab: "nodes",
  routeScroll: {},
  hScroll: {},
  currentRouteKey: "fleet",
  lastPointerDownMs: 0,
  lastRenderedView: "",
  lastRenderedHtml: "",
};

let refreshInFlight = false;
let lastRefreshMs = 0;
let lastOverviewMs = 0;
let lastGuardianMs = 0;
let lastAgyInfoMs = 0;
let lastAgyMetaMs = 0;

const formDrafts = {
  deploy: { name: "", display: "", target: "all", port: "", host: "", cmd: "", git: "", ref: "", npm: false, env: "" },
  nodeCmd: {},
  nodeTts: {},
  bcast: "",
  dispatch: "",
  btSrc: "",
  btTarget: "",
  mqtt: null,
};

const actionSheetHandlers = [];
let toastTimer = null;
let toastActionFn = null;

function isOpen(key, defaultVal = false) {
  return Object.prototype.hasOwnProperty.call(uiState.open, key) ? Boolean(uiState.open[key]) : Boolean(defaultVal);
}
function setOpen(key, val) {
  uiState.open[key] = Boolean(val);
}
function toggleOpen(key, rerender = true) {
  uiState.open[key] = !isOpen(key, false);
  if (rerender) render(true);
}

window.addEventListener("pointerdown", () => { uiState.lastPointerDownMs = Date.now(); }, { passive: true });
window.addEventListener("touchstart", () => { uiState.lastPointerDownMs = Date.now(); }, { passive: true });

const agyUi = {
  subTab: "chat",
  info: null,
  models: [],
  defaultModel: "gemini-pro-orchestrator-neon",
  workspaces: [],
  sessions: [],
  queue: [],
  usage: null,
  usageLoading: false,
  usageError: "",
  usageWindow: "24h",
  usageFilter: "all",
  usageOpen: {},
  usageSelBucket: null,
  lastUsageFetchMs: 0,
  activeSession: null,
  defaultSessionId: null,
  selectedWorkspace: localStorage.getItem("agyWorkspace") || "",
  selectedModel: localStorage.getItem("agyModel") || "",
  selectedMode: localStorage.getItem("agyMode") || "auto",
  promptDraft: "",
  browserMode: false,
  pendingImages: [],
  processingImages: 0,
  queueTitleDraft: "",
  queuePromptDraft: "",
  streaming: false,
  activeRunId: null,
  activeRunSessionId: null,
  abortCtrl: null,
  voiceActive: false,
  voiceState: "idle",
  voiceEngine: "",
  voiceStartedAt: 0,
  voiceElapsedSec: 0,
  voiceLevel: 0,
  voiceError: "",
  settingsOpen: false,
  mobToolsOpen: false,
  pushBusy: false,
  pushStatusMsg: "",
  webPushSupported: false,
  webPushSubscribed: false,
  webPushBusy: false,
  webPushStatusMsg: "",
  msg: "",
  loaded: false,
  dashFilter: "all",
  sessionSearchQuery: "",
  sessionSearchResults: null,
  sessionSearchLoading: false,
  sessionSearchTimer: null,
  sessionSearchReqSeq: 0,
  showBackground: false,
  dashCollapsed: localStorage.getItem("agyDashCollapsed") === "1",
  notifyEnabled: localStorage.getItem("agyNotifyEnabled") === "1",
  seenMap: (() => { try { return JSON.parse(localStorage.getItem("agySeenMap") || "{}"); } catch { return {}; } })(),
  flagMap: (() => { try { return JSON.parse(localStorage.getItem("agyFlagMap") || "{}"); } catch { return {}; } })(),
  knownSessionMeta: {},
  initializedAlerts: false,
  autoFollow: true,
  hasUnseenOutput: false,
  userTouching: false,
  userPointerDown: false,
  lastScrollTop: 0,
  programmaticScrollUntil: 0,
  smoothScrollUntil: 0,
  streamRafId: null,
  streamDirtyBody: false,
  streamDirtyTools: false,
  streamDirtyThinking: false,
  scrollState: { chat: null, sessions: 0, queue: 0, usage: 0, sidebar: 0 },
  sessionScroll: {},
  domKeys: {
    subTab: null,
    unlocked: null,
    dashboard: "",
    sidebar: "",
    sidebarUsage: "",
    usagePill: "",
    wsSelect: "",
    modSelect: "",
    modeSelect: "",
    sessionsList: "",
    queueList: "",
    usageView: "",
    chatLog: "",
  },
};

const authState = {
  authenticated: false,
  via: "none",
  token: "",
  syncedOnce: false,
  lastSyncMs: 0,
  syncInFlight: null,
  masterPinConfigured: false,
  masterPinUpdatedAt: null,
  showPinForm: false,
  showPinText: false,
  pinBusy: false,
  pairCode: null,
  pairExpiresAt: null,
  unlockUrl: null,
  msg: "",
  err: "",
};

const guardianUi = {
  status: null,
  history: [],
  runs: [],
  running: false,
  showAllRuns: false,
  msg: "",
  err: "",
  loaded: false,
};

const readmeUi = {
  loaded: false,
  loading: false,
  saving: false,
  syncing: false,
  editing: false,
  editTab: "write",
  content: "",
  draft: "",
  meta: null,
  tocFilter: "",
  error: "",
  msg: "",
};

const NODE_PALETTE = ["#38bdf8", "#34d399", "#a78bfa", "#fbbf24", "#fb7185", "#2dd4bf", "#818cf8", "#f472b6"];

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isTailscaleIpHost(h) {
  const m = String(h || "").trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 100 && b >= 64 && b <= 127;
}

function getBrowserAccessMode() {
  const h = (window.location && window.location.hostname ? window.location.hostname : "").trim().toLowerCase();
  if (!h || h.endsWith(".local")) return "mdns";
  if (h.endsWith(".ts.net") || isTailscaleIpHost(h) || (!h.includes(".") && h !== "localhost")) return "tailscale";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return "ip";
  return "domain";
}

function isLocalMdnsOrigin() {
  return getBrowserAccessMode() === "mdns";
}

function isTailscaleOrigin() {
  return getBrowserAccessMode() === "tailscale";
}

function currentOriginLabel() {
  return (window.location && window.location.host) ? window.location.host : "pocket-cloud.local:8080";
}

function pickNodeDirectUrl(inst, fallbackUrl, port, scheme = "http", basePath = "") {
  const s = scheme === "https" ? "https" : "http";
  const curHost = (window.location && window.location.hostname ? window.location.hostname : "").trim();
  if (inst && inst.nodeId && overview && overview.servedBy && inst.nodeId === overview.servedBy && curHost && port) {
    const omitPort = (s === "http" && Number(port) === 80) || (s === "https" && Number(port) === 443);
    return `${s}://${curHost}${omitPort ? "" : ":" + port}${basePath || ""}/`;
  }
  if (isTailscaleOrigin()) {
    if (inst && inst.tailscaleDirectUrl) return inst.tailscaleDirectUrl;
    if (inst && inst.tailscaleIp && port) {
      const omitPort = (s === "http" && Number(port) === 80) || (s === "https" && Number(port) === 443);
      return `${s}://${inst.tailscaleIp}${omitPort ? "" : ":" + port}${basePath || ""}/`;
    }
  } else if (getBrowserAccessMode() === "ip" && inst && inst.lanIp && inst.tailscaleDirectUrl) {
    const curPrefix = curHost.split(".").slice(0, 3).join(".");
    const lanPrefix = String(inst.lanIp).split(".").slice(0, 3).join(".");
    if (curPrefix && lanPrefix && curPrefix !== lanPrefix) {
      return inst.tailscaleDirectUrl;
    }
  }
  return (inst && inst.directUrl) || fallbackUrl || null;
}

function pickDockerAppUrl(app) {
  if (!app) return null;
  const insts = Array.isArray(app.instances) ? app.instances : [];
  const primary = insts.find((i) => i.online && i.state === "run") || insts[0] || null;
  const resolved = pickNodeDirectUrl(
    primary,
    isTailscaleOrigin() ? (app.tailscaleUrl || app.url) : app.url,
    app.webPort || app.port,
    (primary && primary.webScheme) || app.webScheme || "http"
  );
  return resolved || (isTailscaleOrigin() ? (app.tailscaleUrl || app.url) : app.url) || null;
}

function getToken() {
  if (authState.token) return authState.token;
  try {
    const ls = (localStorage.getItem("clusterToken") || "").trim();
    if (ls) { authState.token = ls; return ls; }
  } catch {}
  try {
    const ss = (sessionStorage.getItem("clusterToken") || "").trim();
    if (ss) { authState.token = ss; return ss; }
  } catch {}
  return "";
}

function idbOpenAuthDb() {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === "undefined") return resolve(null);
      const req = indexedDB.open("pocket-cloud-auth", 1);
      req.onupgradeneeded = () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
        } catch {}
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbReadToken() {
  const db = await idbOpenAuthDb();
  if (!db) return "";
  return await new Promise((resolve) => {
    try {
      const tx = db.transaction("kv", "readonly");
      const getReq = tx.objectStore("kv").get("clusterToken");
      getReq.onsuccess = () => {
        try { db.close(); } catch {}
        resolve(typeof getReq.result === "string" ? getReq.result.trim() : "");
      };
      getReq.onerror = () => {
        try { db.close(); } catch {}
        resolve("");
      };
    } catch {
      try { db.close(); } catch {}
      resolve("");
    }
  });
}

function idbWriteToken(tok) {
  idbOpenAuthDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction("kv", "readwrite");
      tx.objectStore("kv").put(String(tok || ""), "clusterToken");
      tx.oncomplete = () => { try { db.close(); } catch {} };
      tx.onerror = () => { try { db.close(); } catch {} };
    } catch {
      try { db.close(); } catch {}
    }
  }).catch(() => {});
}

function idbClearToken() {
  idbOpenAuthDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction("kv", "readwrite");
      tx.objectStore("kv").delete("clusterToken");
      tx.oncomplete = () => { try { db.close(); } catch {} };
      tx.onerror = () => { try { db.close(); } catch {} };
    } catch {
      try { db.close(); } catch {}
    }
  }).catch(() => {});
}

function persistToken(tok) {
  const clean = String(tok || "").trim();
  if (!clean) return;
  authState.token = clean;
  try { localStorage.setItem("clusterToken", clean); } catch {}
  try { sessionStorage.setItem("clusterToken", clean); } catch {}
  idbWriteToken(clean);
  if (!authState._persistRequested && typeof navigator !== "undefined" && navigator.storage && navigator.storage.persist) {
    authState._persistRequested = true;
    navigator.storage.persist().catch(() => {});
  }
}

function clearPersistedToken() {
  authState.token = "";
  try { localStorage.removeItem("clusterToken"); } catch {}
  try { sessionStorage.removeItem("clusterToken"); } catch {}
  idbClearToken();
}

async function resolvePersistedToken() {
  let tok = getToken();
  if (!tok) {
    tok = await idbReadToken();
    if (tok) persistToken(tok);
  }
  return tok;
}

function isUnlocked() {
  return Boolean(authState.authenticated || getToken());
}

function updateAuthBtn() {
  const unlocked = isUnlocked();
  const btn = document.getElementById("authBtn");
  const lbl = document.getElementById("authBtnLabel");
  const moreBtn = document.getElementById("moreAuthBtn");
  if (lbl) {
    lbl.innerHTML = unlocked
      ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg><span class="hide-mobile hide-compact" style="margin-left:5px">Unlocked</span>'
      : "Unlock";
  }
  if (btn) {
    btn.className = unlocked ? "btn-sm btn-ghost" : "btn-sm btn-primary";
    btn.title = unlocked ? "Unlocked — Manage access" : "Unlock controls";
    btn.setAttribute("aria-label", unlocked ? "Unlocked — Manage access" : "Unlock controls");
  }
  if (moreBtn) {
    const valEl = moreBtn.querySelector(".sheet-val");
    if (valEl) valEl.textContent = unlocked ? "Unlocked" : "Locked";
    moreBtn.className = "sheet-row";
  }
}

function renderAuthModalBody() {
  const el = document.getElementById("authModalBody");
  if (!el) return;
  const unlocked = isUnlocked();
  const infoBanner =
    '<div class="small" style="margin-bottom:12px;color:#cbd5e1">' +
      'Viewing is open. Unlock to run commands, restart, and deploy. Stays unlocked persistently (rolling 1-year cookie + multi-layer local backup).' +
    '</div>';

  const msgHtml =
    (authState.err ? '<div class="pill pill-red" style="margin-bottom:10px;width:100%">' + esc(authState.err) + '</div>' : '') +
    (authState.msg ? '<div class="pill pill-green" style="margin-bottom:10px;width:100%">' + esc(authState.msg) + '</div>' : '');

  if (unlocked) {
    const remainSec = authState.pairExpiresAt ? Math.max(0, Math.round((authState.pairExpiresAt - Date.now()) / 1000)) : 0;
    const hasTok = Boolean(getToken());
    const pinDateStr = authState.masterPinUpdatedAt ? new Date(authState.masterPinUpdatedAt).toLocaleString() : "";
    let pinSectionHtml = '';
    if (!authState.masterPinConfigured || authState.showPinForm) {
      pinSectionHtml =
        '<div style="padding:12px;border-radius:12px;background:rgba(15,23,42,0.72);border:1px solid var(--border);margin-bottom:12px">' +
          '<div style="font-weight:700;margin-bottom:4px">' + (authState.masterPinConfigured ? 'Change Personal Unlock PIN' : 'Set Personal Unlock PIN') + '</div>' +
          '<div class="small" style="margin-bottom:8px">Choose a 4–12 digit PIN you memorize. Replicated across all cluster nodes so you can unlock from any browser, URL, or Home Screen app without returning to your computer.</div>' +
          '<div style="display:flex;flex-direction:column;gap:8px">' +
            '<input id="newMasterPinInput" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="12" autocomplete="new-password" placeholder="New PIN (4–12 digits)" style="width:100%;letter-spacing:0.18em;font-weight:700" onkeydown="if(event.key===\'Enter\') document.getElementById(\'confirmMasterPinInput\')?.focus()" />' +
            '<input id="confirmMasterPinInput" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="12" autocomplete="new-password" placeholder="Confirm PIN" style="width:100%;letter-spacing:0.18em;font-weight:700" onkeydown="if(event.key===\'Enter\') saveMasterPin()" />' +
            '<div class="row" style="justify-content:flex-end">' +
              (authState.showPinForm ? '<button class="btn-sm btn-ghost" onclick="toggleMasterPinForm(false)">Cancel</button>' : '') +
              '<button class="btn-primary" onclick="saveMasterPin()"' + (authState.pinBusy ? ' disabled' : '') + '>' + (authState.pinBusy ? 'Saving...' : 'Save Personal PIN') + '</button>' +
            '</div>' +
          '</div>' +
        '</div>';
    } else {
      pinSectionHtml =
        '<div style="padding:12px;border-radius:12px;background:rgba(15,23,42,0.72);border:1px solid var(--border);margin-bottom:12px">' +
          '<div class="row" style="justify-content:space-between;align-items:center;margin-bottom:6px">' +
            '<span class="pill pill-green"><span class="dot"></span>Personal PIN active</span>' +
            (pinDateStr ? '<span class="small">Updated ' + esc(pinDateStr) + '</span>' : '') +
          '</div>' +
          '<div class="small" style="margin-bottom:8px">Your memorized PIN works on every Pocket Cloud URL and device.</div>' +
          '<div class="row">' +
            '<button class="btn-sm btn-ghost" onclick="toggleMasterPinForm(true)">Change PIN</button>' +
            '<button class="btn-sm btn-danger" onclick="removeMasterPin()"' + (authState.pinBusy ? ' disabled' : '') + '>Remove PIN</button>' +
          '</div>' +
        '</div>';
    }

    const pairBox = authState.pairCode && remainSec > 0
      ? '<div style="margin-top:12px;padding:12px;border-radius:12px;background:rgba(15,23,42,0.7);border:1px solid var(--border)">' +
          '<div class="label">PIN · expires ' + Math.floor(remainSec / 60) + ':' + String(remainSec % 60).padStart(2, "0") + '</div>' +
          '<div class="pin-code-box num">' + esc(authState.pairCode.slice(0, 3) + " " + authState.pairCode.slice(3)) + '</div>' +
          '<div class="small" style="margin-bottom:8px">Open <strong>' + esc((window.location && window.location.origin ? window.location.origin : "http://pocket-cloud.local:8080") + "/") + '</strong> on your phone &rarr; Unlock &rarr; enter PIN.</div>' +
          (authState.unlockUrl
            ? '<div class="row"><button class="btn-sm btn-teal" onclick="copyUnlockLink()">Copy unlock link</button></div>'
            : '') +
        '</div>'
      : '';

    el.innerHTML = infoBanner + msgHtml +
      '<div class="row" style="justify-content:space-between;padding:10px 12px;border-radius:12px;background:rgba(16,185,129,0.12);border:1px solid rgba(16,185,129,0.35);margin-bottom:12px">' +
        '<div>' +
          '<span class="pill pill-green"><span class="dot"></span>Unlocked</span>' +
          '<div class="small" style="margin-top:4px">1-yr rolling cookie + local/IDB backup</div>' +
        '</div>' +
        '<button class="btn-sm btn-danger" onclick="clearToken()">Lock</button>' +
      '</div>' +
      pinSectionHtml +
      '<div class="row">' +
        '<button class="btn-primary" onclick="startDevicePair()">Pair another device</button>' +
        (hasTok ? '<button class="btn-sm btn-teal" onclick="copyDirectUnlockLink()">Copy 1-tap unlock link</button>' : '') +
      '</div>' + pairBox;
    return;
  }

  const pinTitle = authState.masterPinConfigured ? 'Enter your Unlock PIN' : 'Enter PIN';
  const pinSub = authState.masterPinConfigured
    ? 'Use your Personal PIN (or a 6-digit pairing PIN). Stays unlocked persistently on this device.'
    : 'Get a 6-digit pairing PIN from an unlocked device or <code>./scripts/clusterctl auth pair</code>. Once unlocked, set a Personal PIN here so you never need your computer again.';
  const pinPlaceholder = authState.masterPinConfigured ? 'Personal or 6-digit PIN' : '6-digit PIN';

  el.innerHTML = infoBanner + msgHtml +
    '<div style="padding:12px;border-radius:12px;background:rgba(15,23,42,0.72);border:1px solid var(--border);margin-bottom:12px">' +
      '<div style="font-weight:700;margin-bottom:4px">' + pinTitle + '</div>' +
      '<div class="small" style="margin-bottom:8px">' + pinSub + '</div>' +
      '<div class="row">' +
        '<input id="pairPinInput" type="' + (authState.showPinText ? 'text' : 'password') + '" inputmode="numeric" pattern="[0-9]*" maxlength="12" autocomplete="off" placeholder="' + pinPlaceholder + '" style="flex:1 1 140px;letter-spacing:0.18em;font-weight:700" onkeydown="if(event.key===\'Enter\') redeemPairPin()" />' +
        '<button type="button" class="btn-sm btn-ghost" onclick="togglePinVisibility()">' + (authState.showPinText ? 'Hide' : 'Show') + '</button>' +
        '<button class="btn-primary" onclick="redeemPairPin()">Unlock</button>' +
      '</div>' +
      '<div class="small" style="margin-top:8px;color:var(--muted)">Tip: browsers keep separate sessions per URL (e.g. <code>pocket-cloud.local</code> vs Tailscale IP vs Home Screen app). A Personal PIN unlocks any of them in 2 seconds.</div>' +
    '</div>' +
    '<details>' +
      '<summary class="small clickable" style="color:#7dd3fc;margin-bottom:8px">Use token instead</summary>' +
      '<input id="tokenInput" type="password" placeholder="Paste CLUSTER_TOKEN" value="' + esc(getToken()) + '" style="width:100%; margin:8px 0 10px" onkeydown="if(event.key===\'Enter\') saveToken()" />' +
      '<div class="row" style="justify-content:flex-end">' +
        '<button class="btn-primary" onclick="saveToken()">Unlock</button>' +
      '</div>' +
    '</details>';
}

function togglePinVisibility() {
  const inp = document.getElementById("pairPinInput");
  const curVal = inp ? inp.value : "";
  authState.showPinText = !authState.showPinText;
  renderAuthModalBody();
  const nextInp = document.getElementById("pairPinInput");
  if (nextInp) {
    nextInp.value = curVal;
    nextInp.focus();
  }
}

function toggleMasterPinForm(show) {
  authState.err = "";
  authState.msg = "";
  authState.showPinForm = Boolean(show);
  renderAuthModalBody();
}

async function saveMasterPin() {
  if (authState.pinBusy) return;
  const p1El = document.getElementById("newMasterPinInput");
  const p2El = document.getElementById("confirmMasterPinInput");
  const p1 = (p1El ? p1El.value : "").replace(/[\s-]+/g, "");
  const p2 = (p2El ? p2El.value : "").replace(/[\s-]+/g, "");
  if (!/^\d{4,12}$/.test(p1)) {
    authState.err = "PIN must be 4 to 12 digits (numbers only).";
    renderAuthModalBody();
    return;
  }
  if (p1 !== p2) {
    authState.err = "PINs do not match.";
    renderAuthModalBody();
    return;
  }
  authState.pinBusy = true;
  authState.err = "";
  authState.msg = "";
  renderAuthModalBody();
  try {
    const d = await apiAuthFetch("/api/auth/pin", "POST", { pin: p1, confirmPin: p2 });
    if (!d || d.ok === false) {
      throw new Error((d && d.error) || "Failed to save Personal PIN");
    }
    authState.masterPinConfigured = Boolean(d.masterPinConfigured);
    authState.masterPinUpdatedAt = d.masterPinUpdatedAt || new Date().toISOString();
    authState.showPinForm = false;
    const rep = d.replicated && d.replicated.total != null ? " (" + d.replicated.ok + "/" + d.replicated.total + " peers)" : "";
    authState.msg = "Personal Unlock PIN saved across cluster" + rep + ".";
  } catch (e) {
    authState.err = e.message;
  } finally {
    authState.pinBusy = false;
    renderAuthModalBody();
  }
}

async function removeMasterPin() {
  if (authState.pinBusy) return;
  if (!confirm("Remove your Personal Unlock PIN across all cluster nodes?")) return;
  authState.pinBusy = true;
  authState.err = "";
  authState.msg = "";
  renderAuthModalBody();
  try {
    const d = await apiAuthFetch("/api/auth/pin", "DELETE", {});
    if (!d || d.ok === false) {
      throw new Error((d && d.error) || "Failed to remove Personal PIN");
    }
    authState.masterPinConfigured = Boolean(d.masterPinConfigured);
    authState.masterPinUpdatedAt = d.masterPinUpdatedAt || null;
    authState.showPinForm = false;
    authState.msg = "Personal Unlock PIN removed.";
  } catch (e) {
    authState.err = e.message;
  } finally {
    authState.pinBusy = false;
    renderAuthModalBody();
  }
}

function openAuthModal() {
  authState.err = "";
  authState.msg = "";
  authState.showPinText = false;
  renderAuthModalBody();
  document.getElementById("authModal").style.display = "flex";
  ensureSessionAlive({ force: true }).catch(() => {});
}
function closeAuthModal() { document.getElementById("authModal").style.display = "none"; }

async function copyDirectUnlockLink() {
  const tok = getToken();
  if (!tok) return;
  const origin = (window.location && window.location.origin) ? window.location.origin : "http://pocket-cloud.local:8080";
  const url = origin + "/#unlock=" + encodeURIComponent(tok);
  const ok = await copyTextToClipboard(url);
  authState.msg = ok !== false ? "1-tap unlock link copied." : url;
  renderAuthModalBody();
}

let pendingUnlockNextUrl = null;

function sanitizeSameOriginPath(raw) {
  const s = String(raw || "").trim();
  if (!s.startsWith("/") || s.startsWith("//") || /[\r\n]/.test(s)) return null;
  return s;
}

function consumePendingUnlockNext() {
  const next = sanitizeSameOriginPath(pendingUnlockNextUrl);
  pendingUnlockNextUrl = null;
  if (next) {
    window.location.href = next;
    return true;
  }
  return false;
}

function openPrivateAppOrUnlock(appName, openUrl) {
  recordAppLaunch(appName);
  const safeUrl = sanitizeSameOriginPath(openUrl);
  if (!safeUrl) return;
  if (isUnlocked()) {
    window.open(safeUrl, "_blank", "noopener");
    return;
  }
  pendingUnlockNextUrl = safeUrl;
  openAuthModal();
  authState.msg = "Unlock Pocket Cloud to open this private app.";
  renderAuthModalBody();
}

async function saveToken() {
  const inp = document.getElementById("tokenInput");
  const tok = inp ? inp.value.trim() : "";
  if (!tok) { authState.err = "Enter CLUSTER_TOKEN first."; renderAuthModalBody(); return; }
  try {
    const res = await fetch("/api/auth/session", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: tok }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      authState.err = d.error || "Invalid CLUSTER_TOKEN";
      renderAuthModalBody();
      return;
    }
    persistToken(d.token || tok);
    authState.authenticated = true;
    authState.via = "cookie";
    authState.syncedOnce = true;
    authState.lastSyncMs = Date.now();
    authState.err = "";
    authState.msg = "Unlocked persistently.";
    updateAuthBtn();
    closeAuthModal();
    if (consumePendingUnlockNext()) return;
    render(true);
    ensureSessionAlive({ force: true }).catch(() => {});
  } catch (e) {
    authState.err = e.message;
    renderAuthModalBody();
  }
}

async function redeemPairPin() {
  const inp = document.getElementById("pairPinInput");
  const code = (inp ? inp.value : "").replace(/[\s-]+/g, "").trim();
  if (!code) {
    authState.err = "Enter your PIN first.";
    renderAuthModalBody();
    return;
  }
  try {
    const res = await fetch("/api/auth/pair/redeem", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      authState.err = d.error || "Invalid or expired PIN";
      renderAuthModalBody();
      return;
    }
    if (d.token) {
      persistToken(d.token);
    }
    if (d.masterPinConfigured !== undefined) {
      authState.masterPinConfigured = Boolean(d.masterPinConfigured);
    }
    authState.authenticated = true;
    authState.via = "cookie";
    authState.syncedOnce = true;
    authState.lastSyncMs = Date.now();
    authState.err = "";
    authState.msg = "Unlocked persistently.";
    updateAuthBtn();
    closeAuthModal();
    if (consumePendingUnlockNext()) return;
    render(true);
    ensureSessionAlive({ force: true }).catch(() => {});
  } catch (e) {
    authState.err = e.message;
    renderAuthModalBody();
  }
}

async function startDevicePair() {
  authState.err = "";
  authState.msg = "";
  try {
    const d = await apiAuthFetch("/api/auth/pair/start", "POST", {});
    authState.pairCode = d.code || null;
    authState.pairExpiresAt = d.expiresAt || null;
    authState.unlockUrl = d.originUnlockUrl || d.unlockUrl || d.directUrl || null;
    authState.msg = "PIN ready.";
    renderAuthModalBody();
  } catch (e) {
    authState.err = e.message;
    renderAuthModalBody();
  }
}

async function copyUnlockLink() {
  if (!authState.unlockUrl) return;
  const ok = await copyTextToClipboard(authState.unlockUrl);
  authState.msg = ok !== false ? "Unlock link copied." : authState.unlockUrl;
  renderAuthModalBody();
}

async function clearToken() {
  clearPersistedToken();
  authState.authenticated = false;
  authState.via = "none";
  authState.showPinForm = false;
  authState.pairCode = null;
  authState.unlockUrl = null;
  authState.msg = "";
  try {
    await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
  } catch {}
  updateAuthBtn();
  closeAuthModal();
  render(true);
}

async function ensureSessionAlive(opts = {}) {
  const force = Boolean(opts && opts.force);
  if (authState.syncInFlight) return authState.syncInFlight;
  if (!force && authState.lastSyncMs && (Date.now() - authState.lastSyncMs < 30000)) return;

  authState.syncInFlight = (async () => {
    const existingTok = await resolvePersistedToken();
    if (existingTok) {
      authState.authenticated = true;
      if (!authState.via || authState.via === "none") authState.via = "token";
      updateAuthBtn();
    }
    try {
      const headers = {};
      if (existingTok) headers["X-Cluster-Token"] = existingTok;
      const r = await fetch("/api/auth/status", {
        credentials: "same-origin",
        cache: "no-store",
        headers,
      });
      if (r.ok) {
        const d = await r.json().catch(() => ({}));
        authState.syncedOnce = true;
        authState.lastSyncMs = Date.now();
        authState.masterPinConfigured = Boolean(d.masterPinConfigured);
        authState.masterPinUpdatedAt = d.masterPinUpdatedAt || null;
        if (d.authenticated) {
          authState.authenticated = true;
          authState.via = d.via || "cookie";
          if (!existingTok) {
            try {
              const ref = await fetch("/api/auth/refresh", {
                method: "POST",
                credentials: "same-origin",
              });
              if (ref.ok) {
                const rd = await ref.json().catch(() => ({}));
                if (rd.token) persistToken(rd.token);
              }
            } catch {}
          } else {
            persistToken(existingTok);
          }
        } else if (existingTok) {
          try {
            const sr = await fetch("/api/auth/session", {
              method: "POST",
              credentials: "same-origin",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ token: existingTok }),
            });
            if (sr.ok) {
              authState.authenticated = true;
              authState.via = "cookie";
              persistToken(existingTok);
            } else if (sr.status === 401) {
              clearPersistedToken();
              authState.authenticated = false;
              authState.via = "none";
            }
          } catch {}
        } else {
          authState.authenticated = false;
          authState.via = "none";
        }
      }
    } catch {}
    updateAuthBtn();
    const modal = document.getElementById("authModal");
    if (modal && modal.style.display === "flex") {
      const active = document.activeElement;
      const modalBody = document.getElementById("authModalBody");
      const editingInModal = active && modalBody && modalBody.contains(active) && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName);
      if (!editingInModal) renderAuthModalBody();
    }
  })().finally(() => {
    authState.syncInFlight = null;
  });

  return authState.syncInFlight;
}

async function initAuthAndHash() {
  const h = location.hash || "";
  const unlockNextMatch = h.match(/^#unlock-next=([^&]+)/);
  if (unlockNextMatch) {
    const rawNext = decodeURIComponent(unlockNextMatch[1]).trim();
    const safeNext = sanitizeSameOriginPath(rawNext);
    try { history.replaceState(null, "", location.pathname + "#apps"); } catch { location.hash = "#apps"; }
    await ensureSessionAlive({ force: true });
    if (safeNext) {
      if (isUnlocked()) {
        window.location.href = safeNext;
        return;
      }
      pendingUnlockNextUrl = safeNext;
      openAuthModal();
      authState.msg = "Unlock Pocket Cloud to open this private app.";
      renderAuthModalBody();
    }
    return;
  }
  const unlockMatch = h.match(/^#unlock=([^&]+)/);
  if (unlockMatch) {
    const tok = decodeURIComponent(unlockMatch[1]).trim();
    try { history.replaceState(null, "", location.pathname + "#fleet"); } catch { location.hash = "#fleet"; }
    if (tok) {
      try {
        const res = await fetch("/api/auth/session", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: tok }),
        });
        if (res.ok) {
          persistToken(tok);
          authState.authenticated = true;
          authState.via = "cookie";
          updateAuthBtn();
          await ensureSessionAlive({ force: true });
          return;
        }
      } catch {}
    }
  }
  await ensureSessionAlive({ force: true });
}

function showToast(msg, opts = {}) {
  const el = document.getElementById("appToast");
  const msgEl = document.getElementById("appToastMsg");
  const actEl = document.getElementById("appToastAction");
  if (!el || !msgEl) return;
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
  msgEl.textContent = msg || "";
  el.className = "toast-bar visible" + (opts.tone === "error" ? " toast-error" : opts.tone === "ok" ? " toast-ok" : "");
  if (actEl && opts.actionLabel && typeof opts.onAction === "function") {
    toastActionFn = opts.onAction;
    actEl.textContent = opts.actionLabel;
    actEl.style.display = "inline-flex";
    actEl.onclick = () => {
      const fn = toastActionFn;
      hideToast();
      if (fn) fn();
    };
  } else if (actEl) {
    toastActionFn = null;
    actEl.style.display = "none";
    actEl.onclick = null;
  }
  const dur = opts.durationMs != null ? opts.durationMs : 3600;
  if (dur > 0) {
    toastTimer = setTimeout(hideToast, dur);
  }
}
function hideToast() {
  const el = document.getElementById("appToast");
  if (el) el.classList.remove("visible");
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
}

function openActionSheet(title, subtitle, items) {
  const sheet = document.getElementById("actionSheet");
  const tEl = document.getElementById("actionSheetTitle");
  const sEl = document.getElementById("actionSheetSub");
  const bEl = document.getElementById("actionSheetBody");
  if (!sheet || !bEl) return;
  actionSheetHandlers.length = 0;
  if (tEl) tEl.textContent = title || "Actions";
  if (sEl) {
    sEl.textContent = subtitle || "";
    sEl.style.display = subtitle ? "block" : "none";
  }
  bEl.innerHTML = (items || []).map((item, idx) => {
    actionSheetHandlers.push(item.onClick);
    const cls = item.tone === "danger" ? " style=\"color:#fca5a5;border-color:rgba(239,68,68,0.4)\""
      : item.tone === "amber" ? " style=\"color:#fde68a;border-color:rgba(245,158,11,0.4)\""
      : item.tone === "teal" ? " style=\"color:#5eead4;border-color:rgba(20,184,166,0.4)\"" : "";
    return '<button type="button" class="sheet-row"' + cls + ' onclick="runActionSheetItem(' + idx + ')">' +
      '<span><strong>' + esc(item.label) + '</strong>' + (item.sub ? '<div class="small" style="margin-top:2px">' + esc(item.sub) + '</div>' : '') + '</span>' +
      '<span class="small">&rsaquo;</span>' +
    '</button>';
  }).join("");
  sheet.style.display = "flex";
}
function closeActionSheet() {
  const sheet = document.getElementById("actionSheet");
  if (sheet) sheet.style.display = "none";
}
function runActionSheetItem(idx) {
  const fn = actionSheetHandlers[idx];
  closeActionSheet();
  if (typeof fn === "function") fn();
}

function openLogsSheet(title, text) {
  const sheet = document.getElementById("logsSheet");
  const tEl = document.getElementById("logsSheetTitle");
  const pre = document.getElementById("logsSheetPre");
  if (!sheet || !pre) return;
  if (tEl) tEl.textContent = title || "Output";
  pre.textContent = text || "Ready.";
  sheet.style.display = "flex";
}
function closeLogsSheet() {
  const sheet = document.getElementById("logsSheet");
  if (sheet) sheet.style.display = "none";
}
function copyLogsSheet() {
  const pre = document.getElementById("logsSheetPre");
  const txt = pre ? pre.textContent : "";
  copyTextToClipboard(txt).then((ok) => {
    if (ok !== false) showToast("Copied output", { tone: "ok" });
  });
}

function openEnvModal(nodeId, appName) {
  if (!isUnlocked()) { openAuthModal(); return; }
  envModalTarget = { nodeId, appName };
  document.getElementById("envModalTitle").textContent = "Env: " + appName + " (" + nodeId + ")";
  document.getElementById("envModalText").value = "";
  document.getElementById("envModal").style.display = "flex";
}
function closeEnvModal() {
  document.getElementById("envModal").style.display = "none";
  envModalTarget = null;
}
async function submitEnvModal() {
  if (!envModalTarget) return;
  const lines = document.getElementById("envModalText").value.split(/\r?\n/);
  const env = {};
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq > 0) env[t.slice(0, eq).trim()] = t.slice(eq + 1);
  }
  const { nodeId, appName } = envModalTarget;
  closeEnvModal();
  try {
    const res = await proxyNode(nodeId, "POST", "/api/apps/" + encodeURIComponent(appName) + "/env", { env, restart: true });
    setAppsOut(JSON.stringify(res, null, 2));
    showToast("Updated env for " + appName + " on " + nodeId, { tone: "ok" });
    await refreshAll(true);
  } catch (e) {
    setAppsOut(e.message);
    showToast("Env update failed: " + e.message, { tone: "error" });
  }
}

function toggleAuto() {
  autoRefresh = !autoRefresh;
  const ab = document.getElementById("autoBtn");
  if (ab) ab.innerHTML = autoRefresh ? "&#9679; Live" : "Paused";
  const mab = document.getElementById("moreAutoState");
  if (mab) mab.textContent = autoRefresh ? "Live" : "Paused";
}

function openMoreSheet() {
  const sheet = document.getElementById("moreSheet");
  if (!sheet) return;
  const route = parseRoute();
  const map = { resources: "moreRowResources", guardian: "moreRowGuardian", energy: "moreRowEnergy", mesh: "moreRowMesh", broadcast: "moreRowBroadcast", readme: "moreRowReadme" };
  for (const [k, id] of Object.entries(map)) {
    const row = document.getElementById(id);
    if (row) row.className = "sheet-row" + (route.view === k ? " active" : "");
  }
  sheet.style.display = "flex";
}
function closeMoreSheet() {
  const sheet = document.getElementById("moreSheet");
  if (sheet) sheet.style.display = "none";
}
function goMore(h) {
  closeMoreSheet();
  goHash(h);
}

function goHash(h) { location.hash = h; }

function parseRoute() {
  const h = location.hash || "#fleet";
  if (h.startsWith("#node/")) return { view: "node", nodeId: decodeURIComponent(h.slice(6)) };
  if (h === "#agy" || h.startsWith("#agy?")) {
    let sessionId = "";
    const qIdx = h.indexOf("?");
    if (qIdx >= 0) {
      try {
        sessionId = String(new URLSearchParams(h.slice(qIdx + 1)).get("session") || "").trim();
      } catch {}
    }
    return { view: "agy", sessionId };
  }
  if (h === "#guardian") return { view: "guardian" };
  if (h === "#resources") return { view: "resources" };
  if (h === "#energy") return { view: "energy" };
  if (h === "#apps") return { view: "apps" };
  if (h === "#mesh") return { view: "mesh" };
  if (h === "#broadcast") return { view: "broadcast" };
  if (h === "#readme" || h === "#docs") return { view: "readme" };
  return { view: "fleet" };
}

function openAgyDeepLinkSession(sessionId) {
  const sid = String(sessionId || "").trim();
  if (!sid) return;
  agyUi.subTab = "chat";
  agyUi.pendingDeepLinkSessionId = sid;
  if (Array.isArray(agyUi.sessions) && agyUi.sessions.some((s) => s && s.id === sid)) {
    agyUi.pendingDeepLinkSessionId = "";
    selectAgySession(sid);
    return;
  }
  if (typeof loadAgyView === "function") {
    loadAgyView().then(() => {
      if (agyUi.pendingDeepLinkSessionId && Array.isArray(agyUi.sessions)) {
        const target = agyUi.pendingDeepLinkSessionId;
        if (agyUi.sessions.some((s) => s && s.id === target)) {
          agyUi.pendingDeepLinkSessionId = "";
          selectAgySession(target);
        }
      }
    }).catch(() => {});
  }
}

window.addEventListener("pc-native-deep-link", (ev) => {
  const detail = (ev && ev.detail) || {};
  if (detail.tab === "agy") {
    if (parseRoute().view !== "agy") {
      goHash(detail.sessionId ? "#agy?session=" + encodeURIComponent(detail.sessionId) : "#agy");
    } else if (detail.sessionId) {
      openAgyDeepLinkSession(detail.sessionId);
    } else {
      agyUi.subTab = "chat";
      updateAgyInPlace();
    }
  }
});

function fmtUptime(sec) {
  if (sec == null) return "—";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return [d && d + "d", (h || d) && h + "h", m + "m"].filter(Boolean).join(" ") || (sec + "s");
}

function fmtGB(mb) {
  if (mb == null || Number.isNaN(Number(mb))) return "—";
  return (Number(mb) / 1024).toFixed(1) + " GB";
}

function fmtStorage(mb) {
  if (mb == null || Number.isNaN(Number(mb))) return "—";
  const val = Number(mb);
  if (val >= 1024 * 1000) return (val / (1024 * 1024)).toFixed(2) + " TB";
  if (val >= 1024) return (val / 1024).toFixed(1) + " GB";
  return Math.round(val) + " MB";
}

const SINGLETON_DOCKER_COUNTERPARTS = {
  mosquitto: ["mqtt", "mosquitto"],
  "node-red": ["docker-node-red", "node-red"],
  zigbee2mqtt: ["docker-zigbee2mqtt", "zigbee2mqtt"],
};

function isSingletonApp(app) {
  if (!app) return false;
  if (SINGLETON_APP_NAMES.has(app.name)) return true;
  const insts = Array.isArray(app.instances) ? app.instances : [];
  if (app.runtime === "hosted" && insts.length > 1) {
    const disabledCount = insts.filter((i) => i.enabled === false).length;
    const enabledCount = insts.filter((i) => i.enabled === true).length;
    if (disabledCount > 0 && enabledCount <= 1) return true;
  }
  return false;
}

function hasActiveDockerCounterpart(app, allApps) {
  if (!app || app.runtime === "docker") return false;
  const names = SINGLETON_DOCKER_COUNTERPARTS[app.name];
  if (!names || !Array.isArray(allApps)) return false;
  return allApps.some(
    (other) =>
      other &&
      other.runtime === "docker" &&
      other.healthyInstances > 0 &&
      (names.includes(other.name) || names.includes(other.containerName))
  );
}

function isEndpointNode(n) {
  return Boolean(
    n &&
      (n.isEndpoint ||
        n.nodeClass === "endpoint" ||
        (Array.isArray(n.roles) && n.roles.includes("endpoint")))
  );
}

function isAppEffectivelyDown(app, allApps) {
  if (!app || app.system || app.healthyInstances > 0) return false;
  if (app.runtime !== "docker" && isSingletonApp(app) && hasActiveDockerCounterpart(app, allApps)) {
    return false;
  }
  return true;
}

function barClass(pct) {
  if (pct >= 85) return "bar-red";
  if (pct >= 65) return "bar-amber";
  return "bar-green";
}

function syncMoreAlertDot() {
  const gs = guardianUi.status;
  const st = gs && gs.state ? gs.state : {};
  const mood = st.lastMood || "initializing";
  const gAlert = Boolean(gs && gs.available && (mood === "degraded" || mood === "critical"));
  const offlineNodes = (overview && overview.summary && overview.summary.offlineNodes) || 0;
  const downApp = Boolean(
    overview && Array.isArray(overview.apps) &&
    overview.apps.some((a) => !a.system && a.runtime !== "docker" && isAppEffectivelyDown(a, overview.apps))
  );
  const dot = document.getElementById("mobMoreDot");
  if (dot) dot.style.display = (gAlert || offlineNodes > 0 || downApp) ? "block" : "none";
}

const BASE_DOC_TITLE = document.title || "Pocket Cloud — Cluster Dashboard";

function persistAgyMaps() {
  try { localStorage.setItem("agySeenMap", JSON.stringify(agyUi.seenMap || {})); } catch {}
  try { localStorage.setItem("agyFlagMap", JSON.stringify(agyUi.flagMap || {})); } catch {}
}

function enrichAgySession(s) {
  if (!s) return null;
  const hasBackendMeta = typeof s.needsAttention === "boolean";
  const localSeen = agyUi.seenMap && agyUi.seenMap[s.id];
  const localFlag = agyUi.flagMap && agyUi.flagMap[s.id];
  let runStatus = s.runStatus || "idle";
  const isStreamingHere = Boolean(agyUi.streaming && agyUi.activeRunSessionId && agyUi.activeRunSessionId === s.id);
  if (isStreamingHere) runStatus = "running";

  let needsAttention = false;
  let unread = false;
  let flagged = Boolean(s.flagged);
  let attentionKind = s.attentionKind || "idle";
  let attentionLabel = s.attentionLabel || "Caught up";
  let attentionSnippet = s.attentionSnippet || s.lastMessagePreview || "";
  const lastCompletedAt = s.lastCompletedAt || s.updatedAt || null;

  if (runStatus === "running") {
    needsAttention = false;
    unread = false;
    attentionKind = "running";
    attentionLabel = "Working";
    if (!s.attentionSnippet) attentionSnippet = "Working...";
  } else if (hasBackendMeta) {
    needsAttention = Boolean(s.needsAttention);
    unread = Boolean(s.unread);
    flagged = Boolean(s.flagged);
    if (localSeen && (!lastCompletedAt || Date.parse(localSeen) >= Date.parse(lastCompletedAt))) {
      unread = false;
      if (localFlag !== true && !flagged) needsAttention = false;
    }
    if (localFlag === true) {
      flagged = true;
      needsAttention = true;
      if (attentionKind === "idle") {
        attentionKind = "flagged";
        attentionLabel = "Flagged";
      }
    } else if (localFlag === false && !unread) {
      flagged = false;
      needsAttention = false;
    }
    if (!needsAttention && attentionKind !== "idle") {
      attentionKind = "idle";
      attentionLabel = runStatus === "error" ? "Error (seen)" : "Caught up";
    }
  } else {
    // Fallback inference when connected to an older agent backend
    const known = agyUi.knownSessionMeta[s.id];
    const updatedMs = s.updatedAt ? Date.parse(s.updatedAt) : 0;
    const seenMs = localSeen ? Date.parse(localSeen) : 0;
    const ageMs = updatedMs ? (Date.now() - updatedMs) : Infinity;
    if (localFlag === true) {
      flagged = true;
      needsAttention = true;
      attentionKind = "flagged";
      attentionLabel = "Flagged";
    } else if (!s.lastMessagePreview && updatedMs && ageMs < 10 * 60 * 1000) {
      runStatus = "running";
      needsAttention = false;
      unread = false;
      attentionKind = "running";
      attentionLabel = "Working";
      attentionSnippet = "Running tools / thinking...";
    } else if (seenMs && updatedMs > seenMs) {
      unread = true;
      needsAttention = true;
      attentionKind = /\?/.test(attentionSnippet) ? "question" : "completed";
      attentionLabel = attentionKind === "question" ? "Needs thoughts" : "Reply ready";
    } else if (!seenMs && known && updatedMs > (known.updatedMs || 0)) {
      unread = true;
      needsAttention = true;
      attentionKind = /\?/.test(attentionSnippet) ? "question" : "completed";
      attentionLabel = attentionKind === "question" ? "Needs thoughts" : "Reply ready";
    } else if (!seenMs && updatedMs && ageMs < 6 * 60 * 60 * 1000 && /\?|\b(would you like|should i|which option|let me know|approve|your thoughts)\b/i.test(attentionSnippet)) {
      unread = true;
      needsAttention = true;
      attentionKind = "question";
      attentionLabel = "Needs thoughts";
    }
  }

  if (isUserHiddenAgySession(s) && runStatus !== "running") {
    needsAttention = false;
    unread = false;
    flagged = false;
    attentionKind = "idle";
    attentionLabel = "Hidden";
  } else if (runStatus !== "running" && isBackgroundAgySession(s) && !flagged && localFlag !== true) {
    needsAttention = false;
    unread = false;
    if (attentionKind !== "idle") {
      attentionKind = "idle";
      attentionLabel = runStatus === "error" ? "Error (seen)" : "Caught up";
    }
  }

  return {
    ...s,
    runStatus,
    needsAttention,
    unread,
    flagged,
    attentionKind,
    attentionLabel,
    attentionSnippet,
    lastCompletedAt,
  };
}

function isUserHiddenAgySession(s) {
  return Boolean(s && s.userHidden);
}

function isBackgroundAgySession(s) {
  if (!s || typeof s !== "object") return false;
  if (s.isBackground === true || s.hidden === true) return true;
  const src = String(s.source || "").trim().toLowerCase();
  if (
    src === "pocket-call" ||
    src === "pocket-call-worker" ||
    src === "riddles-diary" ||
    src === "riddles-diary-workload" ||
    src === "even-caster" ||
    src === "even-ai" ||
    src === "even-ai:bg" ||
    src === "even-g2-comms" ||
    src === "glasses-mic" ||
    src === "esp-voice" ||
    src === "paper-caster" ||
    src === "cad-studio" ||
    src === "eval" ||
    src === "ai-eval" ||
    src === "guardian" ||
    src === "auto-resume" ||
    src === "video-token-burner" ||
    src.endsWith("-worker") ||
    src.endsWith("-workload") ||
    src.endsWith("-burner")
  ) {
    return true;
  }
  const title = String(s.title || "").trim();
  return /^(\[Cross-Surface Continuity Capsule\]|\[Surface handoff:|You are an asynchronous Pocket Call|You are executing an approved background workload|You are the Pocket Cloud Video Studio Quality Perfection Director|Burner #\d+|You are Polly\b|You are Pocket Cloud (?:AGY|AI))/i.test(
    title
  );
}

function isBackgroundAgyJob(j) {
  if (!j || typeof j !== "object") return false;
  if (j.isBackground === true || j.hidden === true) return true;
  return isBackgroundAgySession({ source: j.source, title: j.title });
}

function getVisibleAgyQueueJobs({ includeBackground = false } = {}) {
  const showBg = Boolean(includeBackground || agyUi.showBackground);
  const all = Array.isArray(agyUi.queue) ? agyUi.queue : [];
  return showBg ? all : all.filter((j) => !isBackgroundAgyJob(j));
}

function toggleAgyBackgroundSessions() {
  agyUi.showBackground = !agyUi.showBackground;
  if (document.getElementById("agyShell")) updateAgyInPlace();
  else render();
}

function getSortedAgySessions({ includeBackground = false, includeHidden = false, onlyHidden = false } = {}) {
  const showBg = Boolean(includeBackground || agyUi.showBackground);
  let rawList;
  if (onlyHidden) {
    rawList = (agyUi.sessions || []).filter(isUserHiddenAgySession);
    return rawList.map(enrichAgySession).filter(Boolean).sort((a, b) =>
      String(b.hiddenAt || b.updatedAt || "").localeCompare(String(a.hiddenAt || a.updatedAt || ""))
    );
  }
  rawList = (agyUi.sessions || []).filter((s) => {
    if (!s) return false;
    if (!includeHidden && isUserHiddenAgySession(s)) return false;
    if (!showBg && isBackgroundAgySession(s)) return false;
    return true;
  });
  const enriched = rawList.map(enrichAgySession).filter(Boolean);
  const rankOf = (s) => {
    if (s.needsAttention) {
      if (s.attentionKind === "error" || s.attentionKind === "permission") return 0;
      if (s.attentionKind === "question" || s.attentionKind === "plan") return 1;
      return 2;
    }
    if (s.runStatus === "running") return 3;
    return 4;
  };
  return enriched.sort((a, b) => {
    const ra = rankOf(a);
    const rb = rankOf(b);
    if (ra !== rb) return ra - rb;
    return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
  });
}

function playAgyChime(tone = "ready") {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = agyUi._audioCtx || new AudioCtx();
    agyUi._audioCtx = ctx;
    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      ctx.resume().catch(() => {});
    }
    const now = ctx.currentTime;
    const notes = tone === "error" ? [392, 311.13] : [587.33, 880];
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = tone === "error" ? "triangle" : "sine";
      osc.frequency.setValueAtTime(freq, now + idx * 0.11);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.07, now + idx * 0.11 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.11 + 0.24);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.11);
      osc.stop(now + idx * 0.11 + 0.26);
    });
  } catch {}
}

function toggleAgyAlerts() {
  agyUi.notifyEnabled = !agyUi.notifyEnabled;
  try { localStorage.setItem("agyNotifyEnabled", agyUi.notifyEnabled ? "1" : "0"); } catch {}
  if (agyUi.notifyEnabled) {
    playAgyChime("ready");
    if ("Notification" in window && Notification.permission === "default") {
      try { Notification.requestPermission().catch(() => {}); } catch {}
    }
    showToast("AGY sound & browser alerts enabled", { tone: "ok" });
  } else {
    showToast("AGY sound & browser alerts muted");
  }
  if (document.getElementById("agyShell")) updateAgyInPlace();
}

function openAgySessionFromAlert(sessionId) {
  if (!sessionId) return;
  if (parseRoute().view !== "agy") {
    goHash("#agy");
  }
  agyUi.subTab = "chat";
  selectAgySession(sessionId);
}

function fireAgyAttentionAlert(s) {
  if (!s || !s.id) return;
  const isViewingSession =
    document.visibilityState === "visible" &&
    parseRoute().view === "agy" &&
    agyUi.subTab === "chat" &&
    agyUi.activeSession &&
    agyUi.activeSession.id === s.id;
  if (isViewingSession) {
    ackAgySession(s.id, { silent: true });
    return;
  }
  const isErr = s.attentionKind === "error" || s.attentionKind === "permission";
  const label = s.attentionLabel || "Needs thoughts";
  const title = String(s.title || "AGY Session").slice(0, 44);
  const snippet = s.attentionSnippet ? (" — " + String(s.attentionSnippet).slice(0, 80)) : "";
  showToast("AGY " + label + ': "' + title + '"' + snippet, {
    tone: isErr ? "error" : "ok",
    durationMs: 8500,
    actionLabel: "Open",
    onAction: () => openAgySessionFromAlert(s.id),
  });
  if (agyUi.notifyEnabled) {
    playAgyChime(isErr ? "error" : "ready");
    if ("Notification" in window && Notification.permission === "granted" && (document.hidden || parseRoute().view !== "agy")) {
      try {
        const n = new Notification("Pocket Cloud AGY — " + label, {
          body: title + (s.attentionSnippet ? "\n" + s.attentionSnippet : ""),
          tag: "agy-" + s.id,
        });
        n.onclick = () => {
          try { window.focus(); } catch {}
          openAgySessionFromAlert(s.id);
          n.close();
        };
      } catch {}
    }
  }
}

function processAgyNotifications(sessionsList, infoAttentionSessions) {
  const sourceList = (Array.isArray(sessionsList) && sessionsList.length)
    ? sessionsList.map(enrichAgySession).filter(Boolean)
    : (Array.isArray(infoAttentionSessions) ? infoAttentionSessions.map((x) => ({ ...x, needsAttention: true, runStatus: "done" })) : []);
  if (!agyUi.initializedAlerts) {
    for (const s of sourceList) {
      if (!s || !s.id) continue;
      agyUi.knownSessionMeta[s.id] = {
        needsAttention: Boolean(s.needsAttention),
        runStatus: s.runStatus || "idle",
        lastCompletedAt: s.lastCompletedAt || "",
        updatedMs: s.updatedAt ? Date.parse(s.updatedAt) : 0,
        attentionKind: s.attentionKind || "idle",
      };
    }
    if (sourceList.length || (agyUi.info && agyUi.info.available)) {
      agyUi.initializedAlerts = true;
    }
    return;
  }
  for (const s of sourceList) {
    if (!s || !s.id || isUserHiddenAgySession(s)) continue;
    const prev = agyUi.knownSessionMeta[s.id];
    const nextMeta = {
      needsAttention: Boolean(s.needsAttention),
      runStatus: s.runStatus || "idle",
      lastCompletedAt: s.lastCompletedAt || "",
      updatedMs: s.updatedAt ? Date.parse(s.updatedAt) : 0,
      attentionKind: s.attentionKind || "idle",
    };
    const newlyAttention =
      s.needsAttention &&
      (!prev ||
        !prev.needsAttention ||
        prev.runStatus === "running" ||
        (s.lastCompletedAt && s.lastCompletedAt !== prev.lastCompletedAt));
    agyUi.knownSessionMeta[s.id] = nextMeta;
    if (newlyAttention && !(isBackgroundAgySession(s) && !s.flagged)) {
      fireAgyAttentionAlert(s);
    }
  }
}

async function ackAgySession(sessionId, opts = {}) {
  if (!sessionId) return;
  const nowIso = new Date().toISOString();
  agyUi.seenMap[sessionId] = nowIso;
  delete agyUi.flagMap[sessionId];
  persistAgyMaps();
  const target = (agyUi.sessions || []).find((x) => x.id === sessionId);
  if (target) {
    target.needsAttention = false;
    target.unread = false;
    target.flagged = false;
    target.lastSeenAt = nowIso;
    target.attentionKind = "idle";
    target.attentionLabel = target.runStatus === "error" ? "Error (seen)" : "Caught up";
  }
  if (agyUi.knownSessionMeta[sessionId]) {
    agyUi.knownSessionMeta[sessionId].needsAttention = false;
  }
  syncAgyBadges();
  if (!opts.skipRender && document.getElementById("agyShell")) updateAgyInPlace();
  if (isUnlocked()) {
    try {
      const tok = await resolvePersistedToken();
      const h = { "Content-Type": "application/json" };
      if (tok) h["X-Cluster-Token"] = tok;
      await fetch("/api/agy/sessions/" + encodeURIComponent(sessionId) + "/ack", {
        method: "POST",
        credentials: "same-origin",
        headers: h,
        body: JSON.stringify({ flagged: false }),
      });
    } catch {}
  }
}

async function toggleAgySessionFlag(sessionId, currentlyNeeds) {
  if (!sessionId) return;
  if (currentlyNeeds) {
    await ackAgySession(sessionId);
    return;
  }
  agyUi.flagMap[sessionId] = true;
  persistAgyMaps();
  const target = (agyUi.sessions || []).find((x) => x.id === sessionId);
  if (target) {
    target.flagged = true;
    target.needsAttention = true;
    if (target.attentionKind === "idle") {
      target.attentionKind = "flagged";
      target.attentionLabel = "Flagged";
    }
  }
  if (agyUi.knownSessionMeta[sessionId]) {
    agyUi.knownSessionMeta[sessionId].needsAttention = true;
  }
  syncAgyBadges();
  if (document.getElementById("agyShell")) updateAgyInPlace();
  if (isUnlocked()) {
    try {
      const tok = await resolvePersistedToken();
      const h = { "Content-Type": "application/json" };
      if (tok) h["X-Cluster-Token"] = tok;
      await fetch("/api/agy/sessions/" + encodeURIComponent(sessionId) + "/ack", {
        method: "POST",
        credentials: "same-origin",
        headers: h,
        body: JSON.stringify({ flagged: true }),
      });
    } catch {}
  }
}

async function ackAllAgySessions() {
  const nowIso = new Date().toISOString();
  for (const s of agyUi.sessions || []) {
    if (!s || s.runStatus === "running") continue;
    agyUi.seenMap[s.id] = nowIso;
    delete agyUi.flagMap[s.id];
    s.needsAttention = false;
    s.unread = false;
    s.flagged = false;
    s.lastSeenAt = nowIso;
    s.attentionKind = "idle";
    s.attentionLabel = s.runStatus === "error" ? "Error (seen)" : "Caught up";
    if (agyUi.knownSessionMeta[s.id]) agyUi.knownSessionMeta[s.id].needsAttention = false;
  }
  persistAgyMaps();
  if (agyUi.info) {
    agyUi.info.attentionCount = 0;
    agyUi.info.attentionSessions = [];
  }
  syncAgyBadges();
  if (document.getElementById("agyShell")) updateAgyInPlace();
  if (isUnlocked()) {
    try {
      const tok = await resolvePersistedToken();
      const h = { "Content-Type": "application/json" };
      if (tok) h["X-Cluster-Token"] = tok;
      await fetch("/api/agy/sessions/ack-all", {
        method: "POST",
        credentials: "same-origin",
        headers: h,
        body: JSON.stringify({}),
      });
    } catch {}
  }
  showToast("All sessions marked seen", { tone: "ok" });
}

function openAgyDashboardFromHeader() {
  agyUi.dashCollapsed = false;
  try { localStorage.setItem("agyDashCollapsed", "0"); } catch {}
  agyUi.subTab = "sessions";
  if (parseRoute().view !== "agy") {
    goHash("#agy");
  } else {
    updateAgyInPlace();
  }
}

function syncAgyBadges() {
  const interactive = (agyUi.sessions || [])
    .filter((s) => !isUserHiddenAgySession(s) && !isBackgroundAgySession(s))
    .map(enrichAgySession)
    .filter(Boolean);
  const hasSessions = interactive.length > 0;
  const attentionList = hasSessions ? interactive.filter((s) => s.needsAttention) : ((agyUi.info && agyUi.info.attentionSessions) || []);
  const attentionCount = hasSessions
    ? attentionList.length
    : ((agyUi.info && Number(agyUi.info.attentionCount)) || 0);
  const hasError = attentionList.some((s) => s.attentionKind === "error" || s.attentionKind === "permission");
  const activeRuns = hasSessions
    ? interactive.filter((s) => s.runStatus === "running").length
    : ((agyUi.info && Number(agyUi.info.activeRunsCount)) || 0);
  const pendingQ = (agyUi.queue || []).filter((j) => (j.status === "queued" || j.status === "running") && !isBackgroundAgyJob(j)).length ||
    ((agyUi.info && agyUi.info.queuePendingCount) || 0);
  const workingCount = activeRuns + pendingQ;

  const hdrBtn = document.getElementById("agyHeaderAlertBtn");
  if (hdrBtn) {
    const prevAlertTxt = hdrBtn.dataset.prevAlert || "";
    if (attentionCount > 0) {
      hdrBtn.className = "pill agy-dash-pill " + (hasError ? "pill-red" : "pill-amber");
      hdrBtn.innerHTML = '<span class="agy-dot-sm ' + (hasError ? "agy-dot-red" : "agy-dot-amber") + '"></span>' +
        esc(attentionCount + (attentionCount === 1 ? " AGY needs you" : " AGY need you"));
      hdrBtn.style.display = "inline-flex";
      const nextTxt = String(attentionCount);
      if (prevAlertTxt !== nextTxt && window.PocketUI && window.PocketUI.motion) {
        hdrBtn.dataset.prevAlert = nextTxt;
        window.PocketUI.motion.pulse(hdrBtn, "is-bouncing");
      }
    } else if (activeRuns > 0) {
      hdrBtn.className = "pill agy-dash-pill pill-blue";
      hdrBtn.innerHTML = '<span class="agy-dot-sm agy-dot-blue"></span>' +
        esc(activeRuns + " AGY working");
      hdrBtn.style.display = "inline-flex";
      hdrBtn.dataset.prevAlert = "0";
    } else {
      hdrBtn.style.display = "none";
      hdrBtn.dataset.prevAlert = "0";
    }
  }

  const deskEl = document.getElementById("agyBadge");
  if (deskEl) {
    if (attentionCount > 0) {
      deskEl.textContent = String(attentionCount);
      deskEl.className = "tab-badge num " + (hasError ? "tab-badge-red" : "tab-badge-amber");
      deskEl.style.display = "inline-flex";
    } else if (workingCount > 0) {
      deskEl.textContent = String(workingCount);
      deskEl.className = "tab-badge num tab-badge-blue";
      deskEl.style.display = "inline-flex";
    } else {
      deskEl.style.display = "none";
    }
  }
  const mobEl = document.getElementById("mobAgyBadge");
  if (mobEl) {
    if (attentionCount > 0) {
      mobEl.textContent = String(attentionCount);
      mobEl.className = "bnav-badge num " + (hasError ? "bnav-badge-red" : "bnav-badge-amber");
      mobEl.style.display = "inline-flex";
    } else if (workingCount > 0) {
      mobEl.textContent = String(workingCount);
      mobEl.className = "bnav-badge num bnav-badge-blue";
      mobEl.style.display = "inline-flex";
    } else {
      mobEl.style.display = "none";
    }
  }
  document.title = attentionCount > 0 ? ("(" + attentionCount + ") " + BASE_DOC_TITLE) : BASE_DOC_TITLE;
}

function copyTextToClipboard(text) {
  const value = String(text == null ? "" : text);
  if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext) {
    return navigator.clipboard.writeText(value).catch(() => fallbackCopyText(value));
  }
  return Promise.resolve(fallbackCopyText(value));
}

function fallbackCopyText(text) {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function flashAgyBtn(btn, label) {
  if (!btn) return;
  if (!btn.dataset.origLabel) btn.dataset.origLabel = btn.textContent;
  if (btn._flashTimer) clearTimeout(btn._flashTimer);
  btn.textContent = label || "Copied ✓";
  btn._flashTimer = setTimeout(() => {
    btn.textContent = btn.dataset.origLabel || "Copy";
    btn._flashTimer = null;
  }, 1300);
}

function copyAgyCode(btn) {
  const wrap = btn && btn.closest ? btn.closest(".agy-code-wrap") : null;
  const codeEl = wrap ? wrap.querySelector("code") : null;
  if (!codeEl) return;
  copyTextToClipboard(codeEl.textContent || "");
  flashAgyBtn(btn, "Copied ✓");
}

function toggleAgyCodeWrap(btn) {
  const wrap = btn && btn.closest ? btn.closest(".agy-code-wrap") : null;
  if (!wrap) return;
  const wrapped = wrap.classList.toggle("wrap-lines");
  btn.classList.toggle("active", wrapped);
  btn.textContent = wrapped ? "Unwrap" : "Wrap";
}

function copyAgyTable(btn, mode) {
  const card = btn && btn.closest ? btn.closest(".agy-table-card") : null;
  const table = card ? card.querySelector("table") : null;
  if (!table) return;
  const rows = Array.from(table.querySelectorAll("tr")).map((tr) =>
    Array.from(tr.children).map((cell) => String(cell.textContent || "").replace(/\s+/g, " ").trim())
  );
  if (!rows.length) return;
  let out = "";
  if (mode === "csv") {
    out = rows.map((r) =>
      r.map((v) => (/[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v)).join(",")
    ).join("\n");
  } else {
    const header = rows[0];
    const sep = header.map(() => "---");
    out = [header, sep, ...rows.slice(1)]
      .map((r) => "| " + r.map((v) => v.replace(/\|/g, "\\|")).join(" | ") + " |")
      .join("\n");
  }
  copyTextToClipboard(out);
  flashAgyBtn(btn, mode === "csv" ? "CSV ✓" : "MD ✓");
}

function copyAgyFilePath(btn) {
  const p = btn ? btn.getAttribute("data-path") : "";
  if (!p) return;
  copyTextToClipboard(p);
  flashAgyBtn(btn, "Copied path ✓");
}

function findAgyMessageById(msgId) {
  const msgs = (agyUi.activeSession && agyUi.activeSession.messages) || [];
  return msgs.find((m) => m && m.id === msgId) || null;
}

function copyAgyMessage(msgId, btn) {
  const m = findAgyMessageById(msgId);
  if (!m) return;
  copyTextToClipboard(m.text || "");
  flashAgyBtn(btn, "Copied ✓");
}

function toggleAgyRawMessage(msgId, btn) {
  const row = btn && btn.closest ? btn.closest(".agy-msg-row") : null;
  const body = row ? row.querySelector(".agy-msg-content") : null;
  const m = findAgyMessageById(msgId);
  if (!body || !m) return;
  const nextRaw = body.getAttribute("data-raw") !== "1";
  body.setAttribute("data-raw", nextRaw ? "1" : "0");
  btn.classList.toggle("active", nextRaw);
  btn.textContent = nextRaw ? "Formatted" : "Raw";
  body.innerHTML = nextRaw
    ? '<pre class="agy-raw-pre"><code>' + esc(m.text || "") + "</code></pre>"
    : formatAgyMarkdown(m.text || "");
  const embedsEl = row ? row.querySelector(".agy-embeds-strip-auto") : null;
  if (embedsEl) embedsEl.style.display = nextRaw ? "none" : "";
  if (!nextRaw && typeof AgyEmbeds !== "undefined" && AgyEmbeds) {
    AgyEmbeds.hydrateContainer(row);
  }
}

function autoResizeAgyInput(el) {
  if (!el) return;
  const log = document.getElementById("agyChatLog");
  const prevLogScroll = log ? log.scrollTop : 0;
  const prevHeight = el.style.height;
  const isMobile = window.innerWidth <= 768;
  const kbOpen = isMobile && document.body && document.body.classList.contains("agy-kb-open");
  const minH = isMobile ? (kbOpen ? 32 : 34) : 40;
  const maxH = isMobile ? (kbOpen ? 88 : 120) : 200;
  let nextH;
  if (!el.value) {
    nextH = minH + "px";
  } else {
    el.style.height = "auto";
    nextH = Math.min(maxH, Math.max(minH, el.scrollHeight)) + "px";
  }
  if (nextH !== prevHeight || el.style.height !== nextH) {
    el.style.height = nextH;
  }
  if (log) {
    if (agyUi.autoFollow && !agyUi.userTouching && !agyUi.userPointerDown) {
      setAgyChatScrollTop(log, log.scrollHeight);
    } else if (Math.abs(log.scrollTop - prevLogScroll) > 1) {
      setAgyChatScrollTop(log, prevLogScroll);
    }
  }
}

function highlightAgyCode(rawCode, rawLang) {
  const code = String(rawCode || "");
  const lang = String(rawLang || "").toLowerCase();
  if (!code) return "";
  if (lang === "diff" || lang === "patch") {
    return code.split("\n").map((line) => {
      if (line.startsWith("@@")) return '<span class="tok-hunk">' + esc(line) + "</span>";
      if (line.startsWith("+") && !line.startsWith("+++")) return '<span class="tok-add">' + esc(line) + "</span>";
      if (line.startsWith("-") && !line.startsWith("---")) return '<span class="tok-del">' + esc(line) + "</span>";
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) {
        return '<span class="tok-com">' + esc(line) + "</span>";
      }
      return esc(line);
    }).join("\n");
  }

  const isJs = /^(js|javascript|mjs|cjs|ts|typescript|jsx|tsx)$/.test(lang);
  const isPy = /^(py|python)$/.test(lang);
  const isSh = /^(sh|bash|zsh|shell|console)$/.test(lang);
  const isJson = /^(json|jsonc)$/.test(lang);
  const isYaml = /^(ya?ml|toml|ini|env)$/.test(lang);
  const isCss = /^(css|scss)$/.test(lang);
  const isHtml = /^(html|xml|svg)$/.test(lang);
  const isSql = lang === "sql";
  if (!isJs && !isPy && !isSh && !isJson && !isYaml && !isCss && !isHtml && !isSql) {
    return esc(code);
  }

  const JS_KW = new Set(["async","await","break","case","catch","class","const","continue","default","delete","do","else","export","extends","false","finally","for","from","function","if","import","in","instanceof","let","new","null","of","return","static","super","switch","this","throw","true","try","typeof","undefined","var","void","while","yield","interface","type"]);
  const PY_KW = new Set(["and","as","assert","async","await","break","class","continue","def","del","elif","else","except","False","finally","for","from","global","if","import","in","is","lambda","None","nonlocal","not","or","pass","raise","return","True","try","while","with","yield"]);
  const SH_KW = new Set(["if","then","else","elif","fi","for","in","do","done","while","until","case","esac","function","local","export","readonly","return","exit","set","unset","shift","true","false","sudo","echo","printf","grep","rg","curl","node","npm","git","docker"]);
  const SQL_KW = new Set(["SELECT","FROM","WHERE","JOIN","LEFT","RIGHT","INNER","ON","GROUP","BY","ORDER","LIMIT","INSERT","INTO","VALUES","UPDATE","SET","DELETE","CREATE","TABLE","ALTER","DROP","AND","OR","NOT","NULL","AS","DISTINCT","COUNT","HAVING"]);

  let tokenRe;
  if (isJson) {
    tokenRe = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*")(?=\s*:)|("(?:\\.|[^"\\])*")|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  } else if (isJs) {
    tokenRe = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|0x[0-9a-fA-F]+)\b|\b([A-Za-z_$][\w$]*)\b/g;
  } else if (isPy) {
    tokenRe = /(#[^\n]*)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(@[A-Za-z_][\w.]*)|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_]\w*)\b/g;
  } else if (isSh) {
    tokenRe = /(#[^\n]*)|("(?:\\.|[^"\\])*"|'[^']*')|(\$\{?[A-Za-z_?@*#0-9]+\}?)|(--?[A-Za-z0-9][A-Za-z0-9-]*)|\b(\d+)\b|\b([A-Za-z_][A-Za-z0-9_-]*)\b/g;
  } else if (isYaml) {
    tokenRe = /(#[^\n]*)|("(?:\\.|[^"\\])*"|'[^']*')|^([ \t]*[A-Za-z0-9_.-]+)(?=\s*:)|\b(true|false|null|yes|no)\b|\b(\d+(?:\.\d+)?)\b/gm;
  } else if (isCss) {
    tokenRe = /(\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'[^']*')|(--[A-Za-z0-9_-]+)|(@[A-Za-z-]+)|(#[0-9a-fA-F]{3,8}\b)|(\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|dvh|%|ms|s)?\b)/g;
  } else if (isHtml) {
    tokenRe = /(<!--[\s\S]*?-->)|(<\/?[A-Za-z][A-Za-z0-9-]*)|(\s[A-Za-z_:][A-Za-z0-9_.:-]*)(?=\s*=)|("(?:\\.|[^"\\])*"|'[^']*')/g;
  } else {
    tokenRe = /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:''|[^'])*')|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_]\w*)\b/g;
  }

  let out = "";
  let last = 0;
  let m;
  while ((m = tokenRe.exec(code)) !== null) {
    if (m.index > last) out += esc(code.slice(last, m.index));
    const full = m[0];
    let cls = "";
    if (isJson) {
      if (m[1]) cls = "tok-com";
      else if (m[2]) cls = "tok-key";
      else if (m[3]) cls = "tok-str";
      else if (m[4]) cls = "tok-kw";
      else if (m[5]) cls = "tok-num";
    } else if (isJs) {
      if (m[1]) cls = "tok-com";
      else if (m[2]) cls = "tok-str";
      else if (m[3]) cls = "tok-num";
      else if (m[4]) {
        if (JS_KW.has(m[4])) cls = "tok-kw";
        else if (code[tokenRe.lastIndex] === "(") cls = "tok-fn";
      }
    } else if (isPy) {
      if (m[1]) cls = "tok-com";
      else if (m[2]) cls = "tok-str";
      else if (m[3]) cls = "tok-attr";
      else if (m[4]) cls = "tok-num";
      else if (m[5]) {
        if (PY_KW.has(m[5])) cls = "tok-kw";
        else if (code[tokenRe.lastIndex] === "(") cls = "tok-fn";
      }
    } else if (isSh) {
      if (m[1]) cls = "tok-com";
      else if (m[2]) cls = "tok-str";
      else if (m[3]) cls = "tok-key";
      else if (m[4]) cls = "tok-attr";
      else if (m[5]) cls = "tok-num";
      else if (m[6] && SH_KW.has(m[6])) cls = "tok-kw";
    } else if (isYaml) {
      if (m[1]) cls = "tok-com";
      else if (m[2]) cls = "tok-str";
      else if (m[3]) cls = "tok-key";
      else if (m[4]) cls = "tok-kw";
      else if (m[5]) cls = "tok-num";
    } else if (isCss) {
      if (m[1]) cls = "tok-com";
      else if (m[2]) cls = "tok-str";
      else if (m[3]) cls = "tok-key";
      else if (m[4]) cls = "tok-kw";
      else if (m[5] || m[6]) cls = "tok-num";
    } else if (isHtml) {
      if (m[1]) cls = "tok-com";
      else if (m[2]) cls = "tok-tag";
      else if (m[3]) cls = "tok-attr";
      else if (m[4]) cls = "tok-str";
    } else if (isSql) {
      if (m[1]) cls = "tok-com";
      else if (m[2]) cls = "tok-str";
      else if (m[3]) cls = "tok-num";
      else if (m[4] && SQL_KW.has(m[4].toUpperCase())) cls = "tok-kw";
    }
    out += cls ? '<span class="' + cls + '">' + esc(full) + "</span>" : esc(full);
    last = tokenRe.lastIndex;
  }
  if (last < code.length) out += esc(code.slice(last));
  return out;
}

function applyAgyInlineEmphasis(escaped) {
  let s = escaped;
  s = s.replace(/\*\*\*([^*\n]+?)\*\*\*/g, "<strong><em>$1</em></strong>");
  s = s.replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^\w])__([^_\n]+?)__(?![\w])/g, "$1<strong>$2</strong>");
  s = s.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, "$1<em>$2</em>");
  s = s.replace(/(^|[^\w])_([^_\n]+?)_(?![\w])/g, "$1<em>$2</em>");
  s = s.replace(/~~([^~\n]+?)~~/g, "<del>$1</del>");
  return s;
}

function formatAgyInline(raw) {
  const codeSpans = [];
  let s = String(raw || "");
  // Double-backtick then single-backtick inline code spans
  s = s.replace(/``([\s\S]*?)``|`([^`\n]+)`/g, (_, dbl, sgl) => {
    const idx = codeSpans.length;
    const inner = dbl !== undefined ? dbl.trim() : sgl;
    codeSpans.push("<code>" + esc(inner) + "</code>");
    return "\x00AGYCODE_" + idx + "\x00";
  });

  // Extract Markdown images ![alt](url) and links [label](url) including balanced nested parentheses
  const links = [];
  let out = "";
  for (let i = 0; i < s.length; i += 1) {
    const isImage = s[i] === "!" && s[i + 1] === "[";
    if (isImage || s[i] === "[") {
      const bracketStart = isImage ? i + 1 : i;
      const closeBracket = s.indexOf("]", bracketStart + 1);
      if (closeBracket > bracketStart && s[closeBracket + 1] === "(") {
        let depth = 1;
        let j = closeBracket + 2;
        while (j < s.length && depth > 0) {
          if (s[j] === "(") depth += 1;
          else if (s[j] === ")") depth -= 1;
          j += 1;
        }
        if (depth === 0) {
          const label = s.slice(bracketStart + 1, closeBracket);
          const url = s.slice(closeBracket + 2, j - 1).trim();
          const idx = links.length;
          if (isImage) {
            if (typeof AgyEmbeds !== "undefined" && AgyEmbeds && typeof AgyEmbeds.renderInlineMediaHtml === "function") {
              links.push(AgyEmbeds.renderInlineMediaHtml(label, url));
            } else if (/^(?:javascript|data|vbscript):/i.test(url)) {
              links.push(esc(label));
            } else if (/^https?:\/\//i.test(url) || (url.startsWith("/") && !url.startsWith("//"))) {
              links.push('<img class="agy-inline-img" src="' + esc(url) + '" alt="' + esc(label || "Image") + '" loading="lazy" />');
            } else {
              links.push(esc(label));
            }
            out += "\x00AGYLINK_" + idx + "\x00";
            i = j - 1;
            continue;
          }
          if (closeBracket > bracketStart + 1) {
            const safeLabel = applyAgyInlineEmphasis(esc(label)).replace(/\x00AGYCODE_(\d+)\x00/g, (_, ci) => codeSpans[Number(ci)] || "");
            if (/^https?:\/\//i.test(url)) {
              links.push('<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + safeLabel + "</a>");
            } else if (/^file:\/\//i.test(url)) {
              const decoded = url.replace(/^file:\/\//i, "");
              const hashSplit = decoded.split("#");
              let filePath = hashSplit[0] || decoded;
              try { filePath = decodeURIComponent(filePath); } catch {}
              const lineHash = hashSplit[1] ? "#" + hashSplit[1] : "";
              const fullRef = filePath + lineHash;
              links.push(
                '<button type="button" class="agy-file-pill" data-path="' + esc(fullRef) + '" onclick="copyAgyFilePath(this)" title="Click to copy path: ' + esc(fullRef) + '">&#128196; ' + safeLabel + "</button>"
              );
            } else if (/^(?:javascript|data|vbscript):/i.test(url)) {
              links.push(safeLabel);
            } else {
              links.push(
                '<button type="button" class="agy-file-pill" data-path="' + esc(url) + '" onclick="copyAgyFilePath(this)" title="Click to copy: ' + esc(url) + '">' + safeLabel + "</button>"
              );
            }
            out += "\x00AGYLINK_" + idx + "\x00";
            i = j - 1;
            continue;
          }
        }
      }
    }
    out += s[i];
  }

  s = esc(out);
  // Bare https:// or http:// autolinks
  s = s.replace(/(^|[\s(>])(https?:\/\/[^\s<>"'\x00]+)/g, (match, pre, url) => {
    let clean = url;
    let trail = "";
    while (clean.length > 8 && /[.,;:!?)]$/.test(clean)) {
      trail = clean.slice(-1) + trail;
      clean = clean.slice(0, -1);
    }
    return pre + '<a href="' + clean + '" target="_blank" rel="noopener noreferrer">' + clean + "</a>" + trail;
  });

  s = applyAgyInlineEmphasis(s);
  s = s.replace(/\x00AGYLINK_(\d+)\x00/g, (_, idx) => links[Number(idx)] || "");
  s = s.replace(/\x00AGYCODE_(\d+)\x00/g, (_, idx) => codeSpans[Number(idx)] || "");
  return s;
}

function isAgyTableSep(line) {
  const s = String(line || "").trim();
  if (!s.includes("-") || !s.includes("|")) return false;
  const cells = splitMdTableRow(s);
  if (!cells.length) return false;
  return cells.every((c) => /^:?-{1,}:?$/.test(c.trim()));
}

function renderAgyCodeBlockHtml(langRaw, codeText, isUnclosed) {
  const lang = String(langRaw || "").trim();
  const label = lang || "text";
  const linesCount = codeText ? codeText.split("\n").length : 0;
  const highlighted = highlightAgyCode(codeText, lang);
  return (
    '<div class="agy-code-wrap">' +
      '<div class="agy-code-head">' +
        '<span class="agy-code-meta"><span class="mono">' + esc(label) + "</span>" +
          (linesCount ? '<span class="small">' + linesCount + " lines</span>" : "") +
          (isUnclosed ? '<span class="pill pill-blue" style="padding:1px 6px;font-size:0.65rem">streaming</span>' : "") +
        "</span>" +
        '<span class="agy-code-btns">' +
          '<button type="button" class="agy-code-btn" onclick="toggleAgyCodeWrap(this)">Wrap</button>' +
          '<button type="button" class="agy-copy-btn btn-sm btn-ghost" onclick="copyAgyCode(this)">Copy</button>' +
        "</span>" +
      "</div>" +
      "<pre><code>" + highlighted + "</code></pre>" +
    "</div>"
  );
}

function renderAgyTableHtml(headers, aligns, bodyRows) {
  const cols = Math.max(headers.length, ...bodyRows.map((r) => r.length));
  const normHeaders = [];
  for (let c = 0; c < cols; c += 1) normHeaders.push(headers[c] || "");
  const thHtml = normHeaders.map((h, idx) =>
    '<th style="text-align:' + (aligns[idx] || "left") + '">' + formatAgyInline(h) + "</th>"
  ).join("");
  const tbHtml = bodyRows.map((row) =>
    "<tr>" +
    normHeaders.map((_, idx) =>
      '<td style="text-align:' + (aligns[idx] || "left") + '">' + formatAgyInline(row[idx] || "") + "</td>"
    ).join("") +
    "</tr>"
  ).join("");
  return (
    '<div class="agy-table-card">' +
      '<div class="agy-table-bar">' +
        '<span class="mono">' + cols + " cols &middot; " + bodyRows.length + (bodyRows.length === 1 ? " row" : " rows") + "</span>" +
        '<span class="agy-table-btns">' +
          '<button type="button" class="agy-table-btn" onclick="copyAgyTable(this,\'csv\')">Copy CSV</button>' +
          '<button type="button" class="agy-table-btn" onclick="copyAgyTable(this,\'md\')">Copy MD</button>' +
        "</span>" +
      "</div>" +
      '<div class="agy-table-scroll">' +
        '<table class="agy-table"><thead><tr>' + thHtml + "</tr></thead><tbody>" + tbHtml + "</tbody></table>" +
      "</div>" +
    "</div>"
  );
}

function formatAgyBlocks(rawText, opts = {}) {
  const lines = String(rawText || "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;

  const isBlockBoundary = (line, nextLine) => {
    if (!line || !line.trim()) return true;
    if (/^\s{0,3}(?:```|~~~)/.test(line)) return true;
    if (/^\s{0,3}#{1,6}\s+/.test(line)) return true;
    if (/^\s{0,3}(?:---+|\*\*\*+|___+)\s*$/.test(line)) return true;
    if (/^\s{0,3}>\s?/.test(line)) return true;
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) return true;
    if (line.includes("|") && nextLine && isAgyTableSep(nextLine)) return true;
    return false;
  };

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code blocks (``` or ~~~) — safe when unclosed mid-stream
    const fenceM = line.match(/^\s{0,3}(```+|~~~+)\s*([^\s`~]*)(.*)$/);
    if (fenceM) {
      const fenceChar = fenceM[1][0];
      const fenceLen = fenceM[1].length;
      const lang = fenceM[2] || "";
      const codeLines = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        const closeM = lines[i].match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
        if (closeM && closeM[1][0] === fenceChar && closeM[1].length >= fenceLen) {
          closed = true;
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      const codeText = codeLines.join("\n");
      const embedHtml = (typeof AgyEmbeds !== "undefined" && AgyEmbeds && typeof AgyEmbeds.renderFenceHtml === "function")
        ? AgyEmbeds.renderFenceHtml(lang, codeText, { streaming: Boolean(opts.streaming), closed })
        : null;
      if (embedHtml) {
        out.push(embedHtml);
      } else {
        out.push(renderAgyCodeBlockHtml(lang, codeText, !closed && Boolean(opts.streaming)));
      }
      continue;
    }

    // Headings (# .. ######)
    const headM = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*$/);
    if (headM) {
      const level = headM[1].length;
      out.push("<h" + level + ">" + formatAgyInline(headM[2].trim()) + "</h" + level + ">");
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s{0,3}(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      out.push("<hr>");
      i += 1;
      continue;
    }

    // GFM Pipe table
    if (line.includes("|") && i + 1 < lines.length && isAgyTableSep(lines[i + 1])) {
      const headers = splitMdTableRow(line);
      const aligns = splitMdTableRow(lines[i + 1]).map((sep) => {
        const trimmed = sep.trim();
        const left = trimmed.startsWith(":");
        const right = trimmed.endsWith(":");
        if (left && right) return "center";
        if (right) return "right";
        return "left";
      });
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|") && !/^\s{0,3}(?:```|~~~)/.test(lines[i])) {
        if (isAgyTableSep(lines[i])) { i += 1; continue; }
        bodyRows.push(splitMdTableRow(lines[i]));
        i += 1;
      }
      out.push(renderAgyTableHtml(headers, aligns, bodyRows));
      continue;
    }

    // Blockquotes & GitHub alerts (supports nested blocks inside)
    if (/^\s{0,3}>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s{0,3}>\s?/, ""));
        i += 1;
      }
      let alertCls = "";
      let alertTitle = "";
      const alertM = qLines.length ? qLines[0].trim().match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/i) : null;
      if (alertM) {
        const kind = alertM[1].toLowerCase();
        alertCls = " agy-alert-" + kind;
        alertTitle = '<div class="agy-alert-title">' + esc(alertM[1].toUpperCase()) + "</div>";
        qLines.shift();
      }
      out.push(
        '<blockquote class="' + alertCls.trim() + '">' +
          alertTitle +
          formatAgyBlocks(qLines.join("\n"), opts) +
        "</blockquote>"
      );
      continue;
    }

    // Nested Lists & GFM Task Lists
    const listM = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.+)$/);
    if (listM) {
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.+)$/);
        if (m) {
          const indent = m[1].replace(/\t/g, "  ").length;
          const ordered = /^\d/.test(m[2]);
          items.push({ indent, ordered, text: m[3] });
          i += 1;
        } else if (
          items.length &&
          lines[i].trim() &&
          /^\s{2,}\S/.test(lines[i]) &&
          !isBlockBoundary(lines[i], lines[i + 1])
        ) {
          items[items.length - 1].text += " " + lines[i].trim();
          i += 1;
        } else {
          break;
        }
      }
      const stack = [];
      let html = "";
      for (const it of items) {
        const tag = it.ordered ? "ol" : "ul";
        const taskM = !it.ordered ? it.text.match(/^\[([ xX])\]\s+([\s\S]*)$/) : null;
        if (!stack.length) {
          html += "<" + tag + (taskM ? ' class="agy-task-list"' : "") + ">";
          stack.push({ indent: it.indent, tag });
        } else if (it.indent > stack[stack.length - 1].indent + 1) {
          html += "<" + tag + (taskM ? ' class="agy-task-list"' : "") + ">";
          stack.push({ indent: it.indent, tag });
        } else {
          while (stack.length > 1 && it.indent < stack[stack.length - 1].indent) {
            const top = stack.pop();
            html += "</" + top.tag + ">";
          }
          if (stack[stack.length - 1].tag !== tag && it.indent <= stack[stack.length - 1].indent) {
            const top = stack.pop();
            html += "</" + top.tag + ">";
            html += "<" + tag + (taskM ? ' class="agy-task-list"' : "") + ">";
            stack.push({ indent: it.indent, tag });
          }
        }
        if (taskM) {
          const checked = taskM[1].toLowerCase() === "x";
          html += '<li class="agy-task-item"><span class="agy-task-box' + (checked ? " checked" : "") + '">' + (checked ? "&#10003;" : "") + "</span><span>" + formatAgyInline(taskM[2]) + "</span></li>";
        } else {
          html += "<li>" + formatAgyInline(it.text) + "</li>";
        }
      }
      while (stack.length) {
        html += "</" + stack.pop().tag + ">";
      }
      out.push(html);
      continue;
    }

    // Paragraph (preserves deliberate single-line breaks inside chat replies)
    const pLines = [];
    while (i < lines.length && !isBlockBoundary(lines[i], lines[i + 1])) {
      pLines.push(lines[i]);
      i += 1;
    }
    if (pLines.length) {
      out.push("<p>" + pLines.map((pl) => formatAgyInline(pl)).join("<br>") + "</p>");
    } else {
      i += 1;
    }
  }

  return out.join("");
}

function formatAgyMarkdown(text, opts = {}) {
  return '<div class="agy-md">' + formatAgyBlocks(text, opts) + "</div>";
}

async function fetchAgyQuickInfo() {
  try {
    const res = await fetch("/api/agy/info", { cache: "no-store" });
    if (res.ok) {
      agyUi.info = await res.json();
      lastAgyInfoMs = Date.now();
      processAgyNotifications(null, agyUi.info && agyUi.info.attentionSessions);
      syncAgyBadges();
    }
  } catch {}
}

async function refreshAgyDashboardOnly() {
  try {
    const [infoRes, sessRes, qRes] = await Promise.allSettled([
      fetch("/api/agy/info", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
      fetch("/api/agy/sessions?includeHidden=1", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
      fetch("/api/agy/queue", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
    ]);
    if (infoRes.status === "fulfilled" && infoRes.value) {
      agyUi.info = infoRes.value;
      if ("defaultSessionId" in infoRes.value) {
        agyUi.defaultSessionId = infoRes.value.defaultSessionId || null;
      }
      lastAgyInfoMs = Date.now();
    }
    if (sessRes.status === "fulfilled" && sessRes.value && Array.isArray(sessRes.value.sessions)) {
      agyUi.sessions = sessRes.value.sessions;
      if ("defaultSessionId" in sessRes.value) {
        agyUi.defaultSessionId = sessRes.value.defaultSessionId || null;
      }
    }
    if (qRes.status === "fulfilled" && qRes.value && Array.isArray(qRes.value.jobs)) {
      agyUi.queue = qRes.value.jobs;
    }
    processAgyNotifications(agyUi.sessions, agyUi.info && agyUi.info.attentionSessions);
    syncAgyBadges();
  } catch {}
}

async function fetchAgyUsage(force = false) {
  if (agyUi.usageLoading) return;
  agyUi.usageLoading = true;
  if (document.getElementById("agyShell")) updateAgyInPlace();
  try {
    const res = await fetch("/api/agy/usage" + (force ? "?refresh=1" : ""), { cache: "no-store" });
    const data = await res.json().catch(() => null);
    if (data && (data.ok || Array.isArray(data.groups))) {
      agyUi.usage = data;
      agyUi.usageError = data.error || "";
      agyUi.lastUsageFetchMs = Date.now();
    } else {
      agyUi.usageError = (data && data.error) || "HTTP " + res.status;
    }
  } catch (err) {
    agyUi.usageError = (err && err.message) || "Failed to load usage";
  } finally {
    agyUi.usageLoading = false;
    if (document.getElementById("agyShell")) updateAgyInPlace();
  }
}

async function setAgyEconomyMode(mode) {
  try {
    const data = await apiAuthFetch("/api/agy/economy", "POST", { mode });
    if (data && data.economy) {
      agyUi.info = { ...(agyUi.info || {}), economy: data.economy };
      if (agyUi.usage) agyUi.usage = { ...agyUi.usage, economy: data.economy };
      if (document.getElementById("agyShell")) updateAgyInPlace();
      showToast("Economy mode: " + mode.toUpperCase(), { tone: "ok" });
    }
  } catch (e) {
    showToast("Economy update failed: " + e.message, { tone: "error" });
  }
}

function ensureAgyUsageLoaded(maxAgeMs = 60000) {
  if (agyUi.usageLoading) return;
  if (agyUi.info && agyUi.info.available === false) return;
  if (!agyUi.usage || Date.now() - agyUi.lastUsageFetchMs >= maxAgeMs) {
    fetchAgyUsage(false);
  }
}

async function loadAgyView(forceMeta = false) {
  try {
    const needMeta = forceMeta || !agyUi.workspaces.length || !agyUi.models.length || (Date.now() - lastAgyMetaMs > 300000);
    const [infoRes, wsRes, modRes, sessRes, qRes] = await Promise.allSettled([
      fetch("/api/agy/info", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
      needMeta ? fetch("/api/agy/workspaces", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)) : Promise.resolve(null),
      needMeta ? fetch("/api/agy/models", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)) : Promise.resolve(null),
      fetch("/api/agy/sessions?includeHidden=1", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
      fetch("/api/agy/queue", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
    ]);
    if (infoRes.status === "fulfilled" && infoRes.value) {
      agyUi.info = infoRes.value;
      if ("defaultSessionId" in infoRes.value) {
        agyUi.defaultSessionId = infoRes.value.defaultSessionId || null;
      }
      lastAgyInfoMs = Date.now();
    }
    if (wsRes.status === "fulfilled" && wsRes.value && Array.isArray(wsRes.value.workspaces)) {
      agyUi.workspaces = wsRes.value.workspaces;
      if (!agyUi.selectedWorkspace && agyUi.workspaces.length) {
        agyUi.selectedWorkspace = agyUi.workspaces[0].name;
      }
    }
    if (modRes.status === "fulfilled" && modRes.value && Array.isArray(modRes.value.models)) {
      agyUi.models = modRes.value.models;
      agyUi.defaultModel = modRes.value.defaultModel || agyUi.defaultModel;
      if (!agyUi.selectedModel || (!localStorage.getItem("agyModel") && !agyUi.activeSession)) {
        agyUi.selectedModel = agyUi.defaultModel;
      }
    }
    if (needMeta && ((wsRes.status === "fulfilled" && wsRes.value) || (modRes.status === "fulfilled" && modRes.value))) {
      lastAgyMetaMs = Date.now();
    }
    if (sessRes.status === "fulfilled" && sessRes.value && Array.isArray(sessRes.value.sessions)) {
      agyUi.sessions = sessRes.value.sessions;
      if ("defaultSessionId" in sessRes.value) {
        agyUi.defaultSessionId = sessRes.value.defaultSessionId || null;
      }
    }
    if (qRes.status === "fulfilled" && qRes.value && Array.isArray(qRes.value.jobs)) {
      agyUi.queue = qRes.value.jobs;
    }
    agyUi.loaded = true;
    processAgyNotifications(agyUi.sessions, agyUi.info && agyUi.info.attentionSessions);
    syncAgyBadges();
    ensureAgyUsageLoaded();
    const pendingSid = agyUi.pendingDeepLinkSessionId || parseRoute().sessionId || "";
    if (pendingSid && Array.isArray(agyUi.sessions) && agyUi.sessions.some((s) => s && s.id === pendingSid)) {
      agyUi.pendingDeepLinkSessionId = "";
      selectAgySession(pendingSid);
    }
  } catch (err) {
    agyUi.msg = err.message;
  }
}

function isUserEditingForm() {
  if (agyUi.settingsOpen) return true;
  if (readmeUi.editing) return true;
  const modalIds = ["authModal", "envModal", "agyImageModal", "actionSheet", "logsSheet", "readmeTocSheet", "drawerCustomizeSheet"];
  for (const mid of modalIds) {
    const m = document.getElementById(mid);
    if (m && m.style.display === "flex") return true;
  }
  const el = document.activeElement;
  if (!el) return false;
  return ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}

async function apiAuthFetch(url, method, bodyObj, timeoutMs = 30000) {
  let tok = await resolvePersistedToken();
  if (!isUnlocked() && !tok) {
    openAuthModal();
    throw new Error("Unlock controls with your PIN or token first");
  }
  if (tok) authState.authenticated = true;
  const makeHeaders = (t) => {
    const h = { "Content-Type": "application/json" };
    if (t) h["X-Cluster-Token"] = t;
    return h;
  };
  const bodyStr = bodyObj !== undefined && bodyObj !== null ? JSON.stringify(bodyObj) : undefined;
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: makeHeaders(tok),
    body: bodyStr,
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401) {
    let tokenRejected = false;
    if (tok) {
      try {
        const reauth = await fetch("/api/auth/session", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: tok }),
        });
        if (reauth.ok) {
          persistToken(tok);
          authState.authenticated = true;
          authState.via = "cookie";
          updateAuthBtn();
          const retryRes = await fetch(url, {
            method,
            credentials: "same-origin",
            headers: makeHeaders(tok),
            body: bodyStr,
            signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
          });
          const retryJson = await retryRes.json().catch(() => ({}));
          if (retryRes.status !== 401) {
            return retryJson;
          }
          throw new Error((retryJson && retryJson.error) || "Upstream request rejected (401)");
        } else if (reauth.status === 401) {
          tokenRejected = true;
        } else {
          throw new Error("Auth refresh failed (HTTP " + reauth.status + ")");
        }
      } catch (err) {
        if (!tokenRejected) throw err;
      }
    } else {
      try {
        const ref = await fetch("/api/auth/refresh", {
          method: "POST",
          credentials: "same-origin",
        });
        if (ref.ok) {
          const rd = await ref.json().catch(() => ({}));
          if (rd.token) {
            tok = rd.token;
            persistToken(tok);
            const retryRes = await fetch(url, {
              method,
              credentials: "same-origin",
              headers: makeHeaders(tok),
              body: bodyStr,
              signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
            });
            const retryJson = await retryRes.json().catch(() => ({}));
            if (retryRes.status !== 401) {
              authState.authenticated = true;
              authState.via = "cookie";
              updateAuthBtn();
              return retryJson;
            }
            throw new Error((retryJson && retryJson.error) || "Upstream request rejected (401)");
          }
        } else if (ref.status === 401) {
          authState.authenticated = false;
          authState.via = "none";
          updateAuthBtn();
          openAuthModal();
          throw new Error("Session expired or unauthorized (401)");
        }
      } catch (err) {
        if (err && /Session expired|Upstream request rejected/.test(err.message)) throw err;
      }
    }
    if (tokenRejected) {
      clearPersistedToken();
      authState.authenticated = false;
      authState.via = "none";
      updateAuthBtn();
      openAuthModal();
    }
    throw new Error("Session expired or unauthorized (401)");
  }
  return json;
}

function syncGuardianBadges() {
  const gs = guardianUi.status;
  const st = gs && gs.state ? gs.state : {};
  const mood = st.lastMood || "initializing";
  const degradedCount = Object.values(st.cogs || {}).filter((c) => c && (c.state === "degraded" || c.state === "offline")).length;
  const isAlert = Boolean(gs && gs.available && (degradedCount > 0 || mood === "degraded" || mood === "critical"));
  const tabBadge = document.getElementById("guardianBadge");
  if (tabBadge) {
    if (isAlert) {
      tabBadge.textContent = String(degradedCount || "!");
      tabBadge.style.display = "inline-flex";
    } else {
      tabBadge.style.display = "none";
    }
  }
  const moreBadge = document.getElementById("moreGuardianBadge");
  if (moreBadge) {
    if (isAlert) {
      moreBadge.textContent = mood === "critical" ? "Critical" : "Degraded";
      moreBadge.className = "pill pill-red";
      moreBadge.style.display = "inline-flex";
    } else {
      moreBadge.style.display = "none";
    }
  }
  syncMoreAlertDot();
}

async function fetchGuardianStatus() {
  try {
    const res = await fetch("/api/guardian/status", { cache: "no-store" });
    if (res.ok) {
      guardianUi.status = await res.json();
      lastGuardianMs = Date.now();
      syncGuardianBadges();
    }
  } catch {}
}

async function loadGuardianView() {
  try {
    const [stRes, histRes, runsRes] = await Promise.allSettled([
      fetch("/api/guardian/status", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
      fetch("/api/guardian/history?limit=36", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
      fetch("/api/guardian/runs?limit=15", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
    ]);
    if (stRes.status === "fulfilled" && stRes.value) {
      guardianUi.status = stRes.value;
      lastGuardianMs = Date.now();
    }
    if (histRes.status === "fulfilled" && histRes.value && Array.isArray(histRes.value.snapshots)) {
      guardianUi.history = histRes.value.snapshots;
    }
    if (runsRes.status === "fulfilled" && runsRes.value && Array.isArray(runsRes.value.runs)) {
      guardianUi.runs = runsRes.value.runs;
    }
    guardianUi.loaded = true;
    syncGuardianBadges();
  } catch (err) {
    guardianUi.err = err.message;
  }
}

async function runGuardianSweep(dryRun = false) {
  if (guardianUi.running) return;
  if (!isUnlocked()) { openAuthModal(); return; }
  guardianUi.running = true;
  guardianUi.err = "";
  guardianUi.msg = dryRun ? "Running dry-run..." : "Running health sweep...";
  render(true);
  try {
    const out = await apiAuthFetch("/api/guardian/run", "POST", { trigger: "manual", dryRun }, 150000);
    if (!out || !out.ok) {
      throw new Error((out && out.error) || "Guardian sweep failed");
    }
    const r = out.run || {};
    guardianUi.msg = (r.headline || "Sweep finished") + (r.durationSec ? " (" + r.durationSec + "s)" : "");
    await loadGuardianView();
  } catch (e) {
    guardianUi.err = e.message;
    guardianUi.msg = "";
  } finally {
    guardianUi.running = false;
    render(true);
  }
}

async function setGuardianConfig(patch) {
  try {
    const out = await apiAuthFetch("/api/guardian/config", "POST", patch);
    if (!out || !out.ok) throw new Error((out && out.error) || "Config update failed");
    guardianUi.msg = "Settings saved.";
    guardianUi.err = "";
    showToast("Guardian settings saved", { tone: "ok" });
    await loadGuardianView();
    render(true);
  } catch (e) {
    guardianUi.err = e.message;
    render(true);
  }
}

async function acceptAbsentCog(nodeId) {
  try {
    await apiAuthFetch("/api/guardian/cogs/" + encodeURIComponent(nodeId) + "/accept", "POST", {
      reason: "Accepted offline by operator via Pocket Cloud",
    });
    guardianUi.msg = "Retired " + nodeId + ".";
    showToast("Marked " + nodeId + " retired", { tone: "ok" });
    await loadGuardianView();
    render(true);
  } catch (e) {
    guardianUi.err = e.message;
    render(true);
  }
}

async function resetCogState(nodeId) {
  try {
    await apiAuthFetch("/api/guardian/cogs/" + encodeURIComponent(nodeId) + "/reset", "POST", {});
    guardianUi.msg = "Re-watching " + nodeId + ".";
    showToast("Re-watching " + nodeId, { tone: "ok" });
    await loadGuardianView();
    render(true);
  } catch (e) {
    guardianUi.err = e.message;
    render(true);
  }
}

async function proxyNode(nodeId, method, path, body = null) {
  return await apiAuthFetch("/api/cluster/nodes/" + encodeURIComponent(nodeId) + "/proxy", "POST", { method, path, body });
}

async function fetchOverview() {
  const res = await fetch("/api/cluster/overview", { cache: "no-store" });
  if (!res.ok) throw new Error("HTTP " + res.status);
  overview = await res.json();
  lastUpdated = new Date();
  lastOverviewMs = Date.now();
  updateHeaderAndSummary();
}

async function fetchAppDrawer() {
  try {
    const res = await fetch("/api/apps/drawer", { cache: "no-store" });
    if (res.ok) {
      appDrawerState = await res.json();
      lastAppDrawerMs = Date.now();
      const customSheet = document.getElementById("drawerCustomizeSheet");
      if (customSheet && customSheet.style.display === "flex") {
        renderDrawerCustomizeSheet();
      }
    }
  } catch {}
}

async function fetchNodeDetails(nodeId) {
  const res = await fetch("/api/cluster/nodes/" + encodeURIComponent(nodeId) + "/details", { cache: "no-store" });
  if (!res.ok) throw new Error("HTTP " + res.status);
  selectedDetails = await res.json();
}

function updateHeaderAndSummary() {
  if (!overview) return;
  const s = overview.summary || {};
  const ha = overview.ha || {};
  const e = overview.energy || {};
  const cur = e.current || {};
  const est = e.stats || {};

  const host = isLocalMdnsOrigin()
    ? (overview.haHostname || "pocket-cloud.local")
    : (window.location.host || overview.haHostname || "pocket-cloud.local");
  const th = document.getElementById("titleHost");
  if (th) th.textContent = " — " + host;
  else document.getElementById("titleText").textContent = "Pocket Cloud — " + host;

  const timeStr = lastUpdated ? lastUpdated.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" }) : "";
  const subEl = document.getElementById("subText");
  if (subEl) {
    subEl.textContent = "Served by " + overview.servedBy + (timeStr ? " · " + timeStr : "");
  }
  const brandEl = document.querySelector("header .brand");
  if (brandEl) {
    brandEl.title = "Pocket Cloud — " + host + " (Served by " + overview.servedBy + ")";
  }

  const leader = ha.leaderNodeId || overview.servedBy || "—";
  const onlineCloud = s.onlineWorkerNodes ?? s.onlineNodes ?? 0;
  const totalCloud = s.workerNodes ?? s.totalNodes ?? 0;
  const offlineCloud = s.offlineNodes || 0;
  const epCount = s.endpointNodes || 0;
  const epActive = s.activeEndpoints || 0;
  const epAsleep = s.asleepNodes || 0;
  const mobSubLabel = document.getElementById("mobSubLabel");
  if (mobSubLabel) {
    mobSubLabel.textContent =
      onlineCloud + "/" + totalCloud + " up" +
      (cur && typeof cur.power === "number" ? " · " + cur.power + "W" : "") +
      " · " + leader;
  }
  const mobDot = document.getElementById("mobHaDot");
  if (mobDot) mobDot.className = "dot" + (offlineCloud > 0 ? " dot-red" : "");

  const moreRes = document.getElementById("moreResourcesMeta");
  if (moreRes) moreRes.textContent = fmtGB(s.availRamMB) + " free";
  const moreEnergy = document.getElementById("moreEnergyMeta");
  if (moreEnergy) moreEnergy.textContent = cur && typeof cur.power === "number" ? cur.power + " W" : "—";
  const meshBadge = document.getElementById("moreMeshBadge");
  if (meshBadge) {
    if (offlineCloud > 0) {
      meshBadge.textContent = offlineCloud + " offline";
      meshBadge.style.display = "inline-flex";
    } else {
      meshBadge.style.display = "none";
    }
  }

  const haText = document.getElementById("haText");
  if (haText) haText.textContent = leader;
  const haPill = document.getElementById("haPill");
  if (haPill) {
    haPill.className = "pill pill-green hide-mobile";
    haPill.title = "Leader: " + leader + " · Served by " + overview.servedBy + (timeStr ? " · " + timeStr : "");
  }
  const haDot = document.getElementById("haDot");
  if (haDot) haDot.className = "dot";

  function setKpiTextWithFlash(node, nextText) {
    if (!node) return;
    const prev = node.dataset.prevKpi;
    if (node.textContent !== nextText) {
      node.textContent = nextText;
      if (prev !== undefined && prev !== nextText && window.PocketUI && window.PocketUI.motion) {
        const card = node.closest(".kpi-card");
        if (card) window.PocketUI.motion.pulse(card, "kpi-flash");
      }
    }
    node.dataset.prevKpi = nextText;
  }

  const sumNodes = document.getElementById("sumNodes");
  setKpiTextWithFlash(sumNodes, onlineCloud + " / " + totalCloud);
  const sumServed = document.getElementById("sumServed");
  if (sumServed) {
    const parts = [];
    parts.push(offlineCloud > 0 ? offlineCloud + " offline" : (epCount > 0 ? "All cloud up" : "All online"));
    if (epCount > 0) {
      if (epActive > 0 && epAsleep > 0) parts.push(epActive + "/" + epCount + " VIP active");
      else if (epActive > 0) parts.push(epActive + " VIP active");
      else parts.push(epAsleep + " asleep");
    }
    sumServed.textContent = parts.join(" · ");
  }

  const sumPower = document.getElementById("sumPower");
  const sumPowerSub = document.getElementById("sumPowerSub");
  if (cur && typeof cur.power === "number") {
    setKpiTextWithFlash(sumPower, cur.power + " W");
    if (sumPowerSub) {
      sumPowerSub.textContent =
        (est.estMonthlyCostUsd != null ? "~$" + est.estMonthlyCostUsd + "/mo · " : "") + (e.device || "Cluster Power");
    }
  } else {
    setKpiTextWithFlash(sumPower, e.connected ? "Listening..." : "MQTT off");
    if (sumPowerSub) sumPowerSub.textContent = e.lastError || e.topic || "zigbee2mqtt/cluster-power";
  }

  const sumRam = document.getElementById("sumRam");
  setKpiTextWithFlash(sumRam, fmtGB(s.availRamMB) + " / " + fmtGB(s.totalRamMB));
  const sumCores = document.getElementById("sumCores");
  if (sumCores) sumCores.textContent = (s.totalCores || 0) + " cores";
  const sumDisk = document.getElementById("sumDisk");
  setKpiTextWithFlash(sumDisk, fmtStorage(s.availDiskMB) + " free");
  const sumApps = document.getElementById("sumApps");
  if (sumApps) sumApps.textContent = (s.runningApps || 0) + " apps running";
  syncMoreAlertDot();
}

function renderFleet() {
  const s = (overview && overview.summary) || {};
  const nodes = (overview && overview.nodes) || [];
  const apps = ((overview && overview.apps) || []).filter((a) => !a.system);
  const hostedQuick = apps.filter((a) => a.runtime !== "docker" && a.healthyInstances > 0);
  const dockerQuickWeb = apps.filter((a) => a.runtime === "docker" && a.healthyInstances > 0 && pickDockerAppUrl(a));

  const mobStrip = '<div class="mob-strip mobile-only">' +
    '<button type="button" class="mob-strip-cell" onclick="goHash(\'#resources\')">' +
      '<div class="label">RAM free</div>' +
      '<div class="val num">' + esc(fmtGB(s.availRamMB)) + '</div>' +
    '</button>' +
    '<button type="button" class="mob-strip-cell" onclick="goHash(\'#resources\')">' +
      '<div class="label">Disk free</div>' +
      '<div class="val num">' + esc(fmtStorage(s.availDiskMB)) + '</div>' +
    '</button>' +
    '<button type="button" class="mob-strip-cell" onclick="goHash(\'#apps\')">' +
      '<div class="label">Apps</div>' +
      '<div class="val num">' + esc((s.runningApps || 0) + " up") + '</div>' +
    '</button>' +
  '</div>';

  const launcherChips = hostedQuick.map((a) =>
    '<a href="' + esc(a.routePrefix ? a.routePrefix + "/" : "#apps") + '" target="_blank" rel="noopener" class="app-chip">' +
      '<span class="dot-sm"></span>' + esc(a.displayName || a.name) +
    '</a>'
  ).join("") +
  dockerQuickWeb.map((a) => {
    const dUrl = pickDockerAppUrl(a);
    return '<a href="' + esc(dUrl) + '" target="_blank" rel="noopener" class="app-chip">' +
      '<span class="dot-sm"></span>' + esc(a.displayName || a.name) +
    '</a>';
  }).join("");

  const quickHtml = '<div class="card desktop-only" style="padding:9px 12px;margin-bottom:10px">' +
    '<div class="row h-scroll-row" data-hscroll="fleet-apps">' +
      (launcherChips || '<span class="small">No apps running</span>') +
      '<button type="button" class="app-chip" onclick="goHash(\'#apps\')" style="color:#7dd3fc">All apps &rsaquo;</button>' +
    '</div>' +
  '</div>';

  const gs = guardianUi.status;
  const gSt = gs && gs.state ? gs.state : {};
  const gMood = gSt.lastMood || "initializing";
  const showGuardian = Boolean(gs && gs.available && (gMood !== "healthy" || guardianUi.running));
  const guardianStrip = showGuardian
    ? '<div class="card guardian-strip clickable" onclick="goHash(\'#guardian\')" style="padding:10px 14px">' +
        '<div class="row" style="min-width:0;flex:1 1 200px;flex-wrap:nowrap">' +
          '<span class="dot-sm ' + (gMood === "degraded" || gMood === "critical" ? "dot-red-static" : "dot-amber") + '"></span>' +
          '<strong style="font-size:0.9rem;white-space:nowrap">Guardian</strong>' +
          '<span class="small top-proc" style="color:#e2e8f0">' + esc(gSt.lastHeadline || gMood) + '</span>' +
        '</div>' +
        '<span class="small" style="color:#7dd3fc;flex-shrink:0">' + (guardianUi.running ? "Sweeping..." : "Inspect &rsaquo;") + '</span>' +
      '</div>'
    : '';

  if (!nodes.length) return mobStrip + quickHtml + guardianStrip + '<div class="card">No nodes discovered yet.</div>';

  const renderNodeCard = (n) => {
    const memTotal = (n.mem && n.mem.totalMB) || 0;
    const memAvail = (n.mem && (n.mem.availableMB ?? n.mem.freeMB)) || 0;
    const memUsedPct = memTotal ? Math.round(((memTotal - memAvail) / memTotal) * 100) : 0;
    const diskPct = (n.disk && n.disk.usePct) || 0;
    const load1 = n.cpu && n.cpu.loadAvg ? n.cpu.loadAvg[0] : 0;
    const cores = (n.cpu && n.cpu.cores) || 1;
    const hasWorkPct = n.cpu && typeof n.cpu.workloadPct === "number";
    const cpuPct = hasWorkPct ? n.cpu.workloadPct : Math.min(100, Math.round((load1 / cores) * 100));
    const battPct = n.battery && typeof n.battery.percentage === "number" ? n.battery.percentage : null;
    const battTemp = n.battery && typeof n.battery.temperature === "number" ? Math.round(n.battery.temperature) + "°C" : "";
    const svcs = Array.isArray(n.services) ? n.services : [];
    const nodeApps = Array.isArray(n.apps) ? n.apps : [];
    const activeApps = nodeApps.filter((ap) => ap && ap.state === "run");
    const alerts = (Array.isArray(n.healthAlerts) ? n.healthAlerts : []).filter((a) => a.level === "crit" || a.level === "warn");
    const downSvcs = svcs.filter((sv) => sv && !nodeApps.some((a) => a.name === sv.name) && sv.state !== "run" && sv.enabled !== false);
    const isAndroid = (n.platform || ((n.nodeId || "").startsWith("android-") ? "android" : "linux")) === "android";
    const isEp = isEndpointNode(n);
    const b = n.bridge || {};
    const model = isAndroid ? (b.model || n.model || "Android") : (n.osModel || n.model || (n.platform || "Linux"));

    let topBadge = "";
    if (!n.online) {
      topBadge = isEp ? '<span class="pill pill-sleep">Asleep</span>' : '<span class="pill pill-red">Offline</span>';
    } else if (isEp) {
      topBadge = '<span class="pill pill-purple">VIP Input</span>';
    } else if (alerts.length) {
      topBadge = '<span class="pill ' + (alerts[0].level === "crit" ? "pill-red" : "pill-amber") + '">' + esc(alerts[0].message) + '</span>';
    } else if (n.isLeader) topBadge = '<span class="pill pill-amber">Leader</span>';
    else if (n.isRoaming) topBadge = '<span class="pill pill-purple">Roaming</span>';
    else if (n.usbTetherActive) topBadge = '<span class="pill pill-teal">USB Tether</span>';
    else if (n.btTetherActive) topBadge = '<span class="pill pill-teal">BT Tether</span>';

    const dotCls = n.online ? "" : (isEp ? "dot-sleep" : "dot-red-static");
    const cardCls = "card node-card clickable" + (isEp && !n.online ? " node-card-asleep" : "");

    const activeHosted = activeApps.filter((a) => a.runtime !== "docker");
    const activeDocker = activeApps.filter((a) => a.runtime === "docker");
    const workloadParts = activeHosted.slice(0, 3).map((a) => esc(a.displayName || a.name));
    if (activeHosted.length > 3) workloadParts.push("+" + (activeHosted.length - 3));
    if (activeDocker.length > 0) {
      if (activeDocker.length <= 2 && !activeHosted.length) {
        workloadParts.push(...activeDocker.map((a) => esc(a.displayName || a.name)));
      } else {
        workloadParts.push(activeDocker.length + " Docker");
      }
    }
    const workloadText = isEp
      ? (workloadParts.length ? workloadParts.join(" · ") : "User endpoint")
      : (workloadParts.length ? workloadParts.join(" · ") : (nodeApps.length ? "Standby" : "Idle"));
    const powerText = isAndroid
      ? (battPct != null ? battPct + "%" : "—") + (battTemp ? " · " + battTemp : "")
      : (battPct != null ? battPct + "%" : "AC") + (battTemp ? " · " + battTemp : "");

    return '<div class="' + cardCls + '" style="padding:12px 14px" onclick="goHash(\'#node/' + encodeURIComponent(n.nodeId) + '\')">' +
      '<div class="row" style="justify-content:space-between;align-items:center;flex-wrap:nowrap">' +
        '<div class="row" style="min-width:0;flex:1;flex-wrap:nowrap;gap:8px">' +
          '<span class="dot-sm ' + dotCls + '"></span>' +
          '<div style="min-width:0;flex:1">' +
            '<div class="top-proc" style="font-size:1rem;font-weight:700">' + esc(n.nodeId) + '</div>' +
            '<div class="small top-proc">' + esc(model) + (n.online ? ' · ' + esc(cores) + 'c' : (isEp ? ' · battery-mobile' : ' · ' + esc(cores) + 'c')) + '</div>' +
          '</div>' +
        '</div>' +
        (topBadge ? '<div style="flex-shrink:0">' + topBadge + '</div>' : '') +
      '</div>' +
      '<div class="small mono hide-mobile" style="margin-top:6px;overflow-wrap:anywhere">' +
        'TS ' + esc(n.tailscaleIp || "—") + ' · LAN ' + esc(n.lanIp || "—") + (n.online ? ' · Up ' + esc(fmtUptime(n.osUptimeSec)) : '') +
      '</div>' +
      (n.online ? (
        '<div class="mini-meters">' +
          '<div>' +
            '<div class="mini-meter-head"><span>CPU</span><strong>' + cpuPct + '%</strong></div>' +
            '<div class="bar" style="height:5px"><div class="bar-fill ' + barClass(cpuPct) + '" style="width:' + cpuPct + '%"></div></div>' +
          '</div>' +
          '<div>' +
            '<div class="mini-meter-head"><span>RAM</span><strong>' + esc(fmtGB(memAvail)) + '</strong></div>' +
            '<div class="bar" style="height:5px"><div class="bar-fill ' + barClass(memUsedPct) + '" style="width:' + memUsedPct + '%"></div></div>' +
          '</div>' +
          '<div>' +
            '<div class="mini-meter-head"><span>Disk</span><strong>' + esc(n.disk ? fmtStorage(n.disk.availMB) : "—") + '</strong></div>' +
            '<div class="bar" style="height:5px"><div class="bar-fill ' + barClass(diskPct) + '" style="width:' + diskPct + '%"></div></div>' +
          '</div>' +
        '</div>' +
        '<div class="row" style="justify-content:space-between;margin-top:8px;flex-wrap:nowrap">' +
          '<span class="small top-proc" style="min-width:0">' + workloadText + '</span>' +
          '<span class="small num" style="flex-shrink:0">' + esc(powerText) + '</span>' +
        '</div>' +
        (!isEp && downSvcs.length ? '<div class="svc-chips" style="margin-top:6px">' + downSvcs.map((sv) => '<span class="pill pill-amber">' + esc(sv.name) + ' down</span>').join("") + '</div>' : '')
      ) : (
        isEp
          ? '<div class="small sleep-note">Not actively in use &middot; preserving battery</div>'
          : '<div class="small" style="margin-top:8px;color:#fca5a5">' + esc(n.error || "Unreachable") + '</div>'
      )) +
    '</div>';
  };

  const workerNodes = nodes.filter((n) => !isEndpointNode(n));
  const endpointNodes = nodes.filter((n) => isEndpointNode(n));
  const activeEpCount = endpointNodes.filter((n) => n.online).length;
  const nodesHtml = '<div class="nodes-grid">' + workerNodes.map(renderNodeCard).join("") + '</div>' +
    (endpointNodes.length
      ? '<div class="fleet-section-head">' +
          '<span class="fleet-section-title">User Endpoints</span>' +
          '<span class="small">' + activeEpCount + '/' + endpointNodes.length + ' active &middot; battery-saving</span>' +
        '</div>' +
        '<div class="nodes-grid">' + endpointNodes.map(renderNodeCard).join("") + '</div>'
      : '');

  return mobStrip + quickHtml + guardianStrip + nodesHtml;
}

function renderCapPills(n) {
  const caps = Array.isArray(n && n.capabilities) ? n.capabilities : [];
  const pills = [];
  const platform = (n && n.platform) || "android";
  if (platform !== "android") {
    pills.push('<span class="pill pill-blue">' + esc(platform.toUpperCase()) + "</span>");
  }
  if (caps.includes("agy")) {
    const ver = n && n.agyVersion ? " v" + n.agyVersion : "";
    pills.push('<span class="pill pill-purple">AGY' + esc(ver) + "</span>");
  }
  if (caps.includes("docker")) pills.push('<span class="pill pill-teal">Docker</span>');
  if (caps.includes("gpu")) pills.push('<span class="pill pill-green">GPU</span>');
  return pills.join("");
}

function renderAlertPills(alerts) {
  const list = Array.isArray(alerts) ? alerts : [];
  if (!list.length) return "";
  return list.map((a) => {
    const cls = a.level === "crit" ? "pill-red" : a.level === "warn" ? "pill-amber" : "pill-blue";
    return '<span class="pill ' + cls + '">' + esc(a.message) + '</span>';
  }).join(" ");
}

function scoreDeployHeadroom(n) {
  if (!n.online || isEndpointNode(n)) return -1;
  const ramAvail = (n.mem && (n.mem.availableMB ?? n.mem.freeMB)) || 0;
  const diskAvailGB = ((n.disk && n.disk.availMB) || 0) / 1024;
  const load1 = (n.cpu && n.cpu.loadAvg && n.cpu.loadAvg[0]) || 0;
  const cores = (n.cpu && n.cpu.cores) || 1;
  const cpuFrac = n.cpu && typeof n.cpu.workloadPct === "number" ? n.cpu.workloadPct / 100 : load1 / Math.max(1, cores);
  const swapUsedMB = (n.mem && n.mem.swapUsedMB) || 0;
  const orphans = n.orphanTermuxApiCount || 0;
  const temp = (n.battery && n.battery.temperature) || 28;
  const runningAppsCount = (n.apps || []).filter((a) => a.state === "run").length;
  return Math.round(ramAvail / 25 + diskAvailGB * 0.4 - cpuFrac * 20 - swapUsedMB / 256 - Math.min(30, orphans * 0.5) - Math.max(0, temp - 32) * 4 - runningAppsCount * 35);
}

function setResTab(tab) {
  uiState.resTab = tab || "nodes";
  render(true);
}

function renderPoolBar(label, unitFormatter, segments, freeTotalText, usedTailName) {
  const sumAll = segments.reduce((a, x) => a + x.val, 0) || 1;
  const activeSegs = segments.filter((seg) => seg.name !== usedTailName && seg.val > 0).slice().sort((a, b) => b.val - a.val);
  const topSegs = activeSegs.slice(0, 4);
  const otherVal = activeSegs.slice(4).reduce((a, x) => a + x.val, 0);
  const usedSeg = segments.find((seg) => seg.name === usedTailName);
  const legendItems = [...topSegs];
  if (otherVal > 0) legendItems.push({ name: "Other nodes", val: otherVal, color: "#475569" });
  if (usedSeg && usedSeg.val > 0) legendItems.push(usedSeg);

  return '<div class="pool-row">' +
    '<div class="bar-head"><strong>' + esc(label) + '</strong><span>' + esc(freeTotalText) + '</span></div>' +
    '<div class="pool-track">' +
      segments.map((seg) => {
        const pct = Math.max(0, (seg.val / sumAll) * 100);
        if (pct <= 0.1) return "";
        return '<div class="pool-seg" title="' + esc(seg.name + ": " + unitFormatter(seg.val)) + '" style="width:' + pct.toFixed(2) + '%;background:' + seg.color + '"></div>';
      }).join("") +
    '</div>' +
    '<div class="pool-legend">' +
      legendItems.map((seg) => '<span><span class="swatch" style="background:' + seg.color + '"></span>' + esc(seg.name) + ': <strong>' + esc(unitFormatter(seg.val)) + '</strong></span>').join("") +
    '</div>' +
  '</div>';
}

function renderResources() {
  const s = (overview && overview.summary) || {};
  const nodes = (overview && overview.nodes) || [];
  const online = nodes.filter((n) => n.online);
  const allApps = ((overview && overview.apps) || []);

  const ramAvail = s.availRamMB || 0;
  const ramTotal = s.totalRamMB || 0;
  const ramUsedPct = ramTotal ? Math.round(((ramTotal - ramAvail) / ramTotal) * 100) : 0;
  const diskAvail = s.availDiskMB || 0;
  const diskTotal = s.totalDiskMB || 0;
  const diskUsedPct = diskTotal ? Math.round(((diskTotal - diskAvail) / diskTotal) * 100) : 0;

  const avgCpuPct = online.length
    ? Math.round(online.reduce((acc, n) => {
        const c = (n.cpu && n.cpu.cores) || 1;
        const l = (n.cpu && n.cpu.loadAvg && n.cpu.loadAvg[0]) || 0;
        const p = n.cpu && typeof n.cpu.workloadPct === "number" ? n.cpu.workloadPct : Math.min(100, Math.round((l / c) * 100));
        return acc + p;
      }, 0) / online.length)
    : 0;
  const avgLoad = online.length
    ? (online.reduce((acc, n) => acc + ((n.cpu && n.cpu.loadAvg && n.cpu.loadAvg[0]) || 0), 0) / online.length).toFixed(2)
    : "0.00";

  const sortedNodes = nodes.slice().sort((a, b) => scoreDeployHeadroom(b) - scoreDeployHeadroom(a));
  const topPickId = sortedNodes[0] && sortedNodes[0].online ? sortedNodes[0].nodeId : null;

  const hasCleanupNeed = (s.alertCount || 0) > 0 || (s.totalOrphans || 0) > 0 || (s.totalReclaimableMB || 0) > 0;
  const healthLine = hasCleanupNeed
    ? '<div class="row" style="justify-content:space-between;margin-top:12px;padding-top:10px;border-top:1px solid var(--border)">' +
        '<div class="row">' +
          ((s.alertCount || 0) > 0 ? '<span class="pill pill-amber num">' + esc(s.alertCount) + ' alerts</span>' : '') +
          ((s.totalOrphans || 0) > 0 ? '<span class="pill pill-red num">' + esc(s.totalOrphans) + ' leaked</span>' : '') +
          ((s.totalReclaimableMB || 0) > 0 ? '<span class="pill pill-teal num">' + esc(s.totalReclaimableMB) + ' MB reclaimable</span>' : '') +
        '</div>' +
        '<button class="btn-sm btn-teal" onclick="confirmCleanup(\'all\')">Clean up</button>' +
      '</div>'
    : '<div class="row small" style="margin-top:12px;padding-top:10px;border-top:1px solid var(--border);gap:6px">' +
        '<span class="dot-sm"></span><span>Healthy &middot; 0 alerts &middot; 0 leaked helpers</span>' +
      '</div>';

  const capacityCard = '<div class="card" style="margin-bottom:12px">' +
    '<div class="row" style="justify-content:space-between;margin-bottom:4px">' +
      '<h2 style="font-size:1.12rem">Capacity</h2>' +
      (topPickId ? '<span class="pill pill-amber">&#9733; Best next: ' + esc(topPickId) + '</span>' : '') +
    '</div>' +
    '<div class="bar-wrap">' +
      '<div class="bar-head"><span>RAM</span><span class="num">' + esc(fmtGB(ramAvail)) + ' free / ' + esc(fmtGB(ramTotal)) + '</span></div>' +
      '<div class="bar"><div class="bar-fill ' + barClass(ramUsedPct) + '" style="width:' + ramUsedPct + '%"></div></div>' +
    '</div>' +
    '<div class="bar-wrap">' +
      '<div class="bar-head"><span>Disk</span><span class="num">' + esc(fmtStorage(diskAvail)) + ' free / ' + esc(fmtStorage(diskTotal)) + '</span></div>' +
      '<div class="bar"><div class="bar-fill ' + barClass(diskUsedPct) + '" style="width:' + diskUsedPct + '%"></div></div>' +
    '</div>' +
    '<div class="bar-wrap">' +
      '<div class="bar-head"><span>CPU (' + esc(s.totalCores || 0) + ' cores)</span><span class="num">' + avgCpuPct + '% · load ' + esc(avgLoad) + '</span></div>' +
      '<div class="bar"><div class="bar-fill ' + barClass(avgCpuPct) + '" style="width:' + avgCpuPct + '%"></div></div>' +
    '</div>' +
    healthLine +
    (lastCleanupMsg ? '<div class="small" style="color:#86efac;margin-top:8px">' + esc(lastCleanupMsg) + '</div>' : '') +
  '</div>';

  const tab = uiState.resTab || "nodes";
  const segSwitch = '<div class="view-bar">' +
    '<div class="seg-bar">' +
      '<button type="button" class="seg-btn ' + (tab === "nodes" ? "active" : "") + '" onclick="setResTab(\'nodes\')">Nodes (' + nodes.length + ')</button>' +
      '<button type="button" class="seg-btn ' + (tab === "pools" ? "active" : "") + '" onclick="setResTab(\'pools\')">Pools</button>' +
      '<button type="button" class="seg-btn ' + (tab === "placement" ? "active" : "") + '" onclick="setResTab(\'placement\')">Placement</button>' +
    '</div>' +
    '<span class="small hide-mobile">Sorted by free deploy headroom</span>' +
  '</div>';

  let bodyHtml = "";
  if (tab === "pools") {
    const cpuSegs = online.map((n, i) => ({ name: n.nodeId, val: (n.cpu && n.cpu.cores) || 0, color: NODE_PALETTE[i % NODE_PALETTE.length] }));
    const ramSegs = online.map((n, i) => ({ name: n.nodeId, val: (n.mem && (n.mem.availableMB ?? n.mem.freeMB)) || 0, color: NODE_PALETTE[i % NODE_PALETTE.length] }));
    ramSegs.push({ name: "Used", val: Math.max(0, ramTotal - ramAvail), color: "rgba(148,163,184,0.22)" });
    const diskSegs = online.map((n, i) => ({ name: n.nodeId, val: (n.disk && n.disk.availMB) || 0, color: NODE_PALETTE[i % NODE_PALETTE.length] }));
    diskSegs.push({ name: "Used", val: Math.max(0, diskTotal - diskAvail), color: "rgba(148,163,184,0.22)" });

    bodyHtml = '<div class="card">' +
      '<h3 style="margin-bottom:2px">Pools</h3>' +
      renderPoolBar("CPU", (v) => v + " cores", cpuSegs, (s.totalCores || 0) + " cores", "") +
      renderPoolBar("RAM", (v) => fmtGB(v), ramSegs, fmtGB(ramAvail) + " free / " + fmtGB(ramTotal), "Used") +
      renderPoolBar("Disk", (v) => fmtStorage(v), diskSegs, fmtStorage(diskAvail) + " free / " + fmtStorage(diskTotal), "Used") +
    '</div>';
  } else if (tab === "placement") {
    const matrixApps = allApps.filter((a) => a.runtime !== "docker" && !a.system);
    const matrixRows = sortedNodes.map((n) => {
      const ramF = (n.mem && (n.mem.availableMB ?? n.mem.freeMB)) || 0;
      const diskF = (n.disk && n.disk.availMB) || 0;
      const dockerOnNode = (n.apps || []).filter((a) => a && a.runtime === "docker");
      const dockerRunCount = dockerOnNode.filter((a) => a.state === "run").length;
      const cells = matrixApps.map((app) => {
        const inst = (app.instances || []).find((i) => i.nodeId === n.nodeId);
        if (!inst) return '<td><span class="small">—</span></td>';
        if (inst.state === "run") return '<td><span class="dot-sm"></span> Active</td>';
        return '<td><span class="small">Standby</span></td>';
      }).join("") +
      '<td>' + (dockerOnNode.length ? '<span class="num">' + dockerRunCount + '/' + dockerOnNode.length + ' up</span>' : '<span class="small">—</span>') + '</td>';
      return '<tr class="clickable" onclick="goHash(\'#node/' + encodeURIComponent(n.nodeId) + '\')">' +
        '<td><strong>' + esc(n.nodeId) + '</strong></td>' +
        '<td><strong>' + fmtGB(ramF) + '</strong></td>' +
        '<td>' + fmtStorage(diskF) + '</td>' +
        cells +
      '</tr>';
    }).join("");

    const matrixMob = sortedNodes.map((n) => {
      const activeList = (n.apps || []).filter((a) => a && a.state === "run" && !a.system);
      const standbyCount = (n.apps || []).filter((a) => a && a.state !== "run" && a.runtime !== "docker").length;
      return '<div class="list-row clickable" onclick="goHash(\'#node/' + encodeURIComponent(n.nodeId) + '\')">' +
        '<div class="row" style="justify-content:space-between">' +
          '<strong>' + esc(n.nodeId) + '</strong>' +
          '<span class="small num">' + fmtGB(n.mem && (n.mem.availableMB ?? n.mem.freeMB)) + ' free</span>' +
        '</div>' +
        '<div class="small" style="margin-top:4px">' +
          (activeList.length ? activeList.map((a) => esc(a.displayName || a.name)).join(" · ") : "No active user apps") +
          (standbyCount ? ' <span style="color:var(--dim)">(' + standbyCount + ' standby)</span>' : '') +
        '</div>' +
      '</div>';
    }).join("");

    bodyHtml = '<div class="card">' +
      '<div class="row" style="justify-content:space-between;margin-bottom:6px">' +
        '<h3 style="margin:0">Placement</h3>' +
        '<button class="btn-sm btn-ghost" onclick="goHash(\'#apps\')">Apps &rsaquo;</button>' +
      '</div>' +
      '<div class="desktop-only table-scroll">' +
        '<table><thead><tr><th>Node</th><th>RAM free</th><th>Disk free</th>' +
          matrixApps.map((a) => '<th>' + esc(a.displayName || a.name) + '</th>').join("") +
          '<th>Docker</th>' +
        '</tr></thead><tbody>' + matrixRows + '</tbody></table>' +
      '</div>' +
      '<div class="mobile-only list-card" style="margin:8px 0 0">' + matrixMob + '</div>' +
    '</div>';
  } else {
    const unifiedRows = sortedNodes.map((n) => {
      const b = n.bridge || {};
      const mem = n.mem || {};
      const rec = n.reclaimable || {};
      const alerts = Array.isArray(n.healthAlerts) ? n.healthAlerts : [];
      const isAndroid = (n.platform || ((n.nodeId || "").startsWith("android-") ? "android" : "linux")) === "android";
      const cores = (n.cpu && n.cpu.cores) || 0;
      const load1 = (n.cpu && n.cpu.loadAvg && n.cpu.loadAvg[0] != null) ? n.cpu.loadAvg[0].toFixed(2) : "—";
      const cpuPct = n.cpu && typeof n.cpu.workloadPct === "number" ? n.cpu.workloadPct + "%" : "load " + load1;
      const osSub = isAndroid ? (b.model || n.model || "Android") : (n.osModel || n.model || (n.platform || "Host"));
      const isBest = n.nodeId === topPickId;
      const isEp = isEndpointNode(n);
      const resDotCls = n.online ? "" : (isEp ? "dot-sleep" : "dot-red-static");
      const healthHtml = isEp
        ? (n.online ? '<span class="pill pill-purple">VIP Input</span>' : '<span class="pill pill-sleep">Asleep</span>')
        : (!n.online ? '<span class="pill pill-red">Offline</span>' : (renderAlertPills(alerts) || '<span class="small">Healthy</span>'));
      return '<tr class="clickable" onclick="goHash(\'#node/' + encodeURIComponent(n.nodeId) + '\')">' +
        '<td><span class="dot-sm ' + resDotCls + '" style="margin-right:6px"></span><strong>' + esc(n.nodeId) + '</strong>' + (isBest ? ' <span class="pill pill-amber">&#9733; Best next</span>' : '') + '<div class="small">' + esc(osSub) + (isEp ? ' · Endpoint' : ' · ' + esc(n.procCount || 0) + ' procs') + '</div></td>' +
        '<td>' + cores + 'c <span class="small">(' + esc(cpuPct) + ')</span></td>' +
        '<td><strong>' + fmtGB(mem.availableMB ?? mem.freeMB) + '</strong> / ' + fmtGB(mem.totalMB) + '<div class="small">Termux/User ' + esc(mem.termuxRssMB != null ? mem.termuxRssMB + " MB" : "—") + ' · Swap ' + fmtGB(mem.swapUsedMB) + '</div></td>' +
        '<td><strong>' + fmtStorage(n.disk && n.disk.availMB) + '</strong> / ' + fmtStorage(n.disk && n.disk.totalMB) + '</td>' +
        '<td>' + esc((rec.totalReclaimableMB || 0) + " MB") + '</td>' +
        '<td>' + healthHtml + '</td>' +
        '<td>' + (isEp && !n.online ? '<span class="small">—</span>' : '<button type="button" class="btn-sm btn-ghost" onclick="event.stopPropagation();confirmCleanup(\'' + esc(n.nodeId) + '\')">Clean</button>') + '</td>' +
      '</tr>';
    }).join("");

    const unifiedMob = sortedNodes.map((n) => {
      const b = n.bridge || {};
      const mem = n.mem || {};
      const rec = n.reclaimable || {};
      const alerts = Array.isArray(n.healthAlerts) ? n.healthAlerts : [];
      const isAndroid = (n.platform || ((n.nodeId || "").startsWith("android-") ? "android" : "linux")) === "android";
      const cores = (n.cpu && n.cpu.cores) || 0;
      const load1 = (n.cpu && n.cpu.loadAvg && n.cpu.loadAvg[0] != null) ? n.cpu.loadAvg[0].toFixed(2) : "0.00";
      const cpuPct = n.cpu && typeof n.cpu.workloadPct === "number" ? n.cpu.workloadPct : Math.min(100, Math.round((Number(load1) / Math.max(1, cores)) * 100));
      const rawModel = isAndroid ? (b.model || n.model || "Android") : (n.osModel || n.model || (n.platform || "Linux"));
      const model = String(rawModel || "").replace(/\s*\([^)]*\)\s*$/, "").trim();
      const isBest = n.nodeId === topPickId;
      const isEp = isEndpointNode(n);
      const resMobDotCls = n.online ? "" : (isEp ? "dot-sleep" : "dot-red-static");
      const open = isOpen("res:node:" + n.nodeId, false);

      let badge = "";
      if (!n.online) badge = isEp ? '<span class="pill pill-sleep">Asleep</span>' : '<span class="pill pill-red">Offline</span>';
      else if (isEp) badge = '<span class="pill pill-purple">VIP Input</span>';
      else if (alerts.length) badge = '<span class="pill ' + (alerts[0].level === "crit" ? "pill-red" : "pill-amber") + '">' + esc(alerts[0].message) + '</span>';
      else if (isBest) badge = '<span class="pill pill-amber">&#9733; Best</span>';

      return '<div class="list-row">' +
        '<button type="button" class="list-row-btn" onclick="toggleOpen(\'res:node:' + esc(n.nodeId) + '\')">' +
          '<div style="flex:1;min-width:0">' +
            '<div class="row" style="justify-content:space-between;flex-wrap:nowrap;gap:6px">' +
              '<div class="row" style="min-width:0;flex:1;flex-wrap:nowrap;gap:7px">' +
                '<span class="dot-sm ' + resMobDotCls + '"></span>' +
                '<strong class="top-proc">' + esc(n.nodeId) + '</strong>' +
              '</div>' +
              (badge ? '<div style="flex-shrink:0">' + badge + '</div>' : '') +
            '</div>' +
            '<div class="small top-proc" style="margin-top:2px">' + esc(model) + ' · ' + esc(cores) + 'c</div>' +
            '<div class="small num" style="margin-top:2px">' +
              'RAM ' + fmtGB(mem.availableMB ?? mem.freeMB) + ' free · Disk ' + fmtStorage(n.disk && n.disk.availMB) + ' free · CPU ' + cpuPct + '%' +
            '</div>' +
          '</div>' +
          '<span class="chev">' + (open ? "&#9652;" : "&#9662;") + '</span>' +
        '</button>' +
        (open ? (
          '<div class="row-expand">' +
            '<div class="mob-kv-grid" style="margin-top:0;margin-bottom:10px">' +
              '<div><div class="label">Termux / OS RAM</div><div class="small num">' + esc(mem.termuxRssMB != null ? mem.termuxRssMB + " MB" : "—") + ' / ' + esc(mem.androidOtherMB != null ? fmtGB(mem.androidOtherMB) : "—") + '</div></div>' +
              '<div><div class="label">Swap used</div><div class="small num">' + esc(mem.swapUsedMB != null ? fmtGB(mem.swapUsedMB) + " (" + (mem.swapUsedPct || 0) + "%)" : "—") + '</div></div>' +
              '<div><div class="label">Reclaimable</div><div class="small num">' + esc((rec.totalReclaimableMB || 0) + " MB") + '</div></div>' +
              '<div><div class="label">Processes</div><div class="small num">' + esc(n.procCount || 0) + '</div></div>' +
            '</div>' +
            (alerts.length ? '<div class="svc-chips" style="margin-bottom:10px">' + renderAlertPills(alerts) + '</div>' : '') +
            '<div class="row" style="justify-content:space-between">' +
              '<button class="btn-sm btn-teal" onclick="confirmCleanup(\'' + esc(n.nodeId) + '\')">Clean node</button>' +
              '<button class="btn-sm btn-ghost" onclick="goHash(\'#node/' + encodeURIComponent(n.nodeId) + '\')">Node details &rsaquo;</button>' +
            '</div>' +
          '</div>'
        ) : '') +
      '</div>';
    }).join("");

    bodyHtml = '<div class="desktop-only card">' +
      '<div class="table-scroll">' +
        '<table><thead><tr><th>Node</th><th>CPU</th><th>RAM free / total</th><th>Disk free / total</th><th>Reclaimable</th><th>Health</th><th></th></tr></thead><tbody>' + unifiedRows + '</tbody></table>' +
      '</div>' +
    '</div>' +
    '<div class="mobile-only list-card">' + unifiedMob + '</div>';
  }

  return capacityCard + segSwitch + bodyHtml;
}

function renderPowerSvgChart(history, avgPowerW) {
  const pts = (history || []).filter((h) => typeof h.power === "number");
  if (pts.length < 2) {
    return '<div class="small" style="padding:20px;text-align:center">Collecting power samples (' + pts.length + ' so far)...</div>';
  }
  const W = 680, H = 205, padL = 52, padR = 16, padT = 20, padB = 30;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const vals = pts.map((p) => p.power);
  let minV = Math.min(...vals), maxV = Math.max(...vals);
  if (maxV === minV) { minV = Math.max(0, minV - 2); maxV = maxV + 2; }
  const padRange = Math.max(0.8, (maxV - minV) * 0.18);
  minV = Math.max(0, minV - padRange);
  maxV = maxV + padRange;

  const coords = pts.map((p, i) => {
    const x = padL + (i / (pts.length - 1)) * plotW;
    const y = padT + (1 - (p.power - minV) / (maxV - minV)) * plotH;
    return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)), p };
  });
  const polyPts = coords.map((c) => c.x + "," + c.y).join(" ");
  const areaPts = padL + "," + (padT + plotH) + " " + polyPts + " " + coords[coords.length - 1].x + "," + (padT + plotH);

  const gridLines = [0, 0.5, 1].map((frac) => {
    const y = (padT + frac * plotH).toFixed(1);
    const label = (maxV - frac * (maxV - minV)).toFixed(1) + "W";
    return '<line x1="' + padL + '" y1="' + y + '" x2="' + (W - padR) + '" y2="' + y + '" stroke="rgba(148,163,184,0.14)" stroke-dasharray="3,4" />' +
           '<text x="' + (padL - 8) + '" y="' + (Number(y) + 4) + '" fill="#8fa3c8" font-size="13" text-anchor="end">' + esc(label) + '</text>';
  }).join("");

  let avgLine = "";
  if (typeof avgPowerW === "number" && avgPowerW >= minV && avgPowerW <= maxV) {
    const ay = (padT + (1 - (avgPowerW - minV) / (maxV - minV)) * plotH).toFixed(1);
    avgLine = '<line x1="' + padL + '" y1="' + ay + '" x2="' + (W - padR) + '" y2="' + ay + '" stroke="#10b981" stroke-width="1.4" stroke-dasharray="5,4" opacity="0.85" />' +
              '<rect x="' + (padL + 6) + '" y="' + (Number(ay) - 22) + '" width="102" height="20" rx="5" fill="rgba(5,9,20,0.94)" stroke="rgba(16,185,129,0.5)" />' +
              '<text x="' + (padL + 57) + '" y="' + (Number(ay) - 8) + '" fill="#6ee7b7" font-size="12" font-weight="600" text-anchor="middle">avg ' + esc(avgPowerW) + 'W</text>';
  }

  const tFirst = new Date(pts[0].ts).toLocaleTimeString();
  const tLast = new Date(pts[pts.length - 1].ts).toLocaleTimeString();
  const lastC = coords[coords.length - 1];

  return '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto;display:block">' +
    '<defs><linearGradient id="pwrGrad" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="#14b8a6" stop-opacity="0.42" />' +
      '<stop offset="55%" stop-color="#3b82f6" stop-opacity="0.16" />' +
      '<stop offset="100%" stop-color="#3b82f6" stop-opacity="0.01" />' +
    '</linearGradient></defs>' +
    gridLines +
    '<polygon points="' + areaPts + '" fill="url(#pwrGrad)" />' +
    '<polyline fill="none" stroke="#38bdf8" stroke-width="2.8" stroke-linejoin="round" points="' + polyPts + '" />' +
    avgLine +
    '<circle cx="' + lastC.x + '" cy="' + lastC.y + '" r="5" fill="#22c55e" stroke="#050811" stroke-width="2" />' +
    '<text x="' + padL + '" y="' + (H - 6) + '" fill="#8fa3c8" font-size="13">' + esc(tFirst) + '</text>' +
    '<text x="' + (W - padR) + '" y="' + (H - 6) + '" fill="#8fa3c8" font-size="13" text-anchor="end">' + esc(tLast) + '</text>' +
  '</svg>';
}

function renderEnergy() {
  const e = (overview && overview.energy) || {};
  const cur = e.current || {};
  const st = e.stats || {};
  const hist = e.history || [];
  const liveW = typeof cur.power === "number" ? cur.power : st.avgPowerW;
  const meterPct = liveW != null ? Math.min(100, Math.max(4, Math.round((liveW / 50) * 100))) : 0;
  const vsPcRatio = liveW != null && liveW > 0 ? Math.max(1, Math.round(100 / liveW)) : "—";
  const refW = st.refWatts != null ? st.refWatts : (st.avgPowerW != null ? st.avgPowerW : liveW);
  const savedKwhYr = st.estVs100wSavedKwhYear != null ? st.estVs100wSavedKwhYear : (refW != null ? Math.max(0, Math.round(((100 - refW) * 24 * 365) / 1000)) : "—");
  const rate = e.ratePerKwh ?? 0.16;
  const savedUsdYr = st.estVs100wSavedUsdYear != null ? st.estVs100wSavedUsdYear : (savedKwhYr !== "—" ? (savedKwhYr * rate).toFixed(2) : "—");
  const dailyKwh = st.estDailyKwh;
  const yearlyKwh = st.estYearlyKwh != null ? st.estYearlyKwh : (dailyKwh != null ? (dailyKwh * 365).toFixed(1) : null);
  const yearlyCost = st.estYearlyCostUsd != null ? st.estYearlyCostUsd : (yearlyKwh != null ? (Number(yearlyKwh) * rate).toFixed(2) : null);

  if (!formDrafts.mqtt) {
    formDrafts.mqtt = {
      host: e.host || "127.0.0.1",
      port: String(e.port || 1883),
      topic: e.topic || "zigbee2mqtt/cluster-power",
      rate: String(rate),
    };
  }

  const histRev = hist.length ? hist.slice(-10).reverse() : [];
  const histRows = histRev.length
    ? histRev.map((h) =>
        '<tr><td class="mono">' + esc(new Date(h.ts).toLocaleTimeString()) + '</td><td><strong>' + esc(h.power) + ' W</strong></td><td>' + esc(h.voltage ?? "—") + ' V</td><td>' + esc(h.current ?? "—") + ' A</td><td>' + esc(h.energy ?? "—") + ' kWh</td></tr>'
      ).join("")
    : '<tr><td colspan="5" class="small">No samples yet.</td></tr>';
  const histMob = histRev.length
    ? histRev.map((h) =>
        '<div class="list-row">' +
          '<div class="row" style="justify-content:space-between">' +
            '<span class="mono small">' + esc(new Date(h.ts).toLocaleTimeString()) + '</span>' +
            '<strong class="num">' + esc(h.power) + ' W</strong>' +
          '</div>' +
          '<div class="small num" style="margin-top:2px">' + esc(h.voltage ?? "—") + ' V · ' + esc(h.current ?? "—") + ' A · ' + esc(h.energy ?? "—") + ' kWh</div>' +
        '</div>'
      ).join("")
    : '<div class="small" style="padding:10px">No samples yet.</div>';

  return '<div class="card" style="margin-bottom:12px">' +
    '<div class="row" style="justify-content:space-between;align-items:flex-start">' +
      '<div style="flex:1;min-width:0">' +
        '<div class="label">Power · ' + esc(e.device || "Cluster Power") + '</div>' +
        '<div class="row" style="align-items:baseline;gap:12px;margin-top:4px">' +
          '<div class="val-hero num">' + (liveW != null ? esc(liveW) + ' W' : '—') + '</div>' +
          (st.estMonthlyCostUsd != null ? '<span class="small num" style="font-size:0.95rem;color:#cbd5e1">~$' + esc(st.estMonthlyCostUsd) + '/mo</span>' : '') +
        '</div>' +
        '<div class="small" style="margin-top:4px">' +
          'Avg ' + esc(st.avgPowerW ?? "—") + ' W &middot; &approx; 1/' + esc(vsPcRatio) + ' of a 100 W PC (saves ~$' + esc(savedUsdYr) + '/yr)' +
        '</div>' +
      '</div>' +
      '<div class="row">' +
        (!e.connected ? '<span class="pill pill-red">MQTT off</span>' : '') +
        '<button class="btn-sm btn-ghost" onclick="pollEnergyNow()" aria-label="Poll power now">&#8635;</button>' +
      '</div>' +
    '</div>' +
    '<div class="power-meter" style="margin-top:12px"><div class="power-meter-fill" style="width:' + meterPct + '%"></div></div>' +
    (e.lastError ? '<div class="small" style="color:#fca5a5;margin-top:8px">' + esc(e.lastError) + '</div>' : '') +
  '</div>' +

  '<div class="energy-kpi-grid">' +
    '<div class="card"><div class="label">Daily</div><div class="val-lg num">' + (st.estDailyCostUsd != null ? '$' + esc(st.estDailyCostUsd) : '—') + '</div><div class="small num">' + (dailyKwh != null ? esc(dailyKwh) + ' kWh/day' : '—') + '</div></div>' +
    '<div class="card"><div class="label">Monthly</div><div class="val-lg num">' + (st.estMonthlyCostUsd != null ? '$' + esc(st.estMonthlyCostUsd) : '—') + '</div><div class="small num">' + (st.estMonthlyKwh != null ? esc(st.estMonthlyKwh) + ' kWh/mo' : '—') + '</div></div>' +
    '<div class="card"><div class="label">Yearly</div><div class="val-lg num">' + (yearlyCost != null ? '$' + esc(yearlyCost) : '—') + '</div><div class="small num">' + (yearlyKwh != null ? esc(yearlyKwh) + ' kWh/yr' : '—') + '</div></div>' +
    '<div class="card"><div class="label">Lifetime</div><div class="val-lg num">' + (cur.energy != null ? esc(cur.energy) + ' kWh' : '—') + '</div><div class="small num">LQI ' + esc(cur.linkquality ?? "—") + '</div></div>' +
  '</div>' +

  '<div class="card" style="margin-bottom:12px">' +
    '<div class="row" style="justify-content:space-between;margin-bottom:4px">' +
      '<div class="label">Power trend (' + hist.length + ')</div>' +
      '<div class="small num">Min ' + esc(st.minPowerW ?? "—") + ' W &middot; Avg ' + esc(st.avgPowerW ?? "—") + ' W &middot; Peak ' + esc(st.maxPowerW ?? "—") + ' W</div>' +
    '</div>' +
    '<div class="chart-box">' + renderPowerSvgChart(hist, st.avgPowerW) + '</div>' +
  '</div>' +

  '<details class="card drawer-card" style="margin-bottom:12px"' + (isOpen("energy:settings", false) ? " open" : "") + ' ontoggle="setOpen(\'energy:settings\', this.open)">' +
    '<summary><span>Settings</span><span class="small">' + esc(cur.voltage ?? "—") + ' V · $' + esc(rate) + '/kWh &#9662;</span></summary>' +
    '<div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border)">' +
      '<div class="small" style="margin-bottom:10px">' +
        'AC ' + esc(cur.voltage ?? "—") + ' V &middot; ' + esc(cur.current ?? "—") + ' A &middot; PF ' + esc(cur.power_factor ?? "—") + ' &middot; ' + esc(cur.ac_frequency ?? "60") + ' Hz' +
      '</div>' +
      '<div class="form-grid">' +
        '<div class="field"><label>Broker host</label><input id="mqttHost" value="' + esc(formDrafts.mqtt.host) + '" oninput="formDrafts.mqtt.host=this.value" /></div>' +
        '<div class="field"><label>Port</label><input id="mqttPort" type="number" value="' + esc(formDrafts.mqtt.port) + '" oninput="formDrafts.mqtt.port=this.value" /></div>' +
        '<div class="field"><label>Topic</label><input id="mqttTopic" value="' + esc(formDrafts.mqtt.topic) + '" oninput="formDrafts.mqtt.topic=this.value" /></div>' +
        '<div class="field"><label>Rate ($/kWh)</label><input id="mqttRate" type="number" step="0.01" value="' + esc(formDrafts.mqtt.rate) + '" oninput="formDrafts.mqtt.rate=this.value" /></div>' +
      '</div>' +
      '<div class="row" style="margin-top:10px"><button class="btn-primary" onclick="saveEnergyConfig()">Save</button></div>' +
    '</div>' +
  '</details>' +

  '<details class="card drawer-card"' + (isOpen("energy:samples", false) ? " open" : "") + ' ontoggle="setOpen(\'energy:samples\', this.open)">' +
    '<summary><span>Recent samples (' + histRev.length + ')</span><span class="small">&#9662;</span></summary>' +
    '<div style="margin-top:10px">' +
      '<div class="desktop-only table-scroll">' +
        '<table><thead><tr><th>Time</th><th>Power</th><th>Voltage</th><th>Current</th><th>Meter</th></tr></thead><tbody>' + histRows + '</tbody></table>' +
      '</div>' +
      '<div class="mobile-only list-card" style="margin:0">' + histMob + '</div>' +
    '</div>' +
  '</details>';
}

const DEFAULT_APP_GROUPS = [
  { id: "smart-home", name: "Smart Home", collapsed: false },
  { id: "media-casting", name: "Media & Casting", collapsed: false },
  { id: "ai-voice", name: "AI & Voice", collapsed: false },
  { id: "work-web", name: "Work & Web", collapsed: false },
  { id: "displays-maker", name: "Displays & Maker", collapsed: false },
  { id: "infrastructure", name: "Infrastructure", collapsed: true },
];
const SMART_ROW_FALLBACK_ORDER = [
  "home-hub",
  "waymark",
  "pocket-call",
  "media-caster",
  "sound-caster",
  "knowledge-graph",
];

function getAppKey(appOrName) {
  const raw = typeof appOrName === "string" ? appOrName : (appOrName && (appOrName.name || appOrName.containerName)) || "";
  return String(raw).trim().toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 80);
}

function getDrawerLayout() {
  const l = (appDrawerState && appDrawerState.layout) || {};
  return {
    viewMode: l.viewMode === "runtime" ? "runtime" : "grouped",
    smartRowEnabled: l.smartRowEnabled !== false,
    smartRowLimit: Number.isFinite(Number(l.smartRowLimit)) ? Math.max(3, Math.min(12, Number(l.smartRowLimit))) : 6,
    pinnedApps: Array.isArray(l.pinnedApps) ? l.pinnedApps : [],
    hiddenApps: Array.isArray(l.hiddenApps) ? l.hiddenApps : [],
    groups: Array.isArray(l.groups) && l.groups.length ? l.groups : DEFAULT_APP_GROUPS,
    appGroups: l.appGroups && typeof l.appGroups === "object" ? l.appGroups : {},
  };
}

function getDrawerUsageEntry(appName) {
  const k = getAppKey(appName);
  const u = (appDrawerState && appDrawerState.usage) || {};
  return (k && u[k]) || { clicks: 0, proxyHits: 0, lastUsedAt: null };
}

function getDrawerScore(appName) {
  const k = getAppKey(appName);
  const scores = (appDrawerState && appDrawerState.scores) || {};
  return Number((k && scores[k]) || 0);
}

function inferAppGroupId(app) {
  if (app && typeof app === "object" && app.system) return "infrastructure";
  if (app && typeof app === "object" && app.group) {
    const g = String(app.group).trim();
    if (DEFAULT_APP_GROUPS.some((grp) => grp.id === g)) return g;
  }
  const raw = typeof app === "string" ? app : (app && (app.containerName || app.name)) || "";
  const n = String(raw).trim().toLowerCase();
  if (!n) return "infrastructure";
  if (
    n === "home-hub" || n === "homeassistant" || n === "frigate" || n === "zigbee2mqtt" ||
    n === "node-red" || n === "mqtt-profiler" || n.includes("home") || n.includes("zigbee") ||
    n.includes("frigate") || n.includes("node-red") || n.includes("sensor")
  ) return "smart-home";
  if (
    n === "media-caster" || n === "sound-caster" || n === "disc-caster" || n === "game-caster" ||
    n === "kodi" || n === "steam" || n.includes("media") || n.includes("disc") ||
    n.includes("sound") || n.includes("game") || n.includes("kodi") || n.includes("plex") ||
    n.includes("jellyfin") || n.includes("steam")
  ) return "media-casting";
  if (
    n === "pocket-call" || n === "vision-lab" || n === "knowledge-graph" || n === "riddles-diary" ||
    n === "ollama" || n === "whisper" || n === "tts" || n === "kokoro" || n === "piper" ||
    n.includes("ollama") || n.includes("whisper") || n.includes("tts") || n.includes("vision") ||
    n.includes("diary") || n.includes("call") || n.includes("graph")
  ) return "ai-voice";
  if (
    n === "waymark" || n === "work-timeline" || n === "site-pulse" ||
    n.includes("waymark") || n.includes("timeline") || n.includes("pulse") ||
    n.includes("blog") || n.includes("notes") || n.includes("docs")
  ) return "work-web";
  if (
    n === "paper-caster" || n === "even-caster" || n === "cad-studio" || n === "esp-flasher" ||
    n === "swift_irons" || n === "swift-irons" || n.includes("paper") || n.includes("even") ||
    n.includes("cad") || n.includes("esp") || n.includes("flash") || n.includes("print")
  ) return "displays-maker";
  return "infrastructure";
}

function getEffectiveAppGroupId(app, layout) {
  const k = getAppKey(app);
  const groups = layout.groups || DEFAULT_APP_GROUPS;
  const override = k && layout.appGroups ? layout.appGroups[k] : "";
  if (override && groups.some((g) => g.id === override)) return override;
  const inferred = inferAppGroupId(app);
  if (groups.some((g) => g.id === inferred)) return inferred;
  const infra = groups.find((g) => g.id === "infrastructure");
  return (infra && infra.id) || (groups[groups.length - 1] && groups[groups.length - 1].id) || "infrastructure";
}

function formatRelativeUsageTime(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return "just now";
  if (sec < 3600) return Math.floor(sec / 60) + "m ago";
  if (sec < 86400) return Math.floor(sec / 3600) + "h ago";
  return Math.floor(sec / 86400) + "d ago";
}

function rerenderAppsWrapOnly() {
  const wrap = document.getElementById("appsCardsWrap");
  if (wrap && parseRoute().view === "apps") {
    wrap.innerHTML = renderAppsCardsHtml();
  }
}

function recordAppLaunch(appName) {
  const key = getAppKey(appName);
  if (!key) return;
  if (!appDrawerState || typeof appDrawerState !== "object") {
    appDrawerState = { version: 1, layout: getDrawerLayout(), usage: {}, scores: {} };
  }
  appDrawerState.usage = appDrawerState.usage || {};
  appDrawerState.scores = appDrawerState.scores || {};
  const prev = appDrawerState.usage[key] || { clicks: 0, proxyHits: 0, lastUsedAt: null };
  appDrawerState.usage[key] = {
    ...prev,
    clicks: (Number(prev.clicks) || 0) + 1,
    lastUsedAt: new Date().toISOString(),
  };
  appDrawerState.scores[key] = (Number(appDrawerState.scores[key]) || 0) + 1.1;
  setTimeout(rerenderAppsWrapOnly, 0);

  fetch("/api/apps/drawer/launch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ appName: key, source: "drawer" }),
    keepalive: true,
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (data && data.snapshot) {
        appDrawerState = data.snapshot;
        lastAppDrawerMs = Date.now();
        rerenderAppsWrapOnly();
      }
    })
    .catch(() => {});
}

async function patchAppDrawerLayout(patch, { fullRender = false } = {}) {
  try {
    const res = await fetch("/api/apps/drawer/layout", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch || {}),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.snapshot) {
      throw new Error((data && data.error) || ("HTTP " + res.status));
    }
    appDrawerState = data.snapshot;
    lastAppDrawerMs = Date.now();
    if (fullRender) render(true);
    else rerenderAppsWrapOnly();
    const customSheet = document.getElementById("drawerCustomizeSheet");
    if (customSheet && customSheet.style.display === "flex") {
      renderDrawerCustomizeSheet();
    }
    return data.snapshot;
  } catch (err) {
    showToast("Failed saving drawer layout: " + err.message, { tone: "error" });
    return null;
  }
}

async function setAppsViewMode(mode) {
  await patchAppDrawerLayout({ viewMode: mode === "runtime" ? "runtime" : "grouped" }, { fullRender: true });
}

async function togglePinApp(appName) {
  const snap = await patchAppDrawerLayout({ action: "togglePin", appName });
  if (snap) {
    const pinned = (snap.layout.pinnedApps || []).includes(getAppKey(appName));
    showToast(pinned ? "Pinned to Quick Launch" : "Removed from Quick Launch", { tone: "teal" });
    const actionSheet = document.getElementById("actionSheet");
    if (actionSheet && actionSheet.style.display === "flex") {
      openAppDrawerSheet(appName);
    }
  }
}

async function toggleHideApp(appName) {
  const snap = await patchAppDrawerLayout({ action: "toggleHidden", appName });
  if (snap) {
    const hidden = (snap.layout.hiddenApps || []).includes(getAppKey(appName));
    showToast(hidden ? "App folded into Hidden Apps" : "App restored to drawer", { tone: "teal" });
    const actionSheet = document.getElementById("actionSheet");
    if (actionSheet && actionSheet.style.display === "flex") {
      openAppDrawerSheet(appName);
    }
  }
}

async function moveAppToGroup(appName, groupId) {
  const snap = await patchAppDrawerLayout({ action: "setAppGroup", appName, groupId });
  if (snap) {
    showToast("Updated app group", { tone: "teal" });
  }
}

function toggleGroupCollapsed(groupId, isOpenNow) {
  const layout = getDrawerLayout();
  const nextCollapsed = !isOpenNow;
  const current = layout.groups.find((g) => g.id === groupId);
  if (!current || Boolean(current.collapsed) === nextCollapsed) return;
  const nextGroups = layout.groups.map((g) => (g.id === groupId ? { ...g, collapsed: nextCollapsed } : g));
  patchAppDrawerLayout({ groups: nextGroups });
}

function openDrawerCustomizeSheet() {
  const sheet = document.getElementById("drawerCustomizeSheet");
  if (!sheet) return;
  renderDrawerCustomizeSheet();
  sheet.style.display = "flex";
}

function closeDrawerCustomizeSheet() {
  const sheet = document.getElementById("drawerCustomizeSheet");
  if (sheet) sheet.style.display = "none";
}

function renderDrawerCustomizeSheet() {
  const body = document.getElementById("drawerCustomizeBody");
  if (!body) return;
  const layout = getDrawerLayout();
  const apps = (overview && overview.apps) || [];
  const appByKey = new Map(apps.map((a) => [getAppKey(a), a]));

  const smartToggle = '<div class="drawer-custom-section">' +
    '<div class="drawer-custom-sec-title">Smart Top Row</div>' +
    '<label class="drawer-custom-toggle-row">' +
      '<span>Show Quick Launch row</span>' +
      '<input type="checkbox" ' + (layout.smartRowEnabled ? "checked" : "") + ' onchange="updateSmartRowSettings({ smartRowEnabled: this.checked })" />' +
    '</label>' +
    '<div class="drawer-custom-row">' +
      '<label for="smartRowLimitSelect">Max top-row slots</label>' +
      '<select id="smartRowLimitSelect" onchange="updateSmartRowSettings({ smartRowLimit: parseInt(this.value, 10) })">' +
        [4, 5, 6, 8, 10, 12].map((n) => '<option value="' + n + '"' + (layout.smartRowLimit === n ? " selected" : "") + '>' + n + ' apps</option>').join("") +
      '</select>' +
    '</div>' +
  '</div>';

  const pinnedHtml = '<div class="drawer-custom-section">' +
    '<div class="drawer-custom-sec-title">Pinned Apps (' + layout.pinnedApps.length + ')</div>' +
    (layout.pinnedApps.length
      ? layout.pinnedApps.map((k, idx) => {
          const a = appByKey.get(k);
          const label = (a && (a.displayName || a.name)) || k;
          return '<div class="drawer-custom-group-row">' +
            '<span class="drawer-custom-group-name">' + esc(label) + '</span>' +
            '<div class="drawer-custom-btn-row">' +
              '<button type="button" class="btn-sm btn-ghost drawer-mini-btn" ' + (idx === 0 ? "disabled" : "") + ' onclick="movePinnedApp(\'' + esc(k) + '\', -1)" aria-label="Move up">&#9650;</button>' +
              '<button type="button" class="btn-sm btn-ghost drawer-mini-btn" ' + (idx === layout.pinnedApps.length - 1 ? "disabled" : "") + ' onclick="movePinnedApp(\'' + esc(k) + '\', 1)" aria-label="Move down">&#9660;</button>' +
              '<button type="button" class="btn-sm btn-ghost drawer-mini-btn" onclick="togglePinApp(\'' + esc(k) + '\')" aria-label="Unpin">&times;</button>' +
            '</div>' +
          '</div>';
        }).join("")
      : '<div class="small">No pinned apps yet. Tap any app host pill or right-click a tile to pin it.</div>') +
  '</div>';

  const groupsHtml = '<div class="drawer-custom-section">' +
    '<div class="drawer-custom-sec-title">Purpose Groups (' + layout.groups.length + ')</div>' +
    layout.groups.map((g, idx) =>
      '<div class="drawer-custom-group-row">' +
        '<span class="drawer-custom-group-name">' + esc(g.name) + (g.collapsed ? ' <span class="small">(folded)</span>' : '') + '</span>' +
        '<div class="drawer-custom-btn-row">' +
          '<button type="button" class="btn-sm btn-ghost drawer-mini-btn" ' + (idx === 0 ? "disabled" : "") + ' onclick="moveCustomAppGroup(\'' + esc(g.id) + '\', -1)" aria-label="Move group up">&#9650;</button>' +
          '<button type="button" class="btn-sm btn-ghost drawer-mini-btn" ' + (idx === layout.groups.length - 1 ? "disabled" : "") + ' onclick="moveCustomAppGroup(\'' + esc(g.id) + '\', 1)" aria-label="Move group down">&#9660;</button>' +
          '<button type="button" class="btn-sm btn-ghost drawer-mini-btn" onclick="renameCustomAppGroup(\'' + esc(g.id) + '\')">Rename</button>' +
          (layout.groups.length > 1
            ? '<button type="button" class="btn-sm btn-ghost drawer-mini-btn" onclick="deleteCustomAppGroup(\'' + esc(g.id) + '\')" aria-label="Delete group">&times;</button>'
            : '') +
        '</div>' +
      '</div>'
    ).join("") +
    '<div class="drawer-custom-add-row">' +
      '<input id="newDrawerGroupName" type="text" maxlength="40" placeholder="New group name (e.g. Media Lab)" aria-label="New group name" />' +
      '<button type="button" class="btn-sm btn-teal" onclick="addCustomAppGroup()">Add Group</button>' +
    '</div>' +
  '</div>';

  const resetHtml = '<div class="drawer-custom-section">' +
    '<div class="drawer-custom-sec-title">Reset</div>' +
    '<div class="drawer-custom-reset-row">' +
      '<button type="button" class="btn-sm btn-ghost" onclick="resetDrawerLayoutDefaults()">Reset Groups &amp; Pins</button>' +
      '<button type="button" class="btn-sm btn-ghost" onclick="clearDrawerUsageHistory()">Clear Launch History</button>' +
    '</div>' +
  '</div>';

  body.innerHTML = smartToggle + pinnedHtml + groupsHtml + resetHtml;
}

async function updateSmartRowSettings(patch) {
  await patchAppDrawerLayout(patch);
}

async function movePinnedApp(appKey, delta) {
  const layout = getDrawerLayout();
  const arr = [...layout.pinnedApps];
  const idx = arr.indexOf(appKey);
  const next = idx + delta;
  if (idx < 0 || next < 0 || next >= arr.length) return;
  [arr[idx], arr[next]] = [arr[next], arr[idx]];
  await patchAppDrawerLayout({ pinnedApps: arr });
}

async function addCustomAppGroup() {
  const input = document.getElementById("newDrawerGroupName");
  const name = input ? String(input.value || "").trim() : "";
  if (!name) {
    showToast("Enter a group name", { tone: "error" });
    return;
  }
  const layout = getDrawerLayout();
  const baseId = name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36) || "group";
  let id = baseId;
  let i = 2;
  while (layout.groups.some((g) => g.id === id)) {
    id = baseId + "-" + i;
    i += 1;
  }
  const nextGroups = [...layout.groups, { id, name: name.slice(0, 40), collapsed: false }];
  const snap = await patchAppDrawerLayout({ groups: nextGroups });
  if (snap && input) input.value = "";
}

async function renameCustomAppGroup(groupId) {
  const layout = getDrawerLayout();
  const grp = layout.groups.find((g) => g.id === groupId);
  if (!grp) return;
  const next = prompt("Group name:", grp.name);
  if (next == null) return;
  const trimmed = String(next).trim().slice(0, 40);
  if (!trimmed) return;
  const nextGroups = layout.groups.map((g) => (g.id === groupId ? { ...g, name: trimmed } : g));
  await patchAppDrawerLayout({ groups: nextGroups });
}

async function moveCustomAppGroup(groupId, delta) {
  const layout = getDrawerLayout();
  const arr = layout.groups.map((g) => ({ ...g }));
  const idx = arr.findIndex((g) => g.id === groupId);
  const next = idx + delta;
  if (idx < 0 || next < 0 || next >= arr.length) return;
  [arr[idx], arr[next]] = [arr[next], arr[idx]];
  await patchAppDrawerLayout({ groups: arr });
}

async function deleteCustomAppGroup(groupId) {
  const layout = getDrawerLayout();
  if (layout.groups.length <= 1) return;
  const grp = layout.groups.find((g) => g.id === groupId);
  if (!grp) return;
  if (!confirm("Delete group '" + grp.name + "'? Apps inside will return to their default group.")) return;
  const nextGroups = layout.groups.filter((g) => g.id !== groupId);
  await patchAppDrawerLayout({ groups: nextGroups });
}

async function resetDrawerLayoutDefaults() {
  if (!confirm("Reset custom groups, pins, and hidden apps back to defaults?")) return;
  await patchAppDrawerLayout({ action: "resetLayout" }, { fullRender: true });
  showToast("Drawer layout reset", { tone: "teal" });
}

async function clearDrawerUsageHistory() {
  if (!confirm("Clear Smart Top Row click and visit history across the cluster?")) return;
  await patchAppDrawerLayout({ action: "resetUsage" }, { fullRender: true });
  showToast("Launch history cleared", { tone: "teal" });
}

function setAppsFilter(f) {
  appsUi.filter = f || "all";
  render(true);
}

function onAppSearchInput(val) {
  appsUi.query = String(val || "");
  const wrap = document.getElementById("appsCardsWrap");
  if (wrap) wrap.innerHTML = renderAppsCardsHtml();
  const clr = document.getElementById("appsSearchClear");
  if (clr) clr.style.display = appsUi.query ? "inline-flex" : "none";
}

function clearAppSearch() {
  appsUi.query = "";
  render(true);
}

function classifyAppCategory(app) {
  if (app && app.system) return "System";
  const gid = inferAppGroupId(app);
  const grp = DEFAULT_APP_GROUPS.find((g) => g.id === gid);
  return grp ? grp.name : "Infrastructure";
}

function getAppSvgIcon(app) {
  if (app && app.iconKind === "bridge") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 4 14h6l-1 8 11-12h-6l-1-8Z"/></svg>';
  }
  const n = String((app && (app.containerName || app.name)) || "").toLowerCase();
  if (n === "pocket-call") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.79 19.79 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.12.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.58 2.81.7A2 2 0 0 1 22 16.92z"/></svg>';
  }
  if (n === "work-timeline") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><circle cx="12" cy="18" r="3"/><path d="M8.5 7.5 12 15l3.5-7.5M9 6h6"/></svg>';
  }
  if (n === "vision-lab") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>';
  }
  if (n === "sound-caster") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
  }
  if (n === "game-caster") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="20" height="12" rx="4"/><path d="M6 12h4M8 10v4"/><circle cx="15.5" cy="10.5" r="1"/><circle cx="17.5" cy="13.5" r="1"/></svg>';
  }
  if (n === "cad-studio") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2 20 6.5v11L12 22l-8-4.5v-11L12 2Z"/><path d="M12 22V12M20 6.5 12 12 4 6.5"/></svg>';
  }
  if (n === "esp-flasher") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/><path d="M13 9l-3 3h4l-2 3"/></svg>';
  }
  if (n === "paper-caster") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 7h8M8 11h8M8 15h5"/></svg>';
  }
  if (n === "even-caster") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12h3l2-3h10l2 3h3"/><circle cx="7.5" cy="13.5" r="3.5"/><circle cx="16.5" cy="13.5" r="3.5"/></svg>';
  }
  if (n === "site-pulse") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18Z"/></svg>';
  }
  if (n === "riddles-diary") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/><path d="m14.5 7.5-4 4v2h2l4-4-2-2Z"/></svg>';
  }
  if (n === "knowledge-graph") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="5" r="2.5"/><circle cx="5" cy="18" r="2.5"/><circle cx="19" cy="18" r="2.5"/><path d="M10.5 7 6.5 15.5M13.5 7l4 8.5M7.5 18h9"/></svg>';
  }
  if (n === "media-caster") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="13" rx="2"/><path d="M8 21h8M12 18v3"/><polygon points="10 9 15 11.5 10 14 10 9"/></svg>';
  }
  if (n === "disc-caster") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/><path d="M12 7a5 5 0 0 1 5 5"/></svg>';
  }
  if (n === "home-hub" || n === "homeassistant") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5L12 3l9 7.5"/><path d="M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5"/><path d="M9.5 21v-6h5v6"/></svg>';
  }
  if (n === "waymark") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 10v10"/></svg>';
  }
  if (n === "mqtt-profiler") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 20 9 4 6 12 2 12"/></svg>';
  }
  if (n.includes("frigate")) {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>';
  }
  if (n.includes("node-red")) {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="6" height="6" rx="1.5"/><rect x="16" y="4" width="6" height="6" rx="1.5"/><rect x="9" y="14" width="6" height="6" rx="1.5"/><path d="M8 7h8M5 10v4a3 3 0 0 0 3 3h1M19 10v4a3 3 0 0 1-3 3h-1"/></svg>';
  }
  if (n.includes("zigbee")) {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l8.5 5v10L12 22l-8.5-5V7L12 2z"/><path d="M8 9h8l-8 6h8"/></svg>';
  }
  if (n.includes("mosquitto") || n === "mqtt") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.2 19.1 19.1"/></svg>';
  }
  if (n.includes("ollama")) {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0-6 6v3a6 6 0 0 0 12 0V9a6 6 0 0 0-6-6Z"/><circle cx="9.5" cy="10.5" r="1"/><circle cx="14.5" cy="10.5" r="1"/><path d="M9.5 14.5c1 .8 4 .8 5 0M8 4 6 2M16 4l2-2"/></svg>';
  }
  if (n.includes("tts")) {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18M8 7v10M16 7v10M4 10v4M20 10v4"/></svg>';
  }
  if (n.includes("whisper")) {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="11" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5M8 22h8"/></svg>';
  }
  if (n.includes("steam")) {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="15" cy="9" r="2.5"/><path d="m13.5 11-4 4.5a2 2 0 1 1-2.5-3L12.5 9"/></svg>';
  }
  if (n.includes("swift_irons") || n.includes("swift-irons")) {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z"/></svg>';
  }
  if (n.includes("autoheal")) {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="M9 12h6M12 9v6"/></svg>';
  }
  if (n.includes("portainer")) {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="10" width="5" height="5" rx="1"/><rect x="10" y="10" width="5" height="5" rx="1"/><rect x="10" y="3" width="5" height="5" rx="1"/><path d="M3 18h18"/></svg>';
  }
  if (n === "pocket-cloud") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 2.5L20 7V17L12 21.5L4 17V7L12 2.5Z"/><circle cx="12" cy="12" r="2.6"/></svg>';
  }
  if (app && app.runtime === "docker") {
    return '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>';
  }
  return esc((app && app.icon) || "AP");
}

function getAppOpenUrl(app) {
  if (!app) return null;
  if (app.runtime === "docker") {
    return app.healthyInstances > 0 ? pickDockerAppUrl(app) : null;
  }
  if (!app.system && app.routePrefix) {
    return app.routePrefix + "/";
  }
  return null;
}

function getAppHealthSummary(app, allApps) {
  const isDocker = app.runtime === "docker";
  const isSingleton = isSingletonApp(app);
  const dockerBacked = isSingleton && hasActiveDockerCounterpart(app, allApps);
  const instList = Array.isArray(app.instances) ? app.instances : [];
  const activeNodes = instList.filter((i) => i.state === "run").map((i) => i.nodeId);

  let state = "up";
  let statusLabel = "Running";
  let countBadge = "";

  if (isDocker) {
    if (app.healthyInstances > 0) {
      state = "up";
      statusLabel = "Running";
    } else {
      state = "stopped";
      statusLabel = "Stopped";
    }
  } else if (isSingleton) {
    if (activeNodes.length > 0) {
      state = "up";
      statusLabel = "Active";
    } else if (dockerBacked) {
      state = "standby";
      statusLabel = "Standby (Docker)";
    } else {
      state = "down";
      statusLabel = "Down";
    }
  } else {
    const crashedCount = instList.filter((i) => i.online && i.enabled !== false && i.state !== "run").length;
    const offlineCount = instList.filter((i) => !i.online).length;
    if (app.healthyInstances === 0) {
      state = "down";
      statusLabel = "Down";
    } else if (crashedCount === 0 && offlineCount === 0) {
      state = "up";
      statusLabel = app.totalInstances > 1 ? (app.healthyInstances + "/" + app.totalInstances + " up") : "Running";
    } else if (app.healthyInstances < app.totalInstances) {
      state = "partial";
      statusLabel = app.healthyInstances + "/" + app.totalInstances + " up";
      countBadge = app.healthyInstances + "/" + app.totalInstances;
    } else {
      state = "up";
      statusLabel = "Running";
    }
  }

  let hostLabel = "unassigned";
  if (activeNodes.length === 1) {
    hostLabel = activeNodes[0];
  } else if (activeNodes.length > 1) {
    hostLabel = activeNodes.length + " nodes";
  } else if (dockerBacked) {
    hostLabel = "Standby";
  } else if (instList[0] && instList[0].nodeId) {
    hostLabel = instList[0].nodeId;
  }

  return { state, statusLabel, hostLabel, countBadge };
}

function openAppDrawerSheet(appName) {
  const app = findAppByName(appName);
  if (!app) return;
  const sheet = document.getElementById("actionSheet");
  const tEl = document.getElementById("actionSheetTitle");
  const sEl = document.getElementById("actionSheetSub");
  const bEl = document.getElementById("actionSheetBody");
  if (!sheet || !bEl) return;

  const allApps = (overview && overview.apps) || [];
  const isDocker = app.runtime === "docker";
  const isSingleton = isSingletonApp(app);
  const instList = Array.isArray(app.instances) ? app.instances : [];
  const summary = getAppHealthSummary(app, allApps);
  const openUrl = getAppOpenUrl(app);
  const cName = app.containerName || app.name;
  const cat = classifyAppCategory(app);
  const port = isDocker ? (app.webPort || app.port) : app.port;

  const subParts = [summary.statusLabel, cat];
  if (app.version) subParts.push("v" + app.version);
  if (port) subParts.push(":" + port);

  if (tEl) tEl.textContent = app.displayName || app.name;
  if (sEl) {
    sEl.textContent = subParts.join(" \u00b7 ");
    sEl.style.display = "block";
  }

  const layout = getDrawerLayout();
  const appKey = getAppKey(app);
  const isPinned = layout.pinnedApps.includes(appKey);
  const isHidden = layout.hiddenApps.includes(appKey);
  const overrideGroup = (layout.appGroups && layout.appGroups[appKey]) || "";
  const defaultGroupId = inferAppGroupId(app);
  const defaultGroupObj = layout.groups.find((g) => g.id === defaultGroupId) || DEFAULT_APP_GROUPS.find((g) => g.id === defaultGroupId);
  const usageEntry = getDrawerUsageEntry(app.name);
  const totalOpens = (Number(usageEntry.clicks) || 0) + (Number(usageEntry.proxyHits) || 0);
  const lastRel = formatRelativeUsageTime(usageEntry.lastUsedAt);

  let bodyHtml = "";
  if (openUrl) {
    bodyHtml += '<a class="app-sheet-open" href="' + esc(openUrl) + '" target="_blank" rel="noopener" onclick="recordAppLaunch(\'' + esc(app.name) + '\')">Open ' + esc(app.displayName || app.name) + ' &nearr;</a>';
  }
  if (app.description) {
    bodyHtml += '<div class="app-sheet-desc">' + esc(app.description) + '</div>';
  }

  if (!app.system) {
    const groupOpts = '<option value="auto"' + (!overrideGroup ? " selected" : "") + '>Auto (' + esc((defaultGroupObj && defaultGroupObj.name) || "Infrastructure") + ')</option>' +
      layout.groups.map((g) => '<option value="' + esc(g.id) + '"' + (overrideGroup === g.id ? " selected" : "") + '>' + esc(g.name) + '</option>').join("");
    bodyHtml += '<div class="app-sheet-org">' +
      '<div class="app-sheet-org-row">' +
        '<button type="button" class="btn-sm ' + (isPinned ? "btn-teal" : "btn-ghost") + '" onclick="togglePinApp(\'' + esc(app.name) + '\')">' + (isPinned ? "&#9733; Pinned" : "&#9734; Pin to Top Row") + '</button>' +
        '<select class="app-sheet-group-select" aria-label="Move app to group" onchange="moveAppToGroup(\'' + esc(app.name) + '\', this.value)">' + groupOpts + '</select>' +
        '<button type="button" class="btn-sm btn-ghost" onclick="toggleHideApp(\'' + esc(app.name) + '\')">' + (isHidden ? "Unhide" : "Hide") + '</button>' +
      '</div>' +
      (totalOpens > 0 ? '<div class="small app-sheet-usage">' + totalOpens + (totalOpens === 1 ? " open" : " opens") + (lastRel ? " &middot; last used " + esc(lastRel) : "") + '</div>' : '') +
    '</div>';
  }

  let ctrlBtns = "";
  if (!app.system && !isDocker) {
    ctrlBtns += '<button type="button" class="btn-sm btn-ghost" onclick="closeActionSheet();appClusterAction(\'' + esc(app.name) + '\',\'restart\')">Restart</button>' +
      '<button type="button" class="btn-sm btn-ghost" onclick="closeActionSheet();openAppPrimaryLogs(\'' + esc(app.name) + '\')">Logs</button>' +
      '<button type="button" class="btn-sm btn-ghost" onclick="openAppActionSheet(\'' + esc(app.name) + '\')">More&hellip;</button>';
  } else if (isDocker) {
    const primaryNode = (instList[0] && instList[0].nodeId) || "docker-host";
    const isUp = app.healthyInstances > 0;
    ctrlBtns += '<button type="button" class="btn-sm ' + (isUp ? "btn-ghost" : "btn-teal") + '" onclick="closeActionSheet();appNodeDockerAction(\'' + esc(primaryNode) + '\',\'' + esc(cName) + '\',\'' + (isUp ? "restart" : "start") + '\')">' + (isUp ? "Restart" : "Start") + '</button>';
    if (isUp) {
      ctrlBtns += '<button type="button" class="btn-sm btn-ghost" onclick="closeActionSheet();confirmDockerToggle(\'' + esc(primaryNode) + '\',\'' + esc(cName) + '\',\'' + esc(app.displayName || cName) + '\',true)">Stop</button>';
    }
    ctrlBtns += '<button type="button" class="btn-sm btn-ghost" onclick="closeActionSheet();appNodeDockerLogs(\'' + esc(primaryNode) + '\',\'' + esc(cName) + '\')">Logs</button>' +
      '<button type="button" class="btn-sm btn-ghost" onclick="openInstanceActionSheet(\'' + esc(app.name) + '\',\'' + esc(primaryNode) + '\')">Options&hellip;</button>';
  }
  if (ctrlBtns) {
    bodyHtml += '<div class="app-sheet-actions">' + ctrlBtns + '</div>';
  }

  let instancesHtml = "";
  if (isSingleton) {
    const activeInsts = instList.filter((i) => i.state === "run");
    const standbyInsts = instList.filter((i) => i.state !== "run");
    instancesHtml = activeInsts.map((i) => renderAppInstanceMiniRow(app, i, false)).join("");
    if (standbyInsts.length) {
      instancesHtml += '<details class="app-sheet-standby"><summary>' + standbyInsts.length + ' standby nodes</summary>' +
        standbyInsts.map((i) => renderAppInstanceMiniRow(app, i, false)).join("") +
        '</details>';
    }
  } else {
    instancesHtml = instList.map((i) => renderAppInstanceMiniRow(app, i, isDocker)).join("");
  }

  bodyHtml += '<div class="app-sheet-instances">' +
    '<div class="app-sheet-inst-title">Hosts (' + instList.length + ')</div>' +
    (instancesHtml || '<div class="small">No node instances registered.</div>') +
    '</div>';

  bEl.innerHTML = bodyHtml;
  sheet.style.display = "flex";
}

function renderAppInstanceMiniRow(app, inst, isDocker) {
  const isUp = inst.state === "run";
  const port = isDocker ? (app.webPort || app.port) : (app.system ? (inst.port || app.port) : app.port);
  const url = isDocker
    ? pickNodeDirectUrl(inst, inst.directUrl, port, inst.webScheme || app.webScheme || "http")
    : pickNodeDirectUrl(inst, inst.directUrl, port, "http", app.basePath || "");
  let statusTxt = "";
  let dotCls = "";
  if (isDocker) {
    statusTxt = inst.dockerStatus || inst.dockerState || inst.state;
    dotCls = isUp ? "" : "dot-muted";
  } else if (isUp) {
    statusTxt = "Active";
    dotCls = "";
  } else if (!inst.online) {
    statusTxt = "Offline";
    dotCls = "dot-muted";
  } else if (inst.enabled === false) {
    statusTxt = "Standby";
    dotCls = "dot-muted";
  } else {
    statusTxt = "Down";
    dotCls = "dot-red-static";
  }
  return '<div class="row" style="justify-content:space-between;padding:7px 0;border-top:1px solid rgba(148,163,184,0.1);flex-wrap:nowrap">' +
    '<div class="row" style="min-width:0;flex:1;flex-wrap:nowrap;gap:8px">' +
      '<span class="dot-sm' + (dotCls ? " " + dotCls : "") + '"></span>' +
      '<strong class="top-proc" style="font-size:0.84rem">' + esc(inst.nodeId) + '</strong>' +
      (!isUp || isDocker ? '<span class="small top-proc">' + esc(statusTxt) + '</span>' : '') +
    '</div>' +
    '<div class="row" style="flex-shrink:0;gap:6px">' +
      (url && isUp ? '<a class="btn-sm btn-ghost open-btn mono" href="' + esc(url) + '" target="_blank" rel="noopener">:' + esc(port) + ' &nearr;</a>' : '') +
      (!app.system ? '<button type="button" class="btn-sm btn-ghost" aria-label="Instance actions" onclick="openInstanceActionSheet(\'' + esc(app.name) + '\',\'' + esc(inst.nodeId) + '\')">&ctdot;</button>' : '') +
    '</div>' +
  '</div>';
}

function renderAppTile(app, allApps, opts = {}) {
  const isDocker = app.runtime === "docker";
  const openUrl = getAppOpenUrl(app);
  const accent = app.color || (isDocker ? "#0ea5e9" : "#3b82f6");
  const title = app.displayName || app.name;
  const { state, statusLabel, hostLabel, countBadge } = getAppHealthSummary(app, allApps);
  const tileCls = "app-tile" +
    (state === "down" ? " is-down" : "") +
    (state === "stopped" ? " is-stopped" : "") +
    (opts.inSmartRow ? " is-smart" : "");

  const pinBadge = opts.pinned
    ? '<span class="app-tile-pin" title="Pinned to Quick Launch">&#9733;</span>'
    : "";
  const isPrivateApp = Boolean(app.authRequired || app.private);
  const lockBadge = isPrivateApp
    ? '<span class="app-tile-lock" title="Private · Auth-gated">&#128274;</span>'
    : "";

  const iconBox = '<span class="app-tile-icon" style="--app-accent:' + esc(accent) + '">' +
    getAppSvgIcon(app) +
    pinBadge +
    lockBadge +
    '<span class="app-tile-dot is-' + esc(state) + '" title="' + esc(statusLabel) + '"></span>' +
    (countBadge ? '<span class="app-tile-count mono">' + esc(countBadge) + '</span>' : '') +
    '</span>';

  const launchEl = openUrl
    ? (isPrivateApp && !isUnlocked()
      ? '<button type="button" class="app-tile-launch" onclick="openPrivateAppOrUnlock(\'' + esc(app.name) + '\',\'' + esc(openUrl) + '\')" title="' + esc(title + " \u00b7 Private \u00b7 " + statusLabel) + '" oncontextmenu="event.preventDefault();openAppDrawerSheet(\'' + esc(app.name) + '\')">' +
          iconBox +
          '<span class="app-tile-name">' + esc(title) + '</span>' +
        '</button>'
      : '<a class="app-tile-launch" href="' + esc(openUrl) + '" target="_blank" rel="noopener" title="' + esc(title + " \u00b7 " + statusLabel) + '" onclick="recordAppLaunch(\'' + esc(app.name) + '\')" oncontextmenu="event.preventDefault();openAppDrawerSheet(\'' + esc(app.name) + '\')">' +
          iconBox +
          '<span class="app-tile-name">' + esc(title) + '</span>' +
        '</a>')
    : '<button type="button" class="app-tile-launch" onclick="recordAppLaunch(\'' + esc(app.name) + '\');openAppDrawerSheet(\'' + esc(app.name) + '\')" title="' + esc(title + " \u00b7 " + statusLabel) + '">' +
        iconBox +
        '<span class="app-tile-name">' + esc(title) + '</span>' +
      '</button>';

  const hostBtn = '<button type="button" class="app-tile-host" onclick="openAppDrawerSheet(\'' + esc(app.name) + '\')" aria-label="Inspect ' + esc(title) + ' on ' + esc(hostLabel) + '">' +
    '<span class="app-tile-host-label">' + esc(hostLabel) + '</span>' +
    '</button>';

  return '<article class="' + tileCls + '" data-app-name="' + esc(app.name) + '">' + launchEl + hostBtn + '</article>';
}

function renderSmartTopRow(allApps) {
  const layout = getDrawerLayout();
  if (!layout.smartRowEnabled) return "";
  const limit = layout.smartRowLimit || 6;
  const hiddenSet = new Set(layout.hiddenApps);
  const pinnedOrder = layout.pinnedApps;
  const eligible = (allApps || []).filter((a) => !a.system && !hiddenSet.has(getAppKey(a)));
  if (!eligible.length) return "";

  const appByKey = new Map(eligible.map((a) => [getAppKey(a), a]));
  const selected = [];
  const usedKeys = new Set();

  for (const pk of pinnedOrder) {
    if (selected.length >= limit) break;
    const app = appByKey.get(pk);
    if (!app || usedKeys.has(pk)) continue;
    usedKeys.add(pk);
    selected.push({ app, pinned: true });
  }

  const frequent = eligible
    .filter((a) => !usedKeys.has(getAppKey(a)))
    .map((a) => {
      const u = getDrawerUsageEntry(a.name);
      const opens = (Number(u.clicks) || 0) + (Number(u.proxyHits) || 0);
      return { app: a, opens, score: getDrawerScore(a.name), lastUsedAt: u.lastUsedAt || "" };
    })
    .filter((x) => x.opens > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.lastUsedAt !== a.lastUsedAt) return String(b.lastUsedAt).localeCompare(String(a.lastUsedAt));
      const ha = a.app.healthyInstances > 0 ? 0 : 1;
      const hb = b.app.healthyInstances > 0 ? 0 : 1;
      if (ha !== hb) return ha - hb;
      return String(a.app.displayName || a.app.name).localeCompare(String(b.app.displayName || b.app.name));
    });

  let frequentCount = 0;
  for (const item of frequent) {
    if (selected.length >= limit) break;
    const k = getAppKey(item.app);
    usedKeys.add(k);
    selected.push({ app: item.app, pinned: false });
    frequentCount += 1;
  }

  let suggestedCount = 0;
  if (selected.length < Math.min(4, limit)) {
    for (const fk of SMART_ROW_FALLBACK_ORDER) {
      if (selected.length >= Math.min(4, limit)) break;
      const app = appByKey.get(fk);
      if (!app || usedKeys.has(fk) || app.healthyInstances === 0) continue;
      usedKeys.add(fk);
      selected.push({ app, pinned: false });
      suggestedCount += 1;
    }
    for (const app of eligible) {
      if (selected.length >= Math.min(4, limit)) break;
      const k = getAppKey(app);
      if (usedKeys.has(k) || app.healthyInstances === 0) continue;
      usedKeys.add(k);
      selected.push({ app, pinned: false });
      suggestedCount += 1;
    }
  }

  if (!selected.length) return "";
  const metaParts = [];
  if (pinnedOrder.length) metaParts.push(pinnedOrder.length + " pinned");
  if (frequentCount > 0) metaParts.push("auto-ranked");
  else if (suggestedCount > 0) metaParts.push("learns from your launches");

  return '<section class="app-smart-dock" aria-label="Quick Launch">' +
    '<div class="app-smart-dock-head">' +
      '<div class="app-smart-dock-title-wrap">' +
        '<span class="app-smart-dock-title">Quick Launch</span>' +
        (metaParts.length ? '<span class="app-smart-dock-meta">' + esc(metaParts.join(" \u00b7 ")) + '</span>' : '') +
      '</div>' +
      '<button type="button" class="btn-sm btn-ghost app-smart-dock-edit" onclick="openDrawerCustomizeSheet()">Edit</button>' +
    '</div>' +
    '<div class="app-smart-dock-row" data-hscroll="apps-smart-dock">' +
      selected.map((s) => renderAppTile(s.app, allApps, { inSmartRow: true, pinned: s.pinned })).join("") +
    '</div>' +
  '</section>';
}

function renderAppsCardsHtml() {
  const apps = (overview && overview.apps) || [];
  const f = appsUi.filter || "all";
  const q = String(appsUi.query || "").trim().toLowerCase();
  const layout = getDrawerLayout();
  const hiddenSet = new Set(layout.hiddenApps);

  const matchQuery = (a) => {
    if (!q) return true;
    const grp = layout.groups.find((g) => g.id === getEffectiveAppGroupId(a, layout));
    const hay = [
      a.name,
      a.displayName,
      a.description,
      a.routePrefix,
      grp ? grp.name : classifyAppCategory(a),
      ...(a.instances || []).map((i) => i.nodeId),
    ].join(" ").toLowerCase();
    return hay.includes(q);
  };

  const smartDockHtml = (f === "all" && !q) ? renderSmartTopRow(apps) : "";

  if (f === "attention") {
    const attentionApps = apps.filter((a) => matchQuery(a) && isAppEffectivelyDown(a, apps));
    return '<div class="app-drawer-section-head"><span class="app-drawer-section-title">Stopped / Issues</span><span class="app-drawer-section-count">' + attentionApps.length + '</span></div>' +
      (attentionApps.length
        ? '<div class="app-drawer-grid">' + attentionApps.map((a) => renderAppTile(a, apps)).join("") + '</div>'
        : '<div class="card"><div class="small" style="color:#86efac">All apps and services are healthy.</div></div>');
  }

  const coreApps = apps.filter((a) => a.runtime !== "docker" && a.system && matchQuery(a));
  const userVisible = apps.filter((a) => {
    if (a.system) return false;
    if (f === "hosted" && a.runtime === "docker") return false;
    if (f === "docker" && a.runtime !== "docker") return false;
    if (!matchQuery(a)) return false;
    if (!q && hiddenSet.has(getAppKey(a))) return false;
    return true;
  });
  const hiddenAppsList = apps.filter((a) => !a.system && hiddenSet.has(getAppKey(a)) && matchQuery(a));

  const sortDrawerApps = (list) => list.slice().sort((a, b) => {
    const ra = isAppEffectivelyDown(a, apps) ? 1 : 0;
    const rb = isAppEffectivelyDown(b, apps) ? 1 : 0;
    if (ra !== rb) return ra - rb;
    const sa = getDrawerScore(a.name);
    const sb = getDrawerScore(b.name);
    if (sa !== sb) return sb - sa;
    return String(a.displayName || a.name).localeCompare(String(b.displayName || b.name));
  });

  let html = smartDockHtml;

  if (layout.viewMode === "grouped") {
    const buckets = new Map(layout.groups.map((g) => [g.id, []]));
    for (const app of userVisible) {
      const gid = getEffectiveAppGroupId(app, layout);
      if (!buckets.has(gid)) buckets.set(gid, []);
      buckets.get(gid).push(app);
    }

    let renderedGroupCount = 0;
    for (const grp of layout.groups) {
      const items = sortDrawerApps(buckets.get(grp.id) || []);
      if (!items.length) continue;
      renderedGroupCount += 1;
      const hasDown = items.some((a) => isAppEffectivelyDown(a, apps));
      const openAttr = (q || !grp.collapsed) ? " open" : "";
      html += '<details class="app-group-fold"' + openAttr + ' ontoggle="toggleGroupCollapsed(\'' + esc(grp.id) + '\', this.open)">' +
        '<summary class="app-group-summary">' +
          '<span class="app-group-title-wrap">' +
            '<span class="app-drawer-section-title">' + esc(grp.name) + '</span>' +
            (hasDown ? '<span class="app-group-issue-dot" title="Contains stopped or degraded apps"></span>' : '') +
          '</span>' +
          '<span class="app-group-right">' +
            '<span class="app-drawer-section-count">' + items.length + '</span>' +
            '<span class="app-group-chevron">&#9662;</span>' +
          '</span>' +
        '</summary>' +
        '<div class="app-drawer-grid app-group-grid">' + items.map((a) => renderAppTile(a, apps)).join("") + '</div>' +
      '</details>';
    }

    if (!renderedGroupCount) {
      html += '<div class="card" style="margin-bottom:14px"><div class="small">No matching apps.</div></div>';
    }
  } else {
    const hostedAll = userVisible.filter((a) => a.runtime !== "docker");
    const webApps = sortDrawerApps(hostedAll.filter((a) => !isSingletonApp(a)));
    const singletons = hostedAll.filter((a) => isSingletonApp(a));
    const dockerAll = userVisible.filter((a) => a.runtime === "docker");
    const runningDocker = dockerAll.filter((a) => a.healthyInstances > 0).slice().sort((a, b) => {
      const wa = pickDockerAppUrl(a) ? 0 : 1;
      const wb = pickDockerAppUrl(b) ? 0 : 1;
      if (wa !== wb) return wa - wb;
      return String(a.displayName || a.name).localeCompare(String(b.displayName || b.name));
    });
    const stoppedDocker = dockerAll.filter((a) => a.healthyInstances === 0);

    if (f === "all" || f === "hosted") {
      html += '<div class="app-drawer-section-head"><span class="app-drawer-section-title">Apps</span><span class="app-drawer-section-count">' + webApps.length + '</span></div>';
      html += webApps.length
        ? '<div class="app-drawer-grid">' + webApps.map((a) => renderAppTile(a, apps)).join("") + '</div>'
        : '<div class="card" style="margin-bottom:14px"><div class="small">No matching apps.</div></div>';
    }

    if (f === "all" || f === "docker") {
      html += '<div class="app-drawer-section-head"><span class="app-drawer-section-title">Docker</span><span class="app-drawer-section-count">' + runningDocker.length + '/' + dockerAll.length + '</span></div>';
      if (runningDocker.length) {
        html += '<div class="app-drawer-grid">' + runningDocker.map((a) => renderAppTile(a, apps)).join("") + '</div>';
      } else if (f === "docker" && !stoppedDocker.length) {
        html += '<div class="card" style="margin-bottom:14px"><div class="small">No Docker containers found.</div></div>';
      }
      if (stoppedDocker.length) {
        html += '<details class="app-drawer-fold"' + (isOpen("apps:docker-stopped", runningDocker.length === 0 || f === "docker") ? " open" : "") + ' ontoggle="setOpen(\'apps:docker-stopped\', this.open)">' +
          '<summary><span>Stopped Containers (' + stoppedDocker.length + ')</span><span class="small">&#9662;</span></summary>' +
          '<div class="app-drawer-grid app-drawer-grid-sub">' + stoppedDocker.map((a) => renderAppTile(a, apps)).join("") + '</div>' +
        '</details>';
      }
    }

    if ((f === "all" || f === "hosted" || f === "singletons") && singletons.length) {
      html += '<div class="app-drawer-section-head"><span class="app-drawer-section-title">HA Singletons</span><span class="app-drawer-section-count">' + singletons.length + '</span></div>';
      html += '<div class="app-drawer-grid">' + singletons.map((a) => renderAppTile(a, apps)).join("") + '</div>';
    }
  }

  if ((f === "all" || f === "hosted") && coreApps.length) {
    html += '<details class="app-drawer-fold"' + (isOpen("apps:core", false) ? " open" : "") + ' ontoggle="setOpen(\'apps:core\', this.open)">' +
      '<summary><span>System Core (' + coreApps.length + ')</span><span class="small">&#9662;</span></summary>' +
      '<div class="app-drawer-grid app-drawer-grid-sub">' + coreApps.map((a) => renderAppTile(a, apps)).join("") + '</div>' +
    '</details>';
  }

  if (!q && hiddenAppsList.length) {
    html += '<details class="app-drawer-fold"' + (isOpen("apps:hidden", false) ? " open" : "") + ' ontoggle="setOpen(\'apps:hidden\', this.open)">' +
      '<summary><span>Hidden Apps (' + hiddenAppsList.length + ')</span><span class="small">&#9662;</span></summary>' +
      '<div class="app-drawer-grid app-drawer-grid-sub">' + hiddenAppsList.map((a) => renderAppTile(a, apps)).join("") + '</div>' +
    '</details>';
  }

  return html || '<div class="card"><div class="small">No apps match this filter.</div></div>';
}

function renderApps() {
  const apps = (overview && overview.apps) || [];
  const nodes = ((overview && overview.nodes) || []).filter((n) => n.online);
  const userHosted = apps.filter((a) => a.runtime !== "docker" && !a.system);
  const dockerApps = apps.filter((a) => a.runtime === "docker");
  const allUser = [...userHosted, ...dockerApps];
  const runningApps = allUser.filter((a) => !isAppEffectivelyDown(a, apps));
  const downApps = allUser.filter((a) => isAppEffectivelyDown(a, apps));
  const f = appsUi.filter || "all";
  const layout = getDrawerLayout();
  const hasLogOut = Boolean(lastAppsOut && lastAppsOut !== "Ready." && lastAppsOut !== "Cleared.");

  const healthPill = downApps.length > 0
    ? '<button type="button" class="pill pill-amber app-drawer-health" onclick="setAppsFilter(\'attention\')">' + runningApps.length + '/' + allUser.length + '<span class="hide-mobile"> up &middot; ' + downApps.length + ' down</span><span class="mobile-only">&nbsp;&middot;&nbsp;' + downApps.length + '!</span></button>'
    : '<span class="pill pill-green app-drawer-health"><span class="dot-sm"></span>' + runningApps.length + '/' + allUser.length + '<span class="hide-mobile"> up</span></span>';

  const topBar = '<div class="app-drawer-head">' +
    '<div class="apps-search-wrap">' +
      '<span class="apps-search-icon"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/></svg></span>' +
      '<input id="appSearchInput" class="apps-search-input" aria-label="Search apps or hosts" placeholder="Search apps or hosts..." value="' + esc(appsUi.query || "") + '" oninput="onAppSearchInput(this.value)" />' +
      '<button id="appsSearchClear" type="button" class="apps-search-clear" style="display:' + (appsUi.query ? "inline-flex" : "none") + '" onclick="clearAppSearch()" aria-label="Clear search">&times;</button>' +
    '</div>' +
    '<div class="app-drawer-head-actions">' +
      healthPill +
      (hasLogOut ? '<button type="button" class="btn-sm btn-primary app-head-btn" onclick="openLogsSheet(\'App output\', lastAppsOut)">Output</button>' : '') +
      '<button type="button" class="btn-sm btn-ghost app-head-btn" onclick="openDrawerCustomizeSheet()" aria-label="Customize app drawer" title="Customize app drawer"><span class="hide-mobile">Customize</span><span class="mobile-only" aria-hidden="true">&#9881;</span></button>' +
      '<button type="button" class="btn-sm btn-teal app-head-btn" onclick="toggleOpen(\'apps:deploy\')" aria-label="' + (isOpen("apps:deploy") ? "Close deploy panel" : "Deploy app") + '">' + (isOpen("apps:deploy") ? "Close" : '+<span class="hide-mobile"> Deploy</span>') + '</button>' +
    '</div>' +
  '</div>' +
  '<div class="app-drawer-controls-bar">' +
    '<div class="app-drawer-filters">' +
      '<button type="button" class="seg-btn ' + (f === "all" ? "active" : "") + '" onclick="setAppsFilter(\'all\')">All (' + allUser.length + ')</button>' +
      '<button type="button" class="seg-btn ' + (f === "hosted" ? "active" : "") + '" onclick="setAppsFilter(\'hosted\')">Apps (' + userHosted.length + ')</button>' +
      '<button type="button" class="seg-btn ' + (f === "docker" ? "active" : "") + '" onclick="setAppsFilter(\'docker\')">Docker (' + dockerApps.length + ')</button>' +
      '<button type="button" class="seg-btn ' + (f === "attention" ? "active" : "") + (downApps.length ? " has-issues" : "") + '" onclick="setAppsFilter(\'attention\')">Issues (' + downApps.length + ')</button>' +
      '<button type="button" class="seg-btn mobile-only app-view-pill" onclick="setAppsViewMode(\'' + (layout.viewMode === "grouped" ? "runtime" : "grouped") + '\')" aria-label="Toggle Grouped or Runtime layout">' + (layout.viewMode === "grouped" ? "Grouped" : "Runtime") + ' &#8645;</button>' +
    '</div>' +
    '<div class="app-view-toggle desktop-only" role="group" aria-label="App layout view">' +
      '<button type="button" class="seg-btn ' + (layout.viewMode === "grouped" ? "active" : "") + '" onclick="setAppsViewMode(\'grouped\')">Grouped</button>' +
      '<button type="button" class="seg-btn ' + (layout.viewMode === "runtime" ? "active" : "") + '" onclick="setAppsViewMode(\'runtime\')">Runtime</button>' +
    '</div>' +
  '</div>';

  const nodeOptions = '<option value="all">All online nodes (' + nodes.length + ')</option>' +
    nodes.map((n) => '<option value="' + esc(n.nodeId) + '"' + (formDrafts.deploy.target === n.nodeId ? " selected" : "") + '>' + esc(n.nodeId) + '</option>').join("");

  const deployDrawer = isOpen("apps:deploy", false)
    ? '<div class="card" style="margin-bottom:14px;border-color:rgba(45,212,191,0.45)">' +
        '<div class="row" style="justify-content:space-between;margin-bottom:6px">' +
          '<h3 style="margin:0">Deploy Custom App</h3>' +
          '<button type="button" class="btn-sm btn-ghost" onclick="toggleOpen(\'apps:deploy\')">Close</button>' +
        '</div>' +
        '<div class="form-grid">' +
          '<div class="field"><label>App slug</label><input id="newAppName" placeholder="my-app" value="' + esc(formDrafts.deploy.name) + '" oninput="formDrafts.deploy.name=this.value" /></div>' +
          '<div class="field"><label>Display name</label><input id="newAppDisplay" placeholder="My App" value="' + esc(formDrafts.deploy.display) + '" oninput="formDrafts.deploy.display=this.value" /></div>' +
          '<div class="field"><label>Target nodes</label><select id="newAppTarget" onchange="formDrafts.deploy.target=this.value">' + nodeOptions + '</select></div>' +
          '<div class="field"><label>Port</label><input id="newAppPort" type="number" placeholder="3100" value="' + esc(formDrafts.deploy.port) + '" oninput="formDrafts.deploy.port=this.value" /></div>' +
          '<div class="field"><label>Hostname</label><input id="newAppHost" placeholder="my-app.local" value="' + esc(formDrafts.deploy.host) + '" oninput="formDrafts.deploy.host=this.value" /></div>' +
          '<div class="field"><label>Start command</label><input id="newAppCmd" placeholder="node index.js" value="' + esc(formDrafts.deploy.cmd) + '" oninput="formDrafts.deploy.cmd=this.value" /></div>' +
          '<div class="field"><label>Git URL (optional)</label><input id="newAppGit" placeholder="https://github.com/..." value="' + esc(formDrafts.deploy.git) + '" oninput="formDrafts.deploy.git=this.value" /></div>' +
          '<div class="field"><label>Git ref</label><input id="newAppRef" placeholder="main" value="' + esc(formDrafts.deploy.ref) + '" oninput="formDrafts.deploy.ref=this.value" /></div>' +
        '</div>' +
        '<div class="row" style="margin-top:10px">' +
          '<label class="row small" style="cursor:pointer"><input id="newAppNpm" type="checkbox" style="width:auto" ' + (formDrafts.deploy.npm ? "checked" : "") + ' onchange="formDrafts.deploy.npm=this.checked" /> npm install --omit=dev</label>' +
        '</div>' +
        '<div class="field" style="margin-top:8px"><label>Env (KEY=VALUE)</label><textarea id="newAppEnv" placeholder="NODE_ENV=production" oninput="formDrafts.deploy.env=this.value">' + esc(formDrafts.deploy.env) + '</textarea></div>' +
        '<div class="row" style="margin-top:10px;justify-content:flex-end"><button type="button" class="btn-primary" onclick="createNewApp()">Deploy</button></div>' +
      '</div>'
    : "";

  return topBar + deployDrawer + '<div id="appsCardsWrap">' + renderAppsCardsHtml() + '</div>';
}

function renderNodeDetails(nodeId) {
  const d = selectedDetails;
  if (!d || d.nodeId !== nodeId) return '<div class="card">Loading ' + esc(nodeId) + '...</div>';
  if (!d.online || !d.status) {
    const ovNode = ((overview && overview.nodes) || []).find((x) => x.nodeId === nodeId);
    const isEp = Boolean(d.isEndpoint || isEndpointNode(d.peer) || isEndpointNode(ovNode));
    if (isEp) {
      const peer = d.peer || ovNode || {};
      const model = peer.osModel || peer.model || peer.osName || peer.platform || "Mobile Endpoint";
      const roles = Array.isArray(peer.roles) && peer.roles.length ? peer.roles.join(", ") : "endpoint";
      const caps = Array.isArray(peer.capabilities) && peer.capabilities.length ? peer.capabilities.join(", ") : "—";
      return '<div class="card">' +
        '<button type="button" onclick="goBackFromNode()" class="btn-sm btn-ghost ep-back-btn">&lsaquo; Back</button>' +
        '<div class="row ep-detail-head">' +
          '<span class="dot-sm dot-sleep"></span>' +
          '<h2>' + esc(nodeId) + '</h2>' +
          '<span class="pill pill-sleep">Asleep</span>' +
        '</div>' +
        '<div class="small sleep-note">Battery-powered user endpoint &mdash; currently asleep / not actively in use to preserve battery. Cloud workloads and alerts stay off this device.</div>' +
        '<div class="mob-kv-grid ep-detail-meta">' +
          '<div><div class="label">Device</div><div class="small">' + esc(model) + '</div></div>' +
          '<div><div class="label">Roles</div><div class="small">' + esc(roles) + '</div></div>' +
          '<div><div class="label">LAN IP</div><div class="small mono">' + esc(peer.lanIp || "—") + '</div></div>' +
          '<div><div class="label">Tailscale</div><div class="small mono">' + esc(peer.tailscaleIp || "—") + '</div></div>' +
          '<div><div class="label">Power Mode</div><div class="small">' + esc(peer.powerMode || "battery-mobile") + '</div></div>' +
          '<div><div class="label">Capabilities</div><div class="small">' + esc(caps) + '</div></div>' +
        '</div>' +
      '</div>';
    }
    return '<div class="card"><button type="button" onclick="goBackFromNode()" class="btn-sm ep-back-btn">&lsaquo; Back</button><h2>' + esc(nodeId) + '</h2><div class="small" style="color:#fca5a5;margin-top:4px">Offline: ' + esc(d.error || "unreachable") + '</div></div>';
  }

  const s = d.status;
  const b = s.bridge || {};
  const isAndroid = (s.platform || ((nodeId || "").startsWith("android-") ? "android" : "linux")) === "android";
  const batt = s.battery || {};
  const wifi = s.wifi || {};
  const procs = d.topProcesses || s.topProcesses || [];
  const svcs = s.services || [];
  const nodeApps = s.apps || [];
  const btPeers = d.btPeers || [];
  const recentJobs = d.recentJobs || [];
  const unlocked = isUnlocked();

  const apHost = s.lanIp && s.lanIp !== "unknown" ? s.lanIp : s.tailscaleIp;
  const nodeDockerDirectUrl = (ap) => {
    if (!ap.webPort) return null;
    const sch = ap.webScheme === "https" ? "https" : "http";
    const portPart = (ap.webPort === 80 || ap.webPort === 443) ? "" : ":" + ap.webPort;
    const fallback = apHost ? (sch + "://" + apHost + portPart + "/") : null;
    const tsDirect = s.tailscaleIp ? (sch + "://" + s.tailscaleIp + portPart + "/") : null;
    return pickNodeDirectUrl(
      { nodeId, lanIp: s.lanIp, tailscaleIp: s.tailscaleIp, tailscaleDirectUrl: tsDirect },
      fallback,
      ap.webPort,
      sch
    );
  };

  const cmdDraft = Object.prototype.hasOwnProperty.call(formDrafts.nodeCmd, nodeId) ? formDrafts.nodeCmd[nodeId] : "";
  const ttsDraft = Object.prototype.hasOwnProperty.call(formDrafts.nodeTts, nodeId) ? formDrafts.nodeTts[nodeId] : "";

  const powerValStr = batt.percentage != null
    ? esc(batt.percentage + "%")
    : esc(batt.status === "AC_POWER" ? "AC Power" : "AC");
  const powerSubParts = [];
  if (batt.temperature != null) powerSubParts.push(esc(Math.round(batt.temperature * 10) / 10) + "°C");
  if (batt.plugged) powerSubParts.push(esc(batt.plugged.replace("PLUGGED_", "")));
  const powerSubStr = powerSubParts.length ? powerSubParts.join(" · ") : (batt.status || "Host power");

  const topBar = '<div class="row" style="justify-content:space-between;margin-bottom:12px">' +
    '<div class="row">' +
      '<button type="button" onclick="goBackFromNode()" class="btn-sm btn-ghost">&lsaquo; Back</button>' +
      '<div style="min-width:0">' +
        '<h2 style="font-size:1.15rem">' + esc(nodeId) + '</h2>' +
        '<div class="small">via ' + esc(d.via || "LAN") + ' &middot; Up ' + esc(fmtUptime(s.osUptimeSec)) + '</div>' +
      '</div>' +
      (s.ha && s.ha.isLeader ? '<span class="pill pill-amber">Leader</span>' : '') +
    '</div>' +
    '<div class="row">' +
      '<button type="button" class="btn-sm btn-teal" onclick="confirmCleanup(\'' + esc(nodeId) + '\')">Clean</button>' +
      (isAndroid ? (
        '<button type="button" class="btn-sm btn-primary" onclick="nodeHardware(\'' + esc(nodeId) + '\', \'locate\')">Find</button>' +
        '<button type="button" class="btn-sm btn-ghost" onclick="toggleNodeTorch(\'' + esc(nodeId) + '\')">Torch</button>' +
        '<button type="button" class="btn-sm btn-ghost" onclick="openNodeHwSheet(\'' + esc(nodeId) + '\')">&ctdot;</button>'
      ) : '') +
    '</div>' +
  '</div>';

  const alertsCard = ((Array.isArray(s.healthAlerts) && s.healthAlerts.length) || lastCleanupMsg)
    ? '<div class="card" style="margin-bottom:12px">' +
        '<div class="row" style="justify-content:space-between">' +
          '<div class="row">' + (renderAlertPills(s.healthAlerts) || '<span class="small">Healthy</span>') + '</div>' +
          '<span class="small num">' + esc(s.procCount || 0) + ' procs · ' + esc((s.reclaimable && s.reclaimable.totalReclaimableMB) || 0) + ' MB reclaimable</span>' +
        '</div>' +
        (lastCleanupMsg ? '<div class="small" style="color:#86efac;margin-top:6px">' + esc(lastCleanupMsg) + '</div>' : '') +
      '</div>'
    : '';

  const kpiGrid = '<div class="node-kpi-grid" style="margin-bottom:12px">' +
    '<div class="card"><div class="label">Device</div><div class="val">' + esc((s.platform && s.platform !== "android") ? (s.osModel || s.platform.toUpperCase()) : (b.model || s.osModel || "Android")) + '</div><div class="small">' + (isAndroid ? ("Android " + esc(b.androidRelease || "?")) : esc(s.serviceManager || "host")) + " · " + esc(s.arch || "") + "</div></div>" +
    '<div class="card"><div class="label">Memory</div><div class="val num">' + fmtGB(s.mem && (s.mem.availableMB ?? s.mem.freeMB)) + ' free</div><div class="small num">Swap ' + fmtGB(s.mem && s.mem.swapUsedMB) + ' · ' + esc((s.mem && s.mem.termuxRssMB) || "—") + ' MB</div></div>' +
    '<div class="card" style="overflow-wrap:anywhere"><div class="label">Network</div><div class="val mono">' + esc(s.lanIp || "—") + '</div><div class="small mono">TS ' + esc(s.tailscaleIp || "none") + (isAndroid && wifi.ssid ? " · " + esc(wifi.ssid) : "") + '</div></div>' +
    '<div class="card"><div class="label">' + (isAndroid ? 'Battery' : 'Power') + '</div><div class="val num">' + powerValStr + '</div><div class="small">' + powerSubStr + '</div></div>' +
  '</div>';

  const appsSection = nodeApps.length
    ? '<details class="card drawer-card" style="margin-bottom:12px"' + (isOpen("node:" + nodeId + ":apps", true) ? " open" : "") + ' ontoggle="setOpen(\'node:' + esc(nodeId) + ':apps\', this.open)">' +
        '<summary><span>Apps (' + nodeApps.length + ')</span><span class="small">&#9662;</span></summary>' +
        '<div class="list-card" style="margin:10px 0 0">' +
          nodeApps.map((ap) => {
            const isDk = ap.runtime === "docker";
            const cName = ap.containerName || ap.name;
            const isUp = ap.state === "run";
            const url = isDk ? nodeDockerDirectUrl(ap) : (ap.port ? ap.routePrefix + "/" : null);
            return '<div class="list-row">' +
              '<div class="row" style="justify-content:space-between;flex-wrap:nowrap">' +
                '<div class="row" style="min-width:0;flex:1;flex-wrap:nowrap;gap:8px">' +
                  '<span class="dot-sm ' + (isUp ? "" : (isDk ? "dot-muted" : "dot-amber")) + '"></span>' +
                  '<div style="min-width:0;flex:1">' +
                    '<div class="top-proc"><strong>' + esc(ap.displayName || cName) + '</strong></div>' +
                    '<div class="small mono">' + (isDk ? esc(ap.dockerStatus || ap.state) : (isUp ? "Active" : "Standby")) + (ap.port ? " · :" + esc(ap.port) : "") + '</div>' +
                  '</div>' +
                '</div>' +
                '<div class="row" style="flex-shrink:0;gap:6px">' +
                  (url && isUp ? '<a class="btn-sm btn-teal open-btn" href="' + esc(url) + '" target="_blank" rel="noopener">Open &nearr;</a>' : '') +
                  '<button type="button" class="btn-sm btn-ghost" onclick="openNodeAppSheet(\'' + esc(nodeId) + '\',\'' + esc(isDk ? cName : ap.name) + '\',' + (isDk ? "true" : "false") + ',' + (isUp ? "true" : "false") + ',' + (ap.hasPrev ? "true" : "false") + ',\'' + esc(ap.displayName || cName) + '\')">&ctdot;</button>' +
                '</div>' +
              '</div>' +
            '</div>';
          }).join("") +
        '</div>' +
      '</details>'
    : "";

  const svcsSection = '<details class="card drawer-card" style="margin-bottom:12px"' + (isOpen("node:" + nodeId + ":svcs", false) ? " open" : "") + ' ontoggle="setOpen(\'node:' + esc(nodeId) + ':svcs\', this.open)">' +
    '<summary><span>Services (' + svcs.length + ')</span><span class="small">' + esc(isAndroid ? "runit" : (s.serviceManager || "systemd")) + ' &#9662;</span></summary>' +
    '<div class="list-card" style="margin:10px 0 0">' +
      svcs.map((sv) =>
        '<div class="list-row">' +
          '<div class="row" style="justify-content:space-between;flex-wrap:nowrap">' +
            '<div class="row" style="min-width:0;flex:1;flex-wrap:nowrap;gap:8px">' +
              '<span class="dot-sm ' + (sv.state === "run" ? "" : "dot-muted") + '"></span>' +
              '<div style="min-width:0;flex:1"><strong class="top-proc">' + esc(sv.name) + '</strong><div class="small num">' + esc(sv.state) + (sv.rssMB != null ? " · " + esc(sv.rssMB) + " MB" : "") + '</div></div>' +
            '</div>' +
            '<div class="row" style="flex-shrink:0;gap:6px">' +
              '<button type="button" class="btn-sm btn-ghost" onclick="nodeSvc(\'' + esc(nodeId) + '\',\'' + esc(sv.name) + '\',\'restart\')">Restart</button>' +
              '<button type="button" class="btn-sm btn-ghost" onclick="nodeSvcLogs(\'' + esc(nodeId) + '\',\'' + esc(sv.name) + '\')">Logs</button>' +
            '</div>' +
          '</div>' +
        '</div>'
      ).join("") +
    '</div>' +
  '</details>';

  const procsSection = procs.length
    ? '<details class="card drawer-card" style="margin-bottom:12px"' + (isOpen("node:" + nodeId + ":procs", false) ? " open" : "") + ' ontoggle="setOpen(\'node:' + esc(nodeId) + ':procs\', this.open)">' +
        '<summary><span>Processes (' + procs.length + ')</span><span class="small">&#9662;</span></summary>' +
        '<div class="list-card" style="margin:10px 0 0">' +
          procs.map((p) =>
            '<div class="list-row">' +
              '<div class="row" style="justify-content:space-between">' +
                '<span class="mono small">PID ' + esc(p.pid) + '</span>' +
                '<span class="small num">' + (p.rssMB != null ? esc(p.rssMB) + " MB · " : "") + esc(p.cpu) + '% CPU</span>' +
              '</div>' +
              '<div class="small mono top-proc" style="margin-top:2px;color:#cbd5e1">' + esc(p.cmd) + '</div>' +
            '</div>'
          ).join("") +
        '</div>' +
      '</details>'
    : "";

  const btSection = isAndroid && btPeers.length
    ? '<details class="card drawer-card" style="margin-bottom:12px"' + (isOpen("node:" + nodeId + ":bt", false) ? " open" : "") + ' ontoggle="setOpen(\'node:' + esc(nodeId) + ':bt\', this.open)">' +
        '<summary><span>Bluetooth peers (' + btPeers.length + ')</span><span class="small">&#9662;</span></summary>' +
        '<div class="list-card" style="margin:10px 0 0">' +
          btPeers.map((bp) =>
            '<div class="list-row">' +
              '<div class="row" style="justify-content:space-between"><strong>' + esc(bp.nodeId || "?") + '</strong><span class="small num">' + esc(bp.rssi) + ' dBm</span></div>' +
              '<div class="small mono">' + esc(bp.address) + ' · PSM ' + esc(bp.l2capPsm) + ' · ' + esc(bp.ageSec) + 's ago</div>' +
            '</div>'
          ).join("") +
        '</div>' +
      '</details>'
    : "";

  const jobsSection = recentJobs.length
    ? '<details class="card drawer-card" style="margin-bottom:12px"' + (isOpen("node:" + nodeId + ":jobs", false) ? " open" : "") + ' ontoggle="setOpen(\'node:' + esc(nodeId) + ':jobs\', this.open)">' +
        '<summary><span>Recent jobs (' + recentJobs.length + ')</span><span class="small">&#9662;</span></summary>' +
        '<div class="list-card" style="margin:10px 0 0">' +
          recentJobs.map((j) =>
            '<div class="list-row">' +
              '<div class="row" style="justify-content:space-between"><span class="mono small">' + esc(j.jobId.slice(0, 8)) + ' · ' + esc(j.status) + '</span>' +
              (j.status === "running" ? '<button class="btn-sm btn-danger" onclick="killNodeJob(\'' + esc(nodeId) + '\',\'' + esc(j.jobId) + '\')">Kill</button>' : '') +
              '</div>' +
              '<div class="small mono top-proc" style="margin-top:2px">' + esc(j.command) + '</div>' +
            '</div>'
          ).join("") +
        '</div>' +
      '</details>'
    : "";

  const shellDefaultOpen = typeof window !== "undefined" && window.innerWidth > 768;
  const shellSection = '<details class="card drawer-card"' + (isOpen("node:" + nodeId + ":shell", shellDefaultOpen) ? " open" : "") + ' ontoggle="setOpen(\'node:' + esc(nodeId) + ':shell\', this.open)">' +
    '<summary><span>Shell' + (unlocked ? "" : " &#128274;") + '</span><span class="small">&#9662;</span></summary>' +
    '<div style="margin-top:10px">' +
      '<div class="row">' +
        '<input id="nodeCmdInput" placeholder="uname -a && free -h" value="' + esc(cmdDraft) + '" oninput="formDrafts.nodeCmd[\'' + esc(nodeId) + '\']=this.value" style="flex:1;min-width:0" onkeydown="if(event.key===\'Enter\') runNodeCmd(\'' + esc(nodeId) + '\')" />' +
        '<button class="btn-primary" onclick="runNodeCmd(\'' + esc(nodeId) + '\')">Run</button>' +
      '</div>' +
      '<div class="row" style="margin-top:8px">' +
        '<button class="btn-sm btn-ghost" onclick="quickNodeCmd(\'' + esc(nodeId) + '\',\'free -h\')">free -h</button>' +
        '<button class="btn-sm btn-ghost" onclick="quickNodeCmd(\'' + esc(nodeId) + '\',\'df -h\')">df -h</button>' +
        '<button class="btn-sm btn-ghost" onclick="quickNodeCmd(\'' + esc(nodeId) + '\',\'uptime\')">uptime</button>' +
        (isAndroid
          ? '<button class="btn-sm btn-ghost" onclick="quickNodeCmd(\'' + esc(nodeId) + '\',\'sv status $SVDIR/*\')">sv status</button>'
          : '<button class="btn-sm btn-ghost" onclick="quickNodeCmd(\'' + esc(nodeId) + '\',\'systemctl --user status pocket-cloud-agent --no-pager\')">agent status</button>') +
      '</div>' +
      (isAndroid ? (
        '<div class="row" style="margin-top:8px">' +
          '<input id="ttsInput" placeholder="Say something..." value="' + esc(ttsDraft) + '" oninput="formDrafts.nodeTts[\'' + esc(nodeId) + '\']=this.value" style="flex:1;min-width:0" onkeydown="if(event.key===\'Enter\') speakTts(\'' + esc(nodeId) + '\')" />' +
          '<button class="btn-sm btn-ghost" onclick="speakTts(\'' + esc(nodeId) + '\')">Speak</button>' +
        '</div>'
      ) : '') +
      '<pre id="nodeOutPre">' + esc(d.bootLog ? "=== Boot Log ===\n" + d.bootLog : "Ready.") + '</pre>' +
    '</div>' +
  '</details>';

  return topBar + alertsCard + kpiGrid + appsSection + svcsSection + procsSection + btSection + jobsSection + shellSection;
}

function renderMesh() {
  const nodes = (overview && overview.nodes) || [];
  const ha = (overview && overview.ha) || {};
  const apps = ((overview && overview.apps) || []).filter((a) => !a.system && a.hostname);
  const onlineNodes = nodes.filter((n) => n.online);
  if (!formDrafts.btSrc && onlineNodes[0]) formDrafts.btSrc = onlineNodes[0].nodeId;
  const srcOpts = onlineNodes.map((n) => '<option value="' + esc(n.nodeId) + '"' + (formDrafts.btSrc === n.nodeId ? " selected" : "") + '>' + esc(n.nodeId) + '</option>').join("");

  const meshRows = nodes.map((n) => {
    const isAndroid = (n.platform || ((n.nodeId || "").startsWith("android-") ? "android" : "linux")) === "android";
    const isEp = isEndpointNode(n);
    const meshDotCls = n.online ? "" : (isEp ? "dot-sleep" : "dot-red-static");
    const roleCell = isEp
      ? (n.online ? '<span class="pill pill-purple">VIP Input</span>' : '<span class="pill pill-sleep">Asleep</span>')
      : (n.isLeader ? '<span class="pill pill-amber">Leader</span>' : (n.online ? '<span class="small">Standby</span>' : '<span class="pill pill-red">Offline</span>'));
    const brCell = isAndroid
      ? (n.bridge && n.bridge.available ? ("v" + esc(n.bridge.version) + " · " + (n.btPeerCount || 0) + " BT") : (isEp && !n.online ? "asleep" : "offline"))
      : (renderCapPills(n) || esc(n.platform || "linux"));
    return '<tr class="clickable" onclick="goHash(\'#node/' + encodeURIComponent(n.nodeId) + '\')">' +
      '<td><span class="dot-sm ' + meshDotCls + '" style="margin-right:6px"></span><strong>' + esc(n.nodeId) + '</strong></td>' +
      '<td>' + roleCell + '</td>' +
      '<td class="mono">' + esc(n.lanIp || "—") + '</td>' +
      '<td class="mono">' + esc(n.tailscaleIp || "—") + '</td>' +
      '<td class="mono">' + esc(n.hostname || "—") + '</td>' +
      '<td>' + brCell + '</td></tr>';
  }).join("");

  const meshMob = nodes.map((n) => {
    const isEp = isEndpointNode(n);
    const meshDotCls = n.online ? "" : (isEp ? "dot-sleep" : "dot-red-static");
    const rightCell = isEp
      ? (n.online ? '<span class="pill pill-purple">VIP Input</span>' : '<span class="pill pill-sleep">Asleep</span>')
      : (n.isLeader ? '<span class="pill pill-amber">Leader</span>' : (!n.online ? '<span class="pill pill-red">Offline</span>' : '<span class="small mono">' + esc(n.tailscaleIp || n.lanIp || "—") + '</span>'));
    return '<div class="list-row clickable" onclick="goHash(\'#node/' + encodeURIComponent(n.nodeId) + '\')">' +
      '<div class="row" style="justify-content:space-between;flex-wrap:nowrap">' +
        '<div class="row" style="gap:7px;min-width:0;flex:1"><span class="dot-sm ' + meshDotCls + '"></span><strong>' + esc(n.nodeId) + '</strong></div>' +
        rightCell +
      '</div>' +
      '<div class="small mono" style="margin-top:3px">LAN ' + esc(n.lanIp || "—") + (n.tailscaleIp ? " · TS " + esc(n.tailscaleIp) : "") + '</div>' +
    '</div>';
  }).join("");

  const singletonNames = new Set(["node-red", "zigbee2mqtt", "mosquitto"]);
  const androidNodes = nodes.filter(
    (n) => !isEndpointNode(n) && (n.platform || ((n.nodeId || "").startsWith("android-") ? "android" : "linux")) === "android"
  );
  let bestGrabId = null;
  let bestGrabPct = null;
  let bestGrabScore = -Infinity;
  const grabRows = androidNodes.map((n) => {
    const activeSingles = (n.services || []).filter((sv) => sv && sv.state === "run" && singletonNames.has(sv.name)).map((sv) => sv.name);
    const ready = Boolean(n.online && n.tailscaleIp && activeSingles.length === 0);
    if (ready) {
      const batt = n.battery && typeof n.battery.percentage === "number" ? n.battery.percentage : 80;
      const ram = (n.mem && (n.mem.availableMB ?? n.mem.freeMB)) || 0;
      const sc = batt + ram / 100;
      if (sc > bestGrabScore) {
        bestGrabScore = sc;
        bestGrabId = n.nodeId;
        bestGrabPct = n.battery && typeof n.battery.percentage === "number" ? n.battery.percentage : null;
      }
    }
    return { n, activeSingles, ready };
  });

  const haHost = (overview && overview.haHostname) || "pocket-cloud.local";
  const meshLeader = ha.leaderNodeId || (overview && overview.servedBy) || "—";

  const clusterCard = '<div class="card" style="margin-bottom:12px">' +
    '<div class="label">Cluster address</div>' +
    '<div class="val mono" style="margin-top:4px;overflow-wrap:anywhere">http://' + esc(haHost) + ':8080</div>' +
    '<div class="small">Leader: <strong>' + esc(meshLeader) + '</strong>' + (ha.leaderIp ? ' (' + esc(ha.leaderIp) + ')' : '') + '</div>' +
    (apps.length ? '<div class="svc-chips" style="margin-top:8px">' + apps.map((a) => '<span class="chip">' + esc(a.hostname) + ' &rarr; :' + esc(a.port) + '</span>').join("") + '</div>' : '') +
  '</div>';

  const travelCard = '<div class="card" style="margin-bottom:12px">' +
    '<div class="row" style="justify-content:space-between;margin-bottom:6px">' +
      '<h3 style="margin:0">On the go</h3>' +
      (bestGrabId ? '<span class="pill pill-teal">&#9733; Best: ' + esc(bestGrabId) + (bestGrabPct != null ? ' (' + esc(bestGrabPct) + '%)' : '') + '</span>' : '') +
    '</div>' +
    '<div class="svc-chips">' +
      grabRows.map(({ n, activeSingles, ready }) =>
        '<span class="chip ' + (ready ? "chip-app" : "") + '">' +
          esc(n.nodeId) + ': ' + (ready ? "Ready" : activeSingles.length ? "Hosts " + esc(activeSingles.join(", ")) : (n.online ? "No TS" : "Offline")) +
        '</span>'
      ).join("") +
    '</div>' +
    '<details style="margin-top:10px"' + (isOpen("mesh:guide", false) ? " open" : "") + ' ontoggle="setOpen(\'mesh:guide\', this.open)">' +
      '<summary class="small clickable" style="color:#7dd3fc">How it works &#9662;</summary>' +
      '<div class="small" style="margin-top:8px;color:#cbd5e1">' +
        '<strong>Hotspot:</strong> Connect a Ready phone to iPhone Hotspot &rarr; Tailscale tunnels home &rarr; open <code>http://' + esc(haHost) + ':8080</code>.<br>' +
        '<strong>BT tether:</strong> Pair iPhone Personal Hotspot over Bluetooth PAN, toggle Internet access on the phone &rarr; Tailscale tunnels home.<br>' +
        '<strong>USB tether:</strong> Enable USB Tethering on phone &rarr; plug into laptop &rarr; run <code>./scripts/clusterctl travel usb</code>.' +
      '</div>' +
    '</details>' +
  '</div>';

  const topoCard = '<div class="card" style="margin-bottom:12px">' +
    '<div class="label">Nodes</div>' +
    '<div class="desktop-only table-scroll">' +
      '<table><thead><tr><th>Node</th><th>Role</th><th>LAN IP</th><th>Tailscale IP</th><th>mDNS</th><th>Bridge / Caps</th></tr></thead><tbody>' + meshRows + '</tbody></table>' +
    '</div>' +
    '<div class="mobile-only list-card" style="margin:8px 0 0">' + meshMob + '</div>' +
  '</div>';

  const btCard = '<details class="card drawer-card"' + (isOpen("mesh:bt", false) ? " open" : "") + ' ontoggle="setOpen(\'mesh:bt\', this.open)">' +
    '<summary><span>Bluetooth test</span><span class="small">&#9662;</span></summary>' +
    '<div style="margin-top:10px">' +
      '<div class="row">' +
        '<select id="btSrcNode" onchange="formDrafts.btSrc=this.value">' + srcOpts + '</select>' +
        '<input id="btTargetInput" placeholder="Target node or MAC" value="' + esc(formDrafts.btTarget) + '" oninput="formDrafts.btTarget=this.value" style="flex:1 1 160px;min-width:0" />' +
        '<button class="btn-sm" onclick="testBtAction(\'scan\')">Scan</button>' +
        '<button class="btn-sm btn-primary" onclick="testBtAction(\'ping\')">Ping</button>' +
        '<button class="btn-sm btn-teal" onclick="testBtAction(\'relay\')">Relay test</button>' +
      '</div>' +
      '<pre id="meshOutPre">' + esc(lastMeshOut) + '</pre>' +
    '</div>' +
  '</details>';

  return clusterCard + travelCard + topoCard + btCard;
}

function renderBroadcast() {
  return '<div class="split console-cmd-split">' +
    '<div class="card">' +
      '<div class="label">Run on all nodes</div>' +
      '<div class="row" style="margin-top:8px">' +
        '<input id="bcastInput" placeholder="uname -m && uptime -p" value="' + esc(formDrafts.bcast) + '" oninput="formDrafts.bcast=this.value" style="flex:1;min-width:0" onkeydown="if(event.key===\'Enter\') runBroadcast()" />' +
        '<button class="btn-primary" onclick="runBroadcast()">Run</button>' +
      '</div>' +
    '</div>' +
    '<div class="card">' +
      '<div class="label">Run on best node</div>' +
      '<div class="small" style="margin-bottom:8px">Picks by free RAM, load, temp, charging.</div>' +
      '<div class="row">' +
        '<input id="dispatchInput" placeholder="node -v && free -h" value="' + esc(formDrafts.dispatch) + '" oninput="formDrafts.dispatch=this.value" style="flex:1;min-width:0" onkeydown="if(event.key===\'Enter\') runDispatch()" />' +
        '<button class="btn-teal" onclick="runDispatch()">Run</button>' +
      '</div>' +
    '</div>' +
  '</div>' +
  '<div class="card" style="margin-top:12px">' +
    '<div class="label">Output</div>' +
    '<pre id="bcastOut">' + esc(lastBcastOut) + '</pre>' +
  '</div>';
}

function stripMdForSlug(raw) {
  return String(raw || "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_~]/g, "")
    .trim();
}

function slugifyDocHeading(text, seen = null) {
  const base = stripMdForSlug(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "section";
  if (!seen) return base;
  const count = seen.get(base) || 0;
  seen.set(base, count + 1);
  return count === 0 ? base : base + "-" + (count + 1);
}

function formatDocInline(raw) {
  const codeSpans = [];
  let s = String(raw || "").replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codeSpans.length;
    codeSpans.push("<code>" + esc(code) + "</code>");
    return "@@DOCCODE_" + idx + "@@";
  });
  s = esc(s);
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
    if (/^https?:\/\//i.test(url)) {
      return '<a href="' + url + '" target="_blank" rel="noopener">' + label + "</a>";
    }
    if (url.startsWith("#")) {
      const slug = slugifyDocHeading(url.slice(1));
      return '<a href="javascript:void(0)" onclick="scrollReadmeHeading(\'' + esc(slug) + '\')">' + label + "</a>";
    }
    return '<code class="doc-path" title="Repo path: ' + url + '">' + label + "</code>";
  });
  s = s.replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, "$1<em>$2</em>");
  s = s.replace(/~~([^~\n]+?)~~/g, "<del>$1</del>");
  s = s.replace(/@@DOCCODE_(\d+)@@/g, (_, idx) => codeSpans[Number(idx)] || "");
  return s;
}

function splitMdTableRow(line) {
  let s = String(line || "").trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === "\\" && i + 1 < s.length && s[i + 1] === "|") {
      cur += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isMdTableSep(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(String(line || ""));
}

function renderReadmeMarkdown(md) {
  const lines = String(md || "").replace(/\r\n?/g, "\n").split("\n");
  const seenSlugs = new Map();
  const toc = [];
  const out = [];
  let i = 0;

  const isBlockBoundary = (line, nextLine) => {
    if (!line || !line.trim()) return true;
    if (/^\s*```/.test(line)) return true;
    if (/^#{1,4}\s+/.test(line)) return true;
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) return true;
    if (/^>\s?/.test(line)) return true;
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) return true;
    if (line.includes("|") && nextLine && isMdTableSep(nextLine)) return true;
    return false;
  };

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceM = line.match(/^\s*```([a-zA-Z0-9_-]*)\s*$/);
    if (fenceM) {
      const lang = fenceM[1] || "text";
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const codeText = codeLines.join("\n");
      const isDiagram = /[┌┐└┘│─═►◄▼]/.test(codeText);
      const headLabel = isDiagram && lang === "text" ? "architecture · swipe →" : lang;
      out.push(
        '<div class="agy-code-wrap' + (isDiagram ? " doc-code-diagram" : "") + '">' +
          '<div class="agy-code-head"><span class="mono">' + esc(headLabel) + '</span><button type="button" class="btn-sm btn-ghost agy-copy-btn" onclick="copyAgyCode(this)">Copy</button></div>' +
          "<pre><code>" + esc(codeText) + "</code></pre>" +
        "</div>"
      );
      continue;
    }

    // Headings (# .. ####)
    const headM = line.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (headM) {
      const level = headM[1].length;
      const rawText = headM[2].trim();
      const plainText = stripMdForSlug(rawText);
      const slug = slugifyDocHeading(plainText, seenSlugs);
      if (level === 2 || level === 3) {
        toc.push({ level, text: plainText, slug });
      }
      out.push("<h" + level + ' id="readme-h-' + esc(slug) + '">' + formatDocInline(rawText) + "</h" + level + ">");
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      out.push("<hr>");
      i += 1;
      continue;
    }

    // GFM Pipe table
    if (line.includes("|") && i + 1 < lines.length && isMdTableSep(lines[i + 1])) {
      const headers = splitMdTableRow(line);
      const aligns = splitMdTableRow(lines[i + 1]).map((sep) => {
        const left = sep.startsWith(":");
        const right = sep.endsWith(":");
        if (left && right) return "center";
        if (right) return "right";
        return "left";
      });
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|") && !/^\s*```/.test(lines[i])) {
        bodyRows.push(splitMdTableRow(lines[i]));
        i += 1;
      }
      const colLabels = headers.map((h) => stripMdForSlug(h));
      const colClass = "doc-table doc-cols-" + Math.max(1, Math.min(8, headers.length));
      const thHtml = headers
        .map((h, idx) => '<th style="text-align:' + (aligns[idx] || "left") + '">' + formatDocInline(h) + "</th>")
        .join("");
      const tbHtml = bodyRows
        .map((row) =>
          "<tr>" +
          headers
            .map((_, idx) => '<td data-label="' + esc(colLabels[idx] || "") + '" style="text-align:' + (aligns[idx] || "left") + '">' + formatDocInline(row[idx] || "") + "</td>")
            .join("") +
          "</tr>"
        )
        .join("");
      out.push(
        '<div class="table-scroll"><table class="' + colClass + '"><thead><tr>' + thHtml + "</tr></thead><tbody>" + tbHtml + "</tbody></table></div>"
      );
      continue;
    }

    // Blockquotes & GitHub alerts
    if (/^>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^>\s?/, ""));
        i += 1;
      }
      let alertCls = "";
      let alertTitle = "";
      const alertM = qLines.length ? qLines[0].trim().match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/i) : null;
      if (alertM) {
        const kind = alertM[1].toLowerCase();
        alertCls = " doc-alert-" + kind;
        alertTitle = '<div class="doc-alert-title">' + esc(alertM[1].toUpperCase()) + "</div>";
        qLines.shift();
      }
      out.push(
        '<blockquote class="' + alertCls.trim() + '">' +
          alertTitle +
          qLines.map((ql) => formatDocInline(ql)).join("<br>") +
        "</blockquote>"
      );
      continue;
    }

    // Lists (unordered & ordered with nested sub-items)
    const listM = line.match(/^(\s*)([-*+]|\d+\.)\s+(.+)$/);
    if (listM) {
      const rootTag = /^\d+\./.test(listM[2]) ? "ol" : "ul";
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(/^(\s*)([-*+]|\d+\.)\s+(.+)$/);
        if (!m) break;
        const indent = m[1].length;
        const ordered = /^\d+\./.test(m[2]);
        items.push({ indent, ordered, text: m[3] });
        i += 1;
      }
      let html = "<" + rootTag + ">";
      let subTag = null;
      for (let idx = 0; idx < items.length; idx += 1) {
        const it = items[idx];
        if (it.indent >= 2) {
          const want = it.ordered ? "ol" : "ul";
          if (!subTag) {
            html += "<" + want + ">";
            subTag = want;
          } else if (subTag !== want) {
            html += "</" + subTag + "><" + want + ">";
            subTag = want;
          }
          html += "<li>" + formatDocInline(it.text) + "</li>";
        } else {
          if (subTag) {
            html += "</" + subTag + ">";
            subTag = null;
          }
          html += "<li>" + formatDocInline(it.text) + "</li>";
        }
      }
      if (subTag) html += "</" + subTag + ">";
      html += "</" + rootTag + ">";
      out.push(html);
      continue;
    }

    // Paragraph
    const pLines = [];
    while (i < lines.length && !isBlockBoundary(lines[i], lines[i + 1])) {
      pLines.push(lines[i].trim());
      i += 1;
    }
    if (pLines.length) {
      out.push("<p>" + formatDocInline(pLines.join(" ")) + "</p>");
    } else {
      i += 1;
    }
  }

  return { html: out.join("\n"), toc };
}

function scrollReadmeHeading(slug) {
  closeReadmeTocSheet();
  const el = document.getElementById("readme-h-" + slug);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "start" });
  el.classList.remove("doc-h-flash");
  void el.offsetWidth;
  el.classList.add("doc-h-flash");
}

function renderReadmeTocItemsHtml(toc) {
  const q = String(readmeUi.tocFilter || "").trim().toLowerCase();
  const filtered = (toc || []).filter((h) => !q || h.text.toLowerCase().includes(q));
  if (!filtered.length) return '<div class="small" style="padding:4px 6px">No matching sections.</div>';
  return filtered.map((h) =>
    '<button type="button" class="doc-toc-link lvl-' + h.level + '" onclick="scrollReadmeHeading(\'' + esc(h.slug) + '\')">' +
      esc(h.text) +
    "</button>"
  ).join("");
}

function filterReadmeToc(val) {
  readmeUi.tocFilter = val || "";
  const parsed = renderReadmeMarkdown(readmeUi.content || "");
  const html = renderReadmeTocItemsHtml(parsed.toc);
  const sideList = document.getElementById("readmeTocList");
  if (sideList) sideList.innerHTML = html;
  const sheetList = document.getElementById("readmeTocSheetList");
  if (sheetList) sheetList.innerHTML = html;
}

function filterReadmeMobToc(val) {
  filterReadmeToc(val);
}

function openReadmeTocSheet() {
  const sheet = document.getElementById("readmeTocSheet");
  const list = document.getElementById("readmeTocSheetList");
  const titleEl = document.getElementById("readmeTocSheetTitle");
  const filterEl = document.getElementById("readmeMobTocFilter");
  if (!sheet || !list) return;
  const parsed = renderReadmeMarkdown(readmeUi.content || "");
  if (titleEl) titleEl.textContent = "Sections (" + parsed.toc.length + ")";
  if (filterEl) filterEl.value = readmeUi.tocFilter || "";
  list.innerHTML = renderReadmeTocItemsHtml(parsed.toc);
  sheet.style.display = "flex";
}

function closeReadmeTocSheet() {
  const sheet = document.getElementById("readmeTocSheet");
  if (sheet) sheet.style.display = "none";
}

function openReadmeActionsSheet() {
  const meta = readmeUi.meta || {};
  const src = meta.source || "unknown";
  const srcLabel = src === "repo"
    ? "Live (" + (meta.sourceNodeId || "repo") + ")"
    : src === "peer-repo"
      ? "Live via " + (meta.sourceNodeId || "workstation")
      : src === "cache"
        ? "Cached (" + (meta.sourceNodeId || "peer") + ")"
        : src === "bundled"
          ? "Bundled (offline)"
          : "Unavailable";
  const sub = srcLabel + (meta.lines ? " · " + meta.lines + " lines" : "");
  openActionSheet("README.md", sub, [
    {
      label: "Refresh from Cluster",
      sub: "Fetch latest README.md from workstation",
      onClick: () => refreshReadmeFromServer(),
    },
    {
      label: isUnlocked() ? "Edit README.md" : "Edit README.md (Unlock)",
      sub: "Modify live README.md and sync cluster cache",
      onClick: () => startReadmeEdit(),
    },
    {
      label: "Sync to Cluster Peers",
      sub: "Replicate current README cache across online nodes",
      onClick: () => syncReadmePeers(),
    },
    {
      label: "Copy Raw Markdown",
      sub: "Copy full README.md source to clipboard",
      onClick: () => copyReadmeMarkdown(),
    },
    {
      label: "Audit Accuracy with AGY",
      sub: "Launch AGY prompt checking docs against codebase",
      tone: "teal",
      onClick: () => auditReadmeWithAgy(),
    },
  ]);
}

async function loadReadmeView(force = false) {
  if (readmeUi.loading && !force) return;
  readmeUi.loading = true;
  readmeUi.error = "";
  try {
    const res = await fetch("/api/docs/readme", { cache: "no-store" });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.ok) {
      throw new Error((data && data.error) || "HTTP " + res.status);
    }
    readmeUi.content = data.content || "";
    if (!readmeUi.editing) readmeUi.draft = readmeUi.content;
    readmeUi.meta = {
      source: data.source || "unknown",
      sourceNodeId: data.sourceNodeId || null,
      servedBy: data.servedBy || null,
      writable: Boolean(data.writable),
      updatedAt: data.updatedAt || null,
      lines: data.lines || readmeUi.content.split(/\r?\n/).length,
      bytes: data.bytes || readmeUi.content.length,
      sha256: data.sha256 || null,
      git: data.git || null,
      inSyncWithBundled: data.inSyncWithBundled,
    };
    readmeUi.loaded = true;
    const metaEl = document.getElementById("moreReadmeMeta");
    if (metaEl) {
      metaEl.textContent = data.source === "repo" || data.source === "peer-repo"
        ? "Live"
        : data.source === "cache"
          ? "Cached"
          : "Bundled";
    }
  } catch (err) {
    readmeUi.error = (err && err.message) || "Failed to load README.md";
  } finally {
    readmeUi.loading = false;
  }
}

async function refreshReadmeFromServer() {
  readmeUi.msg = "";
  await loadReadmeView(true);
  showToast(readmeUi.error ? "Refresh failed" : "README refreshed", { tone: readmeUi.error ? "error" : "ok" });
  render(true);
}

function startReadmeEdit() {
  if (!isUnlocked()) {
    openAuthModal();
    return;
  }
  readmeUi.draft = readmeUi.content || "";
  readmeUi.editTab = "write";
  readmeUi.editing = true;
  readmeUi.error = "";
  readmeUi.msg = "";
  render(true);
}

function cancelReadmeEdit() {
  if (readmeUi.draft !== readmeUi.content && !confirm("Discard unsaved README edits?")) {
    return;
  }
  readmeUi.editing = false;
  readmeUi.draft = readmeUi.content || "";
  render(true);
}

function setReadmeEditTab(tab) {
  readmeUi.editTab = tab === "preview" ? "preview" : "write";
  render(true);
}

function syncReadmeUnsavedPill() {
  const pill = document.getElementById("readmeUnsavedPill");
  if (pill) pill.style.display = readmeUi.draft !== readmeUi.content ? "inline-flex" : "none";
}

async function saveReadmeEdits() {
  if (readmeUi.saving) return;
  const content = readmeUi.draft;
  if (!String(content || "").trim()) {
    showToast("README cannot be empty", { tone: "error" });
    return;
  }
  readmeUi.saving = true;
  readmeUi.error = "";
  readmeUi.msg = "";
  render(true);
  try {
    const res = await apiAuthFetch("/api/docs/readme", "PUT", { content }, 25000);
    if (!res || !res.ok) {
      throw new Error((res && res.error) || "Failed to save README.md");
    }
    readmeUi.content = res.content || content;
    readmeUi.draft = readmeUi.content;
    readmeUi.editing = false;
    readmeUi.meta = {
      source: res.source || "repo",
      sourceNodeId: res.sourceNodeId || null,
      servedBy: res.servedBy || null,
      writable: Boolean(res.writable !== false),
      updatedAt: res.updatedAt || new Date().toISOString(),
      lines: res.lines || readmeUi.content.split(/\r?\n/).length,
      bytes: res.bytes || readmeUi.content.length,
      sha256: res.sha256 || null,
      git: res.git || null,
      inSyncWithBundled: res.inSyncWithBundled,
    };
    readmeUi.msg = "Saved to " + (readmeUi.meta.sourceNodeId || "repo") + "/README.md & synced peers.";
    showToast("Saved README.md", { tone: "ok" });
  } catch (err) {
    readmeUi.error = (err && err.message) || "Save failed";
    showToast("Save failed: " + readmeUi.error, { tone: "error" });
  } finally {
    readmeUi.saving = false;
    render(true);
  }
}

async function syncReadmePeers() {
  if (readmeUi.syncing) return;
  if (!isUnlocked()) {
    openAuthModal();
    return;
  }
  readmeUi.syncing = true;
  readmeUi.error = "";
  readmeUi.msg = "";
  render(true);
  try {
    const res = await apiAuthFetch("/api/docs/readme/sync", "POST", {}, 25000);
    if (!res || !res.ok) {
      throw new Error((res && res.error) || "Sync failed");
    }
    readmeUi.msg = "Synced README cache to " + (res.synced || 0) + "/" + (res.total || 0) + " peers.";
    showToast(readmeUi.msg, { tone: "ok" });
  } catch (err) {
    readmeUi.error = (err && err.message) || "Sync failed";
    showToast(readmeUi.error, { tone: "error" });
  } finally {
    readmeUi.syncing = false;
    render(true);
  }
}

function copyReadmeMarkdown() {
  const txt = readmeUi.editing ? readmeUi.draft : readmeUi.content;
  if (!txt) return;
  copyTextToClipboard(txt).then((ok) => {
    if (ok !== false) showToast("Copied Markdown", { tone: "ok" });
  });
}

function auditReadmeWithAgy() {
  const ws =
    (agyUi.workspaces || []).find(
      (w) => w.name === "pocket-cloud" || w.name === "pocket-cloud-public" || w.isClusterRepo
    ) ||
    (agyUi.workspaces || []).find((w) => w.name === agyUi.selectedWorkspace) ||
    (agyUi.workspaces || [])[0];
  if (ws) {
    agyUi.selectedWorkspace = ws.name;
    try { localStorage.setItem("agyWorkspace", ws.name); } catch {}
  }
  agyUi.subTab = "chat";
  agyUi.activeSession = null;
  agyUi.promptDraft =
    "Audit README.md against the current codebase (scripts/, agent/, controller/, apps/, AGENTS.md) and update any outdated commands, ports, URLs, or missing features.";
  goHash("#agy");
}

function renderReadme() {
  if (!readmeUi.loaded && readmeUi.loading) {
    return '<div class="card"><h3>README.md</h3><div class="small">Loading documentation from cluster...</div></div>';
  }

  const meta = readmeUi.meta || {};
  const src = meta.source || "unknown";
  const isLive = src === "repo" || src === "peer-repo";
  const srcLabel = src === "repo"
    ? "Live · " + (meta.sourceNodeId || "repo")
    : src === "peer-repo"
      ? "Live via " + (meta.sourceNodeId || "workstation")
      : src === "cache"
        ? "Cached (" + (meta.sourceNodeId || "peer") + ")"
        : src === "bundled"
          ? "Bundled (offline)"
          : "Unavailable";
  const git = meta.git || null;
  const gitPill = git && (git.branch || git.commit)
    ? '<span class="pill pill-blue mono">' + esc((git.branch || "main") + (git.commit ? " @ " + git.commit : "")) + "</span>" +
      (git.dirty ? '<span class="pill pill-amber">Uncommitted edits</span>' : "")
    : "";
  const updatedStr = meta.updatedAt
    ? new Date(meta.updatedAt).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : "";

  const statusNoticeHtml = (readmeUi.msg ? '<div class="small" style="color:#86efac;margin-top:6px">' + esc(readmeUi.msg) + "</div>" : "") +
    (readmeUi.error ? '<div class="small" style="color:#fca5a5;margin-top:6px">' + esc(readmeUi.error) + "</div>" : "");

  const desktopToolbarHtml = '<div class="card desktop-only" style="margin-bottom:12px">' +
    '<div class="row" style="justify-content:space-between;align-items:center">' +
      '<div class="row" style="gap:7px">' +
        '<span class="pill ' + (isLive ? "pill-green" : "pill-amber") + '"><span class="dot ' + (isLive ? "" : "dot-amber") + '"></span>' + esc(srcLabel) + "</span>" +
        gitPill +
        (meta.lines ? '<span class="small num">' + esc(meta.lines) + " lines" + (updatedStr ? " · " + esc(updatedStr) : "") + "</span>" : "") +
      "</div>" +
      '<div class="row" style="gap:6px">' +
        (!readmeUi.editing ? (
          '<button type="button" class="btn-sm btn-ghost doc-toc-tablet-btn" onclick="openReadmeTocSheet()">Contents</button>' +
          '<button type="button" class="btn-sm btn-ghost" onclick="refreshReadmeFromServer()">Refresh</button>' +
          '<button type="button" class="btn-sm btn-primary" onclick="startReadmeEdit()">' + (isUnlocked() ? "Edit" : "Edit &#128274;") + "</button>" +
          '<button type="button" class="btn-sm btn-ghost" onclick="syncReadmePeers()"' + (readmeUi.syncing ? " disabled" : "") + ">" + (readmeUi.syncing ? "Syncing..." : "Sync Peers") + "</button>" +
          '<button type="button" class="btn-sm btn-ghost" onclick="copyReadmeMarkdown()">Copy MD</button>' +
          '<button type="button" class="btn-sm btn-teal" onclick="auditReadmeWithAgy()">Audit with AGY</button>'
        ) : (
          '<span class="pill pill-amber" id="readmeUnsavedPill" style="display:' + (readmeUi.draft !== readmeUi.content ? "inline-flex" : "none") + '">Unsaved edits</span>' +
          '<button type="button" class="btn-sm btn-ghost" onclick="cancelReadmeEdit()">Cancel</button>' +
          '<button type="button" class="btn-sm btn-teal" onclick="saveReadmeEdits()"' + (readmeUi.saving ? " disabled" : "") + ">" + (readmeUi.saving ? "Saving..." : "Save to Repo") + "</button>"
        )) +
      "</div>" +
    "</div>" +
    statusNoticeHtml +
  "</div>";

  if (readmeUi.editing) {
    const mobEditBar = '<div class="mobile-only view-bar">' +
      '<div class="row" style="justify-content:space-between;align-items:center;width:100%;gap:8px">' +
        '<div class="doc-mob-bar-title"><span class="dot ' + (isLive ? "" : "dot-amber") + '"></span><strong>Edit README.md</strong></div>' +
        '<div class="row" style="gap:6px;flex-wrap:nowrap">' +
          '<button type="button" class="btn-sm btn-ghost doc-bar-btn" onclick="cancelReadmeEdit()">Cancel</button>' +
          '<button type="button" class="btn-sm btn-teal doc-bar-btn" onclick="saveReadmeEdits()"' + (readmeUi.saving ? " disabled" : "") + ">" + (readmeUi.saving ? "Saving..." : "Save") + "</button>" +
        "</div>" +
      "</div>" +
      statusNoticeHtml +
    "</div>";
    const previewParsed = readmeUi.editTab === "preview" ? renderReadmeMarkdown(readmeUi.draft || "") : null;
    return desktopToolbarHtml + mobEditBar +
      '<div class="card doc-article">' +
        '<div class="row" style="justify-content:space-between;margin-bottom:10px">' +
          '<div class="seg-bar">' +
            '<button type="button" class="seg-btn ' + (readmeUi.editTab === "write" ? "active" : "") + '" onclick="setReadmeEditTab(\'write\')">Write</button>' +
            '<button type="button" class="seg-btn ' + (readmeUi.editTab === "preview" ? "active" : "") + '" onclick="setReadmeEditTab(\'preview\')">Preview</button>' +
          "</div>" +
          '<span class="small">Writes to workstation <code>README.md</code> &amp; syncs cluster cache</span>' +
        "</div>" +
        (readmeUi.editTab === "write"
          ? '<textarea id="readmeEditor" class="doc-editor" oninput="readmeUi.draft=this.value;syncReadmeUnsavedPill();">' + esc(readmeUi.draft) + "</textarea>"
          : '<div class="doc-md">' + previewParsed.html + "</div>") +
      "</div>";
  }

  if (!readmeUi.content) {
    const mobEmptyBar = '<div class="mobile-only view-bar">' +
      '<div class="row" style="justify-content:space-between;align-items:center;width:100%;gap:8px">' +
        '<div class="doc-mob-bar-title"><span class="dot dot-amber"></span><strong>README.md</strong></div>' +
        '<button type="button" class="btn-sm btn-ghost doc-bar-btn" onclick="refreshReadmeFromServer()">Refresh</button>' +
      "</div>" +
      statusNoticeHtml +
    "</div>";
    return desktopToolbarHtml + mobEmptyBar + '<div class="card doc-article"><div class="small">README.md is unavailable right now. Click Refresh when a workstation node is online.</div></div>';
  }

  const parsed = renderReadmeMarkdown(readmeUi.content);
  const tocItemsHtml = renderReadmeTocItemsHtml(parsed.toc);
  const mobileBarHtml = '<div class="mobile-only view-bar">' +
    '<div class="row" style="justify-content:space-between;align-items:center;width:100%;gap:8px">' +
      '<div class="doc-mob-bar-title">' +
        '<span class="dot ' + (isLive ? "" : "dot-amber") + '" style="flex-shrink:0"></span>' +
        '<strong style="font-size:0.9rem;white-space:nowrap">README.md</strong>' +
        '<span class="small mono" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' +
          esc((isLive ? "Live" : src) + (meta.lines ? " · " + meta.lines + "L" : "")) +
        "</span>" +
      "</div>" +
      '<div class="row" style="gap:6px;flex-wrap:nowrap;flex-shrink:0">' +
        (parsed.toc.length ? '<button type="button" class="btn-sm btn-ghost doc-bar-btn" onclick="openReadmeTocSheet()">Contents</button>' : "") +
        '<button type="button" class="btn-sm btn-teal doc-bar-btn" aria-label="README actions" onclick="openReadmeActionsSheet()">&middot;&middot;&middot;</button>' +
      "</div>" +
    "</div>" +
    statusNoticeHtml +
  "</div>";
  const sideTocHtml = parsed.toc.length
    ? '<aside class="card doc-toc-side">' +
        '<div class="label" style="margin-bottom:6px">Contents (' + parsed.toc.length + ')</div>' +
        '<input id="readmeTocFilter" placeholder="Filter sections..." value="' + esc(readmeUi.tocFilter) + '" oninput="filterReadmeToc(this.value)" style="width:100%;padding:6px 9px;font-size:0.78rem" />' +
        '<div class="doc-toc-list" id="readmeTocList">' + tocItemsHtml + "</div>" +
      "</aside>"
    : "";

  return desktopToolbarHtml +
    mobileBarHtml +
    '<div class="doc-layout">' +
      sideTocHtml +
      '<article class="card doc-article"><div class="doc-md">' + parsed.html + "</div></article>" +
    "</div>";
}

function getAgyChatDistFromBottom(log) {
  if (!log) return 0;
  return Math.max(0, log.scrollHeight - log.scrollTop - log.clientHeight);
}

function saveActiveAgySessionScroll(log) {
  if (!log || !agyUi.activeSession || !agyUi.activeSession.id) return;
  agyUi.sessionScroll[agyUi.activeSession.id] = {
    scrollTop: log.scrollTop,
    atBottom: getAgyChatDistFromBottom(log) <= 24,
  };
}

function saveCurrentAgyScrollPositions() {
  const log = document.getElementById("agyChatLog");
  if (log) {
    agyUi.scrollState.chat = log.scrollTop;
    saveActiveAgySessionScroll(log);
  }
  const side = document.getElementById("agySidebarList");
  if (side) agyUi.scrollState.sidebar = side.scrollTop;
  const sub = document.getElementById("agySubpane");
  if (sub && (agyUi.subTab === "sessions" || agyUi.subTab === "queue" || agyUi.subTab === "usage")) {
    agyUi.scrollState[agyUi.subTab] = sub.scrollTop;
  }
}

function syncAgyJumpButton(log) {
  const btn = document.getElementById("agyJumpBottom");
  if (!btn || !log) return;
  const dist = getAgyChatDistFromBottom(log);
  if (dist <= 120) {
    agyUi.hasUnseenOutput = false;
    btn.classList.remove("visible", "has-new");
  } else {
    btn.classList.add("visible");
    btn.classList.toggle("has-new", Boolean(agyUi.hasUnseenOutput));
    btn.innerHTML = agyUi.hasUnseenOutput ? "&darr; New output" : "&darr; Latest";
  }
}

function setAgyChatScrollTop(log, top) {
  if (!log) return;
  const maxTop = Math.max(0, log.scrollHeight - log.clientHeight);
  const clamped = Math.max(0, Math.min(maxTop, Number(top) || 0));
  agyUi.programmaticScrollUntil = performance.now() + 80;
  log.scrollTop = clamped;
  agyUi.lastScrollTop = log.scrollTop;
  agyUi.scrollState.chat = log.scrollTop;
  saveActiveAgySessionScroll(log);
  syncAgyJumpButton(log);
}

function jumpAgyToBottom(smooth = true) {
  const log = document.getElementById("agyChatLog");
  if (!log) return;
  agyUi.autoFollow = true;
  agyUi.hasUnseenOutput = false;
  syncAgyJumpButton(log);
  const dist = getAgyChatDistFromBottom(log);
  if (smooth && dist > 4) {
    const now = performance.now();
    agyUi.programmaticScrollUntil = now + 700;
    agyUi.smoothScrollUntil = now + 450;
    log.scrollTo({ top: log.scrollHeight, behavior: "smooth" });
  } else {
    agyUi.smoothScrollUntil = 0;
    setAgyChatScrollTop(log, log.scrollHeight);
  }
}

function bindAgyScrollListeners() {
  const log = document.getElementById("agyChatLog");
  if (log && log.dataset.scrollBound !== "1") {
    log.dataset.scrollBound = "1";
    let touchStartY = 0;

    log.addEventListener("wheel", (e) => {
      if (e.deltaY < 0) {
        agyUi.autoFollow = false;
        agyUi.smoothScrollUntil = 0;
        agyUi.programmaticScrollUntil = 0;
        syncAgyJumpButton(log);
      }
    }, { passive: true });

    log.addEventListener("touchstart", (e) => {
      agyUi.userTouching = true;
      agyUi.smoothScrollUntil = 0;
      agyUi.programmaticScrollUntil = 0;
      if (e.touches && e.touches[0]) touchStartY = e.touches[0].clientY;
    }, { passive: true });

    log.addEventListener("touchmove", (e) => {
      if (e.touches && e.touches[0] && e.touches[0].clientY > touchStartY + 6) {
        agyUi.autoFollow = false;
        syncAgyJumpButton(log);
      }
    }, { passive: true });

    const endTouch = () => {
      agyUi.userTouching = false;
      syncAgyJumpButton(log);
    };
    log.addEventListener("touchend", endTouch, { passive: true });
    log.addEventListener("touchcancel", endTouch, { passive: true });

    log.addEventListener("pointerdown", (e) => {
      if (e.pointerType !== "touch") {
        agyUi.userPointerDown = true;
        agyUi.smoothScrollUntil = 0;
        agyUi.programmaticScrollUntil = 0;
      }
    }, { passive: true });

    log.addEventListener("scroll", () => {
      const curTop = log.scrollTop;
      const dist = getAgyChatDistFromBottom(log);
      if (curTop < agyUi.lastScrollTop - 2) {
        agyUi.autoFollow = false;
        agyUi.smoothScrollUntil = 0;
        agyUi.programmaticScrollUntil = 0;
      } else if (performance.now() > agyUi.programmaticScrollUntil && !agyUi.userTouching) {
        if (dist <= 16) {
          agyUi.autoFollow = true;
          agyUi.hasUnseenOutput = false;
        } else if (dist > 48) {
          agyUi.autoFollow = false;
        }
      }
      if (dist <= 16) {
        agyUi.smoothScrollUntil = 0;
        agyUi.programmaticScrollUntil = 0;
        agyUi.hasUnseenOutput = false;
      }
      agyUi.lastScrollTop = curTop;
      agyUi.scrollState.chat = curTop;
      saveActiveAgySessionScroll(log);
      syncAgyJumpButton(log);
    }, { passive: true });
  }

  const side = document.getElementById("agySidebarList");
  if (side && side.dataset.scrollBound !== "1") {
    side.dataset.scrollBound = "1";
    side.addEventListener("scroll", () => {
      agyUi.scrollState.sidebar = side.scrollTop;
    }, { passive: true });
  }

  const sub = document.getElementById("agySubpane");
  if (sub && sub.dataset.scrollBound !== "1") {
    sub.dataset.scrollBound = "1";
    sub.addEventListener("scroll", () => {
      if (agyUi.subTab === "sessions" || agyUi.subTab === "queue" || agyUi.subTab === "usage") {
        agyUi.scrollState[agyUi.subTab] = sub.scrollTop;
      }
    }, { passive: true });
  }
}

let agyKbSyncTimers = [];
let agyBaseViewportH = 0;
let agyVvRaf = 0;
let lastAgySnapMs = 0;

function isAgyTextInputFocused() {
  const active = document.activeElement;
  return Boolean(active && (active.id === "agyPromptInput" || active.id === "agyQueueInput" || active.id === "agySessionsSearchInput"));
}

function syncAgyVisualViewport() {
  const root = document.documentElement;
  const body = document.body;
  const isAgy = Boolean(body && body.classList.contains("agy-route-active"));
  const isMobile = window.innerWidth <= 768;
  if (!isAgy || !isMobile) {
    root.style.removeProperty("--agy-vh");
    if (body) body.classList.remove("agy-kb-open");
    return;
  }

  const vv = window.visualViewport;
  const layoutH = window.innerHeight || document.documentElement.clientHeight || 0;
  const vvH = vv ? vv.height : layoutH;
  const vvTop = vv ? Math.max(0, vv.offsetTop || 0) : 0;
  const focused = isAgyTextInputFocused();

  if (!focused && vvH > 200) {
    agyBaseViewportH = Math.max(agyBaseViewportH, Math.round(vvH));
  }

  const vvShrunk = Boolean(
    vv && ((layoutH - vvH) > 100 || (agyBaseViewportH > 0 && (agyBaseViewportH - vvH) > 120))
  );

  const wasKb = body.classList.contains("agy-kb-open");
  const kbOpen = vvShrunk;
  if (kbOpen) {
    root.style.setProperty("--agy-vh", Math.round(vvH) + "px");
    body.classList.add("agy-kb-open");
    if (agyUi.mobToolsOpen) {
      agyUi.mobToolsOpen = false;
      const shell = document.getElementById("agyShell");
      if (shell) shell.classList.remove("agy-mob-tools-open");
      const toolsBtn = document.getElementById("agyMobToolsBtn");
      if (toolsBtn) {
        toolsBtn.classList.remove("active");
        toolsBtn.setAttribute("aria-expanded", "false");
      }
    }
    if (window.scrollY !== 0 || vvTop > 1) {
      window.scrollTo(0, 0);
    }
    if (vvTop > 2 && Date.now() - lastAgySnapMs > 60) {
      lastAgySnapMs = Date.now();
      const shell = document.getElementById("agyShell");
      if (shell && typeof shell.scrollIntoView === "function") {
        shell.scrollIntoView({ block: "start" });
      }
    }
    if (!wasKb && agyUi.autoFollow) {
      const log = document.getElementById("agyChatLog");
      if (log) setAgyChatScrollTop(log, log.scrollHeight);
    }
  } else {
    root.style.removeProperty("--agy-vh");
    body.classList.remove("agy-kb-open");
    if (wasKb && (window.scrollY !== 0 || vvTop > 1)) {
      window.scrollTo(0, 0);
    }
  }
}

function requestAgyViewportSync() {
  if (agyVvRaf) return;
  agyVvRaf = requestAnimationFrame(() => {
    agyVvRaf = 0;
    syncAgyVisualViewport();
  });
}

function scheduleAgyViewportSync(deferFirst = false) {
  while (agyKbSyncTimers.length) {
    clearTimeout(agyKbSyncTimers.pop());
  }
  if (!deferFirst) syncAgyVisualViewport();
  const delays = [80, 220, 400];
  for (const ms of delays) {
    agyKbSyncTimers.push(setTimeout(syncAgyVisualViewport, ms));
  }
}

window.addEventListener("pointerup", () => { agyUi.userPointerDown = false; }, { passive: true });
window.addEventListener("pointercancel", () => { agyUi.userPointerDown = false; }, { passive: true });
window.addEventListener("mouseup", () => { agyUi.userPointerDown = false; }, { passive: true });
window.addEventListener("blur", () => { agyUi.userPointerDown = false; agyUi.userTouching = false; }, { passive: true });
window.addEventListener("pointermove", (e) => {
  if (agyUi.userPointerDown && e.buttons === 0) agyUi.userPointerDown = false;
}, { passive: true });
window.addEventListener("resize", requestAgyViewportSync, { passive: true });
window.addEventListener("orientationchange", () => {
  agyBaseViewportH = 0;
  scheduleAgyViewportSync(true);
}, { passive: true });
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", requestAgyViewportSync, { passive: true });
  window.visualViewport.addEventListener("scroll", requestAgyViewportSync, { passive: true });
}
document.addEventListener("focusin", (e) => {
  if (e && e.target && (e.target.id === "agyPromptInput" || e.target.id === "agyQueueInput" || e.target.id === "agySessionsSearchInput")) {
    scheduleAgyViewportSync(false);
    if (e.target.id === "agyPromptInput") autoResizeAgyInput(e.target);
  }
}, { passive: true });
document.addEventListener("focusout", (e) => {
  if (e && e.target && (e.target.id === "agyPromptInput" || e.target.id === "agyQueueInput" || e.target.id === "agySessionsSearchInput")) {
    scheduleAgyViewportSync(true);
  }
}, { passive: true });

function isAgySelectionOrTouchActive(container) {
  if (agyUi.userTouching || agyUi.userPointerDown) return true;
  const sel = window.getSelection ? window.getSelection() : null;
  if (!sel || sel.isCollapsed || !container) return false;
  const anchor = sel.anchorNode;
  const focus = sel.focusNode;
  return Boolean((anchor && container.contains(anchor)) || (focus && container.contains(focus)));
}

function setAgySubTab(tab) {
  if (agyUi.subTab === tab) return;
  saveCurrentAgyScrollPositions();
  agyUi.subTab = tab;
  agyUi.mobToolsOpen = false;
  if (tab === "usage") ensureAgyUsageLoaded();
  updateAgyInPlace();
}

function detachAgyStream() {
  if (agyUi.streamRafId != null) {
    cancelAnimationFrame(agyUi.streamRafId);
    agyUi.streamRafId = null;
  }
  const ctrl = agyUi.abortCtrl;
  agyUi.streaming = false;
  agyUi.activeRunId = null;
  agyUi.activeRunSessionId = null;
  agyUi.abortCtrl = null;
  agyUi.streamDirtyBody = false;
  agyUi.streamDirtyTools = false;
  agyUi.streamDirtyThinking = false;
  if (ctrl) {
    try { ctrl.abort(); } catch {}
  }
}

function startNewAgyChat() {
  if (agyUi.streaming) detachAgyStream();
  saveCurrentAgyScrollPositions();
  agyUi.activeSession = null;
  agyUi.selectedModel = localStorage.getItem("agyModel") || agyUi.defaultModel || "gemini-pro-orchestrator-neon";
  agyUi.selectedMode = localStorage.getItem("agyMode") || "auto";
  agyUi.subTab = "chat";
  agyUi.mobToolsOpen = false;
  agyUi.msg = "";
  agyUi.autoFollow = true;
  agyUi.hasUnseenOutput = false;
  agyUi.scrollState.chat = 0;
  updateAgyInPlace({ forceChatRebuild: true });
}

async function selectAgySession(sessionId) {
  if (agyUi.activeSession && agyUi.activeSession.id === sessionId) {
    if (agyUi.subTab !== "chat") setAgySubTab("chat");
    ackAgySession(sessionId, { silent: true });
    return;
  }
  if (agyUi.streaming && agyUi.activeRunSessionId !== sessionId) {
    detachAgyStream();
  }
  saveCurrentAgyScrollPositions();
  try {
    const res = await fetch("/api/agy/sessions/" + encodeURIComponent(sessionId), { cache: "no-store" });
    const data = await res.json();
    if (res.ok && data.session) {
      agyUi.activeSession = data.session;
      const wsMatch = (agyUi.workspaces || []).find(
        (w) =>
          (data.session.workspace && w.path === data.session.workspace) ||
          (data.session.workspaceName && w.name === data.session.workspaceName)
      );
      if (wsMatch) {
        agyUi.selectedWorkspace = wsMatch.name;
      } else if (data.session.workspace || data.session.workspaceName) {
        agyUi.selectedWorkspace = data.session.workspace || data.session.workspaceName;
      }
      if (data.session.model) agyUi.selectedModel = data.session.model;
      if (data.session.mode) agyUi.selectedMode = data.session.mode;
      agyUi.subTab = "chat";
      updateAgyInPlace({ restoreSessionScroll: true });
      if (data.session.activeRunId && data.session.runStatus === "running") {
        const msgs = Array.isArray(agyUi.activeSession.messages) ? agyUi.activeSession.messages : [];
        let streamingMsg = [...msgs].reverse().find((m) => m && m.role === "assistant" && m.status === "streaming");
        if (!streamingMsg) {
          streamingMsg = {
            id: "a-" + Date.now(),
            role: "assistant",
            text: "",
            tools: [],
            status: "streaming",
            model: agyUi.selectedModel || agyUi.defaultModel,
            durationSec: null,
            error: null,
            createdAt: new Date().toISOString(),
          };
          msgs.push(streamingMsg);
        }
        attachAgyRunStream(data.session.activeRunId, agyUi.activeSession, streamingMsg, null, true);
      } else {
        ackAgySession(sessionId, { silent: true });
      }
    }
  } catch (e) {
    agyUi.msg = "Failed to load session: " + e.message;
    updateAgyInPlace();
  }
}

async function deleteAgySession(sessionId) {
  try {
    await apiAuthFetch("/api/agy/sessions/" + encodeURIComponent(sessionId), "DELETE");
    const deletingActive = Boolean(agyUi.activeSession && agyUi.activeSession.id === sessionId);
    if (deletingActive) {
      agyUi.activeSession = null;
      agyUi.autoFollow = true;
      agyUi.hasUnseenOutput = false;
      agyUi.scrollState.chat = 0;
    }
    delete agyUi.sessionScroll[sessionId];
    delete agyUi.flagMap[sessionId];
    persistAgyMaps();
    const localTarget = (agyUi.sessions || []).find((s) => s && s.id === sessionId);
    if (localTarget) {
      localTarget.userHidden = true;
      localTarget.hiddenAt = new Date().toISOString();
      localTarget.flagged = false;
      localTarget.needsAttention = false;
    }
    if (agyUi.defaultSessionId === sessionId) {
      agyUi.defaultSessionId = null;
    }
    if (agyUi.sessionSearchQuery && agyUi.sessionSearchQuery.trim()) {
      runAgySessionServerSearch(agyUi.sessionSearchQuery.trim());
    }
    await loadAgyView();
    updateAgyInPlace({ forceChatRebuild: deletingActive });
    showToast("Session hidden — search in Sessions to find it anytime", {
      tone: "ok",
      durationMs: 5500,
      actionLabel: "Undo",
      onAction: () => restoreAgySession(sessionId),
    });
  } catch (e) {
    agyUi.msg = e.message;
    updateAgyInPlace();
  }
}

async function restoreAgySession(sessionId) {
  if (!sessionId) return;
  try {
    await apiAuthFetch("/api/agy/sessions/" + encodeURIComponent(sessionId) + "/restore", "POST", {});
    const localTarget = (agyUi.sessions || []).find((s) => s && s.id === sessionId);
    if (localTarget) {
      localTarget.userHidden = false;
      localTarget.hiddenAt = null;
    }
    const remainingHidden = (agyUi.sessions || []).filter(isUserHiddenAgySession).length;
    if (agyUi.dashFilter === "hidden" && remainingHidden === 0) {
      agyUi.dashFilter = "all";
    }
    if (agyUi.sessionSearchQuery && agyUi.sessionSearchQuery.trim()) {
      runAgySessionServerSearch(agyUi.sessionSearchQuery.trim());
    }
    await loadAgyView();
    updateAgyInPlace();
    showToast("Session restored", { tone: "ok" });
  } catch (e) {
    showToast("Failed restoring session: " + e.message, { tone: "err" });
  }
}

function escapeRegExpAgy(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function highlightAgySearchText(text, query) {
  const safe = esc(text || "");
  const q = String(query || "").trim();
  if (!q) return safe;
  const terms = [...new Set(q.split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!terms.length) return safe;
  try {
    const re = new RegExp("(" + terms.map((t) => escapeRegExpAgy(esc(t))).join("|") + ")", "gi");
    return safe.replace(re, '<mark class="agy-search-hl">$1</mark>');
  } catch {
    return safe;
  }
}

function filterAgySessionsClient(list, rawQuery) {
  const q = String(rawQuery || "").trim().toLowerCase();
  if (!q) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  return (list || []).filter((s) => {
    if (!s) return false;
    const hay = [
      s.title || "",
      s.workspaceName || "",
      s.workspace || "",
      s.model || "",
      s.harness || "",
      s.source || "",
      s.lastMessagePreview || "",
      s.attentionSnippet || "",
      s.matchSnippet || "",
      s.id || "",
      s.conversationId || "",
    ].join(" ").toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

function getAgySessionSearchMatches(rawQuery) {
  const q = String(rawQuery || "").trim();
  if (!q) return [];
  const showBg = Boolean(agyUi.showBackground);
  const clientHits = filterAgySessionsClient(agyUi.sessions || [], q)
    .filter((s) => showBg || !isBackgroundAgySession(s))
    .map(enrichAgySession)
    .filter(Boolean);
  const serverHits = Array.isArray(agyUi.sessionSearchResults)
    ? agyUi.sessionSearchResults
        .filter((s) => s && (showBg || !isBackgroundAgySession(s)))
        .map(enrichAgySession)
        .filter(Boolean)
    : null;
  if (!serverHits) return clientHits;
  const seen = new Set();
  const merged = [];
  for (const s of serverHits) {
    if (!s || !s.id || seen.has(s.id)) continue;
    seen.add(s.id);
    merged.push(s);
  }
  for (const s of clientHits) {
    if (!s || !s.id || seen.has(s.id)) continue;
    seen.add(s.id);
    merged.push(s);
  }
  return merged;
}

function rerenderAgySessionsListOnly() {
  const sList = document.getElementById("agySessionsList");
  if (!sList) return;
  const sub = document.getElementById("agySubpane");
  const prevTop = sub ? sub.scrollTop : 0;
  sList.innerHTML = renderAgySessionsListHtml();
  agyUi.domKeys.sessionsList = computeAgySessionsListKey();
  if (sub) sub.scrollTop = prevTop;
}

async function runAgySessionServerSearch(rawQuery) {
  const q = String(rawQuery || "").trim();
  if (!q) {
    agyUi.sessionSearchLoading = false;
    agyUi.sessionSearchResults = null;
    rerenderAgySessionsListOnly();
    return;
  }
  const reqSeq = (agyUi.sessionSearchReqSeq = (agyUi.sessionSearchReqSeq || 0) + 1);
  agyUi.sessionSearchLoading = true;
  rerenderAgySessionsListOnly();
  try {
    const res = await fetch("/api/agy/sessions?includeHidden=1&q=" + encodeURIComponent(q), { cache: "no-store" });
    const data = await res.json().catch(() => null);
    if (reqSeq !== agyUi.sessionSearchReqSeq) return;
    if (res.ok && data && Array.isArray(data.sessions)) {
      agyUi.sessionSearchResults = data.sessions;
    }
  } catch {
    if (reqSeq !== agyUi.sessionSearchReqSeq) return;
  } finally {
    if (reqSeq === agyUi.sessionSearchReqSeq) {
      agyUi.sessionSearchLoading = false;
      rerenderAgySessionsListOnly();
    }
  }
}

function onAgySessionSearchInput(val) {
  const nextVal = String(val || "");
  agyUi.sessionSearchQuery = nextVal;
  const clr = document.getElementById("agySessionsSearchClear");
  if (clr) clr.classList.toggle("is-visible", Boolean(nextVal.trim()));
  if (agyUi.sessionSearchTimer) {
    clearTimeout(agyUi.sessionSearchTimer);
    agyUi.sessionSearchTimer = null;
  }
  const trimmed = nextVal.trim();
  if (!trimmed) {
    agyUi.sessionSearchReqSeq = (agyUi.sessionSearchReqSeq || 0) + 1;
    agyUi.sessionSearchResults = null;
    agyUi.sessionSearchLoading = false;
    rerenderAgySessionsListOnly();
    return;
  }
  agyUi.sessionSearchResults = null;
  agyUi.sessionSearchLoading = true;
  rerenderAgySessionsListOnly();
  agyUi.sessionSearchTimer = setTimeout(() => {
    agyUi.sessionSearchTimer = null;
    runAgySessionServerSearch(trimmed);
  }, 180);
}

function clearAgySessionSearch() {
  if (agyUi.sessionSearchTimer) {
    clearTimeout(agyUi.sessionSearchTimer);
    agyUi.sessionSearchTimer = null;
  }
  agyUi.sessionSearchReqSeq = (agyUi.sessionSearchReqSeq || 0) + 1;
  agyUi.sessionSearchQuery = "";
  agyUi.sessionSearchResults = null;
  agyUi.sessionSearchLoading = false;
  const inp = document.getElementById("agySessionsSearchInput");
  if (inp) inp.value = "";
  const clr = document.getElementById("agySessionsSearchClear");
  if (clr) clr.classList.remove("is-visible");
  rerenderAgySessionsListOnly();
}

async function stopAgyRun() {
  if (!agyUi.activeRunId) return;
  try {
    await apiAuthFetch("/api/agy/runs/" + encodeURIComponent(agyUi.activeRunId) + "/cancel", "POST", {});
  } catch {}
  if (agyUi.abortCtrl) {
    try { agyUi.abortCtrl.abort(); } catch {}
  }
}

function flushAgyStream(assistantMsg) {
  agyUi.streamRafId = null;
  if (!assistantMsg) return;
  if (agyUi.streamDirtyThinking) {
    agyUi.streamDirtyThinking = false;
    const thinkEl = document.getElementById("agyStreamThinking");
    if (thinkEl) {
      const wasOpen = thinkEl.open;
      thinkEl.outerHTML = renderAgyThinkingHtml(assistantMsg, true, wasOpen);
    }
  }
  if (agyUi.streamDirtyTools) {
    agyUi.streamDirtyTools = false;
    const toolsEl = document.getElementById("agyStreamTools");
    if (toolsEl) {
      toolsEl.outerHTML = renderAgyToolsHtml(assistantMsg, true);
    }
  }
  if (agyUi.streamDirtyBody) {
    agyUi.streamDirtyBody = false;
    const bodyEl = document.getElementById("agyStreamBody");
    if (bodyEl) {
      bodyEl.innerHTML = assistantMsg.text
        ? formatAgyMarkdown(assistantMsg.text, { streaming: true }) + '<span class="agy-cursor"></span>'
        : '<span class="agy-stream-placeholder">Thinking&hellip;<span class="agy-cursor"></span></span>';
    }
  }
  const log = document.getElementById("agyChatLog");
  if (!log) return;
  const now = performance.now();
  if (agyUi.autoFollow && !agyUi.userTouching && !agyUi.userPointerDown && now > agyUi.smoothScrollUntil) {
    setAgyChatScrollTop(log, log.scrollHeight);
  } else if (getAgyChatDistFromBottom(log) > 120) {
    agyUi.hasUnseenOutput = true;
    syncAgyJumpButton(log);
  }
}

function scheduleAgyStreamFlush(assistantMsg) {
  if (agyUi.streamRafId != null) return;
  agyUi.streamRafId = requestAnimationFrame(() => flushAgyStream(assistantMsg));
}

function finalizeAgyStreamMessage(assistantMsg) {
  if (agyUi.streamRafId != null) {
    cancelAnimationFrame(agyUi.streamRafId);
    agyUi.streamRafId = null;
  }
  agyUi.streamDirtyBody = false;
  agyUi.streamDirtyTools = false;
  agyUi.streamDirtyThinking = false;

  const log = document.getElementById("agyChatLog");
  const ctx = getAgyRenderContext();
  if (!log) {
    agyUi.domKeys.chatLog = "";
    return;
  }

  const wasFollowing = agyUi.autoFollow && !agyUi.userTouching && !agyUi.userPointerDown;
  const prevScrollTop = log.scrollTop;
  const msgEl = Array.from(log.children).find((el) => el.getAttribute("data-msg-id") === assistantMsg.id);
  if (msgEl) {
    const msgTop = msgEl.offsetTop;
    const toolsEl = msgEl.querySelector("#agyStreamTools");
    const toolsBeforeH = toolsEl ? toolsEl.offsetHeight : 0;

    msgEl.outerHTML = renderAgyMessageHtml(assistantMsg, ctx.shortModel);

    if (typeof AgyEmbeds !== "undefined" && AgyEmbeds) {
      const hydratedMsgEl = Array.from(log.children).find((el) => el.getAttribute("data-msg-id") === assistantMsg.id);
      if (hydratedMsgEl) AgyEmbeds.hydrateContainer(hydratedMsgEl);
    }

    if (wasFollowing) {
      setAgyChatScrollTop(log, log.scrollHeight);
    } else {
      const updatedEl = Array.from(log.children).find((el) => el.getAttribute("data-msg-id") === assistantMsg.id);
      const detailsEl = updatedEl ? updatedEl.querySelector(".agy-tools-details") : null;
      const toolsAfterH = detailsEl ? detailsEl.offsetHeight : 0;
      const deltaH = toolsAfterH - toolsBeforeH;
      if (prevScrollTop > msgTop + 10 && deltaH !== 0) {
        setAgyChatScrollTop(log, prevScrollTop + deltaH);
      } else {
        setAgyChatScrollTop(log, prevScrollTop);
      }
    }
  } else if (wasFollowing) {
    setAgyChatScrollTop(log, log.scrollHeight);
  }
  agyUi.domKeys.chatLog = computeAgyChatKey(ctx);
}

function formatAgyFileSize(bytes) {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

function normalizeAgyImageName(rawName, mimeType) {
  const ext = mimeType === "image/png" ? ".png"
    : mimeType === "image/webp" ? ".webp"
    : mimeType === "image/gif" ? ".gif"
    : ".jpg";
  const base = String(rawName || "image").trim() || "image";
  const stripped = base.replace(/\.[^./\\]+$/, "") || "image";
  return stripped + ext;
}

function resizeImageIfNeeded(file, maxDimension = 2048, quality = 0.86) {
  return new Promise((resolve) => {
    const rawType = String(file.type || "").toLowerCase();
    const isGif = rawType === "image/gif" || /\.gif$/i.test(file.name || "");
    const reader = new FileReader();
    reader.onload = (e) => {
      const rawUrl = e.target.result;
      if (isGif && file.size <= 4 * 1024 * 1024) {
        return resolve({
          dataUrl: rawUrl,
          mimeType: "image/gif",
          name: normalizeAgyImageName(file.name, "image/gif"),
          width: 0,
          height: 0,
          size: file.size,
        });
      }
      const img = new Image();
      img.onload = () => {
        let width = img.width;
        let height = img.height;
        const isWebSafe = /^image\/(jpeg|jpg|png|webp|gif)$/i.test(rawType);
        if (isWebSafe && width <= maxDimension && height <= maxDimension && file.size < 1.5 * 1024 * 1024) {
          const keepMime = rawType === "image/jpg" ? "image/jpeg" : rawType;
          return resolve({
            dataUrl: rawUrl,
            mimeType: keepMime,
            name: normalizeAgyImageName(file.name, keepMime),
            width,
            height,
            size: file.size,
          });
        }
        if (width > maxDimension || height > maxDimension) {
          if (width > height) {
            height = Math.round((height * maxDimension) / width);
            width = maxDimension;
          } else {
            width = Math.round((width * maxDimension) / height);
            height = maxDimension;
          }
        }
        try {
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, width, height);
          const outMime = (rawType === "image/png" && file.size <= 800 * 1024) ? "image/png" : "image/jpeg";
          const dataUrl = canvas.toDataURL(outMime, quality);
          const commaIdx = dataUrl.indexOf(",");
          const approxBytes = commaIdx >= 0 ? Math.round((dataUrl.length - commaIdx - 1) * 0.75) : file.size;
          resolve({
            dataUrl,
            mimeType: outMime,
            name: normalizeAgyImageName(file.name, outMime),
            width,
            height,
            size: approxBytes,
          });
        } catch {
          if (!isWebSafe) return resolve(null);
          const keepMime = rawType === "image/jpg" ? "image/jpeg" : rawType;
          resolve({
            dataUrl: rawUrl,
            mimeType: keepMime,
            name: normalizeAgyImageName(file.name, keepMime),
            width,
            height,
            size: file.size,
          });
        }
      };
      img.onerror = () => {
        if (/^image\/(jpeg|jpg|png|webp|gif)$/i.test(rawType)) {
          const keepMime = rawType === "image/jpg" ? "image/jpeg" : rawType;
          resolve({
            dataUrl: rawUrl,
            mimeType: keepMime,
            name: normalizeAgyImageName(file.name, keepMime),
            width: 0,
            height: 0,
            size: file.size,
          });
        } else {
          resolve(null);
        }
      };
      img.src = rawUrl;
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

async function processAndAddAgyImages(files) {
  if (!files || !files.length) return;
  if (!Array.isArray(agyUi.pendingImages)) agyUi.pendingImages = [];
  const imgList = Array.from(files).filter((f) =>
    f && ((f.type && f.type.startsWith("image/")) || /\.(png|jpe?g|webp|gif|heic|heif|bmp|avif)$/i.test(f.name || ""))
  );
  if (!imgList.length) return;
  agyUi.processingImages = (agyUi.processingImages || 0) + imgList.length;
  updateAgyInPlace();
  let unsupportedCount = 0;
  try {
    for (const f of imgList) {
      if (agyUi.pendingImages.length >= 8) {
        showToast("Maximum 8 images per message", { tone: "error" });
        break;
      }
      const resized = await resizeImageIfNeeded(f);
      if (resized && resized.dataUrl) {
        agyUi.pendingImages.push({
          id: "img-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6),
          name: resized.name || f.name || "image.jpg",
          type: resized.mimeType || "image/jpeg",
          dataUrl: resized.dataUrl,
          size: resized.size,
        });
      } else {
        unsupportedCount += 1;
      }
    }
  } finally {
    agyUi.processingImages = Math.max(0, (agyUi.processingImages || 0) - imgList.length);
    updateAgyInPlace();
  }
  if (unsupportedCount > 0) {
    showToast("Skipped " + unsupportedCount + " unsupported image file(s); use PNG, JPG, WebP, or GIF.", { tone: "error" });
  }
}

function handleAgyImageSelect(ev) {
  const inp = ev.target;
  const files = inp && inp.files ? Array.from(inp.files) : [];
  if (inp) inp.value = "";
  if (files.length) {
    processAndAddAgyImages(files);
  }
}

function removePendingAgyImage(idx) {
  if (Array.isArray(agyUi.pendingImages)) {
    agyUi.pendingImages.splice(idx, 1);
    updateAgyInPlace();
  }
}

function extractClipboardImages(clipboardData) {
  const items = clipboardData && clipboardData.items;
  if (!items) return [];
  const imgFiles = [];
  for (let i = 0; i < items.length; i += 1) {
    if (items[i].type && items[i].type.startsWith("image/")) {
      const f = items[i].getAsFile();
      if (f) imgFiles.push(f);
    }
  }
  return imgFiles;
}

function handleAgyPaste(ev) {
  const imgFiles = extractClipboardImages(ev.clipboardData || window.clipboardData);
  if (imgFiles.length) {
    ev.preventDefault();
    processAndAddAgyImages(imgFiles);
  }
}

document.addEventListener("paste", (ev) => {
  if (parseRoute().view !== "agy" || agyUi.subTab !== "chat") return;
  const active = document.activeElement;
  if (active && active.id === "agyPromptInput") return;
  if (isUserEditingForm()) return;
  const imgFiles = extractClipboardImages(ev.clipboardData || window.clipboardData);
  if (imgFiles.length) {
    ev.preventDefault();
    processAndAddAgyImages(imgFiles);
  }
});

function handleAgyDragOver(ev) {
  ev.preventDefault();
  const comp = document.getElementById("agyComposer");
  if (comp) comp.classList.add("agy-drop-active");
}

function handleAgyDragLeave(ev) {
  const el = ev.currentTarget;
  if (el && ev.relatedTarget && el.contains(ev.relatedTarget)) return;
  const comp = document.getElementById("agyComposer");
  if (comp) comp.classList.remove("agy-drop-active");
}

function handleAgyDrop(ev) {
  ev.preventDefault();
  const comp = document.getElementById("agyComposer");
  if (comp) comp.classList.remove("agy-drop-active");
  const dt = ev.dataTransfer;
  if (dt && dt.files && dt.files.length) {
    processAndAddAgyImages(Array.from(dt.files));
  }
}

function openAgyImageModal(src, title) {
  const modal = document.getElementById("agyImageModal");
  const img = document.getElementById("agyImageModalImg");
  const ttl = document.getElementById("agyImageModalTitle");
  if (!modal || !img) return;
  img.src = src;
  if (ttl) ttl.textContent = title || "Attached image";
  modal.style.display = "flex";
}

function closeAgyImageModal() {
  const modal = document.getElementById("agyImageModal");
  if (modal) modal.style.display = "none";
}
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    closeAgyImageModal();
    if (typeof AgyEmbeds !== "undefined" && AgyEmbeds) {
      AgyEmbeds.closeExpandModal();
      AgyEmbeds.closeAppOutputPicker();
    }
    if (agyUi.settingsOpen) closeAgySettings();
  }
});

function renderAgyImageTrayHtml() {
  const list = Array.isArray(agyUi.pendingImages) ? agyUi.pendingImages : [];
  const procCount = agyUi.processingImages || 0;
  if (!list.length && !procCount) return "";
  return '<div class="agy-image-tray">' +
    list.map((im, idx) => {
      return '<div class="agy-image-chip">' +
        '<img src="' + esc(im.dataUrl) + '" alt="' + esc(im.name) + '" />' +
        '<div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:110px">' +
          esc(im.name) +
          (im.size ? '<div class="mono" style="color:var(--muted);font-size:0.68rem">' + formatAgyFileSize(im.size) + '</div>' : '') +
        '</div>' +
        '<button type="button" class="agy-image-remove" onclick="removePendingAgyImage(' + idx + ')" title="Remove image" aria-label="Remove image">&times;</button>' +
      '</div>';
    }).join("") +
    (procCount > 0
      ? '<div class="agy-image-chip"><span class="small" style="color:#7dd3fc">Processing photo...</span></div>'
      : '') +
  '</div>';
}

function updateAgyComposerActionOnly() {
  const ctx = getAgyRenderContext();
  const actWrap = document.getElementById("agyActionBtnWrap");
  if (actWrap) {
    const nextAct = renderAgyComposerActionHtml(ctx);
    if (actWrap.innerHTML !== nextAct) actWrap.innerHTML = nextAct;
  }
  const hasContent = Boolean((agyUi.promptDraft || "").trim() || (Array.isArray(agyUi.pendingImages) && agyUi.pendingImages.length));
  const qBtn = document.getElementById("agyQueueFromChatBtn");
  if (qBtn) {
    qBtn.disabled = !(ctx.available && !agyUi.streaming && hasContent);
  }
}

async function attachAgyRunStream(runId, sessionObj, assistantMsg, existingCtrl = null, isReattach = false) {
  if (!runId || !sessionObj || !assistantMsg) return;
  const ctrl = existingCtrl || new AbortController();
  agyUi.streaming = true;
  agyUi.activeRunId = runId;
  agyUi.activeRunSessionId = sessionObj.id || null;
  agyUi.abortCtrl = ctrl;
  updateAgyInPlace();
  try {
    const tok = await resolvePersistedToken();
    const streamHeaders = tok ? { "X-Cluster-Token": tok } : {};
    let sawTerminal = false;
    let lastStreamErr = null;
    let needsReplayReset = Boolean(isReattach);
    for (let attempt = 0; attempt <= 12 && !sawTerminal && !ctrl.signal.aborted; attempt += 1) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, 2500));
        if (ctrl.signal.aborted) break;
      }
      try {
        const streamRes = await fetch("/api/agy/stream/" + encodeURIComponent(runId), {
          credentials: "same-origin",
          headers: streamHeaders,
          signal: ctrl.signal,
        });
        if (!streamRes.ok || !streamRes.body) {
          if (streamRes.status === 404) throw new Error("AGY run not found (404)");
          lastStreamErr = new Error("AGY SSE stream failed (HTTP " + streamRes.status + ")");
          continue;
        }
        if (attempt > 0) {
          assistantMsg.text = "";
          assistantMsg.thinking = "";
          assistantMsg.tools = [];
          needsReplayReset = false;
          agyUi.streamDirtyBody = true;
          agyUi.streamDirtyTools = true;
          agyUi.streamDirtyThinking = true;
          scheduleAgyStreamFlush(assistantMsg);
        }
        const reader = streamRes.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let sep;
          while ((sep = buf.indexOf("\n\n")) >= 0) {
            const rawBlock = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            for (const line of rawBlock.split(/\r?\n/)) {
              if (!line.startsWith("data:")) continue;
              let ev;
              try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }
              if (ev.type === "init") {
                if (ev.conversationId) {
                  sessionObj.conversationId = ev.conversationId;
                  if (agyUi.activeSession && agyUi.activeSession.id === sessionObj.id) {
                    const metaEl = document.getElementById("agySessionMeta");
                    if (metaEl) metaEl.textContent = "Session " + ev.conversationId.slice(0, 8);
                  }
                }
              } else if (ev.type === "delta" && ev.text) {
                if (needsReplayReset) {
                  assistantMsg.text = "";
                  assistantMsg.thinking = "";
                  assistantMsg.tools = [];
                  needsReplayReset = false;
                }
                assistantMsg.text += ev.text;
                if (agyUi.activeRunId === runId) {
                  agyUi.streamDirtyBody = true;
                  scheduleAgyStreamFlush(assistantMsg);
                }
              } else if (ev.type === "thinking" && ev.text) {
                if (needsReplayReset) {
                  assistantMsg.text = "";
                  assistantMsg.thinking = "";
                  assistantMsg.tools = [];
                  needsReplayReset = false;
                }
                assistantMsg.thinking = (assistantMsg.thinking || "") + ev.text;
                if (agyUi.activeRunId === runId) {
                  agyUi.streamDirtyThinking = true;
                  scheduleAgyStreamFlush(assistantMsg);
                }
              } else if (ev.type === "tool" && ev.tool) {
                if (needsReplayReset) {
                  assistantMsg.text = "";
                  assistantMsg.thinking = "";
                  assistantMsg.tools = [];
                  needsReplayReset = false;
                }
                const idx = assistantMsg.tools.findIndex((t) =>
                  ev.tool.stepIndex != null ? t.stepIndex === ev.tool.stepIndex : t.name === ev.tool.name && t.state === "ACTIVE"
                );
                if (idx >= 0) assistantMsg.tools[idx] = ev.tool;
                else assistantMsg.tools.push(ev.tool);
                if (agyUi.activeRunId === runId) {
                  agyUi.streamDirtyTools = true;
                  scheduleAgyStreamFlush(assistantMsg);
                }
              } else if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") {
                sawTerminal = true;
                assistantMsg.status = ev.type;
                if (ev.message) {
                  if (ev.message.text) assistantMsg.text = ev.message.text;
                  if (ev.message.thinking) assistantMsg.thinking = ev.message.thinking;
                  assistantMsg.durationSec = ev.message.durationSec ?? null;
                  assistantMsg.usage = ev.message.usage || null;
                  assistantMsg.error = ev.message.error || null;
                }
                if (ev.error) assistantMsg.error = ev.error;
                if (ev.conversationId) sessionObj.conversationId = ev.conversationId;
              }
            }
          }
        }
        if (sawTerminal) break;
      } catch (streamErr) {
        if (ctrl.signal.aborted || (streamErr && streamErr.name === "AbortError")) throw streamErr;
        lastStreamErr = streamErr;
      }
    }
    if (!sawTerminal && lastStreamErr) throw lastStreamErr;
    if (assistantMsg.status === "streaming") assistantMsg.status = "done";
  } catch (err) {
    if (err && err.name === "AbortError" && agyUi.activeRunId !== runId) {
      // Detached cleanly while switching sessions; backend run continues
      return;
    }
    assistantMsg.status = err && err.name === "AbortError" ? "cancelled" : "error";
    assistantMsg.error = err && err.name === "AbortError" ? "Cancelled" : (err.message || "Stream error");
  } finally {
    const stillAttached = agyUi.activeRunId === runId;
    if (stillAttached) {
      agyUi.streaming = false;
      agyUi.activeRunId = null;
      agyUi.activeRunSessionId = null;
      agyUi.abortCtrl = null;
      finalizeAgyStreamMessage(assistantMsg);
      if (
        document.visibilityState === "visible" &&
        parseRoute().view === "agy" &&
        agyUi.subTab === "chat" &&
        agyUi.activeSession &&
        agyUi.activeSession.id === sessionObj.id &&
        assistantMsg.status !== "cancelled"
      ) {
        await ackAgySession(sessionObj.id, { silent: true, skipRender: true });
      }
      updateAgyInPlace();
      await loadAgyView();
      updateAgyInPlace();
      fetchAgyUsage(true);
    }
  }
}

async function sendAgyChat() {
  const inp = document.getElementById("agyPromptInput");
  const prompt = (inp ? inp.value : agyUi.promptDraft).trim();
  const hasImages = Array.isArray(agyUi.pendingImages) && agyUi.pendingImages.length > 0;
  if ((!prompt && !hasImages) || agyUi.streaming) return;
  let tok = await resolvePersistedToken();
  if (!isUnlocked() && !tok) { openAuthModal(); return; }
  if (tok) authState.authenticated = true;

  const imagesToSend = (agyUi.pendingImages || []).map((img) => ({
    name: img.name,
    data: img.dataUrl,
    type: img.type,
  }));
  agyUi.pendingImages = [];
  const fi = document.getElementById("agyImageFileInput");
  if (fi) fi.value = "";

  agyUi.subTab = "chat";
  agyUi.msg = "";
  const useBrowser = Boolean(agyUi.browserMode);
  const displayPrompt = useBrowser && prompt && !/^\/browser(?:\s|$)/i.test(prompt)
    ? "/browser " + prompt
    : prompt;
  agyUi.browserMode = false;
  agyUi.promptDraft = "";
  if (inp) {
    inp.value = "";
    autoResizeAgyInput(inp);
  }

  if (!agyUi.activeSession) {
    agyUi.activeSession = {
      id: null,
      title: (displayPrompt || (imagesToSend.length ? "Image Analysis" : "New Chat")).split(/\r?\n/)[0].slice(0, 72),
      workspaceName: agyUi.selectedWorkspace,
      model: agyUi.selectedModel || agyUi.defaultModel,
      mode: agyUi.selectedMode || "auto",
      messages: [],
    };
  }
  const targetSession = agyUi.activeSession;
  const userMsg = {
    id: "u-" + Date.now(),
    role: "user",
    text: displayPrompt || (imagesToSend.length === 1 ? "Attached image" : "Attached " + imagesToSend.length + " images"),
    images: imagesToSend,
    createdAt: new Date().toISOString(),
  };
  const assistantMsg = {
    id: "a-" + Date.now(),
    role: "assistant",
    text: "",
    thinking: "",
    tools: [],
    status: "streaming",
    model: agyUi.selectedModel || agyUi.defaultModel,
    durationSec: null,
    error: null,
    createdAt: new Date().toISOString(),
  };
  targetSession.messages.push(userMsg, assistantMsg);
  agyUi.streaming = true;
  agyUi.activeRunSessionId = targetSession.id || null;
  const ctrl = new AbortController();
  agyUi.abortCtrl = ctrl;

  let log = document.getElementById("agyChatLog");
  if (!log) {
    updateAgyInPlace();
    log = document.getElementById("agyChatLog");
  }
  const ctx = getAgyRenderContext();
  if (log) {
    const emptyEl = log.querySelector(".agy-empty");
    if (emptyEl) emptyEl.remove();
    log.insertAdjacentHTML(
      "beforeend",
      renderAgyMessageHtml(userMsg, ctx.shortModel) + renderAgyMessageHtml(assistantMsg, ctx.shortModel)
    );
    if (typeof AgyEmbeds !== "undefined" && AgyEmbeds) {
      AgyEmbeds.hydrateContainer(log);
    }
    agyUi.domKeys.chatLog = computeAgyChatKey(ctx);
  }
  updateAgyInPlace();
  jumpAgyToBottom(true);

  let startedRunId = null;
  try {
    const makeStartHeaders = (t) => {
      const h = { "Content-Type": "application/json" };
      if (t) h["X-Cluster-Token"] = t;
      return h;
    };
    const sessWs = targetSession && (targetSession.workspace || targetSession.workspaceName);
    const sameExistingWs =
      Boolean(targetSession && targetSession.id) &&
      (!agyUi.selectedWorkspace ||
        agyUi.selectedWorkspace === targetSession.workspaceName ||
        agyUi.selectedWorkspace === targetSession.workspace);
    const chatBody = JSON.stringify({
      sessionId: targetSession.id || null,
      prompt: displayPrompt || (imagesToSend.length === 1 ? "Please inspect this image." : "Please inspect these images."),
      browser: useBrowser || undefined,
      images: imagesToSend.length ? imagesToSend : undefined,
      workspace: sameExistingWs ? (sessWs || undefined) : (agyUi.selectedWorkspace || undefined),
      model: agyUi.selectedModel || agyUi.defaultModel || undefined,
      mode: agyUi.selectedMode || "auto",
      source: "pocket-cloud-ui",
    });
    let startRes = await fetch("/api/agy/chat", {
      method: "POST",
      credentials: "same-origin",
      headers: makeStartHeaders(tok),
      body: chatBody,
      signal: ctrl.signal,
    });
    let startData = await startRes.json().catch(() => ({}));
    if (startRes.status === 401) {
      let tokenRejected = false;
      if (tok) {
        try {
          const reauth = await fetch("/api/auth/session", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: tok }),
            signal: ctrl.signal,
          });
          if (reauth.ok) {
            persistToken(tok);
            authState.authenticated = true;
            authState.via = "cookie";
            updateAuthBtn();
            startRes = await fetch("/api/agy/chat", {
              method: "POST",
              credentials: "same-origin",
              headers: makeStartHeaders(tok),
              body: chatBody,
              signal: ctrl.signal,
            });
            startData = await startRes.json().catch(() => ({}));
            if (startRes.status === 401) {
              throw new Error((startData && startData.error) || "Upstream AGY request rejected (401)");
            }
          } else if (reauth.status === 401) {
            tokenRejected = true;
          } else {
            throw new Error("Auth refresh failed (HTTP " + reauth.status + ")");
          }
        } catch (authErr) {
          if (!tokenRejected) throw authErr;
        }
      } else {
        try {
          const ref = await fetch("/api/auth/refresh", {
            method: "POST",
            credentials: "same-origin",
            signal: ctrl.signal,
          });
          if (ref.ok) {
            const rd = await ref.json().catch(() => ({}));
            if (rd.token) {
              tok = rd.token;
              persistToken(tok);
              startRes = await fetch("/api/agy/chat", {
                method: "POST",
                credentials: "same-origin",
                headers: makeStartHeaders(tok),
                body: chatBody,
                signal: ctrl.signal,
              });
              startData = await startRes.json().catch(() => ({}));
              if (startRes.status !== 401) {
                authState.authenticated = true;
                authState.via = "cookie";
                updateAuthBtn();
              } else {
                throw new Error((startData && startData.error) || "Upstream AGY request rejected (401)");
              }
            }
          } else if (ref.status === 401) {
            authState.authenticated = false;
            authState.via = "none";
            updateAuthBtn();
            openAuthModal();
            throw new Error("Unauthorized (401)");
          }
        } catch (authErr) {
          if (authErr && /Unauthorized|Upstream AGY/.test(authErr.message)) throw authErr;
        }
      }
      if (startRes.status === 401 && tokenRejected) {
        clearPersistedToken();
        authState.authenticated = false;
        authState.via = "none";
        updateAuthBtn();
        openAuthModal();
        throw new Error("Unauthorized (401)");
      }
    }
    if (!startRes.ok || !startData.runId) {
      throw new Error(startData.error || "HTTP " + startRes.status);
    }

    targetSession.id = startData.sessionId;
    startedRunId = startData.runId;
    agyUi.activeRunId = startData.runId;
    agyUi.activeRunSessionId = startData.sessionId;
    agyUi.seenMap[startData.sessionId] = new Date().toISOString();
    delete agyUi.flagMap[startData.sessionId];
    persistAgyMaps();
    await attachAgyRunStream(startData.runId, targetSession, assistantMsg, ctrl);
  } catch (err) {
    if (!startedRunId) {
      assistantMsg.status = err && err.name === "AbortError" ? "cancelled" : "error";
      assistantMsg.error = err && err.name === "AbortError" ? "Cancelled" : (err.message || "Stream error");
      if (agyUi.abortCtrl === ctrl) {
        agyUi.streaming = false;
        agyUi.activeRunId = null;
        agyUi.activeRunSessionId = null;
        agyUi.abortCtrl = null;
        finalizeAgyStreamMessage(assistantMsg);
        updateAgyInPlace();
      }
    }
  }
}

async function enqueueAgyTask(fromMainComposer = false) {
  const promptEl = document.getElementById(fromMainComposer ? "agyPromptInput" : "agyQueueInput");
  const titleEl = document.getElementById("agyQueueTitle");
  const prompt = (promptEl ? promptEl.value : (fromMainComposer ? agyUi.promptDraft : agyUi.queuePromptDraft)).trim();
  const imagesToQueue = fromMainComposer && Array.isArray(agyUi.pendingImages)
    ? agyUi.pendingImages.map((img) => ({ name: img.name, data: img.dataUrl, type: img.type }))
    : [];
  if (!prompt && !imagesToQueue.length) {
    agyUi.msg = fromMainComposer ? "Enter a prompt or attach a photo first." : "Enter a prompt first.";
    updateAgyInPlace();
    return;
  }
  const title = !fromMainComposer && titleEl ? titleEl.value.trim() : "";
  try {
    const res = await apiAuthFetch("/api/agy/queue", "POST", {
      title: title || undefined,
      prompt,
      images: imagesToQueue.length ? imagesToQueue : undefined,
      workspace: agyUi.selectedWorkspace || undefined,
      model: agyUi.selectedModel || agyUi.defaultModel || undefined,
      mode: fromMainComposer ? (agyUi.selectedMode || "auto") : (agyUi.selectedMode || "plan"),
      source: "pocket-cloud-queue",
    });
    if (!res || !res.ok) throw new Error((res && res.error) || "Enqueue failed");
    if (fromMainComposer) {
      agyUi.promptDraft = "";
      agyUi.pendingImages = [];
      const fi = document.getElementById("agyImageFileInput");
      if (fi) fi.value = "";
      if (promptEl) {
        promptEl.value = "";
        autoResizeAgyInput(promptEl);
      }
      saveCurrentAgyScrollPositions();
      agyUi.subTab = "queue";
    } else {
      agyUi.queueTitleDraft = "";
      agyUi.queuePromptDraft = "";
      if (titleEl) titleEl.value = "";
      if (promptEl) promptEl.value = "";
    }
    agyUi.msg = "Queued on " + (res.hostNodeId || "workstation") + " (" + res.job.mode + ").";
    await loadAgyView();
    if (document.getElementById("agyShell")) updateAgyInPlace();
    else render();
  } catch (e) {
    agyUi.msg = "Queue error: " + e.message;
    if (document.getElementById("agyShell")) updateAgyInPlace();
    else render();
  }
}

async function cancelAgyJob(jobId) {
  try {
    await apiAuthFetch("/api/agy/queue/" + encodeURIComponent(jobId), "DELETE");
    await loadAgyView();
    if (document.getElementById("agyShell")) updateAgyInPlace();
    else render();
  } catch (e) {
    agyUi.msg = e.message;
    if (document.getElementById("agyShell")) updateAgyInPlace();
    else render();
  }
}

let agyVoiceMediaStream = null;
let agyVoiceAudioCtx = null;
let agyVoiceProcessor = null;
let agyVoiceGainNode = null;
let agyVoiceChunks = [];
let agyVoiceTimer = null;
let agyVoiceSpeechRec = null;
let agyVoiceErrTimer = null;
let agyVoiceCancelFlag = false;
let agyVoiceInputRate = 16000;
const AGY_VOICE_MAX_SEC = 90;

function formatAgyVoiceDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m + ":" + String(rem).padStart(2, "0");
}

function setAgyVoiceError(message, durationMs = 6000) {
  if (agyVoiceErrTimer) {
    clearTimeout(agyVoiceErrTimer);
    agyVoiceErrTimer = null;
  }
  agyUi.voiceError = String(message || "").trim();
  syncAgyComposerChrome();
  if (agyUi.voiceError && durationMs > 0) {
    agyVoiceErrTimer = setTimeout(() => {
      agyVoiceErrTimer = null;
      agyUi.voiceError = "";
      syncAgyComposerChrome();
    }, durationMs);
  }
}

function clearAgyVoiceError() {
  if (agyVoiceErrTimer) {
    clearTimeout(agyVoiceErrTimer);
    agyVoiceErrTimer = null;
  }
  if (agyUi.voiceError) {
    agyUi.voiceError = "";
    syncAgyComposerChrome();
  }
}

function encodeAgyPcmWav16k(chunks, inputSampleRate) {
  let totalSamples = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    totalSamples += chunks[i].length;
  }
  if (!totalSamples) return null;
  const merged = new Float32Array(totalSamples);
  let offset = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    merged.set(chunks[i], offset);
    offset += chunks[i].length;
  }

  const targetRate = 16000;
  const inRate = Number(inputSampleRate) > 0 ? Number(inputSampleRate) : targetRate;
  let pcmFloat = merged;
  if (inRate !== targetRate) {
    const ratio = inRate / targetRate;
    const outLen = Math.max(1, Math.round(merged.length / ratio));
    const resampled = new Float32Array(outLen);
    for (let i = 0; i < outLen; i += 1) {
      const srcIdx = i * ratio;
      const idx0 = Math.floor(srcIdx);
      const idx1 = Math.min(merged.length - 1, idx0 + 1);
      const frac = srcIdx - idx0;
      resampled[i] = merged[idx0] * (1 - frac) + merged[idx1] * frac;
    }
    pcmFloat = resampled;
  }

  const outLen = pcmFloat.length;
  const buf = new ArrayBuffer(44 + outLen * 2);
  const view = new DataView(buf);
  const writeStr = (pos, str) => {
    for (let i = 0; i < str.length; i += 1) view.setUint8(pos + i, str.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + outLen * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, outLen * 2, true);
  let p = 44;
  for (let i = 0; i < outLen; i += 1) {
    const s = Math.max(-1, Math.min(1, pcmFloat[i]));
    view.setInt16(p, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
    p += 2;
  }
  return buf;
}

function releaseAgyVoiceHardware() {
  if (agyVoiceTimer) {
    clearInterval(agyVoiceTimer);
    agyVoiceTimer = null;
  }
  if (agyVoiceProcessor) {
    try { agyVoiceProcessor.onaudioprocess = null; } catch {}
    try { agyVoiceProcessor.disconnect(); } catch {}
    agyVoiceProcessor = null;
  }
  if (agyVoiceGainNode) {
    try { agyVoiceGainNode.disconnect(); } catch {}
    agyVoiceGainNode = null;
  }
  if (agyVoiceMediaStream) {
    try { agyVoiceMediaStream.getTracks().forEach((t) => t.stop()); } catch {}
    agyVoiceMediaStream = null;
  }
  if (agyVoiceAudioCtx) {
    try { agyVoiceAudioCtx.close(); } catch {}
    agyVoiceAudioCtx = null;
  }
}

function updateAgyVoiceLevelDom(rms) {
  const norm = Math.max(0.08, Math.min(1, Number(rms) * 8));
  agyUi.voiceLevel = norm;
  const barsWrap = document.getElementById("agyVoiceBars");
  if (!barsWrap) return;
  const bars = barsWrap.querySelectorAll(".agy-voice-bar-seg");
  const weights = [0.55, 0.85, 1.0, 0.78, 0.5];
  for (let i = 0; i < bars.length; i += 1) {
    const jitter = 0.82 + Math.sin(Date.now() / 110 + i * 1.4) * 0.18;
    const h = Math.max(4, Math.min(20, Math.round(4 + norm * 16 * (weights[i] || 0.7) * jitter)));
    bars[i].style.height = h + "px";
  }
}

function appendAgyTranscriptToComposer(transcript) {
  const clean = String(transcript || "").trim();
  if (!clean) {
    setAgyVoiceError("No speech detected — try speaking closer to the mic.", 3800);
    return;
  }
  const inp = document.getElementById("agyPromptInput");
  const existing = inp ? inp.value : (agyUi.promptDraft || "");
  const sep = existing && !/\s$/.test(existing) ? " " : "";
  agyUi.promptDraft = existing + sep + clean;
  if (inp) {
    inp.value = agyUi.promptDraft;
    autoResizeAgyInput(inp);
    try { inp.focus(); } catch {}
  }
  updateAgyComposerActionOnly();
}

async function transcribeAgyWhisperAudio(wavBuffer) {
  const host = agyUi.selectedHost ? ("?host=" + encodeURIComponent(agyUi.selectedHost)) : "";
  let tok = await resolvePersistedToken();
  const makeHeaders = (t) => {
    const h = {
      "Content-Type": "audio/wav",
      "X-Sample-Rate": "16000",
    };
    if (t) h["X-Cluster-Token"] = t;
    return h;
  };
  let res = await fetch("/api/agy/transcribe" + host, {
    method: "POST",
    credentials: "same-origin",
    headers: makeHeaders(tok),
    body: wavBuffer,
  });
  if (res.status === 401 && tok) {
    try {
      const reauth = await fetch("/api/auth/session", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: tok }),
      });
      if (reauth.ok) {
        res = await fetch("/api/agy/transcribe" + host, {
          method: "POST",
          credentials: "same-origin",
          headers: makeHeaders(tok),
          body: wavBuffer,
        });
      }
    } catch {}
  }
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok || !data.ok) {
    throw new Error(data.error || ("Whisper transcription failed (HTTP " + res.status + ")"));
  }
  return data.transcript || "";
}

function formatAgyMicError(err) {
  const name = err && err.name ? String(err.name) : "";
  const msg = err && err.message ? String(err.message) : String(err || "Microphone error");
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "Microphone permission denied — allow mic access in browser/iOS Settings.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No microphone found on this device.";
  }
  if (!window.isSecureContext && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
    return "Mic requires HTTPS on this host — open via https:// or Pocket Cloud iOS.";
  }
  return msg;
}

function startAgySpeechFallback() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    setAgyVoiceError(
      !window.isSecureContext
        ? "Mic requires HTTPS on this browser — open via https:// or Pocket Cloud iOS."
        : "Voice dictation is not supported in this browser.",
      6500
    );
    return;
  }
  agyVoiceCancelFlag = false;
  let captured = "";
  const rec = new SR();
  rec.lang = "en-US";
  rec.interimResults = true;
  rec.continuous = true;
  agyVoiceSpeechRec = rec;
  agyUi.voiceActive = true;
  agyUi.voiceState = "recording";
  agyUi.voiceEngine = "speech";
  agyUi.voiceStartedAt = Date.now();
  agyUi.voiceElapsedSec = 0;
  clearAgyVoiceError();
  syncAgyComposerChrome();

  if (agyVoiceTimer) clearInterval(agyVoiceTimer);
  agyVoiceTimer = setInterval(() => {
    agyUi.voiceElapsedSec = Math.floor((Date.now() - agyUi.voiceStartedAt) / 1000);
    const tEl = document.getElementById("agyVoiceTimer");
    if (tEl) tEl.textContent = formatAgyVoiceDuration(agyUi.voiceElapsedSec);
    updateAgyVoiceLevelDom(0.45);
    if (agyUi.voiceElapsedSec >= AGY_VOICE_MAX_SEC) {
      stopAgyVoice();
    }
  }, 250);

  rec.onresult = (e) => {
    let finalTxt = "";
    for (let i = 0; i < (e.results ? e.results.length : 0); i += 1) {
      if (e.results[i].isFinal && e.results[i][0]) {
        finalTxt += (finalTxt ? " " : "") + e.results[i][0].transcript;
      }
    }
    captured = finalTxt.trim();
  };
  rec.onerror = (e) => {
    const code = e && e.error ? String(e.error) : "";
    if (code === "aborted" || agyVoiceCancelFlag) return;
    if (code === "not-allowed" || code === "service-not-allowed") {
      setAgyVoiceError("Microphone access blocked — allow mic permission or open via HTTPS.", 6500);
    } else if (code !== "no-speech") {
      setAgyVoiceError("Voice error: " + code, 5500);
    }
  };
  rec.onend = () => {
    agyVoiceSpeechRec = null;
    if (agyVoiceTimer) { clearInterval(agyVoiceTimer); agyVoiceTimer = null; }
    const wasCanceled = agyVoiceCancelFlag;
    agyVoiceCancelFlag = false;
    agyUi.voiceActive = false;
    agyUi.voiceState = "idle";
    agyUi.voiceEngine = "";
    agyUi.voiceLevel = 0;
    syncAgyComposerChrome();
    if (!wasCanceled) {
      appendAgyTranscriptToComposer(captured);
    }
  };
  try {
    rec.start();
  } catch (err) {
    agyVoiceSpeechRec = null;
    if (agyVoiceTimer) { clearInterval(agyVoiceTimer); agyVoiceTimer = null; }
    agyUi.voiceActive = false;
    agyUi.voiceState = "idle";
    agyUi.voiceEngine = "";
    setAgyVoiceError(formatAgyMicError(err), 6500);
  }
}

async function toggleAgyVoice() {
  if (agyUi.voiceState === "transcribing") return;
  if (agyUi.voiceState === "recording") {
    stopAgyVoice();
    return;
  }
  clearAgyVoiceError();

  const canUseGetUserMedia = Boolean(
    navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === "function"
  );
  const AudioCtx = window.AudioContext || window.webkitAudioContext;

  if (!canUseGetUserMedia || !AudioCtx) {
    startAgySpeechFallback();
    return;
  }

  agyVoiceCancelFlag = false;
  agyVoiceChunks = [];

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    const ctx = new AudioCtx();
    if (ctx.state === "suspended") {
      try { await ctx.resume(); } catch {}
    }
    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    const zeroGain = ctx.createGain();
    zeroGain.gain.value = 0;

    agyVoiceMediaStream = stream;
    agyVoiceAudioCtx = ctx;
    agyVoiceProcessor = processor;
    agyVoiceGainNode = zeroGain;
    agyVoiceInputRate = ctx.sampleRate || 16000;

    processor.onaudioprocess = (ev) => {
      if (agyUi.voiceState !== "recording") return;
      const input = ev.inputBuffer.getChannelData(0);
      agyVoiceChunks.push(new Float32Array(input));
      let sum = 0;
      for (let i = 0; i < input.length; i += 1) {
        sum += input[i] * input[i];
      }
      const rms = Math.sqrt(sum / Math.max(1, input.length));
      updateAgyVoiceLevelDom(rms);
    };

    source.connect(processor);
    processor.connect(zeroGain);
    zeroGain.connect(ctx.destination);

    agyUi.voiceActive = true;
    agyUi.voiceState = "recording";
    agyUi.voiceEngine = "whisper";
    agyUi.voiceStartedAt = Date.now();
    agyUi.voiceElapsedSec = 0;
    syncAgyComposerChrome();

    agyVoiceTimer = setInterval(() => {
      agyUi.voiceElapsedSec = Math.floor((Date.now() - agyUi.voiceStartedAt) / 1000);
      const tEl = document.getElementById("agyVoiceTimer");
      if (tEl) tEl.textContent = formatAgyVoiceDuration(agyUi.voiceElapsedSec);
      if (agyUi.voiceElapsedSec >= AGY_VOICE_MAX_SEC) {
        stopAgyVoice();
      }
    }, 250);
  } catch (err) {
    releaseAgyVoiceHardware();
    agyUi.voiceActive = false;
    agyUi.voiceState = "idle";
    agyUi.voiceEngine = "";
    const isIosApp = Boolean(window.__POCKET_CLOUD_IOS_APP__);
    const hasSR = Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
    if (!isIosApp && hasSR && err && err.name !== "NotAllowedError" && err.name !== "PermissionDeniedError") {
      startAgySpeechFallback();
    } else {
      setAgyVoiceError(formatAgyMicError(err), 6500);
    }
  }
}

async function stopAgyVoice() {
  if (agyUi.voiceState !== "recording") return;
  if (agyUi.voiceEngine === "speech") {
    try { if (agyVoiceSpeechRec) agyVoiceSpeechRec.stop(); } catch {}
    return;
  }

  const chunks = agyVoiceChunks.slice();
  const sampleRate = agyVoiceInputRate;
  agyVoiceChunks = [];
  releaseAgyVoiceHardware();

  if (agyVoiceCancelFlag) {
    agyVoiceCancelFlag = false;
    agyUi.voiceActive = false;
    agyUi.voiceState = "idle";
    agyUi.voiceEngine = "";
    agyUi.voiceLevel = 0;
    syncAgyComposerChrome();
    return;
  }

  const wavBuf = encodeAgyPcmWav16k(chunks, sampleRate);
  if (!wavBuf) {
    agyUi.voiceActive = false;
    agyUi.voiceState = "idle";
    agyUi.voiceEngine = "";
    agyUi.voiceLevel = 0;
    setAgyVoiceError("No audio captured — try again.", 3500);
    return;
  }

  agyUi.voiceActive = false;
  agyUi.voiceState = "transcribing";
  agyUi.voiceLevel = 0;
  syncAgyComposerChrome();

  try {
    const transcript = await transcribeAgyWhisperAudio(wavBuf);
    agyUi.voiceState = "idle";
    agyUi.voiceEngine = "";
    syncAgyComposerChrome();
    appendAgyTranscriptToComposer(transcript);
  } catch (err) {
    agyUi.voiceState = "idle";
    agyUi.voiceEngine = "";
    setAgyVoiceError(err && err.message ? err.message : String(err), 6500);
  }
}

function cancelAgyVoice() {
  agyVoiceCancelFlag = true;
  if (agyUi.voiceEngine === "speech" && agyVoiceSpeechRec) {
    try { agyVoiceSpeechRec.abort(); } catch {}
    return;
  }
  agyVoiceChunks = [];
  releaseAgyVoiceHardware();
  agyUi.voiceActive = false;
  agyUi.voiceState = "idle";
  agyUi.voiceEngine = "";
  agyUi.voiceLevel = 0;
  syncAgyComposerChrome();
}

function startAgyVoice() {
  return toggleAgyVoice();
}

function syncAgyPushInputsFromInfo() {
  const push = (agyUi.info && agyUi.info.push) || {};
  const enabledEl = document.getElementById("agyPushEnabled");
  const modeEl = document.getElementById("agyPushMode");
  const clickEl = document.getElementById("agyPushClickBaseUrl");
  const statusEl = document.getElementById("agyPushStatus");
  if (enabledEl) enabledEl.checked = Boolean(push.enabled);
  if (modeEl && document.activeElement !== modeEl) modeEl.value = push.mode === "attention" ? "attention" : "all";
  if (clickEl && document.activeElement !== clickEl) {
    clickEl.value = typeof push.clickBaseUrl === "string"
      ? push.clickBaseUrl
      : (push.defaultClickBaseUrl || "http://pocket-cloud.local:8080");
  }
  if (statusEl) {
    statusEl.textContent = agyUi.pushStatusMsg || "";
  }
  syncAgyApnsUi();
  syncAgyWebPushUi();
}

function syncAgyApnsUi() {
  const apns = (agyUi.info && agyUi.info.push && agyUi.info.push.apns) || null;
  const pillEl = document.getElementById("agyApnsPill");
  const metaEl = document.getElementById("agyApnsMeta");
  const listEl = document.getElementById("agyApnsDevices");
  const testBtn = document.getElementById("agyApnsTestBtn");
  if (!pillEl && !metaEl && !listEl) return;

  const ready = Boolean(apns && apns.ready);
  const configured = Boolean(apns && apns.configured);
  const count = Number((apns && apns.deviceCount) || 0);
  if (pillEl) {
    pillEl.className = "pill " + (ready ? "pill-green" : "pill-amber");
    pillEl.textContent = ready ? "Ready" : configured ? "No Device" : "Needs Key";
  }
  if (metaEl) {
    if (agyUi.apnsStatusMsg) {
      metaEl.textContent = agyUi.apnsStatusMsg;
    } else if (!apns) {
      metaEl.textContent = "Checking APNs status...";
    } else if (!configured) {
      metaEl.textContent = "Add your Apple APNs .p8 key via clusterctl push setup --key-id <KEY_ID>.";
    } else if (count === 0) {
      metaEl.textContent = "APNs key ready (" + (apns.keyId || "configured") + "). Open Pocket Cloud iOS and allow notifications.";
    } else {
      metaEl.textContent = count + " registered iOS device" + (count === 1 ? "" : "s") + " (direct Apple HTTP/2 APNs).";
    }
  }
  if (testBtn) {
    testBtn.disabled = Boolean(agyUi.apnsBusy || !ready);
  }
  if (listEl) {
    const devs = apns && Array.isArray(apns.devices) ? apns.devices : [];
    if (!devs.length) {
      listEl.innerHTML = "";
    } else {
      listEl.innerHTML = devs.map((d) => {
        const envLabel = d.environment === "sandbox" ? "sandbox" : "prod";
        const suffix = d.tokenSuffix ? "…" + d.tokenSuffix : "";
        const metaParts = [envLabel, suffix, d.appVersion ? "v" + d.appVersion : ""].filter(Boolean).join(" · ");
        return '<div class="agy-push-row">' +
          '<span class="agy-push-hint">' + esc(d.label || "iPhone") + ' (' + esc(metaParts) + ')' +
            (d.lastError ? ' — err: ' + esc(d.lastError) : '') +
          '</span>' +
          '<button type="button" class="btn-sm" data-device-id="' + esc(d.deviceId || "") + '" onclick="removeAgyApnsDevice(this.getAttribute(\'data-device-id\'))">Remove</button>' +
        '</div>';
      }).join("");
    }
  }
}

async function sendTestAgyApnsPush() {
  if (agyUi.apnsBusy) return;
  agyUi.apnsBusy = true;
  agyUi.apnsStatusMsg = "";
  syncAgyApnsUi();
  try {
    const data = await apiAuthFetch("/api/agy/push/apns/test", "POST", {});
    if (data && data.ok) {
      agyUi.apnsStatusMsg = "APNs test delivered to " + Number(data.sent || 1) + " device(s)!";
      showToast("APNs test push sent", { tone: "ok" });
    } else {
      const firstErr = data && Array.isArray(data.results) && data.results[0] ? data.results[0].reason : "";
      throw new Error(firstErr || (data && (data.error || data.reason)) || "APNs test failed");
    }
  } catch (e) {
    agyUi.apnsStatusMsg = "APNs test failed: " + (e && e.message ? e.message : String(e));
    showToast("APNs test failed: " + e.message, { tone: "error" });
  } finally {
    agyUi.apnsBusy = false;
    syncAgyApnsUi();
  }
}

async function removeAgyApnsDevice(deviceId) {
  if (!deviceId || agyUi.apnsBusy) return;
  agyUi.apnsBusy = true;
  try {
    await apiAuthFetch("/api/agy/push/apns/unregister", "POST", { deviceId });
    const infoRes = await apiAuthFetch("/api/agy/notify", "GET");
    if (infoRes && infoRes.push) {
      agyUi.info = { ...(agyUi.info || {}), push: infoRes.push };
    }
    agyUi.apnsStatusMsg = "Removed registered iOS device.";
    syncAgyApnsUi();
  } catch (e) {
    showToast("Remove failed: " + e.message, { tone: "error" });
  } finally {
    agyUi.apnsBusy = false;
    syncAgyApnsUi();
  }
}

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const out = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    out[i] = rawData.charCodeAt(i);
  }
  return out;
}

function syncAgyWebPushUi() {
  const pillEl = document.getElementById("agyWebPushPill");
  const btnEl = document.getElementById("agyWebPushToggleBtn");
  const metaEl = document.getElementById("agyWebPushMeta");
  const subCount = Number(
    (agyUi.info && agyUi.info.push && agyUi.info.push.webPush && agyUi.info.push.webPush.subscriptionCount) || 0
  );
  if (pillEl) {
    pillEl.className = "pill " + (agyUi.webPushSubscribed ? "pill-green" : "pill-amber");
    pillEl.textContent = agyUi.webPushSubscribed ? "Active" : agyUi.webPushSupported ? "Off" : "Unavailable";
  }
  if (btnEl) {
    btnEl.disabled = Boolean(agyUi.webPushBusy || !agyUi.webPushSupported);
    btnEl.textContent = agyUi.webPushBusy
      ? "Working..."
      : agyUi.webPushSubscribed
        ? "Disable on This Device"
        : "Enable Single-Tab Push";
  }
  if (metaEl) {
    if (agyUi.webPushStatusMsg) {
      metaEl.textContent = agyUi.webPushStatusMsg;
    } else if (!agyUi.webPushSupported) {
      metaEl.textContent = "Requires HTTPS or localhost with Service Worker & PushManager support.";
    } else {
      metaEl.textContent = subCount + " subscribed device" + (subCount === 1 ? "" : "s") + " (focuses existing tab on tap).";
    }
  }
}

async function syncAgyWebPushState() {
  const supported = Boolean(
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
  agyUi.webPushSupported = supported;
  if (!supported) {
    agyUi.webPushSubscribed = false;
    syncAgyWebPushUi();
    return;
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null;
    agyUi.webPushSubscribed = Boolean(sub);
  } catch {
    agyUi.webPushSubscribed = false;
  }
  syncAgyWebPushUi();
}

async function toggleAgyWebPush() {
  if (agyUi.webPushBusy) return;
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    showToast("Web Push is unavailable in this browser context", { tone: "error" });
    return;
  }
  agyUi.webPushBusy = true;
  agyUi.webPushStatusMsg = "";
  syncAgyWebPushUi();
  try {
    const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    await navigator.serviceWorker.ready;
    const existing = await reg.pushManager.getSubscription();
    if (existing) {
      await apiAuthFetch("/api/agy/push/unsubscribe", "POST", { endpoint: existing.endpoint }).catch(() => {});
      await existing.unsubscribe().catch(() => {});
      agyUi.webPushSubscribed = false;
      agyUi.webPushStatusMsg = "Single-tab Web Push disabled for this browser.";
      if (agyUi.info && agyUi.info.push && agyUi.info.push.webPush) {
        agyUi.info.push.webPush.subscriptionCount = Math.max(0, Number(agyUi.info.push.webPush.subscriptionCount || 0) - 1);
      }
      showToast("Single-tab Web Push disabled", { tone: "ok" });
      return;
    }

    const perm = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (perm !== "granted") {
      agyUi.webPushStatusMsg = "Notification permission was denied.";
      showToast("Allow notifications in browser settings first", { tone: "error" });
      return;
    }

    const statusData = await apiAuthFetch("/api/agy/push/status", "GET");
    const publicKey = statusData && statusData.publicKey ? String(statusData.publicKey) : "";
    if (!publicKey) throw new Error("Server VAPID public key missing");

    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });
    const res = await apiAuthFetch("/api/agy/push/subscribe", "POST", {
      subscription: sub.toJSON(),
    });
    agyUi.webPushSubscribed = true;
    agyUi.webPushStatusMsg = "Single-tab Web Push enabled on this device.";
    if (agyUi.info && agyUi.info.push) {
      agyUi.info.push.webPush = {
        publicKey,
        subscriptionCount: Number((res && res.subscriptionCount) || 1),
      };
    }
    showToast("Single-tab Web Push enabled", { tone: "ok" });
  } catch (e) {
    agyUi.webPushStatusMsg = "Web Push setup failed: " + (e && e.message ? e.message : String(e));
    showToast("Web Push failed: " + (e && e.message ? e.message : String(e)), { tone: "error" });
  } finally {
    agyUi.webPushBusy = false;
    syncAgyWebPushUi();
  }
}

function handleSwNotificationOpen(payload) {
  if (!payload || typeof payload !== "object") return;
  const data = payload.data && typeof payload.data === "object" ? payload.data : {};
  if (data.sessionId) {
    openAgySessionFromAlert(data.sessionId);
    return;
  }
  const targetHash = payload.hash || "#agy";
  if (targetHash && location.hash !== targetHash) {
    goHash(targetHash);
  }
}

function registerPocketCloudServiceWorker() {
  if (typeof window === "undefined") return;
  if ("launchQueue" in window && window.launchQueue && typeof window.launchQueue.setConsumer === "function") {
    try {
      window.launchQueue.setConsumer((launchParams) => {
        if (launchParams && launchParams.targetURL) {
          try {
            const u = new URL(launchParams.targetURL);
            if (u.hash && location.hash !== u.hash) goHash(u.hash);
          } catch {}
        }
      });
    } catch {}
  }
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("/sw.js", { scope: "/" })
    .then(() => syncAgyWebPushState())
    .catch(() => {});
  navigator.serviceWorker.addEventListener("message", (event) => {
    const msg = event && event.data;
    if (msg && msg.type === "pocket-cloud:notification-open") {
      handleSwNotificationOpen(msg);
    }
  });
}

function openAgySettings() {
  agyUi.settingsOpen = true;
  agyUi.pushStatusMsg = "";
  agyUi.webPushStatusMsg = "";
  updateAgyInPlace();
  syncAgyPushInputsFromInfo();
  syncAgyWebPushState();
  if (!agyUi.info || !agyUi.info.push || !Array.isArray(agyUi.info.availableHarnesses)) {
    fetch("/api/agy/info", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d && d.ok) {
          agyUi.info = { ...(agyUi.info || {}), ...d };
          syncAgyPushInputsFromInfo();
          updateAgyInPlace();
        }
      })
      .catch(() => {});
  }
}

function closeAgySettings() {
  agyUi.settingsOpen = false;
  updateAgyInPlace();
}

async function switchAgyHarness(harnessId) {
  if (!harnessId || agyUi.harnessBusy) return;
  agyUi.harnessBusy = true;
  try {
    const data = await apiAuthFetch("/api/agy/harness", "POST", { harness: harnessId });
    if (data && data.ok) {
      agyUi.info = {
        ...(agyUi.info || {}),
        activeHarness: data.activeHarness,
        harness: data.harness || null,
        availableHarnesses: data.harnesses || (agyUi.info && agyUi.info.availableHarnesses) || [],
        defaultModel: data.defaultModel || (agyUi.info && agyUi.info.defaultModel),
        binary: data.harness ? data.harness.binary : (agyUi.info && agyUi.info.binary),
        agyVersion: data.harness ? data.harness.version : (agyUi.info && agyUi.info.agyVersion),
        available: data.harness ? Boolean(data.harness.installed) : (agyUi.info && agyUi.info.available),
      };
      if (data.models && Array.isArray(data.models.models)) {
        agyUi.models = data.models.models;
        agyUi.defaultModel = data.models.defaultModel || data.defaultModel || agyUi.defaultModel;
        agyUi.selectedModel = agyUi.defaultModel;
        localStorage.setItem("agyModel", agyUi.selectedModel);
      } else if (data.defaultModel) {
        agyUi.defaultModel = data.defaultModel;
        agyUi.selectedModel = data.defaultModel;
        localStorage.setItem("agyModel", agyUi.selectedModel);
      }
      agyUi.usage = null;
      agyUi.usageError = "";
      agyUi.lastUsageFetchMs = 0;
      const supportsUsage = !(data.harness && data.harness.capabilities && data.harness.capabilities.quotaUsage === false);
      if (supportsUsage) {
        fetchAgyUsage(false);
      }
      updateAgyInPlace();
      showToast("Switched agent harness to " + (data.resolvedHarness || harnessId), { tone: "ok" });
    }
  } catch (e) {
    showToast("Harness switch failed: " + e.message, { tone: "error" });
    updateAgyInPlace();
  } finally {
    agyUi.harnessBusy = false;
  }
}

async function saveAgyPushSettings() {
  if (agyUi.pushBusy) return;
  agyUi.pushBusy = true;
  const enabledEl = document.getElementById("agyPushEnabled");
  const modeEl = document.getElementById("agyPushMode");
  const clickEl = document.getElementById("agyPushClickBaseUrl");
  try {
    const payload = {
      enabled: Boolean(enabledEl && enabledEl.checked),
      provider: "apns",
      mode: modeEl ? modeEl.value : "all",
      clickBaseUrl: clickEl ? clickEl.value.trim() : "",
    };
    const data = await apiAuthFetch("/api/agy/notify", "POST", payload);
    if (data && data.push) {
      agyUi.info = { ...(agyUi.info || {}), push: data.push };
      agyUi.pushStatusMsg = data.push.enabled ? "iPhone push settings saved." : "iPhone push notifications paused.";
      syncAgyPushInputsFromInfo();
      updateAgyInPlace();
      showToast("iPhone push settings saved", { tone: "ok" });
    }
  } catch (e) {
    showToast("Save failed: " + e.message, { tone: "error" });
  } finally {
    agyUi.pushBusy = false;
  }
}

async function sendTestAgyPush() {
  return sendTestAgyApnsPush();
}

function useAgyQuickPrompt(txt) {
  agyUi.promptDraft = txt;
  const inp = document.getElementById("agyPromptInput");
  if (inp) {
    inp.value = txt;
    autoResizeAgyInput(inp);
    inp.focus();
  }
  updateAgyComposerActionOnly();
}

function getAgyRenderContext() {
  const info = agyUi.info || {};
  const available = Boolean(info.available);
  const pendingQ = (agyUi.queue || []).filter((j) => (j.status === "queued" || j.status === "running") && !isBackgroundAgyJob(j)).length;
  const hasVoice = Boolean(
    (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === "function") ||
    window.SpeechRecognition ||
    window.webkitSpeechRecognition
  );
  const hasSpeech = hasVoice;
  const unlocked = isUnlocked();
  const wsListBase = agyUi.workspaces.length ? agyUi.workspaces : [{ name: "pocket-cloud", path: "" }];
  const curWs = agyUi.selectedWorkspace || (wsListBase[0] && wsListBase[0].name) || "workspace";
  const hasCurWs = wsListBase.some((w) => w.name === curWs || (w.path && w.path === curWs));
  const wsList = hasCurWs
    ? wsListBase
    : [
        ...wsListBase,
        {
          name: curWs,
          path: (agyUi.activeSession && agyUi.activeSession.workspace) || curWs,
          isGit: false,
        },
      ];
  const modList = agyUi.models.length ? agyUi.models : [{ id: agyUi.defaultModel, label: agyUi.defaultModel }];
  const curModelId = agyUi.selectedModel || agyUi.defaultModel || "gemini-pro-orchestrator-neon";
  const curModelObj = modList.find((m) => m.id === curModelId);
  const curModelLabel = String((curModelObj && curModelObj.label) || curModelId);
  const shortModel = curModelLabel
    .replace(/^Gemini\s+/i, "")
    .replace(/^Claude\s+/i, "")
    .slice(0, 22);
  const curMode = agyUi.selectedMode || "auto";
  const wsKey = wsList.map((w) => w.name + ":" + (w.isGit ? "1" : "0")).join("|");
  const modKey = modList.map((m) => m.id + ":" + (m.label || "")).join("|");
  const modeKey = "auto|plan|safe";
  const wsOpts = wsList.map((w) =>
    '<option value="' + esc(w.name) + '"' + (curWs === w.name ? " selected" : "") + ">" + esc(w.name) + (w.isGit ? " [git]" : "") + "</option>"
  ).join("");
  const modOpts = modList.map((m) =>
    '<option value="' + esc(m.id) + '"' + (curModelId === m.id ? " selected" : "") + ">" + esc(m.label || m.id) + "</option>"
  ).join("");
  const modeOpts = [
    ["auto", "Auto (Edits/Cmds)"],
    ["plan", "Plan (Read-Only)"],
    ["safe", "Safe (No Shell)"],
  ].map(([v, lbl]) => '<option value="' + v + '"' + (curMode === v ? " selected" : "") + ">" + lbl + "</option>").join("");
  const harnessList = Array.isArray(info.availableHarnesses) && info.availableHarnesses.length
    ? info.availableHarnesses
    : [{ id: "agy", label: "Antigravity (AGY)", installed: available, active: true }];
  const curHarnessId = info.activeHarness || (info.harness && info.harness.id) || "agy";
  const harnessKey = curHarnessId + "|" + harnessList.map((h) => h.id + ":" + (h.installed ? "1" : "0")).join("|");
  const harnessOpts =
    '<option value="auto"' + (curHarnessId === "auto" ? " selected" : "") + ">Auto (first installed)</option>" +
    harnessList.map((h) => {
      const suffix = h.installed ? (h.version ? " (v" + h.version + ")" : "") : " (not installed)";
      return '<option value="' + esc(h.id) + '"' + (curHarnessId === h.id ? " selected" : "") + ">" + esc((h.label || h.id) + suffix) + "</option>";
    }).join("");
  return {
    info,
    available,
    pendingQ,
    hasSpeech,
    unlocked,
    wsList,
    curWs,
    modList,
    curModelId,
    curModelLabel,
    shortModel,
    curMode,
    curHarnessId,
    wsKey,
    modKey,
    modeKey,
    harnessKey,
    wsOpts,
    modOpts,
    modeOpts,
    harnessOpts,
  };
}

function agyQuotaBarClass(remPct) {
  if (remPct == null || Number.isNaN(Number(remPct))) return "bar-blue";
  const n = Number(remPct);
  if (n < 20) return "bar-red";
  if (n < 50) return "bar-amber";
  return "bar-green";
}

function agyQuotaPillClass(remPct) {
  if (remPct == null || Number.isNaN(Number(remPct))) return "pill-blue";
  const n = Number(remPct);
  if (n < 20) return "pill-red";
  if (n < 50) return "pill-amber";
  return "pill-green";
}

function agyQuotaColor(remPct) {
  if (remPct == null || Number.isNaN(Number(remPct))) return "#93c5fd";
  const n = Number(remPct);
  if (n < 20) return "#fca5a5";
  if (n < 50) return "#fde68a";
  return "#86efac";
}

function fmtAgyCountdown(isoStr) {
  if (!isoStr) return "—";
  const targetMs = Date.parse(isoStr);
  if (!Number.isFinite(targetMs)) return "—";
  const diff = targetMs - Date.now();
  if (diff <= 0) return "resetting now";
  const totalMin = Math.floor(diff / 60000);
  if (totalMin < 1) return "<1m";
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return days + "d " + hours + "h";
  if (hours > 0) return hours + "h " + mins + "m";
  return mins + "m";
}

function fmtAgyResetLocal(isoStr) {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function fmtAgyAge(isoStr) {
  if (!isoStr) return "";
  const ms = Date.now() - Date.parse(isoStr);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const sec = Math.floor(ms / 1000);
  if (sec < 10) return "just now";
  if (sec < 60) return sec + "s ago";
  const min = Math.floor(sec / 60);
  if (min < 60) return min + "m ago";
  return Math.floor(min / 60) + "h ago";
}

function matchAgyModelToGroup(modelId, modelLabel, groups) {
  const list = Array.isArray(groups) ? groups : [];
  if (!list.length) return null;
  const fullLbl = String(modelLabel || "").toLowerCase().trim();
  const lblNorm = String(modelLabel || modelId || "").toLowerCase().replace(/\s*\([^)]*\)\s*$/, "").trim();
  const idNorm = String(modelId || "").toLowerCase().trim();
  for (const g of list) {
    const models = Array.isArray(g.models) ? g.models : [];
    for (const gm of models) {
      const gmLow = String(gm || "").toLowerCase().trim();
      if (!gmLow) continue;
      if (
        fullLbl === gmLow ||
        lblNorm === gmLow ||
        (lblNorm && (gmLow.includes(lblNorm) || lblNorm.includes(gmLow))) ||
        (fullLbl && fullLbl.startsWith(gmLow))
      ) {
        return g;
      }
    }
  }
  if (/claude|gpt|opus|sonnet/.test(idNorm + " " + fullLbl)) {
    const g3p = list.find((g) => /claude|gpt/i.test(g.name || ""));
    if (g3p) return g3p;
  }
  if (/gemini|orchestrator/.test(idNorm + " " + fullLbl)) {
    const gGem = list.find((g) => /gemini/i.test(g.name || ""));
    if (gGem) return gGem;
  }
  return list[0] || null;
}

function getAgyGroupBucketSummary(group) {
  if (!group) return { group: null, fiveHour: null, weekly: null, minPct: null };
  const buckets = Array.isArray(group.buckets) ? group.buckets : [];
  const fiveHour = buckets.find((b) => b.window === "5h" || /5\s*h|five\s*hour/i.test((b.id || "") + " " + (b.name || ""))) || null;
  const weekly = buckets.find((b) => b.window === "weekly" || /week/i.test((b.id || "") + " " + (b.name || ""))) || null;
  const pcts = buckets.map((b) => Number(b.remainingPct)).filter((n) => Number.isFinite(n));
  const minPct = pcts.length ? Math.min(...pcts) : null;
  return { group, fiveHour, weekly, minPct };
}

function getActiveAgyUsageSummary(ctx) {
  const u = agyUi.usage;
  const groups = u && Array.isArray(u.groups) ? u.groups : [];
  const group = matchAgyModelToGroup(ctx.curModelId, ctx.curModelLabel, groups);
  return getAgyGroupBucketSummary(group);
}

function renderAgyThinkingHtml(m, isStreaming, forceOpen = false) {
  const thought = String((m && m.thinking) || "").trim();
  const idAttr = isStreaming ? ' id="agyStreamThinking"' : "";
  if (!thought) {
    return isStreaming ? '<details class="agy-thinking-details" id="agyStreamThinking" style="display:none"><summary></summary><div class="agy-thinking-body"></div></details>' : "";
  }
  const openAttr = forceOpen ? " open" : "";
  const summaryTxt = isStreaming ? "Reasoning live&hellip;" : "Reasoning (" + thought.length + " chars)";
  return (
    '<details class="agy-thinking-details"' + idAttr + openAttr + ">" +
      '<summary><span class="agy-tool-dot ' + (isStreaming ? "dot-run" : "dot-ok") + '"></span><span>' + summaryTxt + "</span></summary>" +
      '<div class="agy-thinking-body">' + esc(thought) + "</div>" +
    "</details>"
  );
}

function renderAgyToolsHtml(m, isStreaming) {
  const toolsList = Array.isArray(m && m.tools) ? m.tools : [];
  const idAttr = isStreaming ? ' id="agyStreamTools"' : "";
  if (!toolsList.length) {
    return isStreaming ? '<details class="agy-tools-details" id="agyStreamTools" style="display:none"><summary></summary><div class="agy-tool-list"></div></details>' : "";
  }
  const activeCount = toolsList.filter((t) => !t.state || t.state === "ACTIVE" || t.state === "RUN").length;
  const errCount = toolsList.filter((t) => t.state === "ERROR").length;
  const openAttr = isStreaming ? " open" : "";
  const itemsHtml = toolsList.map((t) => {
    const st = String(t.state || (isStreaming ? "ACTIVE" : "DONE")).toUpperCase();
    const dotCls = st === "ERROR" ? "dot-err" : (st === "ACTIVE" || st === "RUN" ? "dot-run" : "dot-ok");
    return (
      '<div class="agy-tool-item">' +
        '<span class="agy-tool-dot ' + dotCls + '"></span>' +
        '<span class="agy-tool-name">' + esc(t.name) + "</span>" +
        (t.params ? '<span class="agy-tool-params" title="' + esc(t.params) + '">' + esc(t.params) + "</span>" : "") +
        (t.error ? '<span class="agy-tool-err">' + esc(t.error) + "</span>" : "") +
      "</div>"
    );
  }).join("");
  const label = isStreaming
    ? (activeCount ? "Running " + activeCount + " tool" + (activeCount === 1 ? "" : "s") + " (" + toolsList.length + " total)" : "Tools (" + toolsList.length + ")")
    : "Tools used (" + toolsList.length + (errCount ? ", " + errCount + " error" : "") + ")";
  return (
    '<details class="agy-tools-details"' + idAttr + openAttr + ">" +
      '<summary><span>' + esc(label) + '</span><span class="small mono">' + (errCount ? "!" : "&#9662;") + "</span></summary>" +
      '<div class="agy-tool-list">' + itemsHtml + "</div>" +
    "</details>"
  );
}

function renderAgyMessageHtml(m, shortModel) {
  const safeId = esc(m.id || "");
  const msgIdAttr = ' data-msg-id="' + safeId + '"';
  if (m.role === "user") {
    let imgsHtml = "";
    if (Array.isArray(m.images) && m.images.length) {
      imgsHtml = '<div class="agy-msg-images">' +
        m.images.map((im) => {
          const src = im.url || im.data || im.dataUrl || "";
          if (!src) return "";
          const name = im.name || "Attached image";
          return '<img src="' + esc(src) + '" alt="' + esc(name) + '" data-img-title="' + esc(name) + '" class="agy-msg-thumb" onclick="openAgyImageModal(this.src, this.getAttribute(\'data-img-title\'))" title="Click to view full image" />';
        }).join("") +
      "</div>";
    }
    const userAutoEmbeds = (typeof AgyEmbeds !== "undefined" && AgyEmbeds && typeof AgyEmbeds.renderAutoEmbedsHtml === "function")
      ? AgyEmbeds.renderAutoEmbedsHtml(m)
      : "";
    return '<div class="agy-msg-row agy-msg-row-user"' + msgIdAttr + ">" +
      '<div class="agy-msg agy-msg-user">' +
        (m.via === "whisper"
          ? '<div class="small" style="color:#fcd34d;font-weight:700;margin-bottom:4px">&#127908; Whisper Flow</div>'
          : m.via === "even-ai"
            ? '<div class="small" style="color:#34d399;font-weight:700;margin-bottom:4px">&#128083; Even G2 AI</div>'
            : "") +
        imgsHtml +
        (m.text ? '<div style="white-space:pre-wrap">' + esc(m.text) + "</div>" : "") +
        (userAutoEmbeds ? '<div class="agy-embeds-strip-auto">' + userAutoEmbeds + "</div>" : "") +
      "</div>" +
      (m.text && m.id ? '<div class="agy-msg-actions"><button type="button" class="agy-action-btn" onclick="copyAgyMessage(\'' + safeId + '\', this)">Copy</button></div>' : "") +
    "</div>";
  }
  const isStreamingThis = m.status === "streaming";
  const thinkingHtml = renderAgyThinkingHtml(m, isStreamingThis);
  const toolsHtml = renderAgyToolsHtml(m, isStreamingThis);
  const u = m.usage || null;
  const outTok = u && (u.output_tokens || u.candidates_token_count || u.completion_tokens);
  const tokBadge = outTok ? '<span class="small mono" style="color:var(--dim)">' + esc(Number(outTok).toLocaleString()) + " tok</span>" : "";
  const durBadge = m.durationSec != null
    ? '<span class="small mono">' + esc(m.durationSec) + "s</span>"
    : (isStreamingThis ? '<span class="pill pill-blue">Streaming&hellip;</span>' : "");
  const bodyInner = m.text
    ? formatAgyMarkdown(m.text, { streaming: isStreamingThis }) + (isStreamingThis ? '<span class="agy-cursor"></span>' : "")
    : (isStreamingThis ? '<span class="agy-stream-placeholder">Thinking&hellip;<span class="agy-cursor"></span></span>' : "");
  const autoEmbedsHtml = !isStreamingThis && typeof AgyEmbeds !== "undefined" && AgyEmbeds && typeof AgyEmbeds.renderAutoEmbedsHtml === "function"
    ? AgyEmbeds.renderAutoEmbedsHtml(m)
    : "";
  const actionsHtml = !isStreamingThis && m.text && m.id
    ? '<div class="agy-msg-actions">' +
        '<button type="button" class="agy-action-btn" onclick="copyAgyMessage(\'' + safeId + '\', this)">Copy</button>' +
        '<button type="button" class="agy-action-btn" onclick="toggleAgyRawMessage(\'' + safeId + '\', this)">Raw</button>' +
      "</div>"
    : "";
  return '<div class="agy-msg-row agy-msg-row-assistant"' + msgIdAttr + ">" +
    '<div class="agy-msg agy-msg-assistant">' +
      '<div class="agy-msg-head">' +
        '<span class="small" style="color:#5eead4;font-weight:700">&#10022; Polly (AGY) &middot; ' + esc(m.model || shortModel) + "</span>" +
        '<span class="agy-msg-meta">' + tokBadge + durBadge + "</span>" +
      "</div>" +
      thinkingHtml +
      toolsHtml +
      '<div class="agy-msg-content"' + (isStreamingThis ? ' id="agyStreamBody"' : "") + ">" + bodyInner + "</div>" +
      (autoEmbedsHtml ? '<div class="agy-embeds-strip-auto">' + autoEmbedsHtml + "</div>" : "") +
      (m.error ? '<div class="small" style="color:#fca5a5;margin-top:8px">' + esc(m.error) + "</div>" : "") +
      actionsHtml +
    "</div>" +
  "</div>";
}

function renderAgyChatLogInnerHtml(ctx) {
  const msgs = (agyUi.activeSession && agyUi.activeSession.messages) || [];
  if (msgs.length) {
    return msgs.map((m) => renderAgyMessageHtml(m, ctx.shortModel)).join("");
  }
  return '<div class="agy-empty">' +
    '<div class="agy-empty-icon">&#10022;</div>' +
    '<div style="font-weight:800;font-size:1.05rem">Ready to code in ' + esc(ctx.curWs) + '</div>' +
    '<div class="small">Full repo coding, git, and cluster ops when mentioned &mdash; streaming from <strong>' + esc(ctx.info.activeHost || "workstation") + '</strong>.</div>' +
    '<div class="agy-quick-chips">' +
      '<button type="button" class="agy-quick-chip" onclick="useAgyQuickPrompt(\'Check git status and recent changes in this repo\')">Git status</button>' +
      '<button type="button" class="agy-quick-chip" onclick="useAgyQuickPrompt(\'Explain the architecture of this repo\')">Explain repo</button>' +
      '<button type="button" class="agy-quick-chip" onclick="useAgyQuickPrompt(\'Review the code for bugs or regressions\')">Find bugs</button>' +
      '<button type="button" class="agy-quick-chip" onclick="useAgyQuickPrompt(\'Give a quick health summary of Pocket Cloud and all 8 nodes\')">Cluster health</button>' +
    '</div>' +
  '</div>';
}

function agyStatusStyle(s) {
  const isErr = s.attentionKind === "error" || s.attentionKind === "permission";
  if (s.needsAttention) {
    return {
      cardCls: isErr ? "state-error" : "state-attention",
      dotCls: isErr ? "agy-dot-red" : "agy-dot-amber",
      pillCls: isErr ? "pill-red" : "pill-amber",
    };
  }
  if (s.runStatus === "running") {
    return {
      cardCls: "state-running",
      dotCls: "agy-dot-blue",
      pillCls: "pill-blue",
    };
  }
  return {
    cardCls: "",
    dotCls: s.runStatus === "done" ? "agy-dot-green" : "agy-dot-dim",
    pillCls: "",
  };
}

function setAgyDashFilter(filter) {
  agyUi.dashFilter = agyUi.dashFilter === filter && filter !== "all" ? "all" : filter;
  updateAgyInPlace();
}

function openAgyDashWithFilter(filter) {
  agyUi.dashFilter = filter || "all";
  agyUi.subTab = "sessions";
  agyUi.mobToolsOpen = false;
  updateAgyInPlace();
}

function toggleAgyMobTools(force) {
  agyUi.mobToolsOpen = typeof force === "boolean" ? force : !agyUi.mobToolsOpen;
  const shell = document.getElementById("agyShell");
  if (shell) shell.classList.toggle("agy-mob-tools-open", agyUi.mobToolsOpen);
  const btn = document.getElementById("agyMobToolsBtn");
  if (btn) {
    btn.classList.toggle("active", agyUi.mobToolsOpen);
    btn.setAttribute("aria-expanded", agyUi.mobToolsOpen ? "true" : "false");
  }
}

function renderAgyMobToolsSvg(pendingQ) {
  return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="19" cy="12" r="1.4" fill="currentColor"/></svg>' +
    (pendingQ > 0 ? '<span class="agy-mob-q-dot" aria-hidden="true"></span>' : '');
}

function renderAgyGearSvg() {
  return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>';
}

function renderAgyMobDashBtnState(visibleSorted) {
  const list = Array.isArray(visibleSorted) ? visibleSorted : getSortedAgySessions();
  const total = list.length;
  const att = list.filter((s) => s.needsAttention);
  const attCount = att.length;
  const errCount = att.filter((s) => s.attentionKind === "error" || s.attentionKind === "permission").length;
  const runCount = list.filter((s) => !s.needsAttention && s.runStatus === "running").length;
  const stateCls = errCount > 0 ? " err" : (attCount > 0 ? " warn" : (runCount > 0 ? " working" : ""));
  const dotHtml = errCount > 0
    ? '<span class="agy-dot-sm agy-dot-red"></span>'
    : (attCount > 0 ? '<span class="agy-dot-sm agy-dot-amber"></span>' : (runCount > 0 ? '<span class="agy-dot-sm agy-dot-blue"></span>' : ''));
  const iconHtml = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="14" y2="18"/></svg>';
  const label = attCount > 0 ? (attCount + "!") : String(total);
  return {
    cls: "agy-mob-dash-btn" + stateCls,
    html: iconHtml + dotHtml + '<span>' + esc(label) + '</span>',
    title: "Sessions & Dashboard (" + total + (attCount ? ", " + attCount + " need attention" : (runCount ? ", " + runCount + " running" : "")) + ")",
  };
}

function renderAgyMobCtxInnerHtml(ctx) {
  return '<span class="dot-sm ' + (ctx.available ? "" : "dot-amber") + '"></span>' +
    '<span class="agy-mob-ctx-ws">' + esc(ctx.curWs) + '</span>' +
    '<span class="agy-ctx-pill-sep">&middot;</span>' +
    '<span class="agy-mob-ctx-mod">' + esc(ctx.shortModel) + '</span>';
}

function renderAgyHostMetaInnerHtml(ctx) {
  const info = ctx.info || {};
  const available = ctx.available;
  const harnessName = info.harness && info.harness.id && info.harness.id !== "agy"
    ? (info.harness.label || info.harness.id) + " • "
    : "";
  return '<span class="pill ' + (available ? "pill-green" : "pill-amber") + '">' +
    '<span class="dot ' + (available ? "" : "dot-amber") + '"></span>' +
    (available ? esc(harnessName + (info.activeHost || "workstation") + (info.agyVersion ? " • v" + info.agyVersion : "")) : "No Online AGY Host") +
  '</span>' +
  (info.servedVia && info.activeHost && info.servedVia !== info.activeHost ? ' <span class="pill pill-blue">via ' + esc(info.servedVia) + '</span>' : '');
}

function renderAgySettingsUsageMetaHtml(ctx) {
  const sum = getActiveAgyUsageSummary(ctx);
  if (!sum.group || (!sum.fiveHour && !sum.weekly && sum.minPct == null)) {
    return '<button type="button" class="agy-settings-usage-btn pill pill-blue" onclick="closeAgySettings();setAgySubTab(\'usage\')">View /usage quotas &rarr;</button>';
  }
  const bits = [];
  if (sum.fiveHour) bits.push(sum.fiveHour.remainingPct + "% 5h");
  if (sum.weekly) bits.push(sum.weekly.remainingPct + "% wk");
  if (!bits.length && sum.minPct != null) bits.push(sum.minPct + "% left");
  return '<button type="button" class="agy-settings-usage-btn pill ' + agyQuotaPillClass(sum.minPct) + '" onclick="closeAgySettings();setAgySubTab(\'usage\')">' +
    '<span>' + esc(bits.join(" · ")) + '</span>' +
    '<span style="opacity:0.8">Usage &rarr;</span>' +
  '</button>';
}

function renderAgyBellSvg(enabled) {
  return enabled
    ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>'
    : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13.73 21a2 2 0 0 1-3.46 0"/><path d="M18.63 13A17.89 17.89 0 0 1 18 8"/><path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14"/><path d="M18 8a6 6 0 0 0-9.33-5"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
}

function hasActiveAgyTickerSessions() {
  return getSortedAgySessions().some((s) => s.needsAttention || s.runStatus === "running");
}

function getAgyHarnessShortLabel(ctx) {
  const info = (ctx && ctx.info) || agyUi.info || {};
  const id = String((info.harness && info.harness.id) || info.activeHarness || "agy").toLowerCase();
  if (id === "claude") return "Claude";
  if (id === "codex") return "Codex";
  if (id === "agy") return "AGY";
  return (info.harness && info.harness.label) || id.toUpperCase();
}

function renderAgyCtxPillInnerHtml(ctx) {
  const modeShort = ctx.curMode === "auto" ? "Auto" : (ctx.curMode === "plan" ? "Plan" : "Safe");
  const hLabel = getAgyHarnessShortLabel(ctx);
  return '<span class="dot-sm ' + (ctx.available ? "" : "dot-amber") + '"></span>' +
    '<span class="agy-ctx-pill-mod" style="color:#5eead4;font-weight:700">' + esc(hLabel) + '</span>' +
    '<span class="agy-ctx-pill-sep">&middot;</span>' +
    '<span class="agy-ctx-pill-ws">' + esc(ctx.curWs) + '</span>' +
    '<span class="agy-ctx-pill-sep">&middot;</span>' +
    '<span class="agy-ctx-pill-mod">' + esc(ctx.shortModel) + '</span>' +
    '<span class="agy-ctx-pill-sep hide-compact">&middot;</span>' +
    '<span class="hide-compact">' + esc(modeShort) + '</span>' +
    '<span style="color:var(--muted);flex-shrink:0;margin-left:1px">&#9662;</span>';
}

function getAgyCtxPillTitle(ctx) {
  const hostLabel = ctx.available ? (ctx.info.activeHost || "workstation") : "Offline";
  return getAgyHarnessShortLabel(ctx) + " · " + ctx.curWs + " · " + ctx.curModelLabel + " · " + ctx.curMode + " (" + hostLabel + ") — Click to change";
}

function renderAgyDashboardHtml() {
  if (agyUi.subTab !== "chat") return "";
  const sorted = getSortedAgySessions();
  const att = sorted.filter((s) => s.needsAttention);
  const running = sorted.filter((s) => !s.needsAttention && s.runStatus === "running");
  const attCount = att.length;
  const errCount = att.filter((s) => s.attentionKind === "error" || s.attentionKind === "permission").length;
  const runCount = running.length;
  if (!attCount && !runCount) return "";

  const activeId = agyUi.activeSession && agyUi.activeSession.id ? agyUi.activeSession.id : "";
  let statusPillHtml = "";
  if (attCount > 0) {
    statusPillHtml = '<button type="button" class="agy-ticker-pill ' + (errCount > 0 ? "err" : "warn") + '" onclick="openAgyDashWithFilter(\'attention\')">' +
      '<span class="agy-dot-sm ' + (errCount > 0 ? "agy-dot-red" : "agy-dot-amber") + '"></span>' +
      attCount + ' need you</button>';
  } else {
    statusPillHtml = '<button type="button" class="agy-ticker-pill working" onclick="openAgyDashWithFilter(\'running\')">' +
      '<span class="agy-dot-sm agy-dot-blue"></span>' +
      runCount + ' working</button>';
  }

  const highlightList = [...att, ...running].slice(0, 6);
  const trackHtml = highlightList.map((s) => {
    const st = agyStatusStyle(s);
    const isAct = activeId === s.id;
    return '<button type="button" class="agy-ticker-chip ' + st.cardCls + (isAct ? " active" : "") + '" title="' + esc(s.attentionLabel + ": " + s.title) + '" onclick="selectAgySession(\'' + esc(s.id) + '\')">' +
      '<span class="agy-dot-sm ' + st.dotCls + '"></span>' +
      '<span class="agy-ticker-chip-title">' + esc(s.title) + '</span>' +
    '</button>';
  }).join("");

  return statusPillHtml +
    '<div class="agy-ticker-track">' + trackHtml + '</div>';
}

async function setDefaultAgySession(sessionId, currentlyDefault) {
  if (!sessionId) return;
  const enable = !currentlyDefault;
  try {
    const res = await apiAuthFetch("/api/agy/sessions/" + encodeURIComponent(sessionId) + "/default", "POST", { enabled: enable });
    agyUi.defaultSessionId = res.defaultSessionId || null;
    for (const s of agyUi.sessions || []) {
      if (s) s.isDefault = Boolean(agyUi.defaultSessionId && s.id === agyUi.defaultSessionId);
    }
    if (agyUi.activeSession) {
      agyUi.activeSession.isDefault = Boolean(agyUi.defaultSessionId && agyUi.activeSession.id === agyUi.defaultSessionId);
    }
    if (document.getElementById("agyShell")) updateAgyInPlace();
    showToast(enable ? "Pinned as default work session (Whisper Flow & Even AI)" : "Default work session cleared", { tone: "ok" });
  } catch (err) {
    showToast("Failed setting default session: " + err.message, { tone: "err" });
  }
}

function renderAgySidebarItemsHtml() {
  const sorted = getSortedAgySessions();
  const bgCount = (agyUi.sessions || []).filter((s) => !isUserHiddenAgySession(s) && isBackgroundAgySession(s)).length;
  const bgToggleHtml = bgCount
    ? '<div class="agy-side-bg-wrap"><button type="button" class="agy-dash-pill' +
      (agyUi.showBackground ? " ok" : "") +
      '" onclick="toggleAgyBackgroundSessions()">' +
      (agyUi.showBackground ? "Hide background (" + bgCount + ")" : "Background (" + bgCount + ")") +
      "</button></div>"
    : "";
  const itemsHtml = sorted.length ? sorted.map((s) => {
    const isAct = agyUi.activeSession && agyUi.activeSession.id === s.id;
    const isDef = Boolean(s.isDefault || (agyUi.defaultSessionId && agyUi.defaultSessionId === s.id));
    const st = agyStatusStyle(s);
    const subLine = (s.needsAttention || s.runStatus === "running") && s.attentionSnippet
      ? s.attentionSnippet
      : ((s.workspaceName || "") + " • " + (s.messageCount || 0) + "m");
    return '<div class="agy-side-item ' + st.cardCls + (isAct ? " active" : "") + '" onclick="selectAgySession(\'' + esc(s.id) + '\')">' +
      '<div class="row" style="justify-content:space-between;align-items:center;flex-wrap:nowrap;gap:4px">' +
        '<div class="row" style="gap:5px;flex-wrap:nowrap;min-width:0;flex:1">' +
          '<span class="agy-dot-sm ' + st.dotCls + '"></span>' +
          (isDef ? '<span style="color:#fbbf24;font-size:0.75rem;flex-shrink:0" title="Default work session">&#9733;</span>' : '') +
          '<div style="font-weight:700;font-size:0.82rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1">' + esc(s.title) + '</div>' +
        '</div>' +
        '<button type="button" class="agy-side-act" style="' + (isDef ? "color:#fbbf24" : "") + '" title="' + (isDef ? "Unset default work session" : "Set as default work session") + '" onclick="event.stopPropagation();setDefaultAgySession(\'' + esc(s.id) + '\',' + (isDef ? "true" : "false") + ')">' + (isDef ? "&#9733;" : "&#9734;") + '</button>' +
        (s.runStatus !== "running"
          ? '<button type="button" class="agy-side-act" title="' + (s.needsAttention ? "Mark seen" : "Flag") + '" onclick="event.stopPropagation();toggleAgySessionFlag(\'' + esc(s.id) + '\',' + (s.needsAttention ? "true" : "false") + ')">' + (s.needsAttention ? "&#10003;" : "&#9873;") + '</button>'
          : '') +
        '<button type="button" class="btn-sm btn-ghost agy-side-act" title="Hide session" aria-label="Hide session" onclick="event.stopPropagation();deleteAgySession(\'' + esc(s.id) + '\')">&times;</button>' +
      '</div>' +
      '<div class="small" style="margin-top:2px;font-size:0.7rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:' + (s.needsAttention ? "#fde68a" : s.runStatus === "running" ? "#93c5fd" : "var(--muted)") + '">' +
        (s.needsAttention || s.runStatus === "running" ? '<strong>' + esc(s.attentionLabel) + ':</strong> ' : '') + esc(subLine) +
      '</div>' +
    '</div>';
  }).join("") : '<div class="small">No sessions yet.</div>';
  return itemsHtml + bgToggleHtml;
}

function renderAgySessionDashRow(s, searchQuery = "") {
  const st = agyStatusStyle(s);
  const isHidden = isUserHiddenAgySession(s);
  const isAct = agyUi.activeSession && agyUi.activeSession.id === s.id;
  const isDef = !isHidden && Boolean(s.isDefault || (agyUi.defaultSessionId && agyUi.defaultSessionId === s.id));
  const timeLbl = s.runStatus === "running"
    ? (fmtAgyAge(s.runStartedAt || s.updatedAt) || "live").replace(" ago", "")
    : (fmtAgyAge(isHidden ? (s.hiddenAt || s.updatedAt) : (s.lastCompletedAt || s.updatedAt)) || "");
  const openLabel = s.runStatus === "running" ? "Watch live" : "Open";
  const labelClr = isHidden ? "var(--muted)" : (s.needsAttention ? (st.cardCls === "state-error" ? "#fca5a5" : "#fde68a") : (s.runStatus === "running" ? "#93c5fd" : "var(--muted)"));
  const q = String(searchQuery || "").trim();
  const titleHtml = q ? highlightAgySearchText(s.title, q) : esc(s.title);
  const previewText = q
    ? (s.matchSnippet || s.attentionSnippet || s.lastMessagePreview || "")
    : (s.attentionSnippet || "");
  const previewHtml = previewText ? (q ? highlightAgySearchText(previewText, q) : esc(previewText)) : "";
  const matchTagHtml = q && s.matchSource === "message"
    ? '<span class="pill agy-match-tag">Matched in chat</span>'
    : "";
  const actionsHtml = isHidden
    ? '<button type="button" class="agy-dcard-btn" onclick="event.stopPropagation();selectAgySession(\'' + esc(s.id) + '\')">' + openLabel + '</button>' +
      '<button type="button" class="agy-dcard-btn agy-dcard-restore-btn" title="Restore session to list" onclick="event.stopPropagation();restoreAgySession(\'' + esc(s.id) + '\')">Restore</button>'
    : '<button type="button" class="agy-dcard-btn" onclick="event.stopPropagation();selectAgySession(\'' + esc(s.id) + '\')">' + openLabel + '</button>' +
      '<button type="button" class="agy-dcard-ico" style="' + (isDef ? "color:#fbbf24;border-color:rgba(251,191,36,0.5)" : "") + '" title="' + (isDef ? "Unset default work session" : "Set as default work session") + '" onclick="event.stopPropagation();setDefaultAgySession(\'' + esc(s.id) + '\',' + (isDef ? "true" : "false") + ')">' + (isDef ? "&#9733;" : "&#9734;") + '</button>' +
      (s.runStatus !== "running"
        ? '<button type="button" class="agy-dcard-ico" title="' + (s.needsAttention ? "Mark seen" : "Flag") + '" onclick="event.stopPropagation();toggleAgySessionFlag(\'' + esc(s.id) + '\',' + (s.needsAttention ? "true" : "false") + ')">' + (s.needsAttention ? "&#10003;" : "&#9873;") + '</button>'
        : '') +
      '<button type="button" class="agy-dcard-ico" title="Hide session" aria-label="Hide session" onclick="event.stopPropagation();deleteAgySession(\'' + esc(s.id) + '\')">&times;</button>';
  return '<div class="agy-dcard ' + (isHidden ? "state-hidden" : st.cardCls) + (isAct ? " active" : "") + '" onclick="selectAgySession(\'' + esc(s.id) + '\')">' +
    '<div class="agy-dcard-top">' +
      '<div class="row" style="gap:6px;flex-wrap:nowrap;min-width:0">' +
        '<span class="agy-dot-sm ' + (isHidden ? "agy-dot-dim" : st.dotCls) + '"></span>' +
        (isHidden
          ? '<span class="pill agy-hidden-pill">Hidden</span>'
          : '<span style="font-size:0.74rem;font-weight:700;color:' + labelClr + ';white-space:nowrap">' + esc(s.attentionLabel) + '</span>') +
        (isDef ? '<span class="pill pill-amber" style="padding:1px 6px;font-size:0.66rem">&#9733; Default</span>' : '') +
        matchTagHtml +
      '</div>' +
      (timeLbl ? '<span class="small mono" style="font-size:0.7rem;color:var(--dim);white-space:nowrap">' + esc(timeLbl) + '</span>' : '') +
    '</div>' +
    '<div class="agy-dcard-title">' + titleHtml + '</div>' +
    (previewHtml ? '<div class="agy-dcard-preview">' + previewHtml + '</div>' : '') +
    '<div class="agy-dcard-foot">' +
      '<span class="agy-dcard-meta mono">' + esc(s.workspaceName || "") + ' &bull; ' + esc(s.messageCount || 0) + 'm</span>' +
      '<div class="agy-dcard-actions">' + actionsHtml + '</div>' +
    '</div>' +
  '</div>';
}

function renderAgySessionsListHtml() {
  const rawQuery = String(agyUi.sessionSearchQuery || "").trim();
  const bgCount = (agyUi.sessions || []).filter((s) => !isUserHiddenAgySession(s) && isBackgroundAgySession(s)).length;
  const hiddenList = getSortedAgySessions({ onlyHidden: true });
  const hiddenCount = hiddenList.length;

  if (rawQuery) {
    const matches = getAgySessionSearchMatches(rawQuery);
    const hiddenMatches = matches.filter(isUserHiddenAgySession).length;
    const statusText = matches.length + " match" + (matches.length === 1 ? "" : "es") +
      (hiddenMatches ? " (" + hiddenMatches + " hidden)" : "") +
      (agyUi.sessionSearchLoading ? " • Searching messages..." : "");
    const metaBar = '<div class="agy-search-meta-bar">' +
      '<span class="small agy-search-meta-text">' + esc(statusText) + '</span>' +
      '<div class="row agy-search-meta-actions">' +
        (bgCount ? '<button type="button" class="agy-dash-pill ' + (agyUi.showBackground ? "ok" : "") + '" onclick="toggleAgyBackgroundSessions()">' + (agyUi.showBackground ? "Hide background (" + bgCount + ")" : "Background (" + bgCount + ")") + '</button>' : '') +
        '<button type="button" class="agy-dash-pill" onclick="clearAgySessionSearch()">Clear</button>' +
      '</div>' +
    '</div>';
    if (!matches.length) {
      return metaBar + '<div class="card"><div class="small">' +
        (agyUi.sessionSearchLoading
          ? 'Searching titles and full message history for "' + esc(rawQuery) + '"...'
          : 'No sessions matched "' + esc(rawQuery) + '".') +
      '</div></div>';
    }
    return metaBar + '<div class="agy-dash-grid">' + matches.map((s) => renderAgySessionDashRow(s, rawQuery)).join("") + '</div>';
  }

  const sorted = getSortedAgySessions();
  const att = sorted.filter((s) => s.needsAttention);
  const running = sorted.filter((s) => !s.needsAttention && s.runStatus === "running");
  const caughtUp = sorted.filter((s) => !s.needsAttention && s.runStatus !== "running");
  const errCount = att.filter((s) => s.attentionKind === "error" || s.attentionKind === "permission").length;
  const filter = agyUi.dashFilter || "all";
  const defSession = sorted.find((s) => s.isDefault || (agyUi.defaultSessionId && s.id === agyUi.defaultSessionId)) || null;

  const kpis = '<div class="agy-dash-kpis">' +
    '<button type="button" class="agy-dash-kpi ' + (att.length ? (errCount ? "err" : "warn") : "") + (filter === "attention" ? " active" : "") + '" onclick="setAgyDashFilter(\'attention\')">' +
      '<div class="agy-kpi-top"><span class="agy-kpi-val" style="color:' + (att.length ? (errCount ? "#fca5a5" : "#fde68a") : "#f8fafc") + '">' + att.length + '</span><span class="agy-dot-sm ' + (att.length ? (errCount ? "agy-dot-red" : "agy-dot-amber") : "agy-dot-dim") + '"></span></div>' +
      '<div class="agy-kpi-lbl">Needs you</div>' +
    '</button>' +
    '<button type="button" class="agy-dash-kpi ' + (running.length ? "working" : "") + (filter === "running" ? " active" : "") + '" onclick="setAgyDashFilter(\'running\')">' +
      '<div class="agy-kpi-top"><span class="agy-kpi-val" style="color:' + (running.length ? "#93c5fd" : "#f8fafc") + '">' + running.length + '</span><span class="agy-dot-sm ' + (running.length ? "agy-dot-blue" : "agy-dot-dim") + '"></span></div>' +
      '<div class="agy-kpi-lbl">Working</div>' +
    '</button>' +
    '<button type="button" class="agy-dash-kpi ' + (filter === "all" ? "active" : "") + '" onclick="setAgyDashFilter(\'all\')">' +
      '<div class="agy-kpi-top"><span class="agy-kpi-val">' + sorted.length + '</span><span class="agy-dot-sm agy-dot-green"></span></div>' +
      '<div class="agy-kpi-lbl">All chats</div>' +
    '</button>' +
  '</div>';

  const bar = '<div class="agy-dash-bar">' +
    '<div class="row" style="gap:8px">' +
      '<span class="small" style="color:var(--muted)">' +
        (filter === "hidden" ? "Showing hidden sessions (search also includes them)" : filter === "attention" ? "Showing sessions needing your thoughts" : filter === "running" ? "Showing live running sessions" : "Prioritized by what needs your thoughts") +
      '</span>' +
      (defSession
        ? '<button type="button" class="agy-dash-pill warn" onclick="selectAgySession(\'' + esc(defSession.id) + '\')">&#9733; Default: ' + esc(defSession.title.slice(0, 32)) + '</button>'
        : '<span class="small" style="color:var(--dim)">Tap &#9734; on a chat to pin as default work session</span>') +
    '</div>' +
    '<div class="row" style="gap:6px">' +
      (att.length ? '<button type="button" class="agy-dash-pill warn" onclick="ackAllAgySessions()">Mark all seen</button>' : '') +
      (hiddenCount ? '<button type="button" class="agy-dash-pill ' + (filter === "hidden" ? "ok" : "") + '" onclick="setAgyDashFilter(\'hidden\')">Hidden (' + hiddenCount + ')</button>' : '') +
      (bgCount ? '<button type="button" class="agy-dash-pill ' + (agyUi.showBackground ? "ok" : "") + '" onclick="toggleAgyBackgroundSessions()">' + (agyUi.showBackground ? "Hide background (" + bgCount + ")" : "Background (" + bgCount + ")") + '</button>' : '') +
      '<button type="button" class="agy-dash-pill ' + (agyUi.notifyEnabled ? "ok" : "") + '" onclick="toggleAgyAlerts()">' + (agyUi.notifyEnabled ? "Alerts: On" : "Alerts: Off") + '</button>' +
      '<button type="button" class="agy-dash-pill ok" onclick="openAgySettings()">Harness: ' + esc(getAgyHarnessShortLabel()) + '</button>' +
      '<button type="button" class="agy-dash-pill ' + (agyUi.info && agyUi.info.push && agyUi.info.push.enabled && agyUi.info.push.topic ? "ok" : "") + '" onclick="openAgySettings()">iPhone Push</button>' +
    '</div>' +
  '</div>';

  if (filter === "hidden") {
    if (!hiddenList.length) {
      return kpis + bar + '<div class="card"><div class="small">No hidden sessions.</div></div>';
    }
    return kpis + bar +
      '<div class="agy-dash-section-hd"><span>Hidden Sessions (' + hiddenList.length + ')</span></div>' +
      '<div class="agy-dash-grid">' + hiddenList.map((s) => renderAgySessionDashRow(s, "")).join("") + '</div>';
  }

  if (!sorted.length) {
    return kpis + bar + '<div class="card"><div class="small">' +
      (hiddenCount
        ? 'No visible sessions. ' + hiddenCount + ' hidden session' + (hiddenCount === 1 ? "" : "s") + ' can be found via search or the Hidden filter above.'
        : 'No saved AGY conversations yet. Start chatting in the Chat tab!') +
    '</div></div>';
  }

  const sections = [];
  if (filter === "all" || filter === "attention") {
    if (att.length) {
      sections.push('<div class="agy-dash-section-hd"><span style="color:#fde68a">Needs Your Thoughts (' + att.length + ')</span></div>' +
        '<div class="agy-dash-grid">' + att.map((s) => renderAgySessionDashRow(s, "")).join("") + '</div>');
    } else if (filter === "attention") {
      sections.push('<div class="card"><div class="small">Nothing needs your thoughts right now &mdash; all caught up.</div></div>');
    }
  }
  if (filter === "all" || filter === "running") {
    if (running.length) {
      sections.push('<div class="agy-dash-section-hd"><span style="color:#93c5fd">Working Live (' + running.length + ')</span></div>' +
        '<div class="agy-dash-grid">' + running.map((s) => renderAgySessionDashRow(s, "")).join("") + '</div>');
    } else if (filter === "running") {
      sections.push('<div class="card"><div class="small">No sessions currently running.</div></div>');
    }
  }
  if (filter === "all" && caughtUp.length) {
    sections.push('<div class="agy-dash-section-hd"><span>Caught Up (' + caughtUp.length + ')</span></div>' +
      '<div class="agy-dash-grid">' + caughtUp.map((s) => renderAgySessionDashRow(s, "")).join("") + '</div>');
  }
  return kpis + bar + sections.join("");
}

function renderAgyQueueListHtml() {
  const qJobs = getVisibleAgyQueueJobs();
  const bgQCount = (agyUi.queue || []).filter(isBackgroundAgyJob).length;
  const bgToggleHtml = bgQCount
    ? '<div class="agy-side-bg-wrap"><button type="button" class="agy-dash-pill' +
      (agyUi.showBackground ? " ok" : "") +
      '" onclick="toggleAgyBackgroundSessions()">' +
      (agyUi.showBackground ? "Hide background (" + bgQCount + ")" : "Background (" + bgQCount + ")") +
      "</button></div>"
    : "";
  const listHtml = qJobs.length ? qJobs.map((j) => {
    const pCls = j.status === "done" ? "pill-green" : j.status === "running" ? "pill-blue" : j.status === "error" ? "pill-red" : "pill-amber";
    return '<div class="mob-item" style="margin-bottom:8px">' +
      '<div class="row" style="justify-content:space-between">' +
        '<strong>' + esc(j.title) + '</strong>' +
        '<div class="row">' +
          '<span class="pill ' + pCls + '">' + esc((j.status || "queued").toUpperCase()) + '</span>' +
          (j.sessionId ? '<button type="button" class="btn-sm btn-primary" onclick="selectAgySession(\'' + esc(j.sessionId) + '\')">Open chat</button>' : '') +
          '<button type="button" class="btn-sm btn-ghost" onclick="cancelAgyJob(\'' + esc(j.id) + '\')">' + (j.status === "running" ? "Stop" : "Remove") + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="small mono" style="margin-top:4px">' + esc(j.workspaceName || "") + ' &bull; ' + esc(j.mode || "plan") + ' &bull; ' + esc(j.model || "") + (j.durationSec != null ? ' &bull; ' + esc(j.durationSec) + 's' : '') + '</div>' +
      (j.resultPreview ? '<div class="small" style="margin-top:6px;color:#cbd5e1;white-space:pre-wrap">' + esc(j.resultPreview) + '</div>' : '') +
      (j.error ? '<div class="small" style="margin-top:6px;color:#fca5a5">' + esc(j.error) + '</div>' : '') +
    '</div>';
  }).join("") : '<div class="small">Queue is empty. Enqueue a task from here or via CLI/MCP.</div>';
  return listHtml + bgToggleHtml;
}

function getAgyActiveSessionTokenTotals() {
  const msgs = (agyUi.activeSession && Array.isArray(agyUi.activeSession.messages)) ? agyUi.activeSession.messages : [];
  const totals = { count: 0, input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0 };
  for (const m of msgs) {
    const u = m && m.usage;
    if (!u || !(Number(u.total_tokens) > 0)) continue;
    totals.count += 1;
    totals.input += Number(u.input_tokens) || 0;
    totals.output += Number(u.output_tokens) || 0;
    totals.thinking += Number(u.thinking_tokens) || 0;
    totals.cacheRead += Number(u.cache_read_tokens) || 0;
    totals.total += Number(u.total_tokens) || 0;
  }
  return totals;
}

function renderAgyUsagePillInner(ctx) {
  const sum = getActiveAgyUsageSummary(ctx);
  if (!sum.group) {
    return {
      cls: "pill agy-usage-pill hide-mobile " + (agyUi.usageError ? "pill-amber" : "pill-blue"),
      html: agyUi.usageLoading ? "Usage..." : "Usage",
      title: agyUi.usageError ? ("Usage error: " + agyUi.usageError) : "Open AGY /usage budget",
    };
  }
  const parts = [];
  const tips = [sum.group.name];
  if (sum.fiveHour) {
    parts.push(sum.fiveHour.remainingPct + "% 5h");
    const unused5h = Number(sum.fiveHour.remainingPct) >= 100 && !String(sum.fiveHour.description || "").trim();
    tips.push(unused5h ? "5h window full (starts on first use)" : ("5h resets in " + fmtAgyCountdown(sum.fiveHour.resetTime)));
  }
  if (sum.weekly) {
    parts.push(sum.weekly.remainingPct + "% wk");
    tips.push("Weekly resets in " + fmtAgyCountdown(sum.weekly.resetTime));
  }
  if (!parts.length && sum.minPct != null) {
    parts.push(sum.minPct + "% left");
  }
  return {
    cls: "pill agy-usage-pill hide-mobile " + agyQuotaPillClass(sum.minPct),
    html: parts.join(" &middot; ") || "Usage",
    title: tips.join(" | "),
  };
}

function renderAgyCtxBarInnerHtml(ctx) {
  const sum = getActiveAgyUsageSummary(ctx);
  let budgetSnippet = "";
  if (sum.group && (sum.fiveHour || sum.weekly)) {
    const bits = [];
    if (sum.fiveHour) bits.push(sum.fiveHour.remainingPct + "% 5h");
    if (sum.weekly) bits.push(sum.weekly.remainingPct + "% wk");
    budgetSnippet = ' &middot; <span style="color:' + agyQuotaColor(sum.minPct) + ';font-weight:700">' + esc(bits.join(" / ")) + '</span>';
  }
  return '<span class="dot ' + (ctx.available ? "" : "dot-amber") + '" style="display:inline-block;vertical-align:middle;margin-right:6px"></span>' +
    '<strong>' + esc(ctx.curWs) + '</strong> &middot; ' + esc(ctx.shortModel) + ' &middot; ' + esc(ctx.curMode) + budgetSnippet;
}

function renderAgySidebarUsageHtml(ctx) {
  const u = agyUi.usage;
  const groups = u && Array.isArray(u.groups) ? u.groups : [];
  const activeGroup = matchAgyModelToGroup(ctx.curModelId, ctx.curModelLabel, groups);
  const header =
    '<div class="row" style="justify-content:space-between;align-items:center">' +
      '<span class="label">Budget (/usage)</span>' +
      '<button type="button" class="btn-sm btn-ghost" style="padding:1px 7px;min-height:22px;font-size:0.72rem" title="Refresh /usage" onclick="event.stopPropagation();fetchAgyUsage(true)" ' + (agyUi.usageLoading ? "disabled" : "") + '>' + (agyUi.usageLoading ? "..." : "&#8635;") + '</button>' +
    '</div>';
  if (!groups.length) {
    const msg = agyUi.usageLoading
      ? "Loading quotas..."
      : (agyUi.usageError || (ctx.available ? "Click Usage tab to load" : "No online AGY host"));
    return header + '<button type="button" class="agy-side-usage-item" onclick="setAgySubTab(\'usage\')"><div class="small" style="margin-top:0">' + esc(msg) + '</div></button>';
  }
  const items = groups.map((g) => {
    const sum = getAgyGroupBucketSummary(g);
    const isAct = activeGroup && activeGroup.name === g.name;
    const shortName = String(g.name || "")
      .replace(/\s+models$/i, "")
      .replace(/^Claude and GPT/i, "Claude & GPT");
    const pct = sum.minPct != null ? sum.minPct : 0;
    const stats = [];
    if (sum.fiveHour) stats.push("5h " + sum.fiveHour.remainingPct + "%");
    if (sum.weekly) stats.push("wk " + sum.weekly.remainingPct + "%");
    return '<button type="button" class="agy-side-usage-item' + (isAct ? " active-group" : "") + '" onclick="setAgySubTab(\'usage\')">' +
      '<div class="row" style="justify-content:space-between;align-items:center;gap:4px;flex-wrap:nowrap">' +
        '<span style="font-size:0.76rem;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
          (isAct ? '<span style="color:#5eead4">&#9679; </span>' : '') + esc(shortName) +
        '</span>' +
        '<span class="mono" style="font-size:0.72rem;font-weight:700;color:' + agyQuotaColor(sum.minPct) + ';white-space:nowrap">' + esc(stats.join(" · ") || (pct + "%")) + '</span>' +
      '</div>' +
      '<div class="bar" style="height:4px;margin-top:5px"><div class="bar-fill ' + agyQuotaBarClass(sum.minPct) + '" style="width:' + Math.max(0, Math.min(100, pct)) + '%"></div></div>' +
    '</button>';
  }).join("");
  const w24 = u && u.breakdown && u.breakdown.windows && u.breakdown.windows["24h"];
  const splitLine = w24 && w24.total && (w24.total.tokens > 0 || w24.total.calls > 0)
    ? '<button type="button" class="agy-side-usage-item agy-side-usage-split" onclick="setAgySubTab(\'usage\')">' +
        '<span class="agy-side-split-label">24h</span>' +
        '<span class="agy-side-split-manual">' + esc(Math.round(w24.manual.sharePct)) + '% Manual</span>' +
        '<span class="agy-side-split-dot">&middot;</span>' +
        '<span class="agy-side-split-auto">' + esc(Math.round(w24.automation.sharePct)) + '% Auto</span>' +
      '</button>'
    : '';
  return header + items + splitLine;
}

function formatCompactTokens(n) {
  const v = Number(n || 0);
  if (v >= 1e6) return (v / 1e6).toFixed(1) + "M";
  if (v >= 1e3) return Math.round(v / 1e3) + "k";
  return String(Math.round(v));
}

function setAgyUsageWindow(win) {
  if (win !== "5h" && win !== "24h" && win !== "7d") return;
  agyUi.usageWindow = win;
  agyUi.usageSelBucket = null;
  if (document.getElementById("agyShell")) updateAgyInPlace();
  else render();
}

function setAgyUsageFilter(filter) {
  if (filter !== "all" && filter !== "manual" && filter !== "automation") return;
  agyUi.usageFilter = filter;
  if (document.getElementById("agyShell")) updateAgyInPlace();
  else render();
}

function toggleAgyUsageOpen(key) {
  if (!agyUi.usageOpen) agyUi.usageOpen = {};
  agyUi.usageOpen[key] = !agyUi.usageOpen[key];
  if (document.getElementById("agyShell")) updateAgyInPlace();
  else render();
}

function selectAgyUsageBucket(idx) {
  agyUi.usageSelBucket = agyUi.usageSelBucket === idx ? null : idx;
  if (document.getElementById("agyShell")) updateAgyInPlace();
  else render();
}

function focusAgyUsageSource(key) {
  agyUi.usageOpen = agyUi.usageOpen || {};
  agyUi.usageOpen["src:" + key] = true;
  agyUi.usageFilter = "all";
  if (document.getElementById("agyShell")) updateAgyInPlace();
  else render();
  setTimeout(() => {
    const el = document.querySelector('[data-usage-src="' + String(key).replace(/"/g, "") + '"]');
    if (el && el.scrollIntoView) el.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, 30);
}

function agyUsageBucketLabel(iso, winKey) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "";
  if (winKey === "7d") return d.toLocaleDateString([], { weekday: "short" }) + " " + d.toLocaleTimeString([], { hour: "numeric" });
  return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function renderAgyUsageSparkHtml(arr, cls) {
  const a = Array.isArray(arr) ? arr : [];
  const mx = a.reduce((m, v) => Math.max(m, Number(v) || 0), 0);
  if (!mx) return "";
  return '<div class="agy-spark" role="img" aria-label="Token activity over time">' + a.map((v) => {
    const h = Math.max(v > 0 ? 6 : 0, Math.round(((Number(v) || 0) / mx) * 100));
    return '<span class="agy-spark-bar ' + cls + '" style="height:' + h + '%"></span>';
  }).join("") + '</div>';
}

function renderAgyUsageTimelineHtml(w, winKey) {
  const tl = Array.isArray(w.timeline) ? w.timeline : [];
  if (!tl.length) return "";
  const mx = tl.reduce((m, b) => Math.max(m, b.manual + b.automation), 0);
  if (!mx) return "";
  const sel = agyUi.usageSelBucket;
  const cols = tl.map((b, i) => {
    const tot = b.manual + b.automation;
    const hTot = Math.round((tot / mx) * 100);
    const hMan = tot ? (b.manual / tot) * hTot : 0;
    const hAuto = tot ? hTot - hMan : 0;
    return '<button type="button" class="agy-tl-col' + (sel === i ? " active" : "") + '" aria-pressed="' + (sel === i ? "true" : "false") + '" aria-label="' +
      esc(agyUsageBucketLabel(b.start, winKey) + ": " + formatCompactTokens(tot) + " tokens") + '" onclick="selectAgyUsageBucket(' + i + ')">' +
      '<span class="agy-tl-stack">' +
        (hAuto > 0 ? '<span class="agy-tl-seg is-auto" style="height:' + hAuto + '%"></span>' : '') +
        (hMan > 0 ? '<span class="agy-tl-seg is-manual" style="height:' + hMan + '%"></span>' : '') +
      '</span></button>';
  }).join("");
  let detail = '<div class="small agy-tl-hint">Tap a bar for details</div>';
  if (sel != null && tl[sel]) {
    const b = tl[sel];
    const endIso = tl[sel + 1] ? tl[sel + 1].start : new Date(Date.parse(b.start) + (w.bucketMs || 0)).toISOString();
    detail = '<div class="agy-tl-detail"><strong>' + esc(agyUsageBucketLabel(b.start, winKey)) + ' &rarr; ' + esc(agyUsageBucketLabel(endIso, winKey)) + '</strong>' +
      '<span class="mono"><span class="agy-dot agy-dot-manual"></span> ' + esc(formatCompactTokens(b.manual)) + ' manual</span>' +
      '<span class="mono"><span class="agy-dot agy-dot-auto"></span> ' + esc(formatCompactTokens(b.automation)) + ' auto</span>' +
      '<span class="mono">' + esc(b.calls) + ' calls</span></div>';
  }
  const first = agyUsageBucketLabel(tl[0].start, winKey);
  return '<div class="agy-tl">' +
    '<div class="agy-tl-head"><span class="label">Token timeline</span><span class="small mono">peak ' + esc(formatCompactTokens(mx)) + ' / bucket</span></div>' +
    '<div class="agy-tl-chart">' + cols + '</div>' +
    '<div class="agy-tl-axis small mono"><span>' + esc(first) + '</span><span>now</span></div>' +
    detail + '</div>';
}

function renderAgyUsageDonutHtml(sources) {
  const list = (sources || []).filter((s) => Number(s.tokens) > 0).slice(0, 8);
  const tot = list.reduce((a, s) => a + Number(s.tokens), 0);
  if (!tot) return "";
  const palette = ["#2dd4bf", "#fbbf24", "#60a5fa", "#f472b6", "#a78bfa", "#34d399", "#fb923c", "#94a3b8"];
  const R = 38, C = 2 * Math.PI * R;
  let off = 0;
  const arcs = list.map((s, i) => {
    const len = (Number(s.tokens) / tot) * C;
    const el = '<circle class="agy-donut-seg" role="button" tabindex="0" aria-label="' + esc(s.label + " " + s.sharePct + "%") + '" cx="50" cy="50" r="' + R + '" fill="none" stroke="' + palette[i % palette.length] +
      '" stroke-width="16" stroke-dasharray="' + len.toFixed(2) + " " + (C - len).toFixed(2) + '" stroke-dashoffset="' + (-off).toFixed(2) +
      '" transform="rotate(-90 50 50)" onclick="focusAgyUsageSource(\'' + esc(s.key) + '\')" onkeydown="if(event.key===\'Enter\'||event.key===\' \'){event.preventDefault();focusAgyUsageSource(\'' + esc(s.key) + '\')}"></circle>';
    off += len;
    return el;
  }).join("");
  const legend = list.map((s, i) => '<button type="button" class="agy-donut-leg" onclick="focusAgyUsageSource(\'' + esc(s.key) + '\')">' +
    '<span class="agy-donut-sw" style="background:' + palette[i % palette.length] + '"></span>' + esc(s.label) + ' <strong class="mono">' + esc(s.sharePct) + '%</strong></button>').join("");
  return '<div class="agy-donut-wrap"><svg class="agy-donut" viewBox="0 0 100 100" role="group" aria-label="Usage by source">' + arcs +
    '<text x="50" y="48" text-anchor="middle" class="agy-donut-num">' + esc(formatCompactTokens(tot)) + '</text><text x="50" y="60" text-anchor="middle" class="agy-donut-sub">tokens</text></svg>' +
    '<div class="agy-donut-legend">' + legend + '</div></div>';
}

function renderAgyUsageSourceDetailHtml(s, winKey) {
  const t = Number(s.tokens) || 0;
  const pct = (n) => (t > 0 ? Math.round((Number(n) / t) * 100) : 0);
  const pl = s.pools || {};
  const stat = (k, v) => '<div class="agy-src-stat"><span class="small">' + k + '</span><strong class="mono">' + esc(v) + '</strong></div>';
  const convs = Array.isArray(s.topConversations) ? s.topConversations : [];
  return '<div class="agy-src-detail">' +
    '<div class="agy-src-stats">' +
      stat("Input", formatCompactTokens(s.inputTokens)) + stat("Output", formatCompactTokens(s.outputTokens)) +
      stat("Cache read", formatCompactTokens(s.cacheReadTokens)) + stat("Conversations", s.conversations) +
      stat("Avg / call", s.calls ? formatCompactTokens(t / s.calls) : "—") + stat("Last active", s.lastAt ? fmtAgyAge(s.lastAt) : "—") +
    '</div>' +
    '<div class="small agy-src-sub">Model pool split</div>' +
    '<div class="agy-breakdown-bar">' +
      (pl.gemini ? '<div class="agy-pool-gem" style="width:' + pct(pl.gemini) + '%"></div>' : '') +
      (pl.claude ? '<div class="agy-pool-cla" style="width:' + pct(pl.claude) + '%"></div>' : '') +
      (pl.other ? '<div class="agy-pool-oth" style="width:' + pct(pl.other) + '%"></div>' : '') +
    '</div>' +
    '<div class="small mono agy-src-pools">Gemini ' + pct(pl.gemini) + '% &middot; Claude/GPT ' + pct(pl.claude) + '% &middot; Other ' + pct(pl.other) + '%</div>' +
    (s.timeline ? '<div class="small agy-src-sub">Activity (' + esc(winKey) + ')</div>' + renderAgyUsageSparkHtml(s.timeline, s.bucket === "automation" ? "is-auto" : "is-manual") : '') +
    (convs.length ? '<div class="small agy-src-sub">Top conversations</div>' + convs.map((c) =>
      '<div class="agy-src-conv"><span class="mono agy-src-conv-id">' + esc(String(c.id).slice(0, 8)) + '</span>' +
      '<span class="mono">' + esc(formatCompactTokens(c.tokens)) + ' tok &middot; ' + esc(c.calls) + 'c</span>' +
      '<span class="small">' + esc(c.lastAt ? fmtAgyAge(c.lastAt) : "") + '</span></div>').join("") : '') +
  '</div>';
}

function renderAgyPoolChipHtml(id, name, p) {
  const open = Boolean(agyUi.usageOpen["pool:" + id]);
  return '<div class="agy-breakdown-pool-chip' + (open ? " open" : "") + '">' +
    '<button type="button" class="agy-ux-head agy-pool-head" aria-expanded="' + (open ? "true" : "false") + '" onclick="toggleAgyUsageOpen(\'pool:' + id + '\')">' +
      '<span class="agy-breakdown-pool-name">' + esc(name) + '</span>' +
      '<span class="mono agy-breakdown-pool-split">' + esc(p.manualPct) + '% man &middot; ' + esc(p.automationPct) + '% auto</span>' +
      '<span class="agy-chev' + (open ? " open" : "") + '" aria-hidden="true">&#9662;</span>' +
    '</button>' +
    (open ? '<div class="agy-src-detail mono small">' +
      '<div>Total: ' + esc(formatCompactTokens(p.totalTokens)) + ' tok</div>' +
      '<div>Manual: ' + esc(formatCompactTokens(p.manualTokens)) + ' tok &middot; ' + esc(p.manualCalls) + ' calls</div>' +
      '<div>Automation: ' + esc(formatCompactTokens(p.automationTokens)) + ' tok &middot; ' + esc(p.automationCalls) + ' calls</div>' +
    '</div>' : '') +
  '</div>';
}

function renderAgyUsageBreakdownHtml(breakdown) {
  const winKey = agyUi.usageWindow === "5h" || agyUi.usageWindow === "7d" ? agyUi.usageWindow : "24h";
  const filterKey = agyUi.usageFilter === "manual" || agyUi.usageFilter === "automation" ? agyUi.usageFilter : "all";
  const winBtns = ["5h", "24h", "7d"].map((wk) => {
    const isAct = winKey === wk;
    return '<button type="button" class="agy-breakdown-win-btn' + (isAct ? " active" : "") + '" aria-pressed="' + (isAct ? "true" : "false") + '" onclick="setAgyUsageWindow(\'' + wk + '\')">' + wk + '</button>';
  }).join("");

  const head = '<div class="agy-breakdown-head">' +
    '<div class="agy-breakdown-title-wrap">' +
      '<span class="agy-breakdown-title">Manual vs Automation Usage</span>' +
      '<span class="small agy-breakdown-sub">Local transcripts &amp; sessions</span>' +
    '</div>' +
    '<div class="agy-breakdown-seg" role="group" aria-label="Usage breakdown window">' + winBtns + '</div>' +
  '</div>';

  if (!breakdown || !breakdown.windows) {
    return '<div class="card agy-breakdown-card">' + head +
      '<div class="small agy-breakdown-empty">Refresh usage to load the Manual vs Automation breakdown.</div>' +
    '</div>';
  }

  const w = breakdown.windows[winKey] || breakdown.windows["24h"];
  if (!w || (!w.total.tokens && !w.total.calls)) {
    return '<div class="card agy-breakdown-card">' + head +
      '<div class="small agy-breakdown-empty">No recorded AI usage in the last ' + esc(winKey) + '.</div>' +
    '</div>';
  }

  const manPct = Math.max(0, Math.min(100, Number(w.manual.sharePct) || 0));
  const autoPct = Math.max(0, Math.min(100, Number(w.automation.sharePct) || 0));
  const gemPool = w.pools && w.pools.gemini ? w.pools.gemini : null;
  const claudePool = w.pools && w.pools.claude ? w.pools.claude : null;

  const barHtml =
    '<div class="agy-breakdown-bar" role="img" aria-label="' + esc(manPct + "% manual, " + autoPct + "% automation") + '">' +
      (manPct > 0 ? '<div class="agy-breakdown-bar-manual" style="width:' + manPct + '%"></div>' : '') +
      (autoPct > 0 ? '<div class="agy-breakdown-bar-auto" style="width:' + autoPct + '%"></div>' : '') +
    '</div>' +
    '<div class="agy-breakdown-legend">' +
      '<span class="agy-breakdown-leg-item"><span class="agy-dot agy-dot-manual"></span>Manual <strong>' + esc(manPct) + '%</strong></span>' +
      '<span class="agy-breakdown-leg-item"><span class="agy-dot agy-dot-auto"></span>Automation <strong>' + esc(autoPct) + '%</strong></span>' +
      '<span class="agy-breakdown-leg-total mono">' + esc(formatCompactTokens(w.total.tokens)) + ' tok &middot; ' + esc(w.total.calls) + ' calls</span>' +
    '</div>';

  const kpiCard = (id, cls, label, pill, b, pc) => {
    const open = Boolean(agyUi.usageOpen["kpi:" + id]);
    return '<div class="agy-breakdown-kpi ' + cls + '">' +
      '<button type="button" class="agy-ux-head" aria-expanded="' + (open ? "true" : "false") + '" onclick="toggleAgyUsageOpen(\'kpi:' + id + '\')">' +
        '<div class="agy-breakdown-kpi-top"><span class="agy-breakdown-kpi-label">' + label + '</span><span class="pill ' + pill + '">' + esc(pc) + '%</span></div>' +
        '<div class="agy-breakdown-kpi-val mono">' + esc(formatCompactTokens(b.tokens)) + ' <span class="agy-breakdown-kpi-unit">tok</span><span class="agy-chev' + (open ? " open" : "") + '" aria-hidden="true">&#9662;</span></div>' +
        '<div class="agy-breakdown-kpi-meta">' + esc(b.calls) + ' calls &middot; ' + esc(b.conversations) + ' convs</div>' +
      '</button>' +
      (open ? '<div class="agy-src-detail">' +
        '<div class="agy-src-stats">' +
          '<div class="agy-src-stat"><span class="small">Input</span><strong class="mono">' + esc(formatCompactTokens(b.inputTokens)) + '</strong></div>' +
          '<div class="agy-src-stat"><span class="small">Output</span><strong class="mono">' + esc(formatCompactTokens(b.outputTokens)) + '</strong></div>' +
          '<div class="agy-src-stat"><span class="small">Cache read</span><strong class="mono">' + esc(formatCompactTokens(b.cacheReadTokens)) + '</strong></div>' +
          '<div class="agy-src-stat"><span class="small">Avg / call</span><strong class="mono">' + (b.calls ? esc(formatCompactTokens(b.tokens / b.calls)) : "—") + '</strong></div>' +
        '</div>' +
        '<button type="button" class="agy-breakdown-filter-btn" onclick="setAgyUsageFilter(\'' + id + '\')">Show only ' + label.toLowerCase() + ' sources</button>' +
      '</div>' : '') +
    '</div>';
  };
  const kpiHtml = '<div class="agy-breakdown-kpis">' +
    kpiCard("manual", "is-manual", "Manual", "pill-teal", w.manual, manPct) +
    kpiCard("automation", "is-auto", "Automation", "pill-amber", w.automation, autoPct) +
  '</div>';

  const poolChips = [];
  if (gemPool && (gemPool.totalTokens > 0 || gemPool.manualCalls + gemPool.automationCalls > 0)) {
    poolChips.push(renderAgyPoolChipHtml("gemini", "Gemini", gemPool));
  }
  if (claudePool && (claudePool.totalTokens > 0 || claudePool.manualCalls + claudePool.automationCalls > 0)) {
    poolChips.push(renderAgyPoolChipHtml("claude", "Claude / GPT", claudePool));
  }
  const poolsHtml = poolChips.length ? '<div class="agy-breakdown-pools">' + poolChips.join("") + '</div>' : '';

  const allSources = Array.isArray(w.sources) ? w.sources : [];
  const filteredSources = filterKey === "all"
    ? allSources
    : allSources.filter((s) => s.bucket === filterKey);
  const maxSrcTokens = filteredSources.reduce((mx, s) => Math.max(mx, Number(s.tokens) || 0), 0);
  const maxSrcCalls = filteredSources.reduce((mx, s) => Math.max(mx, Number(s.calls) || 0), 0);

  const filterBtns = [
    { id: "all", label: "All (" + allSources.length + ")" },
    { id: "manual", label: "Manual" },
    { id: "automation", label: "Automation" },
  ].map((f) => {
    const isAct = filterKey === f.id;
    return '<button type="button" class="agy-breakdown-filter-btn' + (isAct ? " active" : "") + '" aria-pressed="' + (isAct ? "true" : "false") + '" onclick="setAgyUsageFilter(\'' + f.id + '\')">' + esc(f.label) + '</button>';
  }).join("");

  const rowsHtml = filteredSources.length
    ? filteredSources.map((s) => {
        const isAuto = s.bucket === "automation";
        const barPct = maxSrcTokens > 0
          ? Math.max(2, Math.round(((Number(s.tokens) || 0) / maxSrcTokens) * 100))
          : maxSrcCalls > 0
            ? Math.max(2, Math.round(((Number(s.calls) || 0) / maxSrcCalls) * 100))
            : 0;
        const sOpen = Boolean(agyUi.usageOpen["src:" + s.key]);
        return '<div class="agy-breakdown-row' + (sOpen ? " open" : "") + '" data-usage-src="' + esc(s.key) + '">' +
          '<button type="button" class="agy-ux-head" aria-expanded="' + (sOpen ? "true" : "false") + '" onclick="toggleAgyUsageOpen(\'src:' + esc(s.key) + '\')">' +
          '<div class="agy-breakdown-row-top">' +
            '<div class="agy-breakdown-row-name">' +
              '<span class="agy-breakdown-tag ' + (isAuto ? "is-auto" : "is-manual") + '">' + (isAuto ? "AUTO" : "MAN") + '</span>' +
              '<span class="agy-breakdown-source-label">' + esc(s.label) + '</span>' +
            '</div>' +
            '<div class="agy-breakdown-row-stats mono">' +
              '<strong>' + esc(formatCompactTokens(s.tokens)) + '</strong>' +
              '<span class="agy-breakdown-row-pct">' + esc(s.sharePct) + '%</span>' +
              '<span class="agy-breakdown-row-calls">' + esc(s.calls) + 'c</span>' +
              '<span class="agy-chev' + (sOpen ? " open" : "") + '" aria-hidden="true">&#9662;</span>' +
            '</div>' +
          '</div>' +
          '<div class="agy-breakdown-row-bar">' +
            '<div class="agy-breakdown-row-fill ' + (isAuto ? "is-auto" : "is-manual") + '" style="width:' + barPct + '%"></div>' +
          '</div>' +
          '</button>' +
          (sOpen ? renderAgyUsageSourceDetailHtml(s, winKey) : '') +
        '</div>';
      }).join("")
    : '<div class="small agy-breakdown-empty">No ' + esc(filterKey) + ' sources in the last ' + esc(winKey) + '.</div>';

  return '<div class="card agy-breakdown-card">' +
    head +
    barHtml +
    renderAgyUsageTimelineHtml(w, winKey) +
    kpiHtml +
    poolsHtml +
    renderAgyUsageDonutHtml(allSources) +
    '<div class="agy-breakdown-sources-head">' +
      '<span class="label">By Source</span>' +
      '<div class="agy-breakdown-filters" role="group" aria-label="Filter usage sources">' + filterBtns + '</div>' +
    '</div>' +
    '<div class="agy-breakdown-list">' + rowsHtml + '</div>' +
  '</div>';
}

function renderAgyUsageViewHtml(ctx) {
  const u = agyUi.usage || {};
  const groups = Array.isArray(u.groups) ? u.groups : [];
  const activeGroup = matchAgyModelToGroup(ctx.curModelId, ctx.curModelLabel, groups);
  const hostLabel = u.hostNodeId || (ctx.info && ctx.info.activeHost) || "workstation";
  const ageStr = u.fetchedAt ? fmtAgyAge(u.fetchedAt) : "";
  const errMsg = agyUi.usageError || u.error || "";
  const lblLow = String(ctx.curModelLabel || "").toLowerCase();
  const lblBase = lblLow.replace(/\s*\([^)]*\)\s*$/, "").trim();

  const headerCard = '<div class="card">' +
    '<div class="row" style="justify-content:space-between;align-items:flex-start">' +
      '<div style="flex:1 1 260px;min-width:0">' +
        '<div class="row" style="gap:6px;margin-bottom:6px">' +
          '<span style="font-weight:800;font-size:1.05rem">AGY Budget &amp; Quotas (/usage)</span>' +
          '<span class="pill pill-blue">' + esc(hostLabel) + '</span>' +
          (ageStr ? '<span class="pill pill-teal">Updated ' + esc(ageStr) + '</span>' : '') +
          (u.stale ? '<span class="pill pill-amber">Stale</span>' : '') +
        '</div>' +
        (activeGroup
          ? '<div class="small" style="color:#cbd5e1">Selected model: <strong>' + esc(ctx.curModelLabel) + '</strong> &rarr; <strong style="color:#5eead4">' + esc(activeGroup.name) + '</strong></div>'
          : '') +
        (u.description ? '<div class="small" style="margin-top:6px">' + esc(u.description) + '</div>' : '') +
      '</div>' +
      '<button type="button" class="btn-sm btn-teal" onclick="fetchAgyUsage(true)" ' + (agyUi.usageLoading || !ctx.available ? "disabled" : "") + '>' + (agyUi.usageLoading ? "Refreshing..." : "Refresh") + '</button>' +
    '</div>' +
    (errMsg ? '<div class="small" style="color:#fde68a;margin-top:8px">' + esc(errMsg) + '</div>' : '') +
  '</div>';

  let groupsHtml = "";
  if (u.supported === false) {
    groupsHtml = '<div class="card"><div class="small">' +
      esc(u.description || "This agent harness does not report quota usage.") +
    '</div></div>';
  } else if (!groups.length) {
    groupsHtml = '<div class="card"><div class="small">' +
      (agyUi.usageLoading
        ? "Fetching live /usage quotas from agy CLI..."
        : (!ctx.available ? "No online AGY host available in cluster." : "No quota data loaded yet. Click Refresh to query agy /usage.")) +
    '</div></div>';
  } else {
    groupsHtml = '<div class="agy-usage-grid">' + groups.map((g) => {
      const isAct = activeGroup && activeGroup.name === g.name;
      const gSum = getAgyGroupBucketSummary(g);
      const buckets = (Array.isArray(g.buckets) ? g.buckets.slice() : []).sort((a, b) => {
        const rank = (x) => (x.window === "5h" ? 0 : x.window === "weekly" ? 1 : 2);
        return rank(a) - rank(b);
      });
      const bucketsHtml = buckets.map((b) => {
        const pct = Math.max(0, Math.min(100, Number(b.remainingPct) || 0));
        const used = Math.max(0, Math.min(100, Number(b.usedPct != null ? b.usedPct : 100 - pct)));
        const desc = String(b.description || "").trim();
        const isUnusedFull = pct >= 100 && !desc;
        const winLabel = b.window === "5h" ? "5h rolling" : b.window === "weekly" ? "7-day weekly" : (b.window || "");
        const cd = fmtAgyCountdown(b.resetTime);
        const loc = fmtAgyResetLocal(b.resetTime);
        const bKey = "q:" + g.name + ":" + (b.window || b.name || "");
        const bOpen = Boolean(agyUi.usageOpen[bKey]);
        return '<div class="agy-bucket">' +
          '<button type="button" class="agy-ux-head" aria-expanded="' + (bOpen ? "true" : "false") + '" onclick="toggleAgyUsageOpen(\'' + esc(bKey.replace(/'/g, "")) + '\')">' +
          '<div class="row" style="justify-content:space-between;align-items:baseline;gap:6px">' +
            '<div class="row" style="gap:6px;align-items:baseline">' +
              '<span style="font-weight:700;font-size:0.86rem">' + esc(b.name || b.window || "Quota") + '</span>' +
              (winLabel ? '<span class="small mono" style="font-size:0.7rem;color:var(--dim)">' + esc(winLabel) + '</span>' : '') +
            '</div>' +
            '<div><span class="agy-bucket-pct" style="color:' + agyQuotaColor(pct) + '">' + esc(pct) + '%</span> <span class="small">(' + esc(used) + '% used)</span></div>' +
          '</div>' +
          '<div class="bar"><div class="bar-fill ' + agyQuotaBarClass(pct) + '" style="width:' + pct + '%"></div></div>' +
          '<div class="row" style="justify-content:space-between;font-size:0.75rem;color:var(--muted)">' +
            (isUnusedFull
              ? '<span style="color:#5eead4">Full &mdash; ' + (b.window === "5h" ? "5h " : b.window === "weekly" ? "7d " : "") + 'window starts on first use</span>'
              : ('<span>Resets in <strong>' + esc(cd) + '</strong></span>' + (loc ? '<span class="mono">' + esc(loc) + '</span>' : ''))) +
          '</div>' +
          '<span class="small agy-bucket-toggle">' + (bOpen ? "less" : "details") + '<span class="agy-chev' + (bOpen ? " open" : "") + '" aria-hidden="true">&#9662;</span></span>' +
          '</button>' +
          (bOpen ? '<div class="agy-src-detail">' +
            '<div class="agy-src-stats">' +
              '<div class="agy-src-stat"><span class="small">Remaining</span><strong class="mono">' + esc(pct) + '%</strong></div>' +
              '<div class="agy-src-stat"><span class="small">Used</span><strong class="mono">' + esc(used) + '%</strong></div>' +
              '<div class="agy-src-stat"><span class="small">Window</span><strong class="mono">' + esc(winLabel || "—") + '</strong></div>' +
              '<div class="agy-src-stat"><span class="small">Resets in</span><strong class="mono">' + esc(isUnusedFull ? "on first use" : cd || "—") + '</strong></div>' +
              '<div class="agy-src-stat"><span class="small">Reset at</span><strong class="mono">' + esc(loc || "—") + '</strong></div>' +
            '</div>' +
            (desc ? '<div class="small">' + esc(desc) + '</div>' : '') +
          '</div>' : '') +
        '</div>';
      }).join("");
      const models = Array.isArray(g.models) ? g.models : [];
      const modelsHtml = models.length
        ? '<div class="agy-usage-models">' + models.map((gm) => {
            const gmLow = String(gm || "").toLowerCase().trim();
            const isSel = isAct && gmLow && (lblLow === gmLow || lblBase === gmLow || lblLow.startsWith(gmLow));
            return '<span class="chip ' + (isSel ? "chip-app" : "") + '">' + esc(gm) + '</span>';
          }).join("") + '</div>'
        : '';
      return '<div class="card agy-usage-card' + (isAct ? " active-group" : "") + '">' +
        '<div class="row" style="justify-content:space-between;align-items:center">' +
          '<div class="row" style="gap:6px"><strong>' + esc(g.name) + '</strong>' + (isAct ? '<span class="pill pill-teal">ACTIVE MODEL</span>' : '') + '</div>' +
          (gSum.minPct != null ? '<span class="pill ' + agyQuotaPillClass(gSum.minPct) + '">' + esc(gSum.minPct) + '% min</span>' : '') +
        '</div>' +
        bucketsHtml +
        (models.length ? '<button type="button" class="agy-ux-head small" aria-expanded="' + (agyUi.usageOpen["m:" + g.name] ? "true" : "false") + '" onclick="toggleAgyUsageOpen(\'m:' + esc(String(g.name).replace(/'/g, "")) + '\')">' + models.length + ' model' + (models.length === 1 ? "" : "s") + ' in this pool <span class="agy-chev' + (agyUi.usageOpen["m:" + g.name] ? " open" : "") + '" aria-hidden="true">&#9662;</span></button>' : '') +
        ((agyUi.usageOpen["m:" + g.name] || isAct) ? modelsHtml : '') +
      '</div>';
    }).join("") + '</div>';
  }

  const sessTotals = getAgyActiveSessionTokenTotals();
  const sessOpen = Boolean(agyUi.usageOpen["sess"]);
  const sessPct = (n) => (sessTotals.total > 0 ? Math.round((Number(n) / sessTotals.total) * 100) : 0);
  const sessHtml = sessTotals.count > 0 && sessTotals.total > 0
    ? '<div class="card">' +
        '<button type="button" class="agy-ux-head" aria-expanded="' + (sessOpen ? "true" : "false") + '" onclick="toggleAgyUsageOpen(\'sess\')">' +
        '<div class="row" style="justify-content:space-between;margin-bottom:8px">' +
          '<span class="label">Active Chat Session Tokens (' + esc(sessTotals.count) + ' turn' + (sessTotals.count === 1 ? "" : "s") + ')</span>' +
          '<span><span class="pill pill-blue mono">' + esc(sessTotals.total.toLocaleString()) + ' total</span><span class="agy-chev' + (sessOpen ? " open" : "") + '" aria-hidden="true">&#9662;</span></span>' +
        '</div>' +
        '<div class="row" style="gap:8px">' +
          '<span class="chip">Input: <strong class="mono">' + esc(sessTotals.input.toLocaleString()) + '</strong></span>' +
          '<span class="chip">Output: <strong class="mono">' + esc(sessTotals.output.toLocaleString()) + '</strong></span>' +
          '<span class="chip">Thinking: <strong class="mono">' + esc(sessTotals.thinking.toLocaleString()) + '</strong></span>' +
          '<span class="chip">Cache read: <strong class="mono">' + esc(sessTotals.cacheRead.toLocaleString()) + '</strong></span>' +
        '</div></button>' +
        (sessOpen ? '<div class="agy-src-detail">' +
          '<div class="agy-breakdown-bar">' +
            '<div class="agy-pool-gem" style="width:' + sessPct(sessTotals.input) + '%"></div>' +
            '<div class="agy-pool-cla" style="width:' + sessPct(sessTotals.output) + '%"></div>' +
            '<div class="agy-pool-oth" style="width:' + sessPct(sessTotals.thinking) + '%"></div>' +
          '</div>' +
          '<div class="small mono agy-src-pools">Input ' + sessPct(sessTotals.input) + '% &middot; Output ' + sessPct(sessTotals.output) + '% &middot; Thinking ' + sessPct(sessTotals.thinking) + '% &middot; Cache read ' + sessPct(sessTotals.cacheRead) + '%</div>' +
          '<div class="small mono">Avg per turn: ' + esc(formatCompactTokens(sessTotals.total / sessTotals.count)) + ' tok</div>' +
        '</div>' : '') +
      '</div>'
    : '';

  const econ = (u && u.economy) || (ctx.info && ctx.info.economy) || null;
  const econHtml = econ
    ? '<div class="card agy-economy-card">' +
        '<div class="agy-economy-head">' +
          '<div class="row">' +
            '<span class="agy-economy-title">Token Economy &amp; Quota Saver</span>' +
            '<span class="pill ' + (econ.active ? "pill-amber" : "pill-green") + '">' +
              esc(econ.mode === "on" ? "FORCED ON" : econ.mode === "off" ? "OFF" : econ.active ? "AUTO — ACTIVE" : "AUTO — STANDBY") +
            '</span>' +
          '</div>' +
          '<div class="agy-economy-actions">' +
            '<button type="button" class="btn-sm ' + (econ.mode === "auto" ? "btn-teal" : "btn-ghost") + '" onclick="setAgyEconomyMode(\'auto\')">Auto</button>' +
            '<button type="button" class="btn-sm ' + (econ.mode === "on" ? "btn-teal" : "btn-ghost") + '" onclick="setAgyEconomyMode(\'on\')">Economy ON</button>' +
            '<button type="button" class="btn-sm ' + (econ.mode === "off" ? "btn-teal" : "btn-ghost") + '" onclick="setAgyEconomyMode(\'off\')">Off</button>' +
          '</div>' +
        '</div>' +
        '<div class="agy-economy-meta">' +
          '<span class="chip">Gemini Wk: <strong>' + esc(econ.geminiWeeklyPct != null ? econ.geminiWeeklyPct + "%" : "—") + '</strong></span>' +
          '<span class="chip">Claude Wk: <strong>' + esc(econ.claudeWeeklyPct != null ? econ.claudeWeeklyPct + "%" : "—") + '</strong></span>' +
          '<span class="chip">Chat target: <strong class="mono">' + esc(econ.recommendedChatModel || "—") + '</strong></span>' +
          '<span class="chip">Fast target: <strong class="mono">' + esc(econ.recommendedFastModel || "—") + '</strong></span>' +
        '</div>' +
        '<button type="button" class="agy-ux-head small" aria-expanded="' + (agyUi.usageOpen["econ"] ? "true" : "false") + '" onclick="toggleAgyUsageOpen(\'econ\')">How Auto mode decides <span class="agy-chev' + (agyUi.usageOpen["econ"] ? " open" : "") + '" aria-hidden="true">&#9662;</span></button>' +
        (agyUi.usageOpen["econ"] ? '<div class="small agy-src-detail">Auto activates when Gemini weekly quota drops &le; ' + esc(econ.geminiLowPct) + '% (cross-pool routes heavy Gemini to Claude while Claude weekly &ge; ' + esc(econ.claudeMinPct) + '%).</div>' : '') +
      '</div>'
    : '';

  const breakdownHtml = renderAgyUsageBreakdownHtml(u.breakdown);
  return headerCard + breakdownHtml + econHtml + groupsHtml + sessHtml;
}

function handleAgyPromptKeydown(event) {
  if (!event || event.isComposing || event.key !== "Enter") return;
  if (event.metaKey || event.ctrlKey) {
    event.preventDefault();
    sendAgyChat();
    return;
  }
  const isDesktopPointer = window.matchMedia && window.matchMedia("(pointer: fine)").matches;
  if (!event.shiftKey && !event.altKey && isDesktopPointer) {
    event.preventDefault();
    sendAgyChat();
  }
}

const AGY_SVG_CAMERA = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>';
const AGY_SVG_APPS = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>';
const AGY_SVG_GLOBE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>';
const AGY_SVG_QUEUE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>';
const AGY_SVG_MIC = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>';
const AGY_SVG_STOP = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2.5"/></svg>';
const AGY_SVG_SEND = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>';
const AGY_SVG_SPINNER = '<svg class="agy-spin" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>';

function renderAgyComposerStatusHtml() {
  if (agyUi.voiceState === "recording") {
    const engineLabel = agyUi.voiceEngine === "whisper" ? "Whisper" : "Voice";
    return '<div class="agy-voice-bar" role="status" aria-live="polite">' +
      '<div class="agy-voice-meta">' +
        '<span class="agy-voice-dot" aria-hidden="true"></span>' +
        '<div class="agy-voice-bars" id="agyVoiceBars" aria-hidden="true">' +
          '<span class="agy-voice-bar-seg"></span>' +
          '<span class="agy-voice-bar-seg"></span>' +
          '<span class="agy-voice-bar-seg"></span>' +
          '<span class="agy-voice-bar-seg"></span>' +
          '<span class="agy-voice-bar-seg"></span>' +
        '</div>' +
        '<span class="agy-voice-timer mono" id="agyVoiceTimer">' + esc(formatAgyVoiceDuration(agyUi.voiceElapsedSec)) + '</span>' +
        '<span class="agy-voice-engine">' + esc(engineLabel) + '</span>' +
      '</div>' +
      '<div class="agy-voice-actions">' +
        '<button type="button" class="agy-voice-btn-sm agy-voice-cancel" onclick="cancelAgyVoice()">Cancel</button>' +
        '<button type="button" class="agy-voice-btn-sm agy-voice-done" onclick="stopAgyVoice()">Done</button>' +
      '</div>' +
    '</div>';
  }
  if (agyUi.voiceState === "transcribing") {
    return '<div class="agy-voice-transcribing" role="status" aria-live="polite">' +
      AGY_SVG_SPINNER +
      '<span>Transcribing with Whisper...</span>' +
    '</div>';
  }
  const parts = [];
  if (agyUi.voiceError) {
    parts.push(
      '<div class="agy-voice-error" role="alert">' +
        '<span>' + esc(agyUi.voiceError) + '</span>' +
        '<button type="button" class="agy-mode-dismiss" onclick="clearAgyVoiceError()" aria-label="Dismiss voice notice">&times;</button>' +
      '</div>'
    );
  }
  if (agyUi.browserMode) {
    parts.push(
      '<div class="agy-mode-banner" role="status">' +
        '<span class="agy-mode-banner-text">' + AGY_SVG_GLOBE + '<span>/browser armed for next turn</span></span>' +
        '<button type="button" class="agy-mode-dismiss" onclick="toggleAgyBrowserMode()" aria-label="Disable /browser mode">&times;</button>' +
      '</div>'
    );
  }
  return parts.join("");
}

function renderAgyVoiceBtnInner() {
  if (agyUi.voiceState === "recording") return AGY_SVG_STOP;
  if (agyUi.voiceState === "transcribing") return AGY_SVG_SPINNER;
  return AGY_SVG_MIC;
}

function renderAgyAttachBtnInner() {
  const count = Array.isArray(agyUi.pendingImages) ? agyUi.pendingImages.length : 0;
  return AGY_SVG_CAMERA +
    '<span class="agy-tool-label">Photo</span>' +
    (count > 0 ? '<span class="agy-tool-badge">' + count + '</span>' : '');
}

function renderAgyComposerActionHtml(ctx) {
  const hasContent = Boolean((agyUi.promptDraft || "").trim() || (Array.isArray(agyUi.pendingImages) && agyUi.pendingImages.length));
  return agyUi.streaming
    ? '<button type="button" class="agy-send-btn agy-stop-btn" onclick="stopAgyRun()" aria-label="Stop generation" title="Stop">' + AGY_SVG_STOP + '<span class="agy-tool-label">Stop</span></button>'
    : '<button type="button" class="agy-send-btn" onclick="sendAgyChat()" ' + (ctx.available && hasContent ? "" : "disabled") + ' aria-label="Send message" title="Send">' + AGY_SVG_SEND + '<span class="agy-tool-label">Send</span></button>';
}

function syncAgyComposerChrome(ctxArg) {
  const ctx = ctxArg || getAgyRenderContext();
  const hasImages = Array.isArray(agyUi.pendingImages) && agyUi.pendingImages.length > 0;
  const hasContent = Boolean((agyUi.promptDraft || "").trim() || hasImages);

  const compEl = document.getElementById("agyComposer");
  if (compEl) {
    compEl.classList.toggle("is-recording", agyUi.voiceState === "recording");
    compEl.classList.toggle("is-browser-armed", Boolean(agyUi.browserMode));
  }

  const statusWrap = document.getElementById("agyComposerStatusWrap");
  if (statusWrap) {
    const nextStatus = renderAgyComposerStatusHtml();
    if (statusWrap.innerHTML !== nextStatus) statusWrap.innerHTML = nextStatus;
  }

  const imgBtn = document.getElementById("agyAttachImgBtn");
  if (imgBtn) {
    imgBtn.className = "agy-tool-btn" + (hasImages ? " has-badge" : "");
    const nextImgHtml = renderAgyAttachBtnInner();
    if (imgBtn.innerHTML !== nextImgHtml) imgBtn.innerHTML = nextImgHtml;
  }

  const browserBtn = document.getElementById("agyBrowserBtn");
  if (browserBtn) {
    browserBtn.className = "agy-tool-btn" + (agyUi.browserMode ? " is-active" : "");
    browserBtn.setAttribute("aria-pressed", agyUi.browserMode ? "true" : "false");
  }

  const vBtn = document.getElementById("agyVoiceBtn");
  if (vBtn) {
    const cls = "agy-mic-btn" +
      (agyUi.voiceState === "recording" ? " is-recording" : "") +
      (agyUi.voiceState === "transcribing" ? " is-transcribing" : "");
    if (vBtn.className !== cls) vBtn.className = cls;
    vBtn.disabled = (agyUi.voiceState === "transcribing");
    vBtn.setAttribute("aria-pressed", agyUi.voiceState === "recording" ? "true" : "false");
    vBtn.setAttribute(
      "aria-label",
      agyUi.voiceState === "recording"
        ? "Stop recording and transcribe"
        : (agyUi.voiceState === "transcribing" ? "Transcribing voice" : "Dictate with Whisper mic")
    );
    const nextVoiceHtml = renderAgyVoiceBtnInner();
    if (vBtn.innerHTML !== nextVoiceHtml) vBtn.innerHTML = nextVoiceHtml;
  }

  const qBtn = document.getElementById("agyQueueFromChatBtn");
  if (qBtn) {
    qBtn.disabled = !(ctx.available && !agyUi.streaming && hasContent);
  }

  const metaEl = document.getElementById("agySessionMeta");
  if (metaEl) {
    metaEl.textContent = agyUi.activeSession && agyUi.activeSession.conversationId
      ? "Session " + agyUi.activeSession.conversationId.slice(0, 8)
      : "New chat";
  }

  const actWrap = document.getElementById("agyActionBtnWrap");
  if (actWrap) {
    const nextAct = renderAgyComposerActionHtml(ctx);
    if (actWrap.innerHTML !== nextAct) actWrap.innerHTML = nextAct;
  }

  const trayWrap = document.getElementById("agyImageTrayWrap");
  if (trayWrap) {
    const nextTray = renderAgyImageTrayHtml();
    if (trayWrap.innerHTML !== nextTray) trayWrap.innerHTML = nextTray;
  }
}

function toggleAgyBrowserMode() {
  agyUi.browserMode = !agyUi.browserMode;
  syncAgyComposerChrome();
  const inp = document.getElementById("agyPromptInput");
  if (inp) {
    inp.placeholder = agyUi.browserMode
      ? "Describe a /browser task..."
      : "Message Polly...";
    inp.focus();
  }
}

function renderAgyComposerHtml(ctx) {
  if (!ctx.unlocked) {
    return '<div class="agy-composer" id="agyComposer">' +
      '<div class="agy-composer-unlock">' +
        '<span class="agy-composer-unlock-msg">Unlock with your 6-digit PIN to send prompts or edit code.</span>' +
        '<button type="button" class="agy-send-btn" onclick="openAuthModal()">Unlock</button>' +
      '</div>' +
    '</div>';
  }
  const hasImages = Array.isArray(agyUi.pendingImages) && agyUi.pendingImages.length > 0;
  const hasContent = Boolean((agyUi.promptDraft || "").trim() || hasImages);
  const placeholderText = agyUi.browserMode
    ? "Describe a /browser task..."
    : "Message Polly...";
  const compCls = "agy-composer" +
    (agyUi.voiceState === "recording" ? " is-recording" : "") +
    (agyUi.browserMode ? " is-browser-armed" : "");
  const micCls = "agy-mic-btn" +
    (agyUi.voiceState === "recording" ? " is-recording" : "") +
    (agyUi.voiceState === "transcribing" ? " is-transcribing" : "");
  return '<div class="' + compCls + '" id="agyComposer" ondragover="handleAgyDragOver(event)" ondragleave="handleAgyDragLeave(event)" ondrop="handleAgyDrop(event)">' +
    '<div id="agyComposerStatusWrap">' + renderAgyComposerStatusHtml() + '</div>' +
    '<div id="agyImageTrayWrap">' + renderAgyImageTrayHtml() + '</div>' +
    '<textarea id="agyPromptInput" rows="1" placeholder="' + esc(placeholderText) + '" oninput="agyUi.promptDraft=this.value;autoResizeAgyInput(this);updateAgyComposerActionOnly()" onpaste="handleAgyPaste(event)" onkeydown="handleAgyPromptKeydown(event)">' + esc(agyUi.promptDraft) + '</textarea>' +
    '<div class="agy-composer-bar">' +
      '<div class="agy-tool-group">' +
        '<input type="file" id="agyImageFileInput" class="agy-hidden-input" accept="image/*" multiple onchange="handleAgyImageSelect(event)" />' +
        '<button type="button" id="agyAttachImgBtn" class="agy-tool-btn' + (hasImages ? " has-badge" : "") + '" onclick="document.getElementById(\'agyImageFileInput\').click()" title="Attach photo or take picture" aria-label="Attach photo">' +
          renderAgyAttachBtnInner() +
        '</button>' +
        '<button type="button" id="agyAppOutputBtn" class="agy-tool-btn" onclick="if(typeof AgyEmbeds!==\'undefined\') AgyEmbeds.openAppOutputPicker()" title="Browse &amp; preview outputs from CAD Studio, Video Studio, Cel Sheets, Vision Lab, and all apps" aria-label="Open app outputs picker">' +
          AGY_SVG_APPS + '<span class="agy-tool-label">Outputs</span>' +
        '</button>' +
        '<button type="button" id="agyBrowserBtn" class="agy-tool-btn' + (agyUi.browserMode ? " is-active" : "") + '" onclick="toggleAgyBrowserMode()" aria-pressed="' + (agyUi.browserMode ? "true" : "false") + '" title="Run next turn with /browser pass-through" aria-label="Toggle /browser pass-through">' +
          AGY_SVG_GLOBE + '<span class="agy-tool-label">Browser</span>' +
        '</button>' +
        '<button type="button" id="agyQueueFromChatBtn" class="agy-tool-btn" onclick="enqueueAgyTask(true)" ' + (ctx.available && !agyUi.streaming && hasContent ? "" : "disabled") + ' title="Send prompt to background worker queue" aria-label="Queue task">' +
          AGY_SVG_QUEUE + '<span class="agy-tool-label">Queue</span>' +
        '</button>' +
        '<span class="agy-session-meta hide-mobile" id="agySessionMeta">' + (agyUi.activeSession && agyUi.activeSession.conversationId ? 'Session ' + esc(agyUi.activeSession.conversationId.slice(0, 8)) : 'New chat') + '</span>' +
      '</div>' +
      '<div class="agy-action-group">' +
        '<button type="button" id="agyVoiceBtn" class="' + micCls + '" onclick="toggleAgyVoice()" aria-pressed="' + (agyUi.voiceState === "recording" ? "true" : "false") + '" aria-label="' + (agyUi.voiceState === "recording" ? "Stop recording and transcribe" : "Dictate with Whisper mic") + '" title="Dictate with local Whisper" ' + (agyUi.voiceState === "transcribing" ? "disabled" : "") + '>' +
          renderAgyVoiceBtnInner() +
        '</button>' +
        '<div id="agyActionBtnWrap">' + renderAgyComposerActionHtml(ctx) + '</div>' +
      '</div>' +
    '</div>' +
  '</div>';
}

function renderAgyPaneHtml(ctx) {
  if (agyUi.subTab === "sessions") {
    const qVal = agyUi.sessionSearchQuery || "";
    return '<div class="agy-subpane" id="agySubpane">' +
      '<div id="agySessionsSearchBar" class="agy-sessions-search-bar">' +
        '<div class="apps-search-wrap agy-sessions-search-wrap">' +
          '<span class="apps-search-icon" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/></svg></span>' +
          '<input id="agySessionsSearchInput" type="search" class="apps-search-input agy-sessions-search-input" aria-label="Search old and hidden sessions" placeholder="Search old &amp; hidden sessions..." autocomplete="off" spellcheck="false" value="' + esc(qVal) + '" oninput="onAgySessionSearchInput(this.value)" onkeydown="if(event.key===\'Escape\'){clearAgySessionSearch();this.blur();}" />' +
          '<button type="button" id="agySessionsSearchClear" class="apps-search-clear agy-sessions-search-clear' + (qVal.trim() ? " is-visible" : "") + '" onclick="clearAgySessionSearch()" aria-label="Clear session search">&times;</button>' +
        '</div>' +
      '</div>' +
      '<div id="agySessionsList" class="agy-sessions-list">' + renderAgySessionsListHtml() + '</div>' +
    '</div>';
  }
  if (agyUi.subTab === "queue") {
    const qJobs = getVisibleAgyQueueJobs();
    return '<div class="agy-subpane" id="agySubpane">' +
      '<div class="card">' +
        '<div class="label" style="margin-bottom:8px">Enqueue Headless Background Task</div>' +
        '<div class="field" style="margin-bottom:8px"><label>Title (optional)</label><input id="agyQueueTitle" placeholder="e.g. Nightly test audit" value="' + esc(agyUi.queueTitleDraft) + '" oninput="agyUi.queueTitleDraft=this.value" /></div>' +
        '<div class="field"><label>Task Prompt</label><textarea id="agyQueueInput" placeholder="Describe the task for AGY to execute sequentially in the background..." oninput="agyUi.queuePromptDraft=this.value">' + esc(agyUi.queuePromptDraft) + '</textarea></div>' +
        '<div class="row" style="margin-top:8px;justify-content:flex-end"><button type="button" id="agyEnqueueSubmitBtn" class="btn-teal" onclick="enqueueAgyTask(false)" ' + (ctx.available ? "" : "disabled") + '>Enqueue Task</button></div>' +
      '</div>' +
      '<div class="card">' +
        '<div class="label" id="agyQueueHeading" style="margin-bottom:8px">Worker Queue (' + qJobs.length + ')</div>' +
        '<div id="agyQueueList">' + renderAgyQueueListHtml() + '</div>' +
      '</div>' +
    '</div>';
  }
  if (agyUi.subTab === "usage") {
    return '<div class="agy-subpane" id="agySubpane"><div id="agyUsageView">' + renderAgyUsageViewHtml(ctx) + '</div></div>';
  }
  return '<div class="agy-chat-stage" ondragover="handleAgyDragOver(event)" ondragleave="handleAgyDragLeave(event)" ondrop="handleAgyDrop(event)">' +
    '<div class="agy-chat-log" id="agyChatLog">' + renderAgyChatLogInnerHtml(ctx) + '</div>' +
    '<button type="button" class="agy-jump-bottom" id="agyJumpBottom" onclick="jumpAgyToBottom(true)">&darr; Latest</button>' +
  '</div>' + renderAgyComposerHtml(ctx);
}

function computeAgyChatKey(ctx) {
  const msgs = (agyUi.activeSession && agyUi.activeSession.messages) || [];
  if (!msgs.length) return "empty|" + ctx.curWs + "|" + (ctx.info.activeHost || "");
  const last = msgs[msgs.length - 1] || {};
  return (agyUi.activeSession && agyUi.activeSession.id ? agyUi.activeSession.id : "draft") +
    "|" + msgs.length + "|" + (last.id || "") + "|" + (last.status || "");
}

function computeAgyDashboardKey() {
  if (agyUi.subTab !== "chat") return "hidden|" + agyUi.subTab;
  const sorted = getSortedAgySessions();
  const activeId = agyUi.activeSession && agyUi.activeSession.id ? agyUi.activeSession.id : "";
  const hasRunning = sorted.some((s) => s.runStatus === "running");
  const tick = hasRunning ? Math.floor(Date.now() / 15000) : Math.floor(Date.now() / 60000);
  return [
    "chat",
    agyUi.showBackground ? "1" : "0",
    agyUi.notifyEnabled ? "1" : "0",
    activeId,
    tick,
    sorted.slice(0, 10).map((s) =>
      s.id + ":" + (s.runStatus || "") + ":" + (s.needsAttention ? "1" : "0") + ":" + (s.attentionKind || "") + ":" + (s.updatedAt || "")
    ).join(";"),
  ].join("|");
}

function computeAgySidebarKey() {
  const activeId = agyUi.activeSession && agyUi.activeSession.id ? agyUi.activeSession.id : "";
  const bgCount = (agyUi.sessions || []).filter((s) => !isUserHiddenAgySession(s) && isBackgroundAgySession(s)).length;
  return (agyUi.showBackground ? "1" : "0") + "|" + bgCount + "|" + activeId + "|" + (agyUi.defaultSessionId || "") + "|" + getSortedAgySessions().map((s) =>
    s.id + ":" + (s.isDefault ? "1" : "0") + ":" + (s.updatedAt || "") + ":" + (s.messageCount || 0) + ":" + (s.title || "") + ":" + (s.runStatus || "") + ":" + (s.needsAttention ? "1" : "0") + ":" + (s.attentionKind || "") + ":" + (s.attentionSnippet || "")
  ).join(";");
}

function computeAgySessionsListKey() {
  const sorted = getSortedAgySessions();
  const activeId = agyUi.activeSession && agyUi.activeSession.id ? agyUi.activeSession.id : "";
  const bgCount = (agyUi.sessions || []).filter((s) => !isUserHiddenAgySession(s) && isBackgroundAgySession(s)).length;
  const hiddenCount = (agyUi.sessions || []).filter(isUserHiddenAgySession).length;
  const hasRunning = sorted.some((s) => s.runStatus === "running");
  const tick = hasRunning ? Math.floor(Date.now() / 15000) : Math.floor(Date.now() / 60000);
  const q = String(agyUi.sessionSearchQuery || "").trim();
  const srvIds = Array.isArray(agyUi.sessionSearchResults)
    ? agyUi.sessionSearchResults.map((s) => s.id + ":" + (s.userHidden ? "H" : "V") + ":" + (s.matchSource || "") + ":" + (s.matchSnippet ? s.matchSnippet.length : 0)).join(",")
    : "";
  return (agyUi.dashFilter || "all") + "|" + getAgyHarnessShortLabel() + "|" + (agyUi.showBackground ? "1" : "0") + "|" + bgCount + "|" + hiddenCount + "|" + (agyUi.notifyEnabled ? "1" : "0") + "|" + activeId + "|" + (agyUi.defaultSessionId || "") + "|" + tick + "|q=" + q + "|l=" + (agyUi.sessionSearchLoading ? "1" : "0") + "|sr=" + srvIds + "|" + sorted.map((s) =>
    s.id + ":" + (s.isDefault ? "1" : "0") + ":" + (s.updatedAt || "") + ":" + (s.messageCount || 0) + ":" + (s.title || "") + ":" + (s.runStatus || "") + ":" + (s.needsAttention ? "1" : "0") + ":" + (s.attentionKind || "") + ":" + (s.attentionSnippet || "")
  ).join(";");
}

function computeAgyQueueListKey() {
  const bgQCount = (agyUi.queue || []).filter(isBackgroundAgyJob).length;
  return (agyUi.showBackground ? "1" : "0") + "|" + bgQCount + "|" + getVisibleAgyQueueJobs().map((j) =>
    j.id + ":" + (j.status || "") + ":" + (j.durationSec ?? "") + ":" + (j.resultPreview || "") + ":" + (j.error || "")
  ).join(";");
}

function computeAgyUsageBadgeKey(ctx) {
  const u = agyUi.usage || {};
  return [
    u.fetchedAt || "",
    u.stale ? "1" : "0",
    (u.breakdown && u.breakdown.generatedAt) || "",
    agyUi.usageLoading ? "1" : "0",
    agyUi.usageError || u.error || "",
    ctx.curModelId || "",
    ctx.curHarnessId || "",
    ctx.curMode || "",
    ctx.curWs || "",
    ctx.available ? "1" : "0",
    Math.floor(Date.now() / 60000),
  ].join("|");
}

function computeAgyUsageKey(ctx) {
  const u = agyUi.usage || {};
  const sessTotals = getAgyActiveSessionTokenTotals();
  return [
    u.fetchedAt || "",
    u.stale ? "1" : "0",
    (u.breakdown && u.breakdown.generatedAt) || "",
    agyUi.usageWindow || "24h",
    agyUi.usageFilter || "all",
    Object.keys(agyUi.usageOpen || {}).filter((k) => agyUi.usageOpen[k]).sort().join(","),
    agyUi.usageSelBucket == null ? "" : agyUi.usageSelBucket,
    agyUi.usageLoading ? "1" : "0",
    agyUi.usageError || u.error || "",
    ctx.curModelId || "",
    ctx.available ? "1" : "0",
    (agyUi.activeSession && agyUi.activeSession.id) || "",
    sessTotals.total,
    Math.floor(Date.now() / 60000),
  ].join("|");
}

function renderAgy() {
  const ctx = getAgyRenderContext();
  const info = ctx.info;
  const available = ctx.available;
  const pillState = renderAgyUsagePillInner(ctx);
  const usageBadgeKey = computeAgyUsageBadgeKey(ctx);

  agyUi.domKeys = {
    subTab: agyUi.subTab,
    unlocked: ctx.unlocked,
    dashboard: computeAgyDashboardKey(),
    sidebar: computeAgySidebarKey(),
    sidebarUsage: usageBadgeKey,
    usagePill: usageBadgeKey,
    wsSelect: ctx.wsKey,
    modSelect: ctx.modKey,
    modeSelect: ctx.modeKey,
    harnessSelect: ctx.harnessKey,
    sessionsList: agyUi.subTab === "sessions" ? computeAgySessionsListKey() : "",
    queueList: agyUi.subTab === "queue" ? computeAgyQueueListKey() : "",
    usageView: agyUi.subTab === "usage" ? computeAgyUsageKey(ctx) : "",
    chatLog: agyUi.subTab === "chat" ? computeAgyChatKey(ctx) : "",
  };

  const pushCfg = (info && info.push) || {};
  const settingsBar =
    '<div class="agy-settings-wrap' + (agyUi.settingsOpen ? " open" : "") + '" id="agySettingsWrap" onclick="if(event.target===this) closeAgySettings()">' +
      '<div class="agy-settings-sheet">' +
        '<div class="sheet-handle mobile-only"></div>' +
        '<div class="agy-settings-head">' +
          '<div style="font-weight:800;font-size:1.05rem">AGY Workspace &amp; Model</div>' +
          '<button type="button" class="btn-sm btn-primary" onclick="closeAgySettings()">Done</button>' +
        '</div>' +
        '<div class="small" id="agyMobHostMeta" style="margin-bottom:4px">' + renderAgyHostMetaInnerHtml(ctx) + '</div>' +
        '<div id="agySettingsUsageMeta" style="margin-bottom:4px">' + renderAgySettingsUsageMetaHtml(ctx) + '</div>' +
        '<div class="agy-settings-grid">' +
          '<div class="field"><label for="agyHarnessSelect">Agent Harness</label><select id="agyHarnessSelect" onchange="switchAgyHarness(this.value)">' + ctx.harnessOpts + '</select></div>' +
          '<div class="field"><label for="agyWsSelect">Repo / Workspace</label><select id="agyWsSelect" onchange="agyUi.selectedWorkspace=this.value;localStorage.setItem(\'agyWorkspace\',this.value);render();">' + ctx.wsOpts + '</select></div>' +
          '<div class="field"><label for="agyModelSelect">Model</label><select id="agyModelSelect" onchange="agyUi.selectedModel=this.value;localStorage.setItem(\'agyModel\',this.value);render();">' + ctx.modOpts + '</select></div>' +
          '<div class="field"><label for="agyModeSelect">Mode</label><select id="agyModeSelect" onchange="agyUi.selectedMode=this.value;localStorage.setItem(\'agyMode\',this.value);render();">' + ctx.modeOpts + '</select></div>' +
        '</div>' +
        '<div class="agy-push-section">' +
          '<div class="agy-push-head">' +
            '<span class="agy-push-title">iPhone Push (Pocket Cloud iOS / APNs)</span>' +
            '<span id="agyApnsPill" class="pill pill-amber">Needs Key</span>' +
          '</div>' +
          '<label class="agy-push-toggle" for="agyPushEnabled">' +
            '<input type="checkbox" id="agyPushEnabled"' + (pushCfg.enabled ? " checked" : "") + '>' +
            '<span>Enable iPhone push notifications (APNs)</span>' +
          '</label>' +
          '<div class="agy-settings-grid">' +
            '<div class="field">' +
              '<label for="agyPushMode">Notify on</label>' +
              '<select id="agyPushMode">' +
                '<option value="all"' + (pushCfg.mode !== "attention" ? " selected" : "") + '>All completions &amp; errors</option>' +
                '<option value="attention"' + (pushCfg.mode === "attention" ? " selected" : "") + '>Needs input &amp; errors only</option>' +
              '</select>' +
            '</div>' +
            '<div class="field">' +
              '<label for="agyPushClickBaseUrl">Base URL for deep links</label>' +
              '<input type="url" id="agyPushClickBaseUrl" value="' + esc(typeof pushCfg.clickBaseUrl === "string" ? pushCfg.clickBaseUrl : (pushCfg.defaultClickBaseUrl || "http://pocket-cloud.local:8080")) + '" placeholder="' + esc(pushCfg.defaultClickBaseUrl || "https://your-cluster.pocket-cloud.dev") + '">' +
            '</div>' +
          '</div>' +
          '<div id="agyApnsDevices"></div>' +
          '<div class="agy-push-actions">' +
            '<button type="button" class="btn-sm btn-primary" onclick="saveAgyPushSettings()">Save</button>' +
            '<button type="button" class="btn-sm btn-teal" id="agyApnsTestBtn" onclick="sendTestAgyApnsPush()" disabled>Send Test Push</button>' +
            '<span class="agy-push-status" id="agyPushStatus">' + esc(agyUi.pushStatusMsg || "") + '</span>' +
          '</div>' +
          '<div class="agy-push-hint" id="agyApnsMeta">Checking APNs status...</div>' +
          '<div class="agy-webpush-box">' +
            '<div class="agy-push-head">' +
              '<span class="agy-push-title">Single-Tab Web Push (No Extra Tabs)</span>' +
              '<span id="agyWebPushPill" class="pill ' + (agyUi.webPushSubscribed ? "pill-green" : "pill-amber") + '">' + (agyUi.webPushSubscribed ? "Active" : agyUi.webPushSupported ? "Off" : "Unavailable") + '</span>' +
            '</div>' +
            '<div class="agy-push-actions">' +
              '<button type="button" class="btn-sm btn-primary" id="agyWebPushToggleBtn" onclick="toggleAgyWebPush()"' + (!agyUi.webPushSupported ? " disabled" : "") + '>' + (agyUi.webPushSubscribed ? "Disable on This Device" : "Enable Single-Tab Push") + '</button>' +
              '<span class="agy-webpush-meta" id="agyWebPushMeta"></span>' +
            '</div>' +
            '<div class="agy-push-hint">Tapping focuses your existing Pocket Cloud window instead of opening a new tab. On iPhone: Share &rarr; <strong>Add to Home Screen</strong>, open the icon, and enable here.</div>' +
          '</div>' +
        '</div>' +
      '</div>' +
    '</div>';

  const visibleSorted = getSortedAgySessions();
  const attCountMob = visibleSorted.filter((s) => s.needsAttention).length;
  const mobDash = renderAgyMobDashBtnState(visibleSorted);
  const showTicker = agyUi.subTab === "chat" && hasActiveAgyTickerSessions();
  const topBar = '<div class="agy-topbar">' +
    '<div class="agy-mob-chatbar" id="agyMobChatbar">' +
      '<button type="button" id="agyMobDashBtn" class="' + mobDash.cls + '" title="' + esc(mobDash.title) + '" aria-label="Open AGY sessions dashboard" onclick="setAgySubTab(\'sessions\')">' + mobDash.html + '</button>' +
      '<button type="button" id="agyMobCtxBtn" class="agy-mob-ctx-btn" title="' + esc(getAgyCtxPillTitle(ctx)) + '" onclick="openAgySettings()">' +
        '<span id="agyMobCtxText" class="agy-mob-ctx-inner">' + renderAgyMobCtxInnerHtml(ctx) + '</span>' +
        '<span class="agy-mob-ctx-caret" aria-hidden="true">&#9662;</span>' +
      '</button>' +
      '<div class="agy-mob-chatbar-right">' +
        '<button type="button" id="agyMobToolsBtn" class="agy-mob-icon-btn' + (agyUi.mobToolsOpen ? " active" : "") + '" onclick="toggleAgyMobTools()" title="Show Chat / Dash / Queue / Usage tabs" aria-label="Toggle AGY navigation tabs" aria-expanded="' + (agyUi.mobToolsOpen ? "true" : "false") + '">' + renderAgyMobToolsSvg(ctx.pendingQ) + '</button>' +
        '<button type="button" class="btn-sm btn-teal agy-new-btn agy-mob-new-btn" onclick="startNewAgyChat()" aria-label="New AGY chat">+ New</button>' +
      '</div>' +
    '</div>' +
    '<div class="agy-topbar-row">' +
      '<div class="agy-seg">' +
        '<button type="button" id="agySegChat" class="agy-seg-btn ' + (agyUi.subTab === "chat" ? "active" : "") + '" onclick="setAgySubTab(\'chat\')">Chat</button>' +
        '<button type="button" id="agySegSessions" class="agy-seg-btn ' + (agyUi.subTab === "sessions" ? "active" : "") + '" onclick="setAgySubTab(\'sessions\')"><span class="hide-mobile">Dashboard</span><span class="mobile-only">Dash</span> (' + visibleSorted.length + (attCountMob ? ' · ' + attCountMob + '!' : '') + ')</button>' +
        '<button type="button" id="agySegQueue" class="agy-seg-btn ' + (agyUi.subTab === "queue" ? "active" : "") + '" onclick="setAgySubTab(\'queue\')">Queue' + (ctx.pendingQ ? ' (' + ctx.pendingQ + ')' : '') + '</button>' +
        '<button type="button" id="agySegUsage" class="agy-seg-btn ' + (agyUi.subTab === "usage" ? "active" : "") + '" onclick="setAgySubTab(\'usage\')">Usage</button>' +
      '</div>' +
      '<div class="agy-topbar-right">' +
        '<button type="button" id="agyCtxBtn" class="agy-ctx-pill hide-mobile" title="' + esc(getAgyCtxPillTitle(ctx)) + '" onclick="openAgySettings()">' +
          '<span id="agyCtxPillText" class="agy-ctx-pill-inner">' + renderAgyCtxPillInnerHtml(ctx) + '</span>' +
        '</button>' +
        '<button type="button" class="' + pillState.cls + '" id="agyUsagePill" title="' + esc(pillState.title) + '" onclick="setAgySubTab(\'usage\')">' + pillState.html + '</button>' +
        '<button type="button" id="agyTopSettingsBtn" class="agy-ticker-icon mobile-only" onclick="openAgySettings()" title="Workspace, model &amp; push settings" aria-label="AGY settings">' + renderAgyGearSvg() + '</button>' +
        '<button type="button" id="agyTopBellBtn" class="agy-ticker-icon ' + (agyUi.notifyEnabled ? "on" : "") + '" onclick="toggleAgyAlerts()" title="' + (agyUi.notifyEnabled ? "Sound &amp; browser alerts On" : "Sound &amp; browser alerts Off") + '" aria-label="Toggle AGY alerts">' + renderAgyBellSvg(agyUi.notifyEnabled) + '</button>' +
        '<button type="button" class="btn-sm btn-teal agy-new-btn" onclick="startNewAgyChat()">+ New</button>' +
      '</div>' +
    '</div>' +
    '<button type="button" class="agy-ctx-bar" onclick="openAgySettings()">' +
      '<span id="agyCtxBarText" style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
        renderAgyCtxBarInnerHtml(ctx) +
      '</span>' +
      '<span style="color:#7dd3fc;font-weight:700;flex-shrink:0">Change &#9662;</span>' +
    '</button>' +
    settingsBar +
    '<div class="small" id="agyMsgBanner" style="color:#86efac;width:100%;display:' + (agyUi.msg ? "block" : "none") + '">' + esc(agyUi.msg || "") + '</div>' +
  '</div>';

  const sidebarHtml = '<aside class="agy-sidebar">' +
    '<div class="row" style="justify-content:space-between;align-items:center">' +
      '<span class="label" id="agySidebarCount">Sessions (' + visibleSorted.length + ')</span>' +
      '<button type="button" class="btn-sm btn-teal" onclick="startNewAgyChat()">+ New</button>' +
    '</div>' +
    '<div class="agy-sidebar-list" id="agySidebarList">' + renderAgySidebarItemsHtml() + '</div>' +
    '<div class="agy-side-usage" id="agySidebarUsage">' + renderAgySidebarUsageHtml(ctx) + '</div>' +
  '</aside>';

  return '<div class="agy-shell agy-subtab-' + esc(agyUi.subTab) + (agyUi.mobToolsOpen ? ' agy-mob-tools-open' : '') + '" id="agyShell">' +
    topBar +
    '<div class="agy-ticker" id="agyDashboardStrip" style="display:' + (showTicker ? "flex" : "none") + '">' + renderAgyDashboardHtml() + '</div>' +
    '<div class="agy-studio' + (agyUi.subTab === "sessions" ? " dash-full" : "") + '" id="agyStudio">' +
      sidebarHtml +
      '<div class="agy-chat-pane" id="agyChatPane">' + renderAgyPaneHtml(ctx) + '</div>' +
    '</div>' +
  '</div>';
}

function restoreAgyScrollBeforePaint(opts = {}) {
  if (agyUi.subTab === "chat") {
    const log = document.getElementById("agyChatLog");
    if (log) {
      const sid = agyUi.activeSession && agyUi.activeSession.id;
      const saved = sid && agyUi.sessionScroll[sid];
      if (opts.scrollChatToBottom) {
        agyUi.autoFollow = true;
        agyUi.hasUnseenOutput = false;
        setAgyChatScrollTop(log, log.scrollHeight);
      } else if (opts.restoreSessionScroll) {
        if (saved && !saved.atBottom) {
          agyUi.autoFollow = false;
          setAgyChatScrollTop(log, saved.scrollTop);
        } else {
          agyUi.autoFollow = true;
          agyUi.hasUnseenOutput = false;
          setAgyChatScrollTop(log, log.scrollHeight);
        }
      } else if (opts.forceChatRebuild) {
        agyUi.autoFollow = true;
        agyUi.hasUnseenOutput = false;
        setAgyChatScrollTop(log, 0);
      } else if (!agyUi.autoFollow && agyUi.scrollState.chat != null) {
        setAgyChatScrollTop(log, agyUi.scrollState.chat);
      } else if (saved && !saved.atBottom && agyUi.scrollState.chat == null) {
        agyUi.autoFollow = false;
        setAgyChatScrollTop(log, saved.scrollTop);
      } else {
        agyUi.autoFollow = true;
        setAgyChatScrollTop(log, log.scrollHeight);
      }
    }
    const inp = document.getElementById("agyPromptInput");
    if (inp && agyUi.promptDraft) autoResizeAgyInput(inp);
  } else {
    const sub = document.getElementById("agySubpane");
    if (sub && agyUi.scrollState[agyUi.subTab]) {
      sub.scrollTop = agyUi.scrollState[agyUi.subTab];
    }
  }
}

function mountAgyView(containerEl) {
  if (!containerEl) return;
  containerEl.innerHTML = renderAgy();
  bindAgyScrollListeners();
  const side = document.getElementById("agySidebarList");
  if (side && agyUi.scrollState.sidebar) side.scrollTop = agyUi.scrollState.sidebar;
  restoreAgyScrollBeforePaint();
  if (typeof AgyEmbeds !== "undefined" && AgyEmbeds) AgyEmbeds.hydrateContainer(containerEl);
}

function updateAgyInPlace(opts = {}) {
  const shell = document.getElementById("agyShell");
  if (!shell) {
    if (parseRoute().view === "agy") mountAgyView(document.getElementById("viewContainer"));
    return;
  }

  const ctx = getAgyRenderContext();
  const info = ctx.info;
  const available = ctx.available;
  const usageBadgeKey = computeAgyUsageBadgeKey(ctx);

  const nextShellCls = "agy-shell agy-subtab-" + esc(agyUi.subTab) + (agyUi.mobToolsOpen ? " agy-mob-tools-open" : "");
  if (shell.className !== nextShellCls) shell.className = nextShellCls;

  const segChat = document.getElementById("agySegChat");
  const segSess = document.getElementById("agySegSessions");
  const segQueue = document.getElementById("agySegQueue");
  const segUsage = document.getElementById("agySegUsage");
  const visibleNow = getSortedAgySessions();
  const attCountNow = visibleNow.filter((s) => s.needsAttention).length;
  const mobDashBtn = document.getElementById("agyMobDashBtn");
  if (mobDashBtn) {
    const mobDash = renderAgyMobDashBtnState(visibleNow);
    if (mobDashBtn.className !== mobDash.cls) mobDashBtn.className = mobDash.cls;
    if (mobDashBtn.innerHTML !== mobDash.html) mobDashBtn.innerHTML = mobDash.html;
    if (mobDashBtn.title !== mobDash.title) mobDashBtn.title = mobDash.title;
  }
  const mobCtxBtn = document.getElementById("agyMobCtxBtn");
  const mobCtxText = document.getElementById("agyMobCtxText");
  if (mobCtxBtn) mobCtxBtn.title = getAgyCtxPillTitle(ctx);
  if (mobCtxText) {
    const nextMobCtxHtml = renderAgyMobCtxInnerHtml(ctx);
    if (mobCtxText.innerHTML !== nextMobCtxHtml) mobCtxText.innerHTML = nextMobCtxHtml;
  }
  const mobToolsBtn = document.getElementById("agyMobToolsBtn");
  if (mobToolsBtn) {
    const nextToolsCls = "agy-mob-icon-btn" + (agyUi.mobToolsOpen ? " active" : "");
    if (mobToolsBtn.className !== nextToolsCls) mobToolsBtn.className = nextToolsCls;
    mobToolsBtn.setAttribute("aria-expanded", agyUi.mobToolsOpen ? "true" : "false");
    const nextToolsHtml = renderAgyMobToolsSvg(ctx.pendingQ);
    if (mobToolsBtn.innerHTML !== nextToolsHtml) mobToolsBtn.innerHTML = nextToolsHtml;
  }
  if (segChat) segChat.className = "agy-seg-btn " + (agyUi.subTab === "chat" ? "active" : "");
  if (segSess) {
    segSess.className = "agy-seg-btn " + (agyUi.subTab === "sessions" ? "active" : "");
    segSess.innerHTML = '<span class="hide-mobile">Dashboard</span><span class="mobile-only">Dash</span> (' + visibleNow.length + (attCountNow ? " &middot; " + attCountNow + "!" : "") + ")";
  }
  if (segQueue) {
    segQueue.className = "agy-seg-btn " + (agyUi.subTab === "queue" ? "active" : "");
    segQueue.textContent = "Queue" + (ctx.pendingQ ? " (" + ctx.pendingQ + ")" : "");
  }
  if (segUsage) segUsage.className = "agy-seg-btn " + (agyUi.subTab === "usage" ? "active" : "");

  const studioEl = document.getElementById("agyStudio");
  if (studioEl) studioEl.classList.toggle("dash-full", agyUi.subTab === "sessions");

  const dashEl = document.getElementById("agyDashboardStrip");
  if (dashEl) {
    const showTickerNow = agyUi.subTab === "chat" && hasActiveAgyTickerSessions();
    dashEl.style.display = showTickerNow ? "flex" : "none";
    const dashKey = computeAgyDashboardKey();
    if (dashKey !== agyUi.domKeys.dashboard && !isAgySelectionOrTouchActive(dashEl)) {
      const trackEl = dashEl.querySelector(".agy-ticker-track");
      const prevTrackScroll = trackEl ? trackEl.scrollLeft : 0;
      dashEl.innerHTML = renderAgyDashboardHtml();
      agyUi.domKeys.dashboard = dashKey;
      const nextTrackEl = dashEl.querySelector(".agy-ticker-track");
      if (nextTrackEl && prevTrackScroll) nextTrackEl.scrollLeft = prevTrackScroll;
    }
  }

  const usagePill = document.getElementById("agyUsagePill");
  if (usagePill && usageBadgeKey !== agyUi.domKeys.usagePill) {
    const pillState = renderAgyUsagePillInner(ctx);
    usagePill.className = pillState.cls;
    usagePill.innerHTML = pillState.html;
    usagePill.title = pillState.title;
    agyUi.domKeys.usagePill = usageBadgeKey;
  }

  const ctxBtn = document.getElementById("agyCtxBtn");
  const ctxPillText = document.getElementById("agyCtxPillText");
  if (ctxBtn) ctxBtn.title = getAgyCtxPillTitle(ctx);
  if (ctxPillText) {
    const nextCtxHtml = renderAgyCtxPillInnerHtml(ctx);
    if (ctxPillText.innerHTML !== nextCtxHtml) ctxPillText.innerHTML = nextCtxHtml;
  }

  const topBellBtn = document.getElementById("agyTopBellBtn");
  if (topBellBtn) {
    topBellBtn.className = "agy-ticker-icon " + (agyUi.notifyEnabled ? "on" : "");
    topBellBtn.title = agyUi.notifyEnabled ? "Sound & browser alerts On" : "Sound & browser alerts Off";
    const nextBell = renderAgyBellSvg(agyUi.notifyEnabled);
    if (topBellBtn.innerHTML !== nextBell) topBellBtn.innerHTML = nextBell;
  }

  const mobHostMeta = document.getElementById("agyMobHostMeta");
  if (mobHostMeta) {
    mobHostMeta.innerHTML = renderAgyHostMetaInnerHtml(ctx);
  }

  const ctxBarText = document.getElementById("agyCtxBarText");
  if (ctxBarText) {
    ctxBarText.innerHTML = renderAgyCtxBarInnerHtml(ctx);
  }
  const settingsUsageMeta = document.getElementById("agySettingsUsageMeta");
  if (settingsUsageMeta) {
    const nextUsageMeta = renderAgySettingsUsageMetaHtml(ctx);
    if (settingsUsageMeta.innerHTML !== nextUsageMeta) settingsUsageMeta.innerHTML = nextUsageMeta;
  }

  const settingsWrap = document.getElementById("agySettingsWrap");
  if (settingsWrap) settingsWrap.classList.toggle("open", Boolean(agyUi.settingsOpen));
  if (agyUi.info && agyUi.info.push) {
    const pillEl = document.getElementById("agyPushPill");
    if (pillEl) {
      const pushActive = Boolean(agyUi.info.push.enabled && agyUi.info.push.topic);
      pillEl.className = "pill " + (pushActive ? "pill-green" : "pill-amber");
      pillEl.textContent = pushActive ? "On" : "Off";
    }
    syncAgyWebPushUi();
  }

  const msgBanner = document.getElementById("agyMsgBanner");
  if (msgBanner) {
    msgBanner.textContent = agyUi.msg || "";
    msgBanner.style.display = agyUi.msg ? "block" : "none";
  }

  const wsEl = document.getElementById("agyWsSelect");
  if (wsEl && document.activeElement !== wsEl) {
    if (ctx.wsKey !== agyUi.domKeys.wsSelect) {
      wsEl.innerHTML = ctx.wsOpts;
      agyUi.domKeys.wsSelect = ctx.wsKey;
    }
    if (wsEl.value !== ctx.curWs) wsEl.value = ctx.curWs;
  }
  const modEl = document.getElementById("agyModelSelect");
  if (modEl && document.activeElement !== modEl) {
    if (ctx.modKey !== agyUi.domKeys.modSelect) {
      modEl.innerHTML = ctx.modOpts;
      agyUi.domKeys.modSelect = ctx.modKey;
    }
    if (modEl.value !== ctx.curModelId) modEl.value = ctx.curModelId;
  }
  const harnessEl = document.getElementById("agyHarnessSelect");
  if (harnessEl && document.activeElement !== harnessEl) {
    if (ctx.harnessKey !== agyUi.domKeys.harnessSelect) {
      harnessEl.innerHTML = ctx.harnessOpts;
      agyUi.domKeys.harnessSelect = ctx.harnessKey;
    }
    if (harnessEl.value !== ctx.curHarnessId) harnessEl.value = ctx.curHarnessId;
  }
  const modeEl = document.getElementById("agyModeSelect");
  if (modeEl && document.activeElement !== modeEl) {
    if (ctx.modeKey !== agyUi.domKeys.modeSelect) {
      modeEl.innerHTML = ctx.modeOpts;
      agyUi.domKeys.modeSelect = ctx.modeKey;
    }
    if (modeEl.value !== ctx.curMode) modeEl.value = ctx.curMode;
  }

  const sideCount = document.getElementById("agySidebarCount");
  if (sideCount) sideCount.textContent = "Sessions (" + visibleNow.length + ")";
  const sideList = document.getElementById("agySidebarList");
  const sideKey = computeAgySidebarKey();
  if (sideList && sideKey !== agyUi.domKeys.sidebar) {
    const prevSideTop = sideList.scrollTop;
    sideList.innerHTML = renderAgySidebarItemsHtml();
    agyUi.domKeys.sidebar = sideKey;
    sideList.scrollTop = prevSideTop;
  }
  const sideUsage = document.getElementById("agySidebarUsage");
  if (sideUsage && usageBadgeKey !== agyUi.domKeys.sidebarUsage) {
    sideUsage.innerHTML = renderAgySidebarUsageHtml(ctx);
    agyUi.domKeys.sidebarUsage = usageBadgeKey;
  }

  const pane = document.getElementById("agyChatPane");
  if (!pane) return;

  if (agyUi.subTab !== agyUi.domKeys.subTab) {
    pane.innerHTML = renderAgyPaneHtml(ctx);
    agyUi.domKeys.subTab = agyUi.subTab;
    agyUi.domKeys.unlocked = ctx.unlocked;
    agyUi.domKeys.sessionsList = agyUi.subTab === "sessions" ? computeAgySessionsListKey() : "";
    agyUi.domKeys.queueList = agyUi.subTab === "queue" ? computeAgyQueueListKey() : "";
    agyUi.domKeys.usageView = agyUi.subTab === "usage" ? computeAgyUsageKey(ctx) : "";
    agyUi.domKeys.chatLog = agyUi.subTab === "chat" ? computeAgyChatKey(ctx) : "";
    bindAgyScrollListeners();
    restoreAgyScrollBeforePaint(opts);
    if (agyUi.subTab === "chat" && typeof AgyEmbeds !== "undefined" && AgyEmbeds) {
      AgyEmbeds.hydrateContainer(pane);
    }
    return;
  }

  if (agyUi.subTab === "sessions") {
    const sList = document.getElementById("agySessionsList");
    const sKey = computeAgySessionsListKey();
    if (sList && sKey !== agyUi.domKeys.sessionsList && !isAgySelectionOrTouchActive(sList)) {
      const sub = document.getElementById("agySubpane");
      const prevTop = sub ? sub.scrollTop : 0;
      sList.innerHTML = renderAgySessionsListHtml();
      agyUi.domKeys.sessionsList = sKey;
      if (sub) sub.scrollTop = prevTop;
    }
    return;
  }

  if (agyUi.subTab === "queue") {
    const enqBtn = document.getElementById("agyEnqueueSubmitBtn");
    if (enqBtn) enqBtn.disabled = !ctx.available;
    const qHead = document.getElementById("agyQueueHeading");
    if (qHead) qHead.textContent = "Worker Queue (" + getVisibleAgyQueueJobs().length + ")";
    const qList = document.getElementById("agyQueueList");
    const qKey = computeAgyQueueListKey();
    if (qList && qKey !== agyUi.domKeys.queueList && !isAgySelectionOrTouchActive(qList)) {
      const sub = document.getElementById("agySubpane");
      const prevTop = sub ? sub.scrollTop : 0;
      qList.innerHTML = renderAgyQueueListHtml();
      agyUi.domKeys.queueList = qKey;
      if (sub) sub.scrollTop = prevTop;
    }
    return;
  }

  if (agyUi.subTab === "usage") {
    const uView = document.getElementById("agyUsageView");
    const uKey = computeAgyUsageKey(ctx);
    if (uView && uKey !== agyUi.domKeys.usageView && !isAgySelectionOrTouchActive(uView)) {
      const sub = document.getElementById("agySubpane");
      const prevTop = sub ? sub.scrollTop : 0;
      uView.innerHTML = renderAgyUsageViewHtml(ctx);
      agyUi.domKeys.usageView = uKey;
      if (sub) sub.scrollTop = prevTop;
    }
    return;
  }

  const compEl = document.getElementById("agyComposer");
  if (ctx.unlocked !== agyUi.domKeys.unlocked) {
    if (compEl) compEl.outerHTML = renderAgyComposerHtml(ctx);
    agyUi.domKeys.unlocked = ctx.unlocked;
    const inp = document.getElementById("agyPromptInput");
    if (inp && agyUi.promptDraft) autoResizeAgyInput(inp);
  } else if (ctx.unlocked) {
    syncAgyComposerChrome(ctx);
  }

  const log = document.getElementById("agyChatLog");
  if (!log) return;
  const chatKey = computeAgyChatKey(ctx);
  if (!agyUi.streaming && (opts.forceChatRebuild || opts.restoreSessionScroll || chatKey !== agyUi.domKeys.chatLog)) {
    if (!opts.forceChatRebuild && !opts.restoreSessionScroll && isAgySelectionOrTouchActive(log)) {
      return;
    }
    const prevTop = log.scrollTop;
    const prevDist = getAgyChatDistFromBottom(log);
    log.innerHTML = renderAgyChatLogInnerHtml(ctx);
    agyUi.domKeys.chatLog = chatKey;
    if (typeof AgyEmbeds !== "undefined" && AgyEmbeds) AgyEmbeds.hydrateContainer(log);
    if (opts.scrollChatToBottom) {
      agyUi.autoFollow = true;
      agyUi.hasUnseenOutput = false;
      setAgyChatScrollTop(log, log.scrollHeight);
    } else if (opts.restoreSessionScroll) {
      restoreAgyScrollBeforePaint(opts);
    } else if (opts.forceChatRebuild) {
      agyUi.autoFollow = true;
      agyUi.hasUnseenOutput = false;
      setAgyChatScrollTop(log, 0);
    } else if (agyUi.autoFollow || prevDist <= 24) {
      setAgyChatScrollTop(log, log.scrollHeight);
    } else {
      setAgyChatScrollTop(log, prevTop);
    }
  }
}

function setAppsOut(txt) {
  lastAppsOut = txt;
  const pre = document.getElementById("logsSheetPre");
  const sheet = document.getElementById("logsSheet");
  if (pre && sheet && sheet.style.display === "flex") pre.textContent = txt;
}

function findAppByName(name) {
  return ((overview && overview.apps) || []).find((a) => a.name === name || a.containerName === name) || null;
}

function openAppPrimaryLogs(appName) {
  const app = findAppByName(appName);
  if (!app) return;
  const insts = Array.isArray(app.instances) ? app.instances : [];
  const target = insts.find((i) => i.state === "run") || insts[0];
  if (!target) { showToast("No instance found", { tone: "error" }); return; }
  appNodeLogs(target.nodeId, app.name);
}

function openAppActionSheet(appName) {
  const app = findAppByName(appName);
  if (!app) return;
  const label = app.displayName || app.name;
  const items = [
    { label: "Start all", sub: "Start across cluster nodes", onClick: () => appClusterAction(app.name, "start") },
    {
      label: "Stop all",
      sub: isSingletonApp(app) ? "Takes singleton offline cluster-wide" : "Stops all instances",
      tone: "danger",
      onClick: () => {
        if (!confirm("Stop " + label + " on all nodes?")) return;
        appClusterAction(app.name, "stop");
      },
    },
  ];
  if (app.hasPrev) {
    items.push({
      label: "Rollback all",
      sub: "Restore previous version",
      tone: "amber",
      onClick: () => {
        if (!confirm("Roll back " + label + " on all nodes?")) return;
        appClusterAction(app.name, "rollback");
      },
    });
  }
  items.push({
    label: "Remove app",
    sub: "Unregister from cluster",
    tone: "danger",
    onClick: () => {
      if (!confirm("Remove " + label + " from the cluster?")) return;
      removeClusterApp(app.name);
    },
  });
  openActionSheet(label, "Fleet actions", items);
}

function openInstanceActionSheet(appName, nodeId) {
  const app = findAppByName(appName);
  if (!app) return;
  const inst = (app.instances || []).find((i) => i.nodeId === nodeId);
  if (!inst) return;
  const isDocker = app.runtime === "docker";
  const isUp = inst.state === "run";
  const cName = app.containerName || app.name;
  const label = app.displayName || cName;
  openNodeAppSheet(nodeId, isDocker ? cName : app.name, isDocker, isUp, Boolean(inst.hasPrev), label, isSingletonApp(app));
}

function openNodeAppSheet(nodeId, appSlug, isDocker, isUp, hasPrev, label, isSingleton = false) {
  const disp = label || appSlug;
  const items = [
    {
      label: "Restart",
      onClick: () => (isDocker ? appNodeDockerAction(nodeId, appSlug, "restart") : appNodeSvc(nodeId, appSlug, "restart")),
    },
    {
      label: isUp ? "Stop" : "Start",
      tone: isUp ? "danger" : "teal",
      onClick: () => {
        if (isUp) {
          const msg = isSingleton
            ? "Stop active singleton " + disp + " on " + nodeId + "? This takes it offline until another node starts."
            : "Stop " + disp + " on " + nodeId + "?";
          if (!confirm(msg)) return;
        }
        return isDocker
          ? appNodeDockerAction(nodeId, appSlug, isUp ? "stop" : "start")
          : appNodeSvc(nodeId, appSlug, isUp ? "stop" : "start");
      },
    },
    {
      label: "Logs",
      onClick: () => (isDocker ? appNodeDockerLogs(nodeId, appSlug) : appNodeLogs(nodeId, appSlug)),
    },
  ];
  if (!isDocker) {
    items.push({ label: "Edit env", onClick: () => openEnvModal(nodeId, appSlug) });
    if (hasPrev) {
      items.push({
        label: "Rollback",
        tone: "amber",
        onClick: () => {
          if (!confirm("Roll back " + disp + " on " + nodeId + "?")) return;
          appNodeRollback(nodeId, appSlug);
        },
      });
    }
  }
  openActionSheet(disp, nodeId, items);
}

function confirmDockerToggle(nodeId, containerName, label, isUp) {
  if (isUp && !confirm("Stop " + (label || containerName) + " on " + nodeId + "?")) return;
  appNodeDockerAction(nodeId, containerName, isUp ? "stop" : "start");
}

async function appNodeSvc(nodeId, name, action) {
  try {
    showToast(action + "ing " + name + " on " + nodeId + "...");
    const res = await proxyNode(nodeId, "POST", "/api/services/" + encodeURIComponent(name) + "/" + encodeURIComponent(action), {});
    setAppsOut(JSON.stringify(res, null, 2));
    showToast(name + " " + action + "ed on " + nodeId, { tone: "ok", actionLabel: "Logs", onAction: () => openLogsSheet("App output", lastAppsOut) });
    await refreshAll(true);
  } catch (e) {
    setAppsOut(e.message);
    showToast(e.message, { tone: "error" });
  }
}
async function appNodeLogs(nodeId, name) {
  try {
    openLogsSheet(name + " · " + nodeId, "Loading logs...");
    const res = await proxyNode(nodeId, "GET", "/api/services/" + encodeURIComponent(name) + "/logs?lines=80");
    const txt = "=== " + nodeId + " / " + name + " logs ===\n" + (res.data && res.data.lines ? res.data.lines : JSON.stringify(res, null, 2));
    setAppsOut(txt);
    openLogsSheet(name + " · " + nodeId, txt);
  } catch (e) {
    setAppsOut(e.message);
    openLogsSheet("Logs error", e.message);
  }
}
async function appNodeDockerAction(nodeId, containerName, action) {
  try {
    showToast("Docker " + action + " " + containerName + "...");
    setAppsOut("Running docker " + action + " for " + containerName + " on " + nodeId + "...");
    const res = await proxyNode(nodeId, "POST", "/api/docker/containers/" + encodeURIComponent(containerName) + "/" + encodeURIComponent(action), {});
    setAppsOut(JSON.stringify(res, null, 2));
    showToast(containerName + " " + action + "ed", { tone: "ok", actionLabel: "Output", onAction: () => openLogsSheet("Docker output", lastAppsOut) });
    await refreshAll(true);
  } catch (e) {
    setAppsOut(e.message);
    showToast(e.message, { tone: "error" });
  }
}
async function appNodeDockerLogs(nodeId, containerName) {
  try {
    openLogsSheet(containerName + " · " + nodeId, "Loading logs...");
    const res = await proxyNode(nodeId, "GET", "/api/docker/containers/" + encodeURIComponent(containerName) + "/logs?lines=100");
    const txt = "=== " + nodeId + " / docker:" + containerName + " logs ===\n" + (res.data && res.data.lines ? res.data.lines : JSON.stringify(res, null, 2));
    setAppsOut(txt);
    openLogsSheet(containerName + " · " + nodeId, txt);
  } catch (e) {
    setAppsOut(e.message);
    openLogsSheet("Logs error", e.message);
  }
}
async function appNodeRollback(nodeId, name) {
  try {
    showToast("Rolling back " + name + " on " + nodeId + "...");
    const res = await proxyNode(nodeId, "POST", "/api/apps/" + encodeURIComponent(name) + "/rollback", {});
    setAppsOut(JSON.stringify(res, null, 2));
    showToast("Rolled back " + name + " on " + nodeId, { tone: "ok" });
    await refreshAll(true);
  } catch (e) {
    setAppsOut(e.message);
    showToast(e.message, { tone: "error" });
  }
}
async function appClusterAction(name, action) {
  try {
    showToast(action + "ing " + name + "...");
    setAppsOut("Running fleet " + action + " for " + name + "...");
    const res = await apiAuthFetch("/api/cluster/apps/" + encodeURIComponent(name) + "/" + encodeURIComponent(action), "POST", {});
    setAppsOut(JSON.stringify(res, null, 2));
    showToast("Fleet " + action + " complete: " + name, { tone: "ok", actionLabel: "Logs", onAction: () => openLogsSheet("App output", lastAppsOut) });
    await refreshAll(true);
  } catch (e) {
    setAppsOut(e.message);
    showToast(e.message, { tone: "error" });
  }
}
async function removeClusterApp(name) {
  try {
    showToast("Removing " + name + "...");
    setAppsOut("Removing " + name + " from cluster...");
    const res = await apiAuthFetch("/api/cluster/apps/" + encodeURIComponent(name) + "/remove", "POST", {});
    setAppsOut(JSON.stringify(res, null, 2));
    showToast("Removed " + name, { tone: "ok" });
    await refreshAll(true);
  } catch (e) {
    setAppsOut(e.message);
    showToast(e.message, { tone: "error" });
  }
}
async function createNewApp() {
  const nameEl = document.getElementById("newAppName");
  const name = (nameEl ? nameEl.value : formDrafts.deploy.name).trim();
  if (!name) { showToast("Enter an app slug first", { tone: "error" }); return; }
  const target = (document.getElementById("newAppTarget") && document.getElementById("newAppTarget").value) || formDrafts.deploy.target || "all";
  const displayName = ((document.getElementById("newAppDisplay") && document.getElementById("newAppDisplay").value) || formDrafts.deploy.display).trim() || name;
  const port = parseInt((document.getElementById("newAppPort") && document.getElementById("newAppPort").value) || formDrafts.deploy.port, 10) || undefined;
  const hostname = ((document.getElementById("newAppHost") && document.getElementById("newAppHost").value) || formDrafts.deploy.host).trim() || (name + ".local");
  const command = ((document.getElementById("newAppCmd") && document.getElementById("newAppCmd").value) || formDrafts.deploy.cmd).trim();
  const gitUrl = ((document.getElementById("newAppGit") && document.getElementById("newAppGit").value) || formDrafts.deploy.git).trim();
  const gitRef = ((document.getElementById("newAppRef") && document.getElementById("newAppRef").value) || formDrafts.deploy.ref).trim();
  const npmInstall = document.getElementById("newAppNpm") ? document.getElementById("newAppNpm").checked : Boolean(formDrafts.deploy.npm);
  const envRaw = (document.getElementById("newAppEnv") && document.getElementById("newAppEnv").value) || formDrafts.deploy.env || "";
  const env = {};
  for (const line of envRaw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq > 0) env[t.slice(0, eq).trim()] = t.slice(eq + 1);
  }
  const payload = { name, displayName, port, hostname, command, gitUrl, gitRef, npmInstall, env, routePrefix: "/apps/" + name, enable: true };
  const targets = target === "all" ? ((overview && overview.nodes) || []).filter((n) => n.online).map((n) => n.nodeId) : [target];
  setAppsOut("Deploying " + name + " to " + targets.join(", ") + "...");
  showToast("Deploying " + name + "...");
  try {
    const results = [];
    for (const nid of targets) results.push({ nodeId: nid, res: await proxyNode(nid, "POST", "/api/apps", payload) });
    setAppsOut(JSON.stringify(results, null, 2));
    formDrafts.deploy = { name: "", display: "", target: "all", port: "", host: "", cmd: "", git: "", ref: "", npm: false, env: "" };
    setOpen("apps:deploy", false);
    showToast("Deployed " + displayName, { tone: "ok", actionLabel: "Logs", onAction: () => openLogsSheet("Deploy result", lastAppsOut) });
    await refreshAll(true);
  } catch (e) {
    setAppsOut(e.message);
    showToast("Deploy failed: " + e.message, { tone: "error", actionLabel: "Logs", onAction: () => openLogsSheet("Deploy error", lastAppsOut) });
  }
}
async function pollEnergyNow() {
  showToast("Polling cluster power...");
  try {
    await apiAuthFetch("/api/energy/refresh", "POST", {});
    showToast("Power updated", { tone: "ok" });
    await refreshAll(true);
  } catch (e) { showToast(e.message, { tone: "error" }); }
}
async function saveEnergyConfig() {
  const hostEl = document.getElementById("mqttHost");
  const portEl = document.getElementById("mqttPort");
  const topicEl = document.getElementById("mqttTopic");
  const rateEl = document.getElementById("mqttRate");
  try {
    await apiAuthFetch("/api/energy/config", "POST", {
      host: (hostEl ? hostEl.value : (formDrafts.mqtt && formDrafts.mqtt.host) || "").trim(),
      port: parseInt(portEl ? portEl.value : (formDrafts.mqtt && formDrafts.mqtt.port), 10) || 1883,
      topic: (topicEl ? topicEl.value : (formDrafts.mqtt && formDrafts.mqtt.topic) || "").trim(),
      ratePerKwh: parseFloat(rateEl ? rateEl.value : (formDrafts.mqtt && formDrafts.mqtt.rate)),
    });
    showToast("Saved power settings", { tone: "ok" });
    await refreshAll(true);
  } catch (e) { showToast(e.message, { tone: "error" }); }
}
function goBackFromNode() {
  goHash("#fleet");
}
function toggleNodeTorch(nodeId) {
  const key = "torch:" + nodeId;
  const next = !isOpen(key, false);
  setOpen(key, next);
  nodeHardware(nodeId, "torch", { enabled: next });
  showToast("Torch " + (next ? "ON" : "OFF") + " on " + nodeId, { tone: "ok" });
}
function openNodeHwSheet(nodeId) {
  openActionSheet("Hardware", nodeId, [
    { label: "Torch ON", onClick: () => { setOpen("torch:" + nodeId, true); nodeHardware(nodeId, "torch", { enabled: true }); } },
    { label: "Torch OFF", onClick: () => { setOpen("torch:" + nodeId, false); nodeHardware(nodeId, "torch", { enabled: false }); } },
    { label: "Vibrate", onClick: () => nodeHardware(nodeId, "vibrate", { durationMs: 400 }) },
    { label: "WakeLock", onClick: () => nodeHardware(nodeId, "wakelock", { enabled: true }) },
    { label: "Tailscale connect", onClick: () => nodeHardware(nodeId, "tailscale", { action: "connect" }) },
    { label: "Bluetooth scan", onClick: () => nodeBtScan(nodeId) },
    { label: "Android UI tree", onClick: () => nodeAndroidAction(nodeId, "/api/android/ui/tree") },
  ]);
}
async function nodeSvc(nodeId, name, action) {
  try {
    const res = await proxyNode(nodeId, "POST", "/api/services/" + encodeURIComponent(name) + "/" + encodeURIComponent(action), {});
    const pre = document.getElementById("nodeOutPre");
    if (pre) pre.textContent = JSON.stringify(res, null, 2);
    showToast(name + " " + action + "ed", { tone: "ok" });
    await refreshAll(true);
  } catch (e) {
    const pre = document.getElementById("nodeOutPre");
    if (pre) pre.textContent = e.message;
    showToast(e.message, { tone: "error" });
  }
}
async function nodeRollbackApp(nodeId, name) {
  try {
    const res = await proxyNode(nodeId, "POST", "/api/apps/" + encodeURIComponent(name) + "/rollback", {});
    const pre = document.getElementById("nodeOutPre");
    if (pre) pre.textContent = JSON.stringify(res, null, 2);
    showToast("Rolled back " + name, { tone: "ok" });
    await refreshAll(true);
  } catch (e) {
    const pre = document.getElementById("nodeOutPre");
    if (pre) pre.textContent = e.message;
    showToast(e.message, { tone: "error" });
  }
}
async function nodeSvcLogs(nodeId, name) {
  try {
    openLogsSheet(name + " · " + nodeId, "Loading logs...");
    const res = await proxyNode(nodeId, "GET", "/api/services/" + encodeURIComponent(name) + "/logs?lines=80");
    const txt = res.data && res.data.lines ? res.data.lines : JSON.stringify(res, null, 2);
    const pre = document.getElementById("nodeOutPre");
    if (pre) pre.textContent = txt;
    openLogsSheet(name + " · " + nodeId, txt);
  } catch (e) {
    openLogsSheet("Logs error", e.message);
  }
}
async function nodeDockerAction(nodeId, containerName, action) {
  try {
    const res = await proxyNode(nodeId, "POST", "/api/docker/containers/" + encodeURIComponent(containerName) + "/" + encodeURIComponent(action), {});
    const pre = document.getElementById("nodeOutPre");
    if (pre) pre.textContent = JSON.stringify(res, null, 2);
    showToast(containerName + " " + action + "ed", { tone: "ok" });
    await refreshAll(true);
  } catch (e) {
    showToast(e.message, { tone: "error" });
  }
}
async function nodeDockerLogs(nodeId, containerName) {
  try {
    openLogsSheet(containerName + " · " + nodeId, "Loading logs...");
    const res = await proxyNode(nodeId, "GET", "/api/docker/containers/" + encodeURIComponent(containerName) + "/logs?lines=100");
    const txt = res.data && res.data.lines ? res.data.lines : JSON.stringify(res, null, 2);
    const pre = document.getElementById("nodeOutPre");
    if (pre) pre.textContent = txt;
    openLogsSheet(containerName + " · " + nodeId, txt);
  } catch (e) {
    openLogsSheet("Logs error", e.message);
  }
}
async function nodeHardware(nodeId, action, body = {}) {
  try {
    const res = await proxyNode(nodeId, "POST", "/api/hardware/" + encodeURIComponent(action), body);
    const pre = document.getElementById("nodeOutPre");
    if (pre) pre.textContent = JSON.stringify(res, null, 2);
    showToast(action + " sent to " + nodeId, { tone: "ok" });
  } catch (e) {
    const pre = document.getElementById("nodeOutPre");
    if (pre) pre.textContent = e.message;
    showToast(e.message, { tone: "error" });
  }
}
async function speakTts(nodeId) {
  const inp = document.getElementById("ttsInput");
  const text = (inp ? inp.value : (formDrafts.nodeTts[nodeId] || "")).trim();
  if (!text) return;
  await nodeHardware(nodeId, "tts", { text });
}
async function nodeBtScan(nodeId) {
  try {
    const res = await proxyNode(nodeId, "POST", "/api/bt/scan", {});
    openLogsSheet("Bluetooth scan · " + nodeId, JSON.stringify(res, null, 2));
    await refreshAll(true);
  } catch (e) { showToast(e.message, { tone: "error" }); }
}
async function nodeAndroidAction(nodeId, path) {
  try {
    const res = await proxyNode(nodeId, "GET", path);
    openLogsSheet("Android UI · " + nodeId, JSON.stringify(res, null, 2));
  } catch (e) { showToast(e.message, { tone: "error" }); }
}
async function killNodeJob(nodeId, jobId) {
  try {
    const res = await proxyNode(nodeId, "DELETE", "/api/jobs/" + encodeURIComponent(jobId));
    const pre = document.getElementById("nodeOutPre");
    if (pre) pre.textContent = JSON.stringify(res, null, 2);
    showToast("Job killed", { tone: "ok" });
    await refreshAll(true);
  } catch (e) { showToast(e.message, { tone: "error" }); }
}
function quickNodeCmd(nodeId, cmd) {
  formDrafts.nodeCmd[nodeId] = cmd;
  const el = document.getElementById("nodeCmdInput");
  if (el) el.value = cmd;
  runNodeCmd(nodeId);
}
async function runNodeCmd(nodeId) {
  const el = document.getElementById("nodeCmdInput");
  const cmd = (el ? el.value : (formDrafts.nodeCmd[nodeId] || "")).trim();
  if (!cmd) return;
  const pre = document.getElementById("nodeOutPre");
  if (pre) pre.textContent = "Running on " + nodeId + "...";
  try {
    const res = await proxyNode(nodeId, "POST", "/api/exec", { command: cmd });
    const d = res.data || res;
    if (pre) pre.textContent = (d.stdout || "") + (d.stderr ? "\n[stderr]\n" + d.stderr : "") + (d.exitCode != null ? "\n[exit " + d.exitCode + "]" : "");
  } catch (e) { if (pre) pre.textContent = e.message; }
}
async function testBtAction(action) {
  const srcEl = document.getElementById("btSrcNode");
  const tgtEl = document.getElementById("btTargetInput");
  const src = (srcEl ? srcEl.value : formDrafts.btSrc) || "";
  const target = (tgtEl ? tgtEl.value : formDrafts.btTarget).trim();
  const out = document.getElementById("meshOutPre");
  if (!src) return;
  if (out) out.textContent = "Running BT " + action + " from " + src + "...";
  try {
    let body = {};
    if (action === "ping") body = { target };
    if (action === "relay") body = { target, method: "POST", path: "/api/exec", body: { command: "echo ok && hostname" } };
    const res = await proxyNode(src, "POST", "/api/bt/" + action, body);
    lastMeshOut = JSON.stringify(res, null, 2);
    if (out) out.textContent = lastMeshOut;
  } catch (e) {
    lastMeshOut = e.message;
    if (out) out.textContent = e.message;
  }
}
async function runBroadcast() {
  const inp = document.getElementById("bcastInput");
  const cmd = (inp ? inp.value : formDrafts.bcast).trim();
  if (!cmd) return;
  const out = document.getElementById("bcastOut");
  if (out) out.textContent = "Running on all nodes...";
  try {
    const res = await apiAuthFetch("/api/cluster/broadcast", "POST", { command: cmd });
    lastBcastOut = JSON.stringify(res, null, 2);
    if (out) out.textContent = lastBcastOut;
  } catch (e) { if (out) out.textContent = e.message; }
}
async function runDispatch() {
  const inp = document.getElementById("dispatchInput");
  const cmd = (inp ? inp.value : formDrafts.dispatch).trim();
  if (!cmd) return;
  const out = document.getElementById("bcastOut");
  if (out) out.textContent = "Running on best node...";
  try {
    const res = await apiAuthFetch("/api/cluster/dispatch", "POST", { command: cmd });
    lastBcastOut = JSON.stringify(res, null, 2);
    if (out) out.textContent = lastBcastOut;
  } catch (e) { if (out) out.textContent = e.message; }
}
function confirmCleanup(nodeId = "all") {
  const promptMsg = nodeId === "all"
    ? "Clean up caches and leaked helpers across all nodes?"
    : "Clean up caches and leaked helpers on " + nodeId + "?";
  if (!confirm(promptMsg)) return;
  runClusterCleanup(nodeId);
}
async function runClusterCleanup(nodeId = "all") {
  lastCleanupMsg = "Cleaning " + (nodeId === "all" ? "fleet" : nodeId) + "...";
  showToast(lastCleanupMsg);
  render(true);
  try {
    const res = await apiAuthFetch("/api/cluster/cleanup", "POST", { nodeId });
    lastCleanupMsg = "Cleaned " + (nodeId === "all" ? "fleet" : nodeId) + ": " + (res.totalKilledOrphans || 0) + " leaked, " + (res.totalFreedBytesMB || 0) + " MB freed.";
    showToast(lastCleanupMsg, { tone: "ok" });
    const nOut = document.getElementById("nodeOutPre");
    if (nOut) nOut.textContent = JSON.stringify(res, null, 2);
    await refreshAll(true);
  } catch (e) {
    lastCleanupMsg = "Cleanup failed: " + e.message;
    showToast(lastCleanupMsg, { tone: "error" });
    render(true);
  }
}

function renderGuardian() {
  const gs = guardianUi.status;
  if (!gs) {
    return '<div class="card"><h3>Guardian</h3><div class="small">Loading...</div></div>';
  }
  const cfg = gs.config || {};
  const st = gs.state || {};
  const cogs = Object.values(st.cogs || {}).sort((a, b) => String(a.nodeId).localeCompare(String(b.nodeId)));
  const mood = st.lastMood || "initializing";
  const moodDotCls = mood === "healthy" ? "" : (mood === "degraded" || mood === "critical" ? "dot-red-static" : "dot-amber");
  const latestSnap = gs.latestSnapshot || (guardianUi.history.length ? guardianUi.history[guardianUi.history.length - 1] : null);
  const curNodeMap = new Map(((latestSnap && latestSnap.nodes) || []).map((n) => [n.nodeId, n]));

  const cogPill = (state) => {
    if (state === "roaming") return ["pill-purple", "Roaming"];
    if (state === "degraded") return ["pill-amber", "Degraded"];
    if (state === "absent_accepted") return ["pill-teal", "Retired"];
    if (state === "endpoint_asleep") return ["pill-sleep", "Asleep"];
    if (state === "endpoint_active") return ["pill-purple", "VIP Active"];
    return ["pill-red", "Offline"];
  };

  const modeButtons = [
    ["auto", "Auto"],
    ["dry-run", "Dry-run"],
    ["off", "Paused"],
  ].map(([m, lbl]) =>
    '<button class="btn-sm ' + (cfg.mode === m ? "btn-primary" : "btn-ghost") + '" onclick="setGuardianConfig({mode:\'' + m + '\',enabled:' + (m !== "off") + '})">' + lbl + '</button>'
  ).join("");

  const graceOpts = [5, 15, 30, 60].map((m) =>
    '<option value="' + m + '"' + (Number(cfg.absenceGraceMinutes || 15) === m ? " selected" : "") + '>' + m + 'm grace</option>'
  ).join("");

  const headerCard = '<div class="card" style="margin-bottom:12px">' +
    '<div class="row" style="justify-content:space-between;align-items:flex-start">' +
      '<div style="flex:1 1 240px;min-width:0">' +
        '<div class="row" style="gap:7px;margin-bottom:4px">' +
          '<span class="dot-sm ' + moodDotCls + '"></span>' +
          '<span class="label">Guardian &middot; ' + esc(mood) + '</span>' +
        '</div>' +
        '<h2 style="font-size:1.18rem">' + esc(st.lastHeadline || "Watching the fleet") + '</h2>' +
        (st.lastNarrative ? '<div class="small" style="color:#cbd5e1;margin-top:4px">' + esc(st.lastNarrative) + '</div>' : '') +
        '<div class="small" style="margin-top:6px">' +
          'Sample ' + esc(st.lastSampleAt ? new Date(st.lastSampleAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "—") +
          ' &middot; Sweep ' + esc(st.lastAiRunAt ? new Date(st.lastAiRunAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "never") +
        '</div>' +
      '</div>' +
      '<button class="btn-primary" onclick="runGuardianSweep(false)"' + (guardianUi.running ? " disabled" : "") + '>' + (guardianUi.running ? "Sweeping..." : "Run sweep") + '</button>' +
    '</div>' +
    '<details style="margin-top:10px;padding-top:8px;border-top:1px solid var(--border)"' + (isOpen("grd:settings", false) ? " open" : "") + ' ontoggle="setOpen(\'grd:settings\', this.open)">' +
      '<summary class="small clickable" style="color:#7dd3fc">Settings &#9662;</summary>' +
      '<div class="row" style="margin-top:8px">' +
        '<button class="btn-sm btn-ghost" onclick="runGuardianSweep(true)"' + (guardianUi.running ? " disabled" : "") + '>Dry-run</button>' +
        modeButtons +
        '<select onchange="setGuardianConfig({absenceGraceMinutes:Number(this.value)})">' + graceOpts + '</select>' +
      '</div>' +
    '</details>' +
    (guardianUi.msg ? '<div class="small" style="color:#86efac;margin-top:8px">' + esc(guardianUi.msg) + '</div>' : '') +
    (guardianUi.err ? '<div class="small" style="color:#fca5a5;margin-top:8px">' + esc(guardianUi.err) + '</div>' : '') +
  '</div>';

  const isCalmCog = (c) => c.state === "healthy" || c.state === "endpoint_asleep" || c.state === "endpoint_active";
  const alertCogs = cogs.filter((c) => !isCalmCog(c));
  const healthyCogs = cogs.filter(isCalmCog);
  const renderCogRow = (c) => {
    const curN = curNodeMap.get(c.nodeId) || {};
    const isHealthy = c.state === "healthy";
    const isEpAsleep = c.state === "endpoint_asleep";
    const isEpActive = c.state === "endpoint_active";
    const [pCls, pTxt] = isHealthy ? ["", ""] : cogPill(c.state);
    const cogDotCls = isHealthy || isEpActive ? "" : (isEpAsleep ? "dot-sleep" : (c.state === "degraded" ? "dot-amber" : "dot-red-static"));
    return '<div class="list-row">' +
      '<div class="row" style="justify-content:space-between;flex-wrap:nowrap">' +
        '<div class="row" style="min-width:0;flex:1;gap:7px;flex-wrap:nowrap">' +
          '<span class="dot-sm ' + cogDotCls + '"></span>' +
          '<strong class="top-proc">' + esc(c.nodeId) + '</strong>' +
        '</div>' +
        (!isHealthy ? '<span class="pill ' + pCls + '">' + esc(pTxt) + '</span>' : '<span class="small num">' + esc(fmtGB(curN.availRamMB)) + ' free</span>') +
      '</div>' +
      (isEpAsleep ? (
        '<div class="small sleep-note">User endpoint asleep</div>'
      ) : (!isHealthy && !isEpActive ? (
        '<div class="small mono" style="margin-top:4px">' +
          (curN.online
            ? 'RAM ' + esc(fmtGB(curN.availRamMB)) + ' free · Swap ' + esc(curN.swapUsedPct || 0) + '% · Disk ' + esc(curN.diskUsedPct || 0) + '%'
            : 'Offline ' + esc(c.offlineMinutes || 0) + 'm') +
        '</div>' +
        (!curN.online ? (
          '<div class="row" style="margin-top:8px">' +
            (c.state !== "absent_accepted"
              ? '<button type="button" class="btn-sm btn-teal" onclick="acceptAbsentCog(\'' + esc(c.nodeId) + '\')">Retire</button>'
              : '<button type="button" class="btn-sm btn-ghost" onclick="resetCogState(\'' + esc(c.nodeId) + '\')">Re-watch</button>') +
          '</div>'
        ) : '')
      ) : '')) +
    '</div>';
  };

  const cogsHtml = '<div class="card" style="margin-bottom:12px">' +
    '<div class="row" style="justify-content:space-between;margin-bottom:8px">' +
      '<h3 style="margin:0">Nodes (' + cogs.length + ')</h3>' +
      (!alertCogs.length && healthyCogs.length ? '<span class="small">' + healthyCogs.length + ' healthy</span>' : '') +
    '</div>' +
    (!cogs.length
      ? '<div class="small">Collecting first sample...</div>'
      : (alertCogs.length ? '<div class="list-card" style="margin-bottom:8px">' + alertCogs.map(renderCogRow).join("") + '</div>' : '') +
        (healthyCogs.length
          ? '<details' + (isOpen("grd:healthy", alertCogs.length === 0 && typeof window !== "undefined" && window.innerWidth > 768) ? " open" : "") + ' ontoggle="setOpen(\'grd:healthy\', this.open)">' +
              '<summary class="small clickable" style="color:#7dd3fc">' + healthyCogs.length + ' healthy nodes &#9662;</summary>' +
              '<div class="list-card" style="margin:8px 0 0">' + healthyCogs.map(renderCogRow).join("") + '</div>' +
            '</details>'
          : '')) +
  '</div>';

  const histList = guardianUi.history.slice(-24);
  const maxRam = Math.max(1, ...histList.map((h) => (h.summary && h.summary.totalRamMB) || 1));
  const trendHtml = '<div class="card" style="margin-bottom:12px">' +
    '<div class="row" style="justify-content:space-between;margin-bottom:8px">' +
      '<div class="label">Free RAM trend (' + histList.length + ')</div>' +
      (latestSnap && latestSnap.summary
        ? '<span class="small num">' + esc(fmtGB(latestSnap.summary.availRamMB)) + ' free</span>'
        : '') +
    '</div>' +
    (histList.length
      ? '<div class="grd-bars">' + histList.map((h) => {
          const hs = h.summary || {};
          const pct = Math.max(8, Math.min(100, Math.round(((hs.availRamMB || 0) / maxRam) * 100)));
          const hasAlerts = (hs.alertCount || 0) > 0;
          const barColor = hasAlerts ? "linear-gradient(180deg,#fbbf24,#d97706)" : "linear-gradient(180deg,#38bdf8,#2563eb)";
          const tip = (h.ts ? new Date(h.ts).toLocaleTimeString() : "") + " | Free RAM: " + fmtGB(hs.availRamMB);
          return '<div class="grd-bar" title="' + esc(tip) + '" style="height:' + pct + '%;background:' + barColor + '"></div>';
        }).join("") + '</div>'
      : '<div class="small">Warming up...</div>') +
  '</div>';

  const allRuns = guardianUi.runs || [];
  const visibleRuns = guardianUi.showAllRuns ? allRuns : allRuns.slice(0, 3);
  const runsHtml = '<div class="card">' +
    '<div class="row" style="justify-content:space-between;margin-bottom:6px">' +
      '<h3 style="margin:0">Sweeps (' + allRuns.length + ')</h3>' +
      (allRuns.length > 3 ? '<button class="btn-sm btn-ghost" onclick="guardianUi.showAllRuns=!guardianUi.showAllRuns;render(true)">' + (guardianUi.showAllRuns ? "Recent 3" : "Show all (" + allRuns.length + ")") + '</button>' : '') +
    '</div>' +
    (visibleRuns.length
      ? '<div class="list-card" style="margin:0">' + visibleRuns.map((r, idx) => {
          const execs = Array.isArray(r.actionsExecuted) ? r.actionsExecuted : [];
          const v = r.verification;
          const runKey = "grd:run:" + (r.id || r.finishedAt || idx);
          return '<details class="list-row"' + (isOpen(runKey, false) ? " open" : "") + ' ontoggle="setOpen(\'' + esc(runKey) + '\', this.open)">' +
            '<summary style="cursor:pointer;list-style:none;display:flex;justify-content:space-between;align-items:center;gap:8px">' +
              '<div style="min-width:0;flex:1">' +
                '<div class="top-proc" style="font-weight:700;font-size:0.9rem">' + esc(r.headline || r.error || "Sweep") + '</div>' +
                '<div class="small">' + esc(r.mood || "ok") + (r.dryRun ? " · dry-run" : "") + (r.finishedAt ? " · " + esc(new Date(r.finishedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })) : "") + '</div>' +
              '</div>' +
              '<span class="small">&#9662;</span>' +
            '</summary>' +
            '<div style="margin-top:8px;padding-top:8px;border-top:1px solid rgba(148,163,184,0.12)">' +
              (r.narrative ? '<div class="small" style="color:#cbd5e1">' + esc(r.narrative) + '</div>' : '') +
              (execs.length
                ? '<div class="svc-chips" style="margin-top:6px">' + execs.map((a) => {
                    const cls = a.status === "executed" ? "chip-run" : a.status === "failed" || a.status === "rejected" ? "chip-down" : "chip-app";
                    const tgt = a.nodeId || a.app || "";
                    return '<span class="chip ' + cls + '">' + esc(a.type) + (tgt ? ":" + esc(tgt) : "") + ' [' + esc(a.status) + ']</span>';
                  }).join("") + '</div>'
                : '') +
              (v && !v.error
                ? '<div class="small mono" style="margin-top:6px;color:#86efac">Verified: online ' + esc(v.beforeOnline) + '&rarr;' + esc(v.afterOnline) +
                  ' · free RAM ' + esc(v.beforeAvailRamMB) + '&rarr;' + esc(v.afterAvailRamMB) + 'MB</div>'
                : '') +
            '</div>' +
          '</details>';
        }).join("") + '</div>'
      : '<div class="small">No sweeps yet.</div>') +
  '</div>';

  return headerCard + cogsHtml + trendHtml + runsHtml;
}

function render(force = false) {
  const route = parseRoute();
  const routeKey = route.view === "node" ? ("node:" + route.nodeId) : route.view;
  uiState.currentRouteKey = routeKey;
  const wasAgy = document.body.classList.contains("agy-route-active");
  const isAgy = route.view === "agy";
  if (wasAgy && !isAgy) {
    saveCurrentAgyScrollPositions();
  }
  document.getElementById("tabFleet").className = "tab" + (route.view === "fleet" || route.view === "node" ? " active" : "");
  const tabAgy = document.getElementById("tabAgy");
  if (tabAgy) tabAgy.className = "tab" + (isAgy ? " active" : "");
  const tabGrd = document.getElementById("tabGuardian");
  if (tabGrd) tabGrd.className = "tab" + (route.view === "guardian" ? " active" : "");
  document.getElementById("tabResources").className = "tab" + (route.view === "resources" ? " active" : "");
  document.getElementById("tabEnergy").className = "tab" + (route.view === "energy" ? " active" : "");
  document.getElementById("tabApps").className = "tab" + (route.view === "apps" ? " active" : "");
  document.getElementById("tabMesh").className = "tab" + (route.view === "mesh" ? " active" : "");
  document.getElementById("tabBroadcast").className = "tab" + (route.view === "broadcast" ? " active" : "");
  const tabReadme = document.getElementById("tabReadme");
  if (tabReadme) tabReadme.className = "tab" + (route.view === "readme" ? " active" : "");

  const navTabs = document.querySelector(".top-chrome .tabs");
  const navGlider = document.getElementById("navTabGlider");
  const activeNavTab = navTabs && navTabs.querySelector(".tab.active");
  if (navTabs && activeNavTab && navGlider && window.PocketUI && window.PocketUI.motion) {
    requestAnimationFrame(() => window.PocketUI.motion.glideIndicator(navTabs, activeNavTab, navGlider));
  }

  const mobTabs = {
    mobTabFleet: route.view === "fleet" || route.view === "node",
    mobTabApps: route.view === "apps",
    mobTabAgy: isAgy,
    mobTabMore: ["resources", "guardian", "energy", "mesh", "broadcast", "readme"].includes(route.view),
  };
  for (const [id, active] of Object.entries(mobTabs)) {
    const elMob = document.getElementById(id);
    if (elMob) elMob.className = "bnav-btn" + (active ? " active" : "");
  }

  const fsg = document.getElementById("fleetSummaryGrid");
  if (fsg) {
    fsg.className = "summary-grid" + (route.view !== "fleet" ? " hide-summary-all" : "");
  }
  document.documentElement.classList.toggle("agy-route-active", isAgy);
  document.body.classList.toggle("agy-route-active", isAgy);
  if (!wasAgy && isAgy) {
    window.scrollTo(0, 0);
  }
  syncAgyVisualViewport();

  const el = document.getElementById("viewContainer");
  if (isAgy) {
    uiState.lastRenderedView = "agy";
    uiState.lastRenderedHtml = "";
    if (document.getElementById("agyShell")) {
      updateAgyInPlace();
    } else {
      mountAgyView(el);
    }
    return;
  }

  let nextHtml = "";
  if (route.view === "node") nextHtml = renderNodeDetails(route.nodeId);
  else if (route.view === "guardian") nextHtml = renderGuardian();
  else if (route.view === "resources") nextHtml = renderResources();
  else if (route.view === "energy") nextHtml = renderEnergy();
  else if (route.view === "apps") nextHtml = renderApps();
  else if (route.view === "mesh") nextHtml = renderMesh();
  else if (route.view === "broadcast") nextHtml = renderBroadcast();
  else if (route.view === "readme") nextHtml = renderReadme();
  else nextHtml = renderFleet();

  if (!force && uiState.lastRenderedView === routeKey && uiState.lastRenderedHtml === nextHtml) {
    return;
  }

  el.querySelectorAll("[data-hscroll]").forEach((row) => {
    const key = row.getAttribute("data-hscroll");
    if (key) uiState.hScroll[key] = row.scrollLeft;
  });

  if (route.view === "apps" && !force && document.activeElement && document.activeElement.id === "appSearchInput") {
    const wrap = document.getElementById("appsCardsWrap");
    if (wrap) {
      const nextWrap = renderAppsCardsHtml();
      if (wrap.innerHTML !== nextWrap) wrap.innerHTML = nextWrap;
    }
    uiState.lastRenderedView = routeKey;
    return;
  }

  el.innerHTML = nextHtml;
  uiState.lastRenderedView = routeKey;
  uiState.lastRenderedHtml = nextHtml;
  if (window.PocketUI && window.PocketUI.motion) {
    window.PocketUI.motion.pulse(el, "pc-stage-enter");
  }

  el.querySelectorAll("[data-hscroll]").forEach((row) => {
    const key = row.getAttribute("data-hscroll");
    if (key && uiState.hScroll[key]) row.scrollLeft = uiState.hScroll[key];
  });
}

async function refreshAll(force = false) {
  if (refreshInFlight && !force) return;
  refreshInFlight = true;
  try {
    const route = parseRoute();
    const now = Date.now();
    const needOverview = force || !overview || route.view !== "agy" || (now - lastOverviewMs >= 30000);
    const needDrawer = force || !appDrawerState || route.view === "apps" || (now - lastAppDrawerMs >= 30000);
    const needGuardian = force || !guardianUi.status || route.view === "guardian" || (now - lastGuardianMs >= 30000);
    const needAgyQuick = force || !agyUi.info || (now - lastAgyInfoMs >= 20000);

    await Promise.all([
      needOverview ? fetchOverview() : Promise.resolve(),
      needDrawer ? fetchAppDrawer() : Promise.resolve(),
      route.view === "guardian" ? loadGuardianView() : (needGuardian ? fetchGuardianStatus() : Promise.resolve()),
      route.view === "agy"
        ? (agyUi.streaming || agyUi.loaded ? refreshAgyDashboardOnly() : loadAgyView(force))
        : (needAgyQuick ? fetchAgyQuickInfo() : Promise.resolve()),
      route.view === "readme" && !readmeUi.editing && (!readmeUi.loaded || force) ? loadReadmeView(force) : Promise.resolve(),
    ]);
    if (!authState.syncedOnce) {
      ensureSessionAlive({ force: true }).catch(() => {});
    }
    if (route.view === "node") {
      await fetchNodeDetails(route.nodeId);
    }
    const tappingRecently = !force && (Date.now() - uiState.lastPointerDownMs < 700);
    if (route.view === "agy") {
      if (document.getElementById("agyShell")) {
        updateAgyInPlace();
      } else if (force || (!isUserEditingForm() && !tappingRecently)) {
        render(force);
      }
    } else if (force || (!isUserEditingForm() && !tappingRecently)) {
      render(force);
    }
  } catch (err) {
    const hp = document.getElementById("haPill");
    const hd = document.getElementById("haDot");
    const ht = document.getElementById("haText");
    if (hp) hp.className = "pill pill-red hide-mobile";
    if (hd) hd.className = "dot dot-red";
    if (ht) ht.textContent = "Reconnecting...";
    const mobDot = document.getElementById("mobHaDot");
    if (mobDot) mobDot.className = "dot dot-red";
    const mobSubLabel = document.getElementById("mobSubLabel");
    if (mobSubLabel) mobSubLabel.textContent = "Reconnecting...";
  } finally {
    refreshInFlight = false;
    lastRefreshMs = Date.now();
  }
}

window.addEventListener("hashchange", async () => {
  closeMoreSheet();
  closeActionSheet();
  closeLogsSheet();
  closeReadmeTocSheet();
  closeDrawerCustomizeSheet();
  if (uiState.currentRouteKey && uiState.currentRouteKey !== "agy") {
    uiState.routeScroll[uiState.currentRouteKey] = window.scrollY;
  }
  const route = parseRoute();
  const nextKey = route.view === "node" ? ("node:" + route.nodeId) : route.view;
  uiState.currentRouteKey = nextKey;

  if (route.view === "node") {
    selectedDetails = null;
    render(true);
    await fetchNodeDetails(route.nodeId);
  } else if (route.view === "agy") {
    if (!agyUi.loaded) render(true);
    await loadAgyView();
    if (route.sessionId) openAgyDeepLinkSession(route.sessionId);
  } else if (route.view === "guardian") {
    if (!guardianUi.loaded) render(true);
    await loadGuardianView();
  } else if (route.view === "apps") {
    await fetchAppDrawer();
  } else if (route.view === "readme") {
    if (!readmeUi.loaded) render(true);
    await loadReadmeView(false);
  }
  render(true);
  if (route.view !== "agy") {
    const savedY = uiState.routeScroll[nextKey] || 0;
    requestAnimationFrame(() => window.scrollTo(0, savedY));
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    ensureSessionAlive().catch(() => {});
    if (autoRefresh && !refreshInFlight && Date.now() - lastRefreshMs > 5000) {
      refreshAll(false);
    }
  }
});
window.addEventListener("pageshow", (ev) => {
  if (ev.persisted) {
    ensureSessionAlive({ force: true }).catch(() => {});
  }
});
window.addEventListener("online", () => {
  ensureSessionAlive({ force: true }).catch(() => {});
});
window.addEventListener("resize", () => {
  const navTabs = document.querySelector(".top-chrome .tabs");
  const navGlider = document.getElementById("navTabGlider");
  const activeNavTab = navTabs && navTabs.querySelector(".tab.active");
  if (navTabs && activeNavTab && navGlider && window.PocketUI && window.PocketUI.motion) {
    window.PocketUI.motion.glideIndicator(navTabs, activeNavTab, navGlider);
  }
});

(async () => {
  registerPocketCloudServiceWorker();
  await initAuthAndHash();
  await refreshAll(true);
  setInterval(() => {
    if (autoRefresh && !document.hidden && !refreshInFlight) refreshAll(false);
  }, 8000);
  setInterval(() => {
    if (document.visibilityState === "visible") {
      ensureSessionAlive().catch(() => {});
    }
  }, 20 * 60 * 1000);
})();

