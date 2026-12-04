let overview = null;
let selectedDetails = null;
let ideasState = { ideas: [], count: 0, activeCount: 0, counts: null, updatedAt: null };
let autoRefresh = true;
let lastUpdated = null;
let envModalTarget = null;
let lastAppsOut = "Ready.";
let appsUi = { filter: "all", query: "" };
let lastBcastOut = "Ready.";
let lastMeshOut = "Ready.";
let lastCleanupMsg = "";

const SINGLETON_APP_NAMES = new Set(["node-red", "zigbee2mqtt", "mosquitto"]);

// Persistent UI disclosure, scroll, and draft state across 5s auto-refresh
const uiState = {
  open: {},
  resTab: "nodes",
  ideasSearchOpen: false,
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
let lastIdeasMs = 0;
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

// Ideas UI state preserved across refreshes
const ideasUi = {
  statusFilter: "active",
  stageFilter: "all",
  categoryFilter: "all",
  search: "",
  composerOpen: false,
  composerMoreOpen: false,
  draftTitle: "",
  draftSummary: "",
  draftCategory: "app",
  draftPriority: "medium",
  draftResources: "",
  draftTags: "",
  expandedIds: {},
  commentDrafts: {},
  msg: "",
};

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
  lastUsageFetchMs: 0,
  activeSession: null,
  defaultSessionId: null,
  selectedWorkspace: localStorage.getItem("agyWorkspace") || "",
  selectedModel: localStorage.getItem("agyModel") || "",
  selectedMode: localStorage.getItem("agyMode") || "auto",
  promptDraft: "",
  pendingImages: [],
  processingImages: 0,
  queueTitleDraft: "",
  queuePromptDraft: "",
  streaming: false,
  activeRunId: null,
  activeRunSessionId: null,
  abortCtrl: null,
  voiceActive: false,
  settingsOpen: false,
  pushBusy: false,
  pushStatusMsg: "",
  msg: "",
  loaded: false,
  dashFilter: "all",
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
  if (h === "#agy") return { view: "agy" };
  if (h === "#guardian") return { view: "guardian" };
  if (h === "#resources") return { view: "resources" };
  if (h === "#energy") return { view: "energy" };
  if (h === "#ideas") return { view: "ideas" };
  if (h === "#apps") return { view: "apps" };
  if (h === "#mesh") return { view: "mesh" };
  if (h === "#broadcast") return { view: "broadcast" };
  if (h === "#readme" || h === "#docs") return { view: "readme" };
  return { view: "fleet" };
}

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

function barClass(pct) {
  if (pct >= 85) return "bar-red";
  if (pct >= 65) return "bar-amber";
  return "bar-green";
}

function isIdeaActive(it) {
  return Boolean(it && it.status !== "shipped" && it.status !== "archived");
}

function getActiveIdeasCount() {
  const list = (ideasState && Array.isArray(ideasState.ideas)) ? ideasState.ideas : [];
  if (list.length > 0 || !ideasState || typeof ideasState.activeCount !== "number") {
    return list.filter(isIdeaActive).length;
  }
  return ideasState.activeCount;
}

function syncIdeasBadges() {
  const active = getActiveIdeasCount();
  for (const id of ["ideasCountBadge", "mobIdeasBadge"]) {
    const el = document.getElementById(id);
    if (!el) continue;
    if (active > 0) {
      el.textContent = String(active);
      el.style.display = "inline-flex";
    } else {
      el.textContent = "0";
      el.style.display = "none";
    }
  }
}

function syncMoreAlertDot() {
  const gs = guardianUi.status;
  const st = gs && gs.state ? gs.state : {};
  const mood = st.lastMood || "initializing";
  const gAlert = Boolean(gs && gs.available && (mood === "degraded" || mood === "critical"));
  const offlineNodes = (overview && overview.summary && overview.summary.offlineNodes) || 0;
  const downApp = Boolean(
    overview && Array.isArray(overview.apps) &&
    overview.apps.some((a) => !a.system && a.runtime !== "docker" && a.healthyInstances === 0)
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

function getSortedAgySessions() {
  const enriched = (agyUi.sessions || []).map(enrichAgySession).filter(Boolean);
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
    if (!s || !s.id) continue;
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
    if (newlyAttention) {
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
  const sorted = getSortedAgySessions();
  const hasSessions = sorted.length > 0;
  const attentionList = hasSessions ? sorted.filter((s) => s.needsAttention) : ((agyUi.info && agyUi.info.attentionSessions) || []);
  const attentionCount = hasSessions
    ? attentionList.length
    : ((agyUi.info && Number(agyUi.info.attentionCount)) || 0);
  const hasError = attentionList.some((s) => s.attentionKind === "error" || s.attentionKind === "permission");
  const activeRuns = hasSessions
    ? sorted.filter((s) => s.runStatus === "running").length
    : ((agyUi.info && Number(agyUi.info.activeRunsCount)) || 0);
  const pendingQ = (agyUi.queue || []).filter((j) => j.status === "queued" || j.status === "running").length ||
    ((agyUi.info && agyUi.info.queuePendingCount) || 0);
  const workingCount = activeRuns + pendingQ;

  const hdrBtn = document.getElementById("agyHeaderAlertBtn");
  if (hdrBtn) {
    if (attentionCount > 0) {
      hdrBtn.className = "pill agy-dash-pill " + (hasError ? "pill-red" : "pill-amber");
      hdrBtn.innerHTML = '<span class="agy-dot-sm ' + (hasError ? "agy-dot-red" : "agy-dot-amber") + '"></span>' +
        esc(attentionCount + (attentionCount === 1 ? " AGY needs you" : " AGY need you"));
      hdrBtn.style.display = "inline-flex";
    } else if (activeRuns > 0) {
      hdrBtn.className = "pill agy-dash-pill pill-blue";
      hdrBtn.innerHTML = '<span class="agy-dot-sm agy-dot-blue"></span>' +
        esc(activeRuns + " AGY working");
      hdrBtn.style.display = "inline-flex";
    } else {
      hdrBtn.style.display = "none";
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
}

function autoResizeAgyInput(el) {
  if (!el) return;
  const log = document.getElementById("agyChatLog");
  const prevLogScroll = log ? log.scrollTop : 0;
  const prevHeight = el.style.height;
  let nextH;
  if (!el.value) {
    nextH = "40px";
  } else {
    el.style.height = "auto";
    const maxH = window.innerWidth <= 760 ? 140 : 200;
    nextH = Math.min(maxH, Math.max(40, el.scrollHeight)) + "px";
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

  // Extract Markdown links [label](url) including balanced nested parentheses
  const links = [];
  let out = "";
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === "[") {
      const closeBracket = s.indexOf("]", i + 1);
      if (closeBracket > i + 1 && s[closeBracket + 1] === "(") {
        let depth = 1;
        let j = closeBracket + 2;
        while (j < s.length && depth > 0) {
          if (s[j] === "(") depth += 1;
          else if (s[j] === ")") depth -= 1;
          j += 1;
        }
        if (depth === 0) {
          const label = s.slice(i + 1, closeBracket);
          const url = s.slice(closeBracket + 2, j - 1).trim();
          const idx = links.length;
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
      out.push(renderAgyCodeBlockHtml(lang, codeLines.join("\n"), !closed && Boolean(opts.streaming)));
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
      fetch("/api/agy/sessions", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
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
      fetch("/api/agy/sessions", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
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
  } catch (err) {
    agyUi.msg = err.message;
  }
}

function isUserEditingForm() {
  if (agyUi.settingsOpen) return true;
  if (readmeUi.editing) return true;
  const modalIds = ["authModal", "envModal", "agyImageModal", "actionSheet", "logsSheet", "ideaComposerSheet", "readmeTocSheet"];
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

async function fetchIdeas() {
  try {
    const res = await fetch("/api/ideas", { cache: "no-store" });
    if (res.ok) {
      ideasState = await res.json();
      lastIdeasMs = Date.now();
      syncIdeasBadges();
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
  const mobSubLabel = document.getElementById("mobSubLabel");
  if (mobSubLabel) {
    mobSubLabel.textContent =
      (s.onlineNodes || 0) + "/" + (s.totalNodes || 0) + " up" +
      (cur && typeof cur.power === "number" ? " · " + cur.power + "W" : "") +
      " · " + leader;
  }
  const mobDot = document.getElementById("mobHaDot");
  if (mobDot) mobDot.className = "dot" + ((s.offlineNodes || 0) > 0 ? " dot-red" : "");

  const moreRes = document.getElementById("moreResourcesMeta");
  if (moreRes) moreRes.textContent = fmtGB(s.availRamMB) + " free";
  const moreEnergy = document.getElementById("moreEnergyMeta");
  if (moreEnergy) moreEnergy.textContent = cur && typeof cur.power === "number" ? cur.power + " W" : "—";
  const meshBadge = document.getElementById("moreMeshBadge");
  if (meshBadge) {
    if ((s.offlineNodes || 0) > 0) {
      meshBadge.textContent = s.offlineNodes + " offline";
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

  const sumNodes = document.getElementById("sumNodes");
  if (sumNodes) sumNodes.textContent = (s.onlineNodes || 0) + " / " + (s.totalNodes || 0);
  const sumServed = document.getElementById("sumServed");
  if (sumServed) sumServed.textContent = s.offlineNodes ? s.offlineNodes + " offline" : "All online";

  const sumPower = document.getElementById("sumPower");
  const sumPowerSub = document.getElementById("sumPowerSub");
  if (cur && typeof cur.power === "number") {
    if (sumPower) sumPower.textContent = cur.power + " W";
    if (sumPowerSub) {
      sumPowerSub.textContent =
        (est.estMonthlyCostUsd != null ? "~$" + est.estMonthlyCostUsd + "/mo · " : "") + (e.device || "Cluster Power");
    }
  } else {
    if (sumPower) sumPower.textContent = e.connected ? "Listening..." : "MQTT off";
    if (sumPowerSub) sumPowerSub.textContent = e.lastError || e.topic || "zigbee2mqtt/cluster-power";
  }

  const sumRam = document.getElementById("sumRam");
  if (sumRam) sumRam.textContent = fmtGB(s.availRamMB) + " / " + fmtGB(s.totalRamMB);
  const sumCores = document.getElementById("sumCores");
  if (sumCores) sumCores.textContent = (s.totalCores || 0) + " cores";
  const sumDisk = document.getElementById("sumDisk");
  if (sumDisk) sumDisk.textContent = fmtStorage(s.availDiskMB) + " free";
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

  const quickHtml = '<div class="card" style="padding:9px 12px;margin-bottom:10px">' +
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

  const nodesHtml = '<div class="nodes-grid">' + nodes.map((n) => {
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
    const b = n.bridge || {};
    const model = isAndroid ? (b.model || n.model || "Android") : (n.osModel || n.model || (n.platform || "Linux"));

    let topBadge = "";
    if (!n.online) topBadge = '<span class="pill pill-red">Offline</span>';
    else if (alerts.length) topBadge = '<span class="pill ' + (alerts[0].level === "crit" ? "pill-red" : "pill-amber") + '">' + esc(alerts[0].message) + '</span>';
    else if (n.isLeader) topBadge = '<span class="pill pill-amber">Leader</span>';
    else if (n.isRoaming) topBadge = '<span class="pill pill-purple">Roaming</span>';
    else if (n.usbTetherActive) topBadge = '<span class="pill pill-teal">USB Tether</span>';
    else if (n.btTetherActive) topBadge = '<span class="pill pill-teal">BT Tether</span>';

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
    const workloadText = workloadParts.length ? workloadParts.join(" · ") : (nodeApps.length ? "Standby" : "Idle");
    const powerText = isAndroid
      ? (battPct != null ? battPct + "%" : "—") + (battTemp ? " · " + battTemp : "")
      : (battPct != null ? battPct + "%" : "AC") + (battTemp ? " · " + battTemp : "");

    return '<div class="card node-card clickable" style="padding:12px 14px" onclick="goHash(\'#node/' + encodeURIComponent(n.nodeId) + '\')">' +
      '<div class="row" style="justify-content:space-between;align-items:center;flex-wrap:nowrap">' +
        '<div class="row" style="min-width:0;flex:1;flex-wrap:nowrap;gap:8px">' +
          '<span class="dot-sm ' + (n.online ? "" : "dot-red-static") + '"></span>' +
          '<div style="min-width:0;flex:1">' +
            '<div class="top-proc" style="font-size:1rem;font-weight:700">' + esc(n.nodeId) + '</div>' +
            '<div class="small top-proc">' + esc(model) + ' · ' + esc(cores) + 'c</div>' +
          '</div>' +
        '</div>' +
        (topBadge ? '<div style="flex-shrink:0">' + topBadge + '</div>' : '') +
      '</div>' +
      '<div class="small mono hide-mobile" style="margin-top:6px;overflow-wrap:anywhere">' +
        'TS ' + esc(n.tailscaleIp || "—") + ' · LAN ' + esc(n.lanIp || "—") + ' · Up ' + esc(fmtUptime(n.osUptimeSec)) +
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
        (downSvcs.length ? '<div class="svc-chips" style="margin-top:6px">' + downSvcs.map((sv) => '<span class="pill pill-amber">' + esc(sv.name) + ' down</span>').join("") + '</div>' : '')
      ) : (
        '<div class="small" style="margin-top:8px;color:#fca5a5">' + esc(n.error || "Unreachable") + '</div>'
      )) +
    '</div>';
  }).join("") + '</div>';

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
  if (!n.online) return -1;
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
      return '<tr class="clickable" onclick="goHash(\'#node/' + encodeURIComponent(n.nodeId) + '\')">' +
        '<td><span class="dot-sm ' + (n.online ? "" : "dot-red-static") + '" style="margin-right:6px"></span><strong>' + esc(n.nodeId) + '</strong>' + (isBest ? ' <span class="pill pill-amber">&#9733; Best next</span>' : '') + '<div class="small">' + esc(osSub) + ' · ' + esc(n.procCount || 0) + ' procs</div></td>' +
        '<td>' + cores + 'c <span class="small">(' + esc(cpuPct) + ')</span></td>' +
        '<td><strong>' + fmtGB(mem.availableMB ?? mem.freeMB) + '</strong> / ' + fmtGB(mem.totalMB) + '<div class="small">Termux/User ' + esc(mem.termuxRssMB != null ? mem.termuxRssMB + " MB" : "—") + ' · Swap ' + fmtGB(mem.swapUsedMB) + '</div></td>' +
        '<td><strong>' + fmtStorage(n.disk && n.disk.availMB) + '</strong> / ' + fmtStorage(n.disk && n.disk.totalMB) + '</td>' +
        '<td>' + esc((rec.totalReclaimableMB || 0) + " MB") + '</td>' +
        '<td>' + (renderAlertPills(alerts) || '<span class="small">Healthy</span>') + '</td>' +
        '<td><button class="btn-sm btn-ghost" onclick="event.stopPropagation();confirmCleanup(\'' + esc(n.nodeId) + '\')">Clean</button></td>' +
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
      const open = isOpen("res:node:" + n.nodeId, false);

      let badge = "";
      if (!n.online) badge = '<span class="pill pill-red">Offline</span>';
      else if (alerts.length) badge = '<span class="pill ' + (alerts[0].level === "crit" ? "pill-red" : "pill-amber") + '">' + esc(alerts[0].message) + '</span>';
      else if (isBest) badge = '<span class="pill pill-amber">&#9733; Best</span>';

      return '<div class="list-row">' +
        '<button type="button" class="list-row-btn" onclick="toggleOpen(\'res:node:' + esc(n.nodeId) + '\')">' +
          '<div style="flex:1;min-width:0">' +
            '<div class="row" style="justify-content:space-between;flex-wrap:nowrap;gap:6px">' +
              '<div class="row" style="min-width:0;flex:1;flex-wrap:nowrap;gap:7px">' +
                '<span class="dot-sm ' + (n.online ? "" : "dot-red-static") + '"></span>' +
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

function statusPillClass(st) {
  if (st === "shipped") return "pill-green";
  if (st === "building") return "pill-teal";
  if (st === "planned") return "pill-blue";
  if (st === "discussing") return "pill-amber";
  if (st === "archived") return "";
  return "pill-purple";
}

function toggleIdeasSearch() {
  uiState.ideasSearchOpen = !uiState.ideasSearchOpen;
  render(true);
  if (uiState.ideasSearchOpen) {
    setTimeout(() => {
      const inp = document.getElementById("ideaSearchInput");
      if (inp) inp.focus();
    }, 30);
  }
}

function onIdeaSearchInput(val) {
  ideasUi.search = val;
  const wrap = document.getElementById("ideasCardsWrap");
  if (wrap) wrap.innerHTML = renderIdeasCardsHtml();
}

function renderIdeasCardsHtml() {
  const all = (ideasState && ideasState.ideas) || [];
  const activeList = all.filter(isIdeaActive);
  const shippedCount = all.filter((i) => i.status === "shipped").length;
  const archivedCount = all.filter((i) => i.status === "archived").length;

  const filtered = all.filter((it) => {
    if (ideasUi.statusFilter === "active") {
      if (!isIdeaActive(it)) return false;
      if (ideasUi.stageFilter !== "all" && it.status !== ideasUi.stageFilter) return false;
    } else if (it.status !== ideasUi.statusFilter) {
      return false;
    }
    if (ideasUi.categoryFilter !== "all" && it.category !== ideasUi.categoryFilter) return false;
    if (ideasUi.search) {
      const q = ideasUi.search.toLowerCase();
      const hay = [it.title, it.summary, it.resourceHint, (it.tags || []).join(" "), (it.comments || []).map((c) => c.text).join(" ")].join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!filtered.length) {
    if (ideasUi.statusFilter === "active" && !ideasUi.search && ideasUi.categoryFilter === "all" && ideasUi.stageFilter === "all" && activeList.length === 0) {
      return '<div class="card" style="text-align:center;padding:24px 16px">' +
        '<div style="font-weight:700;font-size:1rem">No active ideas</div>' +
        '<div class="small" style="margin-top:4px">Everything is shipped or archived.</div>' +
        '<div class="row" style="justify-content:center;margin-top:12px">' +
          '<button class="btn-sm btn-teal" onclick="openIdeaComposer()">+ New idea</button>' +
          (shippedCount ? '<button class="btn-sm btn-ghost" onclick="setIdeaFilter(\'status\',\'shipped\')">Shipped (' + shippedCount + ')</button>' : '') +
          (archivedCount ? '<button class="btn-sm btn-ghost" onclick="setIdeaFilter(\'status\',\'archived\')">Archived (' + archivedCount + ')</button>' : '') +
        '</div>' +
      '</div>';
    }
    return '<div class="card">No ideas match this filter.</div>';
  }

  return '<div class="list-card">' + filtered.map((it) => {
    const cmts = Array.isArray(it.comments) ? it.comments : [];
    const open = isOpen("idea:open:" + it.id, false);
    const draftVal = ideasUi.commentDrafts[it.id] || "";
    const isActive = isIdeaActive(it);
    const metaBits = [
      esc((it.category || "app").toUpperCase()),
      it.priority === "high" ? "High" : it.priority === "low" ? "Low" : "Med",
    ];
    if (cmts.length) metaBits.push("&#128172; " + cmts.length);
    if (it.resourceHint) metaBits.push(esc(it.resourceHint));

    return '<div class="list-row">' +
      '<div class="row" style="align-items:flex-start;justify-content:space-between;flex-wrap:nowrap;gap:10px">' +
        '<button type="button" class="vote-btn" title="Upvote" onclick="voteIdea(\'' + esc(it.id) + '\',1)"><span>&#9650;</span><span class="num">' + esc(it.votes || 0) + '</span></button>' +
        '<button type="button" class="list-row-btn" style="align-items:flex-start" onclick="toggleOpen(\'idea:open:' + esc(it.id) + '\')">' +
          '<div style="flex:1;min-width:0">' +
            '<div style="font-size:0.98rem;font-weight:700;line-height:1.35">' + esc(it.title) + '</div>' +
            '<div class="row" style="gap:6px;margin-top:4px">' +
              (isActive && it.status !== "idea" ? '<span class="pill ' + statusPillClass(it.status) + '">' + esc(it.status.charAt(0).toUpperCase() + it.status.slice(1)) + '</span>' : '') +
              '<span class="small" style="margin-top:0">' + metaBits.join(" · ") + '</span>' +
            '</div>' +
          '</div>' +
          '<span class="chev">' + (open ? "&#9652;" : "&#9662;") + '</span>' +
        '</button>' +
      '</div>' +
      (open ? (
        '<div class="row-expand">' +
          (it.summary ? '<div class="small" style="color:#cbd5e1;margin-bottom:8px;white-space:pre-wrap">' + esc(it.summary) + '</div>' : '') +
          ((it.tags || []).length ? '<div class="svc-chips" style="margin:0 0 10px">' + it.tags.map((tg) => '<span class="chip">#' + esc(tg) + '</span>').join("") + '</div>' : '') +
          '<div class="row" style="justify-content:space-between;margin-bottom:10px">' +
            '<div class="row">' +
              '<select class="btn-sm" aria-label="Idea status" onchange="changeIdeaStatus(\'' + esc(it.id) + '\', this.value)">' +
                ["idea", "discussing", "planned", "building", "shipped", "archived"].map((st) => '<option value="' + st + '"' + (it.status === st ? " selected" : "") + '>' + st.charAt(0).toUpperCase() + st.slice(1) + '</option>').join("") +
              '</select>' +
              (isActive ? '<button type="button" class="btn-sm btn-teal" onclick="openIdeaAgySheet(\'' + esc(it.id) + '\')">Send to AGY &#9662;</button>' : '') +
            '</div>' +
            '<div class="row">' +
              (it.status !== "archived"
                ? '<button type="button" class="btn-sm btn-ghost" onclick="changeIdeaStatus(\'' + esc(it.id) + '\', \'archived\')">Archive</button>'
                : '<button type="button" class="btn-sm btn-ghost" onclick="changeIdeaStatus(\'' + esc(it.id) + '\', \'idea\')">Restore</button>' +
                  '<button type="button" class="btn-sm btn-danger" onclick="confirmDeleteIdea(\'' + esc(it.id) + '\')">Delete</button>') +
            '</div>' +
          '</div>' +
          '<div class="thread-box">' +
            (cmts.length ? cmts.map((c) =>
              '<div class="cmt ' + (c.author === "agent" ? "cmt-agent" : "cmt-user") + '">' +
                '<div class="row" style="justify-content:space-between;margin-bottom:3px">' +
                  '<strong>' + esc(c.authorName || (c.author === "agent" ? "Antigravity" : "Owner")) + '</strong>' +
                  '<span class="small">' + esc(new Date(c.createdAt).toLocaleString()) + '</span>' +
                '</div>' +
                '<div>' + esc(c.text) + '</div>' +
              '</div>'
            ).join("") : '<div class="small">No comments yet.</div>') +
            '<div class="row">' +
              '<input id="cmtInput-' + esc(it.id) + '" placeholder="Add a comment..." style="flex:1;min-width:0" value="' + esc(draftVal) + '" oninput="ideasUi.commentDrafts[\'' + esc(it.id) + '\']=this.value" onkeydown="if(event.key===\'Enter\') postIdeaComment(\'' + esc(it.id) + '\')" />' +
              '<button type="button" class="btn-sm btn-primary" onclick="postIdeaComment(\'' + esc(it.id) + '\')">Post</button>' +
            '</div>' +
          '</div>' +
        '</div>'
      ) : '') +
    '</div>';
  }).join("") + '</div>';
}

function renderIdeas() {
  const all = (ideasState && ideasState.ideas) || [];
  const activeList = all.filter(isIdeaActive);
  const counts = {
    active: activeList.length,
    shipped: all.filter((i) => i.status === "shipped").length,
    archived: all.filter((i) => i.status === "archived").length,
  };
  const stageCounts = {};
  for (const it of activeList) stageCounts[it.status] = (stageCounts[it.status] || 0) + 1;
  const distinctStages = Object.keys(stageCounts).length;

  const topBar = '<div class="view-bar">' +
    '<div class="seg-bar">' +
      '<button type="button" class="seg-btn ' + (ideasUi.statusFilter === "active" ? "active" : "") + '" onclick="setIdeaFilter(\'status\',\'active\')">Active (' + counts.active + ')</button>' +
      '<button type="button" class="seg-btn ' + (ideasUi.statusFilter === "shipped" ? "active" : "") + '" onclick="setIdeaFilter(\'status\',\'shipped\')">Shipped (' + counts.shipped + ')</button>' +
      '<button type="button" class="seg-btn ' + (ideasUi.statusFilter === "archived" ? "active" : "") + '" onclick="setIdeaFilter(\'status\',\'archived\')">Archived (' + counts.archived + ')</button>' +
    '</div>' +
    '<div class="row">' +
      '<button type="button" class="btn-sm ' + (uiState.ideasSearchOpen || ideasUi.search ? "btn-primary" : "btn-ghost") + '" aria-label="Search ideas" onclick="toggleIdeasSearch()">&#128269;</button>' +
      '<button type="button" class="btn-sm btn-teal" onclick="openIdeaComposer()">+ New</button>' +
    '</div>' +
  '</div>';

  const stageBar = ideasUi.statusFilter === "active" && activeList.length > 3 && distinctStages > 1
    ? '<div class="row h-scroll-row" data-hscroll="ideas-stages" style="margin-bottom:10px">' +
        ["all", "idea", "discussing", "planned", "building"].filter((st) => st === "all" || stageCounts[st]).map((st) =>
          '<button type="button" class="btn-sm ' + (ideasUi.stageFilter === st ? "btn-primary" : "btn-ghost") + '" onclick="setIdeaFilter(\'stage\',\'' + st + '\')">' +
            esc(st === "all" ? "All active" : st.charAt(0).toUpperCase() + st.slice(1)) + (st !== "all" ? " (" + stageCounts[st] + ")" : "") +
          '</button>'
        ).join("") +
      '</div>'
    : "";

  const searchBar = (uiState.ideasSearchOpen || ideasUi.search || ideasUi.categoryFilter !== "all")
    ? '<div class="card" style="padding:10px 12px;margin-bottom:12px">' +
        '<div class="row">' +
          '<input id="ideaSearchInput" placeholder="Search ideas..." value="' + esc(ideasUi.search) + '" oninput="onIdeaSearchInput(this.value)" style="flex:1;min-width:140px" />' +
          '<select aria-label="Category" onchange="setIdeaFilter(\'category\', this.value)">' +
            '<option value="all"' + (ideasUi.categoryFilter === "all" ? " selected" : "") + '>All categories</option>' +
            ["app", "automation", "ai", "infra", "hardware", "ui"].map((c) => '<option value="' + c + '"' + (ideasUi.categoryFilter === c ? " selected" : "") + '>' + c.toUpperCase() + '</option>').join("") +
          '</select>' +
        '</div>' +
      '</div>'
    : "";

  return topBar + stageBar + searchBar + '<div id="ideasCardsWrap">' + renderIdeasCardsHtml() + '</div>';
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
  const n = String((app && (app.containerName || app.name)) || "").toLowerCase();
  if (app && app.system) return "System";
  if (n.includes("disc") || n.includes("media") || n.includes("kodi")) return "Media";
  if (n === "waymark") return "Productivity";
  if (n.includes("home") || n.includes("zigbee") || n.includes("frigate") || n.includes("node-red") || n.includes("mosquitto") || n === "mqtt") return "Smart Home";
  return "Infrastructure";
}

function getAppSvgIcon(app) {
  const n = String((app && (app.containerName || app.name)) || "").toLowerCase();
  if (n === "disc-caster") {
    return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/><path d="M12 7a5 5 0 0 1 5 5"/></svg>';
  }
  if (n === "home-hub" || n === "homeassistant") {
    return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5L12 3l9 7.5"/><path d="M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5"/><path d="M9.5 21v-6h5v6"/></svg>';
  }
  if (n === "waymark") {
    return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 10v10"/></svg>';
  }
  if (n === "mqtt-profiler") {
    return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 20 9 4 6 12 2 12"/></svg>';
  }
  if (n.includes("frigate")) {
    return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>';
  }
  if (n.includes("node-red")) {
    return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="6" height="6" rx="1.5"/><rect x="16" y="4" width="6" height="6" rx="1.5"/><rect x="9" y="14" width="6" height="6" rx="1.5"/><path d="M8 7h8M5 10v4a3 3 0 0 0 3 3h1M19 10v4a3 3 0 0 1-3 3h-1"/></svg>';
  }
  if (n.includes("zigbee")) {
    return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l8.5 5v10L12 22l-8.5-5V7L12 2z"/><path d="M8 9h8l-8 6h8"/></svg>';
  }
  if (n.includes("mosquitto") || n === "mqtt") {
    return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.2 19.1 19.1"/></svg>';
  }
  if (n === "pocket-cloud") {
    return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 2.5L20 7V17L12 21.5L4 17V7L12 2.5Z"/><circle cx="12" cy="12" r="2.6"/></svg>';
  }
  if (app && app.runtime === "docker") {
    return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>';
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

function renderAppInstanceMiniRow(app, inst, isDocker) {
  const isUp = inst.state === "run";
  const port = isDocker ? (app.webPort || app.port) : (app.system ? (inst.port || app.port) : app.port);
  const url = isDocker
    ? pickNodeDirectUrl(inst, inst.directUrl, port, inst.webScheme || app.webScheme || "http")
    : pickNodeDirectUrl(inst, inst.directUrl, port, "http", app.basePath || "");
  const statusTxt = isDocker
    ? (inst.dockerStatus || inst.dockerState || inst.state)
    : (isUp ? "Active" : "Standby");
  return '<div class="row" style="justify-content:space-between;padding:7px 0;border-top:1px solid rgba(148,163,184,0.1);flex-wrap:nowrap">' +
    '<div class="row" style="min-width:0;flex:1;flex-wrap:nowrap;gap:8px">' +
      '<span class="dot-sm ' + (isUp ? "" : (isDocker ? "dot-muted" : "dot-amber")) + '"></span>' +
      '<strong class="top-proc" style="font-size:0.84rem">' + esc(inst.nodeId) + '</strong>' +
      (!isUp || isDocker ? '<span class="small top-proc">' + esc(statusTxt) + '</span>' : '') +
    '</div>' +
    '<div class="row" style="flex-shrink:0;gap:6px">' +
      (url && isUp ? '<a class="btn-sm btn-ghost open-btn mono" href="' + esc(url) + '" target="_blank" rel="noopener">:' + esc(port) + ' &nearr;</a>' : '') +
      (!app.system ? '<button type="button" class="btn-sm btn-ghost" aria-label="Instance actions" onclick="openInstanceActionSheet(\'' + esc(app.name) + '\',\'' + esc(inst.nodeId) + '\')">&ctdot;</button>' : '') +
    '</div>' +
  '</div>';
}

function renderAppCard(app) {
  const isDocker = app.runtime === "docker";
  const isSingleton = isSingletonApp(app);
  const instList = Array.isArray(app.instances) ? app.instances : [];
  const open = isOpen("app:" + app.name, false);
  const openUrl = getAppOpenUrl(app);
  const cName = app.containerName || app.name;
  const accent = app.color || (isDocker ? "#0ea5e9" : "#3b82f6");
  const cat = classifyAppCategory(app);
  const isDown = !isDocker && app.healthyInstances === 0;
  const isStoppedDocker = isDocker && app.healthyInstances === 0;

  let statusPill = "";
  if (isDocker) {
    const primary = instList[0] || {};
    if (app.healthyInstances > 0) {
      statusPill = '<span class="pill pill-green"><span class="dot-sm"></span>Running</span>';
    } else {
      statusPill = '<span class="pill">Stopped</span>';
    }
  } else if (isSingleton) {
    const activeInst = instList.find((i) => i.state === "run");
    if (activeInst) {
      statusPill = '<span class="pill pill-green"><span class="dot-sm"></span>Active</span>';
    } else {
      statusPill = '<span class="pill pill-red"><span class="dot-sm dot-red-static"></span>Down</span>';
    }
  } else {
    if (app.healthyInstances === 0) {
      statusPill = '<span class="pill pill-red"><span class="dot-sm dot-red-static"></span>0/' + esc(app.totalInstances) + '</span>';
    } else if (app.healthyInstances < app.totalInstances) {
      statusPill = '<span class="pill pill-amber"><span class="dot-sm dot-amber"></span>' + esc(app.healthyInstances) + '/' + esc(app.totalInstances) + '</span>';
    } else {
      statusPill = '<span class="pill pill-green"><span class="dot-sm"></span>' + esc(app.healthyInstances) + '/' + esc(app.totalInstances) + '</span>';
    }
  }

  const activeNodes = instList.filter((i) => i.state === "run").map((i) => i.nodeId);
  const hostChip = activeNodes.length
    ? (activeNodes.length === 1 ? activeNodes[0] : activeNodes.length + " nodes")
    : ((instList[0] && instList[0].nodeId) || "unassigned");
  const portChip = (isDocker ? (app.webPort || app.port) : app.port) ? (":" + (isDocker ? (app.webPort || app.port) : app.port)) : null;

  let actionsRight = '<div class="row" style="gap:6px">';
  if (!app.system && !isDocker) {
    actionsRight += '<button type="button" class="btn-sm btn-ghost" onclick="appClusterAction(\'' + esc(app.name) + '\',\'restart\')">Restart</button>' +
      '<button type="button" class="btn-sm btn-ghost" onclick="openAppPrimaryLogs(\'' + esc(app.name) + '\')">Logs</button>';
  } else if (isDocker) {
    const primaryNode = (instList[0] && instList[0].nodeId) || "docker-host";
    const isUp = app.healthyInstances > 0;
    actionsRight += '<button type="button" class="btn-sm ' + (isUp ? "btn-ghost" : "btn-teal") + '" onclick="confirmDockerToggle(\'' + esc(primaryNode) + '\',\'' + esc(cName) + '\',\'' + esc(app.displayName || cName) + '\',' + (isUp ? "true" : "false") + ')">' + (isUp ? "Restart" : "Start") + '</button>' +
      '<button type="button" class="btn-sm btn-ghost" onclick="appNodeDockerLogs(\'' + esc(primaryNode) + '\',\'' + esc(cName) + '\')">Logs</button>';
  }
  actionsRight += '<button type="button" class="btn-sm btn-ghost" onclick="toggleOpen(\'app:' + esc(app.name) + '\')">' + instList.length + ' ' + (open ? "&#9652;" : "&#9662;") + '</button>';
  if (!app.system && !isDocker) {
    actionsRight += '<button type="button" class="btn-sm btn-ghost" aria-label="App options" onclick="openAppActionSheet(\'' + esc(app.name) + '\')">&ctdot;</button>';
  } else if (isDocker) {
    const pNode = (instList[0] && instList[0].nodeId) || "docker-host";
    actionsRight += '<button type="button" class="btn-sm btn-ghost" aria-label="Container options" onclick="openInstanceActionSheet(\'' + esc(app.name) + '\',\'' + esc(pNode) + '\')">&ctdot;</button>';
  }
  actionsRight += '</div>';

  let expandedBody = "";
  if (open) {
    let instancesHtml = "";
    if (isSingleton) {
      const activeInsts = instList.filter((i) => i.state === "run");
      const standbyInsts = instList.filter((i) => i.state !== "run");
      const standbyOpen = isOpen("app:standby:" + app.name, false);
      instancesHtml = activeInsts.map((i) => renderAppInstanceMiniRow(app, i, false)).join("") +
        (standbyInsts.length
          ? '<div style="margin-top:6px">' +
              '<button type="button" class="btn-sm btn-ghost" style="width:100%;justify-content:space-between" onclick="toggleOpen(\'app:standby:' + esc(app.name) + '\')">' +
                '<span>' + standbyInsts.length + ' standby nodes</span><span>' + (standbyOpen ? "&#9652;" : "&#9662;") + '</span>' +
              '</button>' +
              (standbyOpen ? '<div style="margin-top:4px">' + standbyInsts.map((i) => renderAppInstanceMiniRow(app, i, false)).join("") + '</div>' : '') +
            '</div>'
          : '');
    } else {
      instancesHtml = instList.map((i) => renderAppInstanceMiniRow(app, i, isDocker)).join("");
    }
    expandedBody = '<div class="app-card-instances">' + (instancesHtml || '<div class="small" style="padding:6px 0">No node instances registered.</div>') + '</div>';
  }

  const descText = app.description || (isDocker ? (app.dockerImage || "Docker service") : "Pocket Cloud hosted service");
  return '<article class="app-card' + (isDown ? " is-down" : "") + (isStoppedDocker ? " is-stopped" : "") + '" style="--app-accent:' + esc(accent) + '">' +
    '<div class="app-card-head">' +
      '<div class="row" style="gap:11px;min-width:0;flex:1;flex-wrap:nowrap">' +
        '<div class="app-badge" style="--app-accent:' + esc(accent) + '">' + getAppSvgIcon(app) + '</div>' +
        '<div style="min-width:0;flex:1">' +
          '<div class="app-card-title">' + esc(app.displayName || app.name) + '</div>' +
          '<div class="app-card-sub">' + esc(cat) + (app.version ? ' &middot; v' + esc(app.version) : '') + '</div>' +
        '</div>' +
      '</div>' +
      statusPill +
    '</div>' +
    '<div class="app-card-desc">' + esc(descText) + '</div>' +
    '<div class="app-card-meta">' +
      '<span class="app-chip-tag">' + esc(hostChip) + '</span>' +
      (portChip ? '<span class="app-chip-tag mono">' + esc(portChip) + '</span>' : '') +
      (app.routePrefix && !app.system ? '<span class="app-chip-tag mono">' + esc(app.routePrefix) + '</span>' : '') +
      (isDocker ? '<span class="app-chip-tag">docker</span>' : (isSingleton ? '<span class="app-chip-tag">HA singleton</span>' : '')) +
    '</div>' +
    '<div class="app-card-actions">' +
      (openUrl ? '<a class="app-open-cta" href="' + esc(openUrl) + '" target="_blank" rel="noopener">Open &nearr;</a>' : '<span class="small">' + (isSingleton ? 'HA Standby' : (app.system ? 'Core' : 'Offline')) + '</span>') +
      actionsRight +
    '</div>' +
    expandedBody +
  '</article>';
}

function renderAppsCardsHtml() {
  const apps = (overview && overview.apps) || [];
  const f = appsUi.filter || "all";
  const q = String(appsUi.query || "").trim().toLowerCase();

  const matchQuery = (a) => {
    if (!q) return true;
    const hay = [
      a.name,
      a.displayName,
      a.description,
      a.routePrefix,
      classifyAppCategory(a),
      ...(a.instances || []).map((i) => i.nodeId),
    ].join(" ").toLowerCase();
    return hay.includes(q);
  };

  const hostedAll = apps.filter((a) => a.runtime !== "docker" && matchQuery(a));
  const webApps = hostedAll.filter((a) => !a.system && !isSingletonApp(a)).slice().sort((a, b) => {
    const ra = a.healthyInstances > 0 ? 0 : 1;
    const rb = b.healthyInstances > 0 ? 0 : 1;
    if (ra !== rb) return ra - rb;
    return String(a.displayName || a.name).localeCompare(String(b.displayName || b.name));
  });
  const singletons = hostedAll.filter((a) => !a.system && isSingletonApp(a));
  const coreApps = hostedAll.filter((a) => a.system);
  const dockerAll = apps.filter((a) => a.runtime === "docker" && matchQuery(a));
  const runningDocker = dockerAll.filter((a) => a.healthyInstances > 0);
  const stoppedDocker = dockerAll.filter((a) => a.healthyInstances === 0);

  let html = "";
  if (f === "all" || f === "hosted") {
    html += '<div class="apps-section-head"><div class="apps-section-title">Cluster Web Apps <span class="apps-section-count">' + webApps.length + '</span></div><div class="small hide-mobile">Reverse-proxied across HA VIP</div></div>';
    html += webApps.length
      ? '<div class="apps-card-grid">' + webApps.map(renderAppCard).join("") + '</div>'
      : '<div class="card" style="margin-bottom:14px"><div class="small">No matching cluster web apps.</div></div>';
  }

  if ((f === "all" || f === "hosted" || f === "singletons") && singletons.length) {
    html += '<div class="apps-section-head"><div class="apps-section-title">HA Smart-Home Singletons <span class="apps-section-count">' + singletons.length + '</span></div><div class="small hide-mobile">1 active leader + warm standbys</div></div>';
    html += '<div class="apps-card-grid">' + singletons.map(renderAppCard).join("") + '</div>';
  }

  if (f === "all" || f === "docker") {
    html += '<div class="apps-section-head"><div class="apps-section-title">Docker Services <span class="apps-section-count">' + runningDocker.length + '/' + dockerAll.length + ' up</span></div><div class="small hide-mobile">Auto-discovered containers</div></div>';
    if (runningDocker.length) {
      html += '<div class="apps-card-grid">' + runningDocker.map(renderAppCard).join("") + '</div>';
    } else if (f === "docker" && !stoppedDocker.length) {
      html += '<div class="card" style="margin-bottom:14px"><div class="small">No Docker containers found.</div></div>';
    }
    if (stoppedDocker.length) {
      html += '<details class="card drawer-card" style="margin-bottom:14px"' + (isOpen("apps:docker-stopped", runningDocker.length === 0 || f === "docker") ? " open" : "") + ' ontoggle="setOpen(\'apps:docker-stopped\', this.open)">' +
        '<summary><span>Stopped &amp; Standby Containers (' + stoppedDocker.length + ')</span><span class="small">&#9662;</span></summary>' +
        '<div class="apps-card-grid" style="margin:12px 0 0">' + stoppedDocker.map(renderAppCard).join("") + '</div>' +
      '</details>';
    }
  }

  if (f === "attention") {
    const attentionApps = [...hostedAll, ...dockerAll].filter((a) => !a.system && a.healthyInstances === 0);
    html = '<div class="apps-section-head"><div class="apps-section-title">Needs Attention / Stopped <span class="apps-section-count">' + attentionApps.length + '</span></div></div>' +
      (attentionApps.length
        ? '<div class="apps-card-grid">' + attentionApps.map(renderAppCard).join("") + '</div>'
        : '<div class="card"><div class="small" style="color:#86efac">Every service and app in the cluster is healthy.</div></div>');
  }

  if ((f === "all" || f === "hosted") && coreApps.length) {
    html += '<div class="desktop-only">' +
      '<div class="apps-section-head"><div class="apps-section-title">System Core <span class="apps-section-count">' + coreApps.length + '</span></div></div>' +
      '<div class="apps-card-grid">' + coreApps.map(renderAppCard).join("") + '</div>' +
    '</div>';
  }

  return html || '<div class="card"><div class="small">No apps match this filter.</div></div>';
}

function renderApps() {
  const apps = (overview && overview.apps) || [];
  const nodes = ((overview && overview.nodes) || []).filter((n) => n.online);
  const userHosted = apps.filter((a) => a.runtime !== "docker" && !a.system);
  const dockerApps = apps.filter((a) => a.runtime === "docker");
  const allUser = [...userHosted, ...dockerApps];
  const runningApps = allUser.filter((a) => a.healthyInstances > 0);
  const downApps = allUser.filter((a) => a.healthyInstances === 0);
  const totalUpInst = allUser.reduce((sum, a) => sum + (a.healthyInstances || 0), 0);
  const webReadyCount = allUser.filter((a) => Boolean(getAppOpenUrl(a))).length;
  const f = appsUi.filter || "all";
  const hasLogOut = Boolean(lastAppsOut && lastAppsOut !== "Ready." && lastAppsOut !== "Cleared.");

  const heroBar = '<div class="apps-hero">' +
    '<div class="row" style="justify-content:space-between;align-items:flex-start">' +
      '<div>' +
        '<h2 style="font-size:1.25rem">Cluster App Studio</h2>' +
        '<div class="sub">Launch hosted web apps, manage HA singletons, and control Docker containers across ' + nodes.length + ' online nodes.</div>' +
      '</div>' +
      '<div class="row">' +
        '<button type="button" class="btn-sm ' + (hasLogOut ? "btn-primary" : "btn-ghost") + '" onclick="openLogsSheet(\'App output\', lastAppsOut)">Logs</button>' +
        '<button type="button" class="btn-sm btn-teal" onclick="toggleOpen(\'apps:deploy\')">' + (isOpen("apps:deploy") ? "Close" : "+ Deploy App") + '</button>' +
      '</div>' +
    '</div>' +
    '<div class="apps-kpi-row">' +
      '<div class="apps-kpi"><div class="label">Running</div><div class="val num" style="color:#86efac">' + runningApps.length + '<span class="small"> / ' + allUser.length + '</span></div></div>' +
      '<div class="apps-kpi"><div class="label">Live Instances</div><div class="val num">' + totalUpInst + '</div></div>' +
      '<div class="apps-kpi"><div class="label">Web UIs Ready</div><div class="val num" style="color:#7dd3fc">' + webReadyCount + '</div></div>' +
      '<div class="apps-kpi"><div class="label">Stopped / Idle</div><div class="val num" style="color:' + (downApps.length ? "#fde68a" : "#86efac") + '">' + downApps.length + '</div></div>' +
    '</div>' +
  '</div>';

  const toolbar = '<div class="apps-toolbar">' +
    '<div class="apps-search-wrap">' +
      '<span class="apps-search-icon"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/></svg></span>' +
      '<input id="appSearchInput" class="apps-search-input" placeholder="Search apps, nodes, routes..." value="' + esc(appsUi.query || "") + '" oninput="onAppSearchInput(this.value)" />' +
      '<button id="appsSearchClear" type="button" class="apps-search-clear" style="display:' + (appsUi.query ? "inline-flex" : "none") + '" onclick="clearAppSearch()" aria-label="Clear search">&times;</button>' +
    '</div>' +
    '<div class="seg-bar">' +
      '<button type="button" class="seg-btn ' + (f === "all" ? "active" : "") + '" onclick="setAppsFilter(\'all\')">All (' + allUser.length + ')</button>' +
      '<button type="button" class="seg-btn ' + (f === "hosted" ? "active" : "") + '" onclick="setAppsFilter(\'hosted\')">Web Apps (' + userHosted.length + ')</button>' +
      '<button type="button" class="seg-btn ' + (f === "docker" ? "active" : "") + '" onclick="setAppsFilter(\'docker\')">Docker (' + dockerApps.length + ')</button>' +
      '<button type="button" class="seg-btn ' + (f === "attention" ? "active" : "") + '" onclick="setAppsFilter(\'attention\')">Stopped (' + downApps.length + ')</button>' +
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

  return heroBar + toolbar + deployDrawer + '<div id="appsCardsWrap">' + renderAppsCardsHtml() + '</div>';
}

function renderNodeDetails(nodeId) {
  const d = selectedDetails;
  if (!d || d.nodeId !== nodeId) return '<div class="card">Loading ' + esc(nodeId) + '...</div>';
  if (!d.online || !d.status) {
    return '<div class="card"><button onclick="goBackFromNode()" class="btn-sm" style="margin-bottom:12px">&lsaquo; Back</button><h2>' + esc(nodeId) + '</h2><div class="small" style="color:#fca5a5;margin-top:4px">Offline: ' + esc(d.error || "unreachable") + '</div></div>';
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
    const brCell = isAndroid
      ? (n.bridge && n.bridge.available ? ("v" + esc(n.bridge.version) + " · " + (n.btPeerCount || 0) + " BT") : "offline")
      : (renderCapPills(n) || esc(n.platform || "linux"));
    return '<tr class="clickable" onclick="goHash(\'#node/' + encodeURIComponent(n.nodeId) + '\')">' +
      '<td><span class="dot-sm ' + (n.online ? "" : "dot-red-static") + '" style="margin-right:6px"></span><strong>' + esc(n.nodeId) + '</strong></td>' +
      '<td>' + (n.isLeader ? '<span class="pill pill-amber">Leader</span>' : (n.online ? '<span class="small">Standby</span>' : '<span class="pill pill-red">Offline</span>')) + '</td>' +
      '<td class="mono">' + esc(n.lanIp || "—") + '</td>' +
      '<td class="mono">' + esc(n.tailscaleIp || "—") + '</td>' +
      '<td class="mono">' + esc(n.hostname || "—") + '</td>' +
      '<td>' + brCell + '</td></tr>';
  }).join("");

  const meshMob = nodes.map((n) =>
    '<div class="list-row clickable" onclick="goHash(\'#node/' + encodeURIComponent(n.nodeId) + '\')">' +
      '<div class="row" style="justify-content:space-between;flex-wrap:nowrap">' +
        '<div class="row" style="gap:7px;min-width:0;flex:1"><span class="dot-sm ' + (n.online ? "" : "dot-red-static") + '"></span><strong>' + esc(n.nodeId) + '</strong></div>' +
        (n.isLeader ? '<span class="pill pill-amber">Leader</span>' : (!n.online ? '<span class="pill pill-red">Offline</span>' : '<span class="small mono">' + esc(n.tailscaleIp || n.lanIp || "—") + '</span>')) +
      '</div>' +
      '<div class="small mono" style="margin-top:3px">LAN ' + esc(n.lanIp || "—") + (n.tailscaleIp ? " · TS " + esc(n.tailscaleIp) : "") + '</div>' +
    '</div>'
  ).join("");

  const singletonNames = new Set(["node-red", "zigbee2mqtt", "mosquitto"]);
  const androidNodes = nodes.filter((n) => (n.platform || ((n.nodeId || "").startsWith("android-") ? "android" : "linux")) === "android");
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
  return '<div class="split">' +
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

// Ideas actions (open on trusted LAN without token)
function renderIdeaComposerBody() {
  const el = document.getElementById("ideaComposerBody");
  if (!el) return;
  el.innerHTML =
    '<div class="field" style="margin-bottom:10px"><label>Title</label><input id="ideaTitleInput" placeholder="What should the cluster do?" value="' + esc(ideasUi.draftTitle) + '" oninput="ideasUi.draftTitle=this.value" /></div>' +
    '<div class="field" style="margin-bottom:10px"><label>Details</label><textarea id="ideaSummaryInput" placeholder="Optional notes..." oninput="ideasUi.draftSummary=this.value">' + esc(ideasUi.draftSummary) + '</textarea></div>' +
    '<details style="margin-bottom:12px"' + (ideasUi.composerMoreOpen ? " open" : "") + ' ontoggle="ideasUi.composerMoreOpen=this.open">' +
      '<summary class="small clickable" style="color:#7dd3fc">More options &#9662;</summary>' +
      '<div class="form-grid" style="margin-top:8px">' +
        '<div class="field"><label>Category</label><select id="ideaCatInput" onchange="ideasUi.draftCategory=this.value">' +
          ["app", "automation", "ai", "infra", "hardware", "ui"].map((c) => '<option value="' + c + '"' + (ideasUi.draftCategory === c ? " selected" : "") + '>' + c.toUpperCase() + '</option>').join("") +
        '</select></div>' +
        '<div class="field"><label>Priority</label><select id="ideaPrioInput" onchange="ideasUi.draftPriority=this.value">' +
          ["high", "medium", "low"].map((p) => '<option value="' + p + '"' + (ideasUi.draftPriority === p ? " selected" : "") + '>' + p.charAt(0).toUpperCase() + p.slice(1) + '</option>').join("") +
        '</select></div>' +
        '<div class="field"><label>Resources</label><input id="ideaResInput" placeholder="~200 MB RAM" value="' + esc(ideasUi.draftResources) + '" oninput="ideasUi.draftResources=this.value" /></div>' +
        '<div class="field"><label>Tags</label><input id="ideaTagsInput" placeholder="voice, web" value="' + esc(ideasUi.draftTags) + '" oninput="ideasUi.draftTags=this.value" /></div>' +
      '</div>' +
    '</details>' +
    '<button type="button" class="btn-teal" style="width:100%" onclick="submitNewIdea()">Post</button>';
}
function openIdeaComposer() {
  ideasUi.composerOpen = true;
  renderIdeaComposerBody();
  const sheet = document.getElementById("ideaComposerSheet");
  if (sheet) sheet.style.display = "flex";
  setTimeout(() => {
    const inp = document.getElementById("ideaTitleInput");
    if (inp) inp.focus();
  }, 40);
}
function closeIdeaComposer() {
  ideasUi.composerOpen = false;
  const sheet = document.getElementById("ideaComposerSheet");
  if (sheet) sheet.style.display = "none";
}
function setIdeaFilter(kind, val) {
  if (kind === "status") {
    ideasUi.statusFilter = val;
    ideasUi.stageFilter = "all";
  }
  if (kind === "stage") ideasUi.stageFilter = val;
  if (kind === "category") ideasUi.categoryFilter = val;
  render(true);
}
function openIdeaAgySheet(id) {
  openActionSheet("Send to AGY", "", [
    { label: "Plan with AGY", sub: "Inspect repo & propose a plan", tone: "teal", onClick: () => queueIdeaWithAgy(id, "plan") },
    { label: "Build with AGY", sub: "Implement & verify changes", onClick: () => queueIdeaWithAgy(id, "auto") },
  ]);
}
async function submitNewIdea() {
  const title = ideasUi.draftTitle.trim();
  if (!title) { showToast("Enter a title first", { tone: "error" }); return; }
  try {
    const res = await fetch("/api/ideas", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title,
        summary: ideasUi.draftSummary,
        category: ideasUi.draftCategory,
        priority: ideasUi.draftPriority,
        resourceHint: ideasUi.draftResources,
        tags: ideasUi.draftTags,
        author: "user",
        authorName: "Owner",
      }),
    });
    const data = await res.json();
    if (data.snapshot) ideasState = data.snapshot;
    ideasUi.draftTitle = ""; ideasUi.draftSummary = ""; ideasUi.draftResources = ""; ideasUi.draftTags = "";
    ideasUi.statusFilter = "active";
    ideasUi.stageFilter = "all";
    closeIdeaComposer();
    syncIdeasBadges();
    showToast("Posted", { tone: "ok" });
    render(true);
  } catch (e) { showToast(e.message, { tone: "error" }); }
}
async function voteIdea(id, delta) {
  try {
    const res = await fetch("/api/ideas/" + encodeURIComponent(id) + "/vote", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ delta }),
    });
    const data = await res.json();
    if (data.snapshot) ideasState = data.snapshot;
    syncIdeasBadges();
    render(true);
  } catch {}
}
async function changeIdeaStatus(id, status) {
  const all = (ideasState && ideasState.ideas) || [];
  const cur = all.find((x) => x.id === id);
  const prevStatus = cur ? cur.status : null;
  try {
    const res = await fetch("/api/ideas/" + encodeURIComponent(id), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    });
    const data = await res.json();
    if (data.snapshot) ideasState = data.snapshot;
    syncIdeasBadges();
    render(true);
    const movedOut =
      (ideasUi.statusFilter === "active" && (status === "shipped" || status === "archived")) ||
      (ideasUi.statusFilter !== "active" && ideasUi.statusFilter !== status);
    if (movedOut && prevStatus && prevStatus !== status) {
      const lbl = status.charAt(0).toUpperCase() + status.slice(1);
      showToast(status === "archived" ? "Archived" : "Moved to " + lbl, {
        tone: "ok",
        actionLabel: "Undo",
        onAction: () => changeIdeaStatus(id, prevStatus),
      });
    }
  } catch {}
}
function confirmDeleteIdea(id) {
  if (!confirm("Permanently delete this idea across the cluster?")) return;
  deleteIdeaById(id);
}
async function postIdeaComment(id) {
  const text = (ideasUi.commentDrafts[id] || "").trim();
  if (!text) return;
  try {
    const res = await fetch("/api/ideas/" + encodeURIComponent(id) + "/comments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, author: "user", authorName: "Owner" }),
    });
    const data = await res.json();
    if (data.snapshot) ideasState = data.snapshot;
    ideasUi.commentDrafts[id] = "";
    setOpen("idea:open:" + id, true);
    syncIdeasBadges();
    render(true);
  } catch {}
}

async function queueIdeaWithAgy(id, mode = "plan") {
  const all = (ideasState && ideasState.ideas) || [];
  const it = all.find((x) => x.id === id);
  if (!it) return;
  const cmts = Array.isArray(it.comments) ? it.comments.slice(-5) : [];
  const promptLines = [
    `Idea Title: ${it.title}`,
    `Category: ${it.category || "app"} | Priority: ${it.priority || "medium"}${it.resourceHint ? ` | Resources: ${it.resourceHint}` : ""}`,
    it.summary ? `Pitch / Notes: ${it.summary}` : "",
    cmts.length ? "Recent Discussion:\n" + cmts.map((c) => `- ${c.authorName || c.author}: ${c.text}`).join("\n") : "",
    mode === "plan"
      ? "Task: Inspect the workspace and return a concise, concrete implementation plan for this idea."
      : "Task: Implement this idea cleanly in the workspace and verify your changes.",
  ].filter(Boolean);
  showToast("Queueing with AGY (" + (mode === "plan" ? "Plan" : "Build") + ")...");
  try {
    const res = await apiAuthFetch("/api/agy/queue", "POST", {
      title: (mode === "plan" ? "[Plan] " : "[Build] ") + it.title,
      prompt: promptLines.join("\n\n"),
      workspace: agyUi.selectedWorkspace || undefined,
      model: agyUi.selectedModel || agyUi.defaultModel || undefined,
      mode,
      ideaId: it.id,
      autoCommentIdea: true,
      source: "brainstorm-ui",
    });
    if (!res || !res.ok) throw new Error((res && res.error) || "Failed to enqueue AGY task");
    showToast("Queued for AGY on " + (res.hostNodeId || "workstation"), { tone: "ok" });
    await loadAgyView();
    render(true);
  } catch (e) {
    showToast("AGY queue failed: " + e.message, { tone: "error" });
  }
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

function syncAgyVisualViewport() {
  const root = document.documentElement;
  const body = document.body;
  const isAgy = body && body.classList.contains("agy-route-active");
  const vv = window.visualViewport;
  if (isAgy && vv && window.innerWidth <= 768 && (window.innerHeight - vv.height) > 120) {
    root.style.setProperty("--agy-vh", Math.round(vv.height) + "px");
    body.classList.add("agy-kb-open");
    if (window.scrollY !== 0) window.scrollTo(0, 0);
  } else {
    root.style.removeProperty("--agy-vh");
    if (body) body.classList.remove("agy-kb-open");
  }
}

window.addEventListener("pointerup", () => { agyUi.userPointerDown = false; }, { passive: true });
window.addEventListener("pointercancel", () => { agyUi.userPointerDown = false; }, { passive: true });
window.addEventListener("mouseup", () => { agyUi.userPointerDown = false; }, { passive: true });
window.addEventListener("blur", () => { agyUi.userPointerDown = false; agyUi.userTouching = false; }, { passive: true });
window.addEventListener("pointermove", (e) => {
  if (agyUi.userPointerDown && e.buttons === 0) agyUi.userPointerDown = false;
}, { passive: true });
window.addEventListener("resize", syncAgyVisualViewport, { passive: true });
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", syncAgyVisualViewport, { passive: true });
  window.visualViewport.addEventListener("scroll", syncAgyVisualViewport, { passive: true });
}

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
      if (data.session.workspaceName) agyUi.selectedWorkspace = data.session.workspaceName;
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
    await loadAgyView();
    updateAgyInPlace({ forceChatRebuild: deletingActive });
  } catch (e) {
    agyUi.msg = e.message;
    updateAgyInPlace();
  }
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
  const actWrap = document.getElementById("agyActionBtnWrap");
  if (actWrap) {
    const ctx = getAgyRenderContext();
    const nextAct = renderAgyComposerActionHtml(ctx);
    if (actWrap.innerHTML !== nextAct) actWrap.innerHTML = nextAct;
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
  agyUi.promptDraft = "";
  if (inp) {
    inp.value = "";
    autoResizeAgyInput(inp);
  }

  if (!agyUi.activeSession) {
    agyUi.activeSession = {
      id: null,
      title: (prompt || (imagesToSend.length ? "Image Analysis" : "New Chat")).split(/\r?\n/)[0].slice(0, 72),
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
    text: prompt || (imagesToSend.length === 1 ? "Attached image" : "Attached " + imagesToSend.length + " images"),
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
    const chatBody = JSON.stringify({
      sessionId: targetSession.id || null,
      prompt: prompt || (imagesToSend.length === 1 ? "Please inspect this image." : "Please inspect these images."),
      images: imagesToSend.length ? imagesToSend : undefined,
      workspace: agyUi.selectedWorkspace || undefined,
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

function startAgyVoice() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return;
  const rec = new SR();
  rec.lang = "en-US";
  rec.interimResults = false;
  agyUi.voiceActive = true;
  updateAgyInPlace();
  rec.onresult = (e) => {
    const txt = e.results && e.results[0] && e.results[0][0] ? e.results[0][0].transcript : "";
    if (txt) {
      agyUi.promptDraft = (agyUi.promptDraft ? agyUi.promptDraft + " " : "") + txt;
      const inp = document.getElementById("agyPromptInput");
      if (inp) {
        inp.value = agyUi.promptDraft;
        autoResizeAgyInput(inp);
      }
      updateAgyComposerActionOnly();
    }
  };
  rec.onerror = () => { agyUi.voiceActive = false; updateAgyInPlace(); };
  rec.onend = () => { agyUi.voiceActive = false; updateAgyInPlace(); };
  rec.start();
}

function syncAgyPushInputsFromInfo() {
  const push = (agyUi.info && agyUi.info.push) || {};
  const enabledEl = document.getElementById("agyPushEnabled");
  const topicEl = document.getElementById("agyPushTopic");
  const modeEl = document.getElementById("agyPushMode");
  const serverEl = document.getElementById("agyPushServerUrl");
  const pillEl = document.getElementById("agyPushPill");
  const statusEl = document.getElementById("agyPushStatus");
  if (enabledEl) enabledEl.checked = Boolean(push.enabled);
  if (topicEl && document.activeElement !== topicEl) topicEl.value = push.topic || "";
  if (modeEl && document.activeElement !== modeEl) modeEl.value = push.mode === "attention" ? "attention" : "all";
  if (serverEl && document.activeElement !== serverEl) serverEl.value = push.serverUrl || "https://ntfy.sh";
  if (pillEl) {
    const active = Boolean(push.enabled && push.topic);
    pillEl.className = "pill " + (active ? "pill-green" : "pill-amber");
    pillEl.textContent = active ? "On" : "Off";
  }
  if (statusEl) {
    statusEl.textContent = agyUi.pushStatusMsg || "";
  }
}

function openAgySettings() {
  agyUi.settingsOpen = true;
  agyUi.pushStatusMsg = "";
  updateAgyInPlace();
  syncAgyPushInputsFromInfo();
  if (!agyUi.info || !agyUi.info.push) {
    fetch("/api/agy/notify", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d && d.push) {
          agyUi.info = { ...(agyUi.info || {}), push: d.push };
          syncAgyPushInputsFromInfo();
        }
      })
      .catch(() => {});
  }
}

function closeAgySettings() {
  agyUi.settingsOpen = false;
  updateAgyInPlace();
}

async function copyAgyPushTopic() {
  const topicEl = document.getElementById("agyPushTopic");
  const topic = String((topicEl && topicEl.value) || (agyUi.info && agyUi.info.push && agyUi.info.push.topic) || "").trim();
  if (!topic) {
    showToast("Generate or enter an ntfy topic first", { tone: "error" });
    return;
  }
  const ok = await copyTextToClipboard(topic);
  showToast(ok !== false ? "Copied ntfy topic: " + topic : topic, { tone: "ok" });
}

async function regenerateAgyPushTopic() {
  if (agyUi.pushBusy) return;
  agyUi.pushBusy = true;
  try {
    const data = await apiAuthFetch("/api/agy/notify", "POST", { generateTopic: true, enabled: true });
    if (data && data.push) {
      agyUi.info = { ...(agyUi.info || {}), push: data.push };
      agyUi.pushStatusMsg = "Generated new topic. Subscribe to it in the ntfy iPhone app.";
      const topicEl = document.getElementById("agyPushTopic");
      if (topicEl) topicEl.value = data.push.topic || "";
      syncAgyPushInputsFromInfo();
      updateAgyInPlace();
      showToast("Generated new ntfy topic", { tone: "ok" });
    }
  } catch (e) {
    showToast("Topic update failed: " + e.message, { tone: "error" });
  } finally {
    agyUi.pushBusy = false;
  }
}

async function saveAgyPushSettings() {
  if (agyUi.pushBusy) return;
  agyUi.pushBusy = true;
  const enabledEl = document.getElementById("agyPushEnabled");
  const topicEl = document.getElementById("agyPushTopic");
  const modeEl = document.getElementById("agyPushMode");
  const serverEl = document.getElementById("agyPushServerUrl");
  try {
    const payload = {
      enabled: Boolean(enabledEl && enabledEl.checked),
      topic: topicEl ? topicEl.value.trim() : "",
      mode: modeEl ? modeEl.value : "all",
      serverUrl: serverEl ? serverEl.value.trim() : "https://ntfy.sh",
    };
    const data = await apiAuthFetch("/api/agy/notify", "POST", payload);
    if (data && data.push) {
      agyUi.info = { ...(agyUi.info || {}), push: data.push };
      agyUi.pushStatusMsg = data.push.enabled ? "iPhone push notifications saved." : "iPhone push notifications paused.";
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
  if (agyUi.pushBusy) return;
  agyUi.pushBusy = true;
  const topicEl = document.getElementById("agyPushTopic");
  const serverEl = document.getElementById("agyPushServerUrl");
  try {
    const data = await apiAuthFetch("/api/agy/notify/test", "POST", {
      topic: topicEl ? topicEl.value.trim() : "",
      serverUrl: serverEl ? serverEl.value.trim() : "",
    });
    if (data && data.ok) {
      agyUi.pushStatusMsg = "Test alert sent to your iPhone!";
      syncAgyPushInputsFromInfo();
      showToast("Sent test notification via ntfy", { tone: "ok" });
    } else {
      throw new Error((data && data.error) || "Push failed");
    }
  } catch (e) {
    showToast("Test push failed: " + e.message, { tone: "error" });
  } finally {
    agyUi.pushBusy = false;
  }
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
  const pendingQ = (agyUi.queue || []).filter((j) => j.status === "queued" || j.status === "running").length;
  const hasSpeech = Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
  const unlocked = isUnlocked();
  const wsList = agyUi.workspaces.length ? agyUi.workspaces : [{ name: "pocket-cloud", path: "" }];
  const curWs = agyUi.selectedWorkspace || (wsList[0] && wsList[0].name) || "workspace";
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
    wsKey,
    modKey,
    modeKey,
    wsOpts,
    modOpts,
    modeOpts,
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
    return '<div class="agy-msg-row agy-msg-row-user"' + msgIdAttr + ">" +
      '<div class="agy-msg agy-msg-user">' +
        (m.via === "whisper" ? '<div class="small" style="color:#fcd34d;font-weight:700;margin-bottom:4px">&#127908; Whisper Flow</div>' : "") +
        imgsHtml +
        (m.text ? '<div style="white-space:pre-wrap">' + esc(m.text) + "</div>" : "") +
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
  const actionsHtml = !isStreamingThis && m.text && m.id
    ? '<div class="agy-msg-actions">' +
        '<button type="button" class="agy-action-btn" onclick="copyAgyMessage(\'' + safeId + '\', this)">Copy</button>' +
        '<button type="button" class="agy-action-btn" onclick="toggleAgyRawMessage(\'' + safeId + '\', this)">Raw</button>' +
      "</div>"
    : "";
  return '<div class="agy-msg-row agy-msg-row-assistant"' + msgIdAttr + ">" +
    '<div class="agy-msg agy-msg-assistant">' +
      '<div class="agy-msg-head">' +
        '<span class="small" style="color:#5eead4;font-weight:700">&#10022; AGY &middot; ' + esc(m.model || shortModel) + "</span>" +
        '<span class="agy-msg-meta">' + tokBadge + durBadge + "</span>" +
      "</div>" +
      thinkingHtml +
      toolsHtml +
      '<div class="agy-msg-content"' + (isStreamingThis ? ' id="agyStreamBody"' : "") + ">" + bodyInner + "</div>" +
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
  updateAgyInPlace();
}

function renderAgyBellSvg(enabled) {
  return enabled
    ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>'
    : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13.73 21a2 2 0 0 1-3.46 0"/><path d="M18.63 13A17.89 17.89 0 0 1 18 8"/><path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14"/><path d="M18 8a6 6 0 0 0-9.33-5"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
}

function hasActiveAgyTickerSessions() {
  return getSortedAgySessions().some((s) => s.needsAttention || s.runStatus === "running");
}

function renderAgyCtxPillInnerHtml(ctx) {
  const modeShort = ctx.curMode === "auto" ? "Auto" : (ctx.curMode === "plan" ? "Plan" : "Safe");
  return '<span class="dot-sm ' + (ctx.available ? "" : "dot-amber") + '"></span>' +
    '<span class="agy-ctx-pill-ws">' + esc(ctx.curWs) + '</span>' +
    '<span class="agy-ctx-pill-sep">&middot;</span>' +
    '<span class="agy-ctx-pill-mod">' + esc(ctx.shortModel) + '</span>' +
    '<span class="agy-ctx-pill-sep hide-compact">&middot;</span>' +
    '<span class="hide-compact">' + esc(modeShort) + '</span>' +
    '<span style="color:var(--muted);flex-shrink:0;margin-left:1px">&#9662;</span>';
}

function getAgyCtxPillTitle(ctx) {
  const hostLabel = ctx.available ? (ctx.info.activeHost || "workstation") : "Offline";
  return ctx.curWs + " · " + ctx.curModelLabel + " · " + ctx.curMode + " (" + hostLabel + ") — Click to change";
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
    showToast(enable ? "Pinned as default work session for Whisper Flow" : "Default work session cleared", { tone: "ok" });
  } catch (err) {
    showToast("Failed setting default session: " + err.message, { tone: "err" });
  }
}

function renderAgySidebarItemsHtml() {
  const sorted = getSortedAgySessions();
  return sorted.length ? sorted.map((s) => {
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
        '<button type="button" class="btn-sm btn-ghost agy-side-act" onclick="event.stopPropagation();deleteAgySession(\'' + esc(s.id) + '\')">&times;</button>' +
      '</div>' +
      '<div class="small" style="margin-top:2px;font-size:0.7rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:' + (s.needsAttention ? "#fde68a" : s.runStatus === "running" ? "#93c5fd" : "var(--muted)") + '">' +
        (s.needsAttention || s.runStatus === "running" ? '<strong>' + esc(s.attentionLabel) + ':</strong> ' : '') + esc(subLine) +
      '</div>' +
    '</div>';
  }).join("") : '<div class="small">No sessions yet.</div>';
}

function renderAgySessionDashRow(s) {
  const st = agyStatusStyle(s);
  const isAct = agyUi.activeSession && agyUi.activeSession.id === s.id;
  const isDef = Boolean(s.isDefault || (agyUi.defaultSessionId && agyUi.defaultSessionId === s.id));
  const timeLbl = s.runStatus === "running"
    ? (fmtAgyAge(s.runStartedAt || s.updatedAt) || "live").replace(" ago", "")
    : (fmtAgyAge(s.lastCompletedAt || s.updatedAt) || "");
  const openLabel = s.runStatus === "running" ? "Watch live" : "Open";
  const labelClr = s.needsAttention ? (st.cardCls === "state-error" ? "#fca5a5" : "#fde68a") : (s.runStatus === "running" ? "#93c5fd" : "var(--muted)");
  return '<div class="agy-dcard ' + st.cardCls + (isAct ? " active" : "") + '" onclick="selectAgySession(\'' + esc(s.id) + '\')">' +
    '<div class="agy-dcard-top">' +
      '<div class="row" style="gap:6px;flex-wrap:nowrap;min-width:0">' +
        '<span class="agy-dot-sm ' + st.dotCls + '"></span>' +
        '<span style="font-size:0.74rem;font-weight:700;color:' + labelClr + ';white-space:nowrap">' + esc(s.attentionLabel) + '</span>' +
        (isDef ? '<span class="pill pill-amber" style="padding:1px 6px;font-size:0.66rem">&#9733; Default</span>' : '') +
      '</div>' +
      (timeLbl ? '<span class="small mono" style="font-size:0.7rem;color:var(--dim);white-space:nowrap">' + esc(timeLbl) + '</span>' : '') +
    '</div>' +
    '<div class="agy-dcard-title">' + esc(s.title) + '</div>' +
    (s.attentionSnippet ? '<div class="agy-dcard-preview">' + esc(s.attentionSnippet) + '</div>' : '') +
    '<div class="agy-dcard-foot">' +
      '<span class="agy-dcard-meta mono">' + esc(s.workspaceName || "") + ' &bull; ' + esc(s.messageCount || 0) + 'm</span>' +
      '<div class="agy-dcard-actions">' +
        '<button type="button" class="agy-dcard-btn" onclick="event.stopPropagation();selectAgySession(\'' + esc(s.id) + '\')">' + openLabel + '</button>' +
        '<button type="button" class="agy-dcard-ico" style="' + (isDef ? "color:#fbbf24;border-color:rgba(251,191,36,0.5)" : "") + '" title="' + (isDef ? "Unset default work session" : "Set as default work session") + '" onclick="event.stopPropagation();setDefaultAgySession(\'' + esc(s.id) + '\',' + (isDef ? "true" : "false") + ')">' + (isDef ? "&#9733;" : "&#9734;") + '</button>' +
        (s.runStatus !== "running"
          ? '<button type="button" class="agy-dcard-ico" title="' + (s.needsAttention ? "Mark seen" : "Flag") + '" onclick="event.stopPropagation();toggleAgySessionFlag(\'' + esc(s.id) + '\',' + (s.needsAttention ? "true" : "false") + ')">' + (s.needsAttention ? "&#10003;" : "&#9873;") + '</button>'
          : '') +
        '<button type="button" class="agy-dcard-ico" title="Delete session" onclick="event.stopPropagation();deleteAgySession(\'' + esc(s.id) + '\')">&times;</button>' +
      '</div>' +
    '</div>' +
  '</div>';
}

function renderAgySessionsListHtml() {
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
        (filter === "attention" ? "Showing sessions needing your thoughts" : filter === "running" ? "Showing live running sessions" : "Prioritized by what needs your thoughts") +
      '</span>' +
      (defSession
        ? '<button type="button" class="agy-dash-pill warn" onclick="selectAgySession(\'' + esc(defSession.id) + '\')">&#9733; Default: ' + esc(defSession.title.slice(0, 32)) + '</button>'
        : '<span class="small" style="color:var(--dim)">Tap &#9734; on a chat to pin as default work session</span>') +
    '</div>' +
    '<div class="row" style="gap:6px">' +
      (att.length ? '<button type="button" class="agy-dash-pill warn" onclick="ackAllAgySessions()">Mark all seen</button>' : '') +
      '<button type="button" class="agy-dash-pill ' + (agyUi.notifyEnabled ? "ok" : "") + '" onclick="toggleAgyAlerts()">' + (agyUi.notifyEnabled ? "Alerts: On" : "Alerts: Off") + '</button>' +
      '<button type="button" class="agy-dash-pill ' + (agyUi.info && agyUi.info.push && agyUi.info.push.enabled && agyUi.info.push.topic ? "ok" : "") + '" onclick="openAgySettings()">iPhone Push</button>' +
    '</div>' +
  '</div>';

  if (!sorted.length) {
    return kpis + bar + '<div class="card"><div class="small">No saved AGY conversations yet. Start chatting in the Chat tab!</div></div>';
  }

  const sections = [];
  if (filter === "all" || filter === "attention") {
    if (att.length) {
      sections.push('<div class="agy-dash-section-hd"><span style="color:#fde68a">Needs Your Thoughts (' + att.length + ')</span></div>' +
        '<div class="agy-dash-grid">' + att.map(renderAgySessionDashRow).join("") + '</div>');
    } else if (filter === "attention") {
      sections.push('<div class="card"><div class="small">Nothing needs your thoughts right now &mdash; all caught up.</div></div>');
    }
  }
  if (filter === "all" || filter === "running") {
    if (running.length) {
      sections.push('<div class="agy-dash-section-hd"><span style="color:#93c5fd">Working Live (' + running.length + ')</span></div>' +
        '<div class="agy-dash-grid">' + running.map(renderAgySessionDashRow).join("") + '</div>');
    } else if (filter === "running") {
      sections.push('<div class="card"><div class="small">No sessions currently running.</div></div>');
    }
  }
  if (filter === "all" && caughtUp.length) {
    sections.push('<div class="agy-dash-section-hd"><span>Caught Up (' + caughtUp.length + ')</span></div>' +
      '<div class="agy-dash-grid">' + caughtUp.map(renderAgySessionDashRow).join("") + '</div>');
  }
  return kpis + bar + sections.join("");
}

function renderAgyQueueListHtml() {
  const qJobs = agyUi.queue || [];
  return qJobs.length ? qJobs.map((j) => {
    const pCls = j.status === "done" ? "pill-green" : j.status === "running" ? "pill-blue" : j.status === "error" ? "pill-red" : "pill-amber";
    return '<div class="mob-item" style="margin-bottom:8px">' +
      '<div class="row" style="justify-content:space-between">' +
        '<strong>' + esc(j.title) + '</strong>' +
        '<div class="row">' +
          (j.ideaId ? '<span class="pill pill-purple">Idea</span>' : '') +
          '<span class="pill ' + pCls + '">' + esc((j.status || "queued").toUpperCase()) + '</span>' +
          (j.sessionId ? '<button type="button" class="btn-sm btn-primary" onclick="selectAgySession(\'' + esc(j.sessionId) + '\')">Open chat</button>' : '') +
          '<button type="button" class="btn-sm btn-ghost" onclick="cancelAgyJob(\'' + esc(j.id) + '\')">' + (j.status === "running" ? "Stop" : "Remove") + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="small mono" style="margin-top:4px">' + esc(j.workspaceName || "") + ' &bull; ' + esc(j.mode || "plan") + ' &bull; ' + esc(j.model || "") + (j.durationSec != null ? ' &bull; ' + esc(j.durationSec) + 's' : '') + '</div>' +
      (j.resultPreview ? '<div class="small" style="margin-top:6px;color:#cbd5e1;white-space:pre-wrap">' + esc(j.resultPreview) + '</div>' : '') +
      (j.error ? '<div class="small" style="margin-top:6px;color:#fca5a5">' + esc(j.error) + '</div>' : '') +
    '</div>';
  }).join("") : '<div class="small">Queue is empty. Dispatch from here or click <strong>Plan w/ AGY</strong> on any Brainstorm idea.</div>';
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
  return header + items;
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
  if (!groups.length) {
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
        return '<div class="agy-bucket">' +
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
          (desc ? '<div class="small" style="font-size:0.72rem;color:#94a3b8;margin-top:4px">' + esc(desc) + '</div>' : '') +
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
        modelsHtml +
      '</div>';
    }).join("") + '</div>';
  }

  const sessTotals = getAgyActiveSessionTokenTotals();
  const sessHtml = sessTotals.count > 0 && sessTotals.total > 0
    ? '<div class="card">' +
        '<div class="row" style="justify-content:space-between;margin-bottom:8px">' +
          '<span class="label">Active Chat Session Tokens (' + esc(sessTotals.count) + ' turn' + (sessTotals.count === 1 ? "" : "s") + ')</span>' +
          '<span class="pill pill-blue mono">' + esc(sessTotals.total.toLocaleString()) + ' total</span>' +
        '</div>' +
        '<div class="row" style="gap:8px">' +
          '<span class="chip">Input: <strong class="mono">' + esc(sessTotals.input.toLocaleString()) + '</strong></span>' +
          '<span class="chip">Output: <strong class="mono">' + esc(sessTotals.output.toLocaleString()) + '</strong></span>' +
          '<span class="chip">Thinking: <strong class="mono">' + esc(sessTotals.thinking.toLocaleString()) + '</strong></span>' +
          '<span class="chip">Cache read: <strong class="mono">' + esc(sessTotals.cacheRead.toLocaleString()) + '</strong></span>' +
        '</div>' +
      '</div>'
    : '';

  return headerCard + groupsHtml + sessHtml;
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

function renderAgyComposerActionHtml(ctx) {
  const hasContent = Boolean((agyUi.promptDraft || "").trim() || (Array.isArray(agyUi.pendingImages) && agyUi.pendingImages.length));
  return agyUi.streaming
    ? '<button type="button" class="btn-sm btn-danger" onclick="stopAgyRun()">Stop &#9632;</button>'
    : '<button type="button" class="agy-send-btn" onclick="sendAgyChat()" ' + (ctx.available && hasContent ? "" : "disabled") + '>Send &uarr;</button>';
}

function renderAgyComposerHtml(ctx) {
  if (!ctx.unlocked) {
    return '<div class="agy-composer" id="agyComposer">' +
      '<div class="row" style="justify-content:space-between;align-items:center">' +
        '<span class="small" style="color:#cbd5e1">Unlock with your 6-digit PIN to send prompts or edit code.</span>' +
        '<button type="button" class="agy-send-btn" onclick="openAuthModal()">Unlock</button>' +
      '</div>' +
    '</div>';
  }
  const hasImages = Array.isArray(agyUi.pendingImages) && agyUi.pendingImages.length > 0;
  return '<div class="agy-composer" id="agyComposer" ondragover="handleAgyDragOver(event)" ondragleave="handleAgyDragLeave(event)" ondrop="handleAgyDrop(event)">' +
    '<div id="agyImageTrayWrap">' + renderAgyImageTrayHtml() + '</div>' +
    '<textarea id="agyPromptInput" rows="1" placeholder="Message AGY or attach / paste an image..." oninput="agyUi.promptDraft=this.value;autoResizeAgyInput(this);updateAgyComposerActionOnly()" onpaste="handleAgyPaste(event)" onkeydown="handleAgyPromptKeydown(event)">' + esc(agyUi.promptDraft) + '</textarea>' +
    '<div class="agy-composer-bar">' +
      '<div class="row" style="gap:6px">' +
        '<input type="file" id="agyImageFileInput" accept="image/*" multiple style="display:none" onchange="handleAgyImageSelect(event)" />' +
        '<button type="button" id="agyAttachImgBtn" class="btn-sm ' + (hasImages ? "btn-blue" : "btn-ghost") + '" onclick="document.getElementById(\'agyImageFileInput\').click()" title="Attach picture / take photo" aria-label="Attach picture">' +
          '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle;margin-right:3px"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg><span class="hide-mobile">Photo</span>' + (hasImages ? ' (' + agyUi.pendingImages.length + ')' : '') +
        '</button>' +
        (ctx.hasSpeech ? '<button type="button" id="agyVoiceBtn" class="btn-sm ' + (agyUi.voiceActive ? "btn-amber" : "btn-ghost") + '" onclick="startAgyVoice()">' + (agyUi.voiceActive ? "Listening" : "Mic") + '</button>' : '') +
        '<button type="button" id="agyQueueFromChatBtn" class="btn-sm btn-ghost" onclick="enqueueAgyTask(true)" ' + (ctx.available && !agyUi.streaming ? "" : "disabled") + '>Queue</button>' +
        '<span class="small hide-mobile" id="agySessionMeta">' + (agyUi.activeSession && agyUi.activeSession.conversationId ? 'Session ' + esc(agyUi.activeSession.conversationId.slice(0, 8)) : 'New chat') + '</span>' +
      '</div>' +
      '<div class="row" id="agyActionBtnWrap">' + renderAgyComposerActionHtml(ctx) + '</div>' +
    '</div>' +
  '</div>';
}

function renderAgyPaneHtml(ctx) {
  if (agyUi.subTab === "sessions") {
    return '<div class="agy-subpane" id="agySubpane">' +
      '<div id="agySessionsList" style="display:flex;flex-direction:column;gap:10px">' + renderAgySessionsListHtml() + '</div>' +
    '</div>';
  }
  if (agyUi.subTab === "queue") {
    const qJobs = agyUi.queue || [];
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
  return activeId + "|" + (agyUi.defaultSessionId || "") + "|" + getSortedAgySessions().map((s) =>
    s.id + ":" + (s.isDefault ? "1" : "0") + ":" + (s.updatedAt || "") + ":" + (s.messageCount || 0) + ":" + (s.title || "") + ":" + (s.runStatus || "") + ":" + (s.needsAttention ? "1" : "0") + ":" + (s.attentionKind || "") + ":" + (s.attentionSnippet || "")
  ).join(";");
}

function computeAgySessionsListKey() {
  const sorted = getSortedAgySessions();
  const activeId = agyUi.activeSession && agyUi.activeSession.id ? agyUi.activeSession.id : "";
  const hasRunning = sorted.some((s) => s.runStatus === "running");
  const tick = hasRunning ? Math.floor(Date.now() / 15000) : Math.floor(Date.now() / 60000);
  return (agyUi.dashFilter || "all") + "|" + (agyUi.notifyEnabled ? "1" : "0") + "|" + activeId + "|" + (agyUi.defaultSessionId || "") + "|" + tick + "|" + sorted.map((s) =>
    s.id + ":" + (s.isDefault ? "1" : "0") + ":" + (s.updatedAt || "") + ":" + (s.messageCount || 0) + ":" + (s.title || "") + ":" + (s.runStatus || "") + ":" + (s.needsAttention ? "1" : "0") + ":" + (s.attentionKind || "") + ":" + (s.attentionSnippet || "")
  ).join(";");
}

function computeAgyQueueListKey() {
  return (agyUi.queue || []).map((j) =>
    j.id + ":" + (j.status || "") + ":" + (j.durationSec ?? "") + ":" + (j.resultPreview || "") + ":" + (j.error || "")
  ).join(";");
}

function computeAgyUsageBadgeKey(ctx) {
  const u = agyUi.usage || {};
  return [
    u.fetchedAt || "",
    u.stale ? "1" : "0",
    agyUi.usageLoading ? "1" : "0",
    agyUi.usageError || u.error || "",
    ctx.curModelId || "",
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
    sessionsList: agyUi.subTab === "sessions" ? computeAgySessionsListKey() : "",
    queueList: agyUi.subTab === "queue" ? computeAgyQueueListKey() : "",
    usageView: agyUi.subTab === "usage" ? computeAgyUsageKey(ctx) : "",
    chatLog: agyUi.subTab === "chat" ? computeAgyChatKey(ctx) : "",
  };

  const pushCfg = (info && info.push) || {};
  const pushActive = Boolean(pushCfg.enabled && pushCfg.topic);
  const settingsBar =
    '<div class="agy-settings-wrap' + (agyUi.settingsOpen ? " open" : "") + '" id="agySettingsWrap" onclick="if(event.target===this) closeAgySettings()">' +
      '<div class="agy-settings-sheet">' +
        '<div class="sheet-handle mobile-only"></div>' +
        '<div class="agy-settings-head">' +
          '<div style="font-weight:800;font-size:1.05rem">AGY Workspace &amp; Model</div>' +
          '<button type="button" class="btn-sm btn-primary" onclick="closeAgySettings()">Done</button>' +
        '</div>' +
        '<div class="small" id="agyMobHostMeta" style="margin-bottom:4px">' +
          '<span class="pill ' + (available ? "pill-green" : "pill-amber") + '">' +
            '<span class="dot ' + (available ? "" : "dot-amber") + '"></span>' +
            (available ? esc((info.activeHost || "workstation") + (info.agyVersion ? " • v" + info.agyVersion : "")) : "No Online AGY Host") +
          '</span>' +
          (info.servedVia && info.activeHost && info.servedVia !== info.activeHost ? ' <span class="pill pill-blue">via ' + esc(info.servedVia) + '</span>' : '') +
        '</div>' +
        '<div class="agy-settings-grid">' +
          '<div class="field"><label for="agyWsSelect">Repo / Workspace</label><select id="agyWsSelect" onchange="agyUi.selectedWorkspace=this.value;localStorage.setItem(\'agyWorkspace\',this.value);render();">' + ctx.wsOpts + '</select></div>' +
          '<div class="field"><label for="agyModelSelect">Model</label><select id="agyModelSelect" onchange="agyUi.selectedModel=this.value;localStorage.setItem(\'agyModel\',this.value);render();">' + ctx.modOpts + '</select></div>' +
          '<div class="field"><label for="agyModeSelect">Mode</label><select id="agyModeSelect" onchange="agyUi.selectedMode=this.value;localStorage.setItem(\'agyMode\',this.value);render();">' + ctx.modeOpts + '</select></div>' +
        '</div>' +
        '<div class="agy-push-section">' +
          '<div class="agy-push-head">' +
            '<span class="agy-push-title">iPhone Push (ntfy)</span>' +
            '<span id="agyPushPill" class="pill ' + (pushActive ? "pill-green" : "pill-amber") + '">' + (pushActive ? "On" : "Off") + '</span>' +
          '</div>' +
          '<label class="agy-push-toggle" for="agyPushEnabled">' +
            '<input type="checkbox" id="agyPushEnabled"' + (pushCfg.enabled ? " checked" : "") + '>' +
            '<span>Enable iPhone push notifications (ntfy)</span>' +
          '</label>' +
          '<div class="agy-settings-grid">' +
            '<div class="field">' +
              '<label for="agyPushTopic">ntfy Topic</label>' +
              '<div class="agy-push-row">' +
                '<input type="text" id="agyPushTopic" value="' + esc(pushCfg.topic || "") + '" placeholder="pocket-cloud-agy-..." autocomplete="off">' +
                '<button type="button" class="btn-sm" onclick="copyAgyPushTopic()">Copy</button>' +
                '<button type="button" class="btn-sm" onclick="regenerateAgyPushTopic()">New</button>' +
              '</div>' +
            '</div>' +
            '<div class="field">' +
              '<label for="agyPushMode">Notify on</label>' +
              '<select id="agyPushMode">' +
                '<option value="all"' + (pushCfg.mode !== "attention" ? " selected" : "") + '>All completions &amp; errors</option>' +
                '<option value="attention"' + (pushCfg.mode === "attention" ? " selected" : "") + '>Needs input &amp; errors only</option>' +
              '</select>' +
            '</div>' +
            '<div class="field">' +
              '<label for="agyPushServerUrl">ntfy Server URL</label>' +
              '<input type="url" id="agyPushServerUrl" value="' + esc(pushCfg.serverUrl || "https://ntfy.sh") + '" placeholder="https://ntfy.sh">' +
            '</div>' +
          '</div>' +
          '<div class="agy-push-actions">' +
            '<button type="button" class="btn-sm btn-primary" onclick="saveAgyPushSettings()">Save</button>' +
            '<button type="button" class="btn-sm btn-teal" onclick="sendTestAgyPush()">Send Test</button>' +
            '<span class="agy-push-status" id="agyPushStatus">' + esc(agyUi.pushStatusMsg || "") + '</span>' +
          '</div>' +
          '<div class="agy-push-hint">Install <strong>ntfy</strong> on your iPhone, tap <strong>+</strong>, paste the topic name above, and tap <strong>Subscribe</strong>.</div>' +
        '</div>' +
      '</div>' +
    '</div>';

  const attCountMob = getSortedAgySessions().filter((s) => s.needsAttention).length;
  const showTicker = agyUi.subTab === "chat" && hasActiveAgyTickerSessions();
  const topBar = '<div class="agy-topbar">' +
    '<div class="agy-topbar-row">' +
      '<div class="agy-seg">' +
        '<button type="button" id="agySegChat" class="agy-seg-btn ' + (agyUi.subTab === "chat" ? "active" : "") + '" onclick="setAgySubTab(\'chat\')">Chat</button>' +
        '<button type="button" id="agySegSessions" class="agy-seg-btn ' + (agyUi.subTab === "sessions" ? "active" : "") + '" onclick="setAgySubTab(\'sessions\')"><span class="hide-mobile">Dashboard</span><span class="mobile-only">Dash</span> (' + agyUi.sessions.length + (attCountMob ? ' · ' + attCountMob + '!' : '') + ')</button>' +
        '<button type="button" id="agySegQueue" class="agy-seg-btn ' + (agyUi.subTab === "queue" ? "active" : "") + '" onclick="setAgySubTab(\'queue\')">Queue' + (ctx.pendingQ ? ' (' + ctx.pendingQ + ')' : '') + '</button>' +
        '<button type="button" id="agySegUsage" class="agy-seg-btn ' + (agyUi.subTab === "usage" ? "active" : "") + '" onclick="setAgySubTab(\'usage\')">Usage</button>' +
      '</div>' +
      '<div class="agy-topbar-right">' +
        '<button type="button" id="agyCtxBtn" class="agy-ctx-pill hide-mobile" title="' + esc(getAgyCtxPillTitle(ctx)) + '" onclick="openAgySettings()">' +
          '<span id="agyCtxPillText" class="agy-ctx-pill-inner">' + renderAgyCtxPillInnerHtml(ctx) + '</span>' +
        '</button>' +
        '<button type="button" class="' + pillState.cls + '" id="agyUsagePill" title="' + esc(pillState.title) + '" onclick="setAgySubTab(\'usage\')">' + pillState.html + '</button>' +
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
      '<span class="label" id="agySidebarCount">Sessions (' + agyUi.sessions.length + ')</span>' +
      '<button type="button" class="btn-sm btn-teal" onclick="startNewAgyChat()">+ New</button>' +
    '</div>' +
    '<div class="agy-sidebar-list" id="agySidebarList">' + renderAgySidebarItemsHtml() + '</div>' +
    '<div class="agy-side-usage" id="agySidebarUsage">' + renderAgySidebarUsageHtml(ctx) + '</div>' +
  '</aside>';

  return '<div class="agy-shell" id="agyShell">' +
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

  const segChat = document.getElementById("agySegChat");
  const segSess = document.getElementById("agySegSessions");
  const segQueue = document.getElementById("agySegQueue");
  const segUsage = document.getElementById("agySegUsage");
  const attCountNow = getSortedAgySessions().filter((s) => s.needsAttention).length;
  if (segChat) segChat.className = "agy-seg-btn " + (agyUi.subTab === "chat" ? "active" : "");
  if (segSess) {
    segSess.className = "agy-seg-btn " + (agyUi.subTab === "sessions" ? "active" : "");
    segSess.innerHTML = '<span class="hide-mobile">Dashboard</span><span class="mobile-only">Dash</span> (' + agyUi.sessions.length + (attCountNow ? " &middot; " + attCountNow + "!" : "") + ")";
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
    mobHostMeta.innerHTML = '<span class="pill ' + (available ? "pill-green" : "pill-amber") + '">' +
      '<span class="dot ' + (available ? "" : "dot-amber") + '"></span>' +
      (available ? esc((info.activeHost || "workstation") + (info.agyVersion ? " • v" + info.agyVersion : "")) : "No Online AGY Host") +
    '</span>' +
    (info.servedVia && info.activeHost && info.servedVia !== info.activeHost ? ' <span class="pill pill-blue">via ' + esc(info.servedVia) + '</span>' : '');
  }

  const ctxBarText = document.getElementById("agyCtxBarText");
  if (ctxBarText) {
    ctxBarText.innerHTML = renderAgyCtxBarInnerHtml(ctx);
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
  const modeEl = document.getElementById("agyModeSelect");
  if (modeEl && document.activeElement !== modeEl) {
    if (ctx.modeKey !== agyUi.domKeys.modeSelect) {
      modeEl.innerHTML = ctx.modeOpts;
      agyUi.domKeys.modeSelect = ctx.modeKey;
    }
    if (modeEl.value !== ctx.curMode) modeEl.value = ctx.curMode;
  }

  const sideCount = document.getElementById("agySidebarCount");
  if (sideCount) sideCount.textContent = "Sessions (" + agyUi.sessions.length + ")";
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
    if (qHead) qHead.textContent = "Worker Queue (" + (agyUi.queue || []).length + ")";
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
    const vBtn = document.getElementById("agyVoiceBtn");
    if (vBtn) {
      vBtn.className = "btn-sm " + (agyUi.voiceActive ? "btn-amber" : "btn-ghost");
      vBtn.textContent = agyUi.voiceActive ? "Listening" : "Mic";
    }
    const qBtn = document.getElementById("agyQueueFromChatBtn");
    if (qBtn) qBtn.disabled = !(ctx.available && !agyUi.streaming);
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
    const imgBtn = document.getElementById("agyAttachImgBtn");
    if (imgBtn) {
      const hasImgs = Array.isArray(agyUi.pendingImages) && agyUi.pendingImages.length > 0;
      imgBtn.className = "btn-sm " + (hasImgs ? "btn-blue" : "btn-ghost");
      imgBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle;margin-right:3px"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg><span class="hide-mobile">Photo</span>' + (hasImgs ? ' (' + agyUi.pendingImages.length + ')' : '');
    }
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
async function deleteIdeaById(id) {
  try {
    const res = await fetch("/api/ideas/" + encodeURIComponent(id), { method: "DELETE" });
    const data = await res.json();
    if (data.snapshot) ideasState = data.snapshot;
    syncIdeasBadges();
    showToast("Deleted", { tone: "ok" });
    render(true);
  } catch (e) { showToast(e.message, { tone: "error" }); }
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

  const alertCogs = cogs.filter((c) => c.state !== "healthy");
  const healthyCogs = cogs.filter((c) => c.state === "healthy");
  const renderCogRow = (c) => {
    const curN = curNodeMap.get(c.nodeId) || {};
    const isHealthy = c.state === "healthy";
    const [pCls, pTxt] = isHealthy ? ["", ""] : cogPill(c.state);
    return '<div class="list-row">' +
      '<div class="row" style="justify-content:space-between;flex-wrap:nowrap">' +
        '<div class="row" style="min-width:0;flex:1;gap:7px;flex-wrap:nowrap">' +
          '<span class="dot-sm ' + (isHealthy ? "" : (c.state === "degraded" ? "dot-amber" : "dot-red-static")) + '"></span>' +
          '<strong class="top-proc">' + esc(c.nodeId) + '</strong>' +
        '</div>' +
        (!isHealthy ? '<span class="pill ' + pCls + '">' + esc(pTxt) + '</span>' : '<span class="small num">' + esc(fmtGB(curN.availRamMB)) + ' free</span>') +
      '</div>' +
      (!isHealthy ? (
        '<div class="small mono" style="margin-top:4px">' +
          (curN.online
            ? 'RAM ' + esc(fmtGB(curN.availRamMB)) + ' free · Swap ' + esc(curN.swapUsedPct || 0) + '% · Disk ' + esc(curN.diskUsedPct || 0) + '%'
            : 'Offline ' + esc(c.offlineMinutes || 0) + 'm') +
        '</div>' +
        (!curN.online ? (
          '<div class="row" style="margin-top:8px">' +
            (c.state !== "absent_accepted"
              ? '<button class="btn-sm btn-teal" onclick="acceptAbsentCog(\'' + esc(c.nodeId) + '\')">Retire</button>'
              : '<button class="btn-sm btn-ghost" onclick="resetCogState(\'' + esc(c.nodeId) + '\')">Re-watch</button>') +
          '</div>'
        ) : '')
      ) : '') +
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
  document.getElementById("tabIdeas").className = "tab" + (route.view === "ideas" ? " active" : "");
  document.getElementById("tabApps").className = "tab" + (route.view === "apps" ? " active" : "");
  document.getElementById("tabMesh").className = "tab" + (route.view === "mesh" ? " active" : "");
  document.getElementById("tabBroadcast").className = "tab" + (route.view === "broadcast" ? " active" : "");
  const tabReadme = document.getElementById("tabReadme");
  if (tabReadme) tabReadme.className = "tab" + (route.view === "readme" ? " active" : "");

  const mobTabs = {
    mobTabFleet: route.view === "fleet" || route.view === "node",
    mobTabApps: route.view === "apps",
    mobTabAgy: isAgy,
    mobTabIdeas: route.view === "ideas",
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
  else if (route.view === "ideas") nextHtml = renderIdeas();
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
    const needIdeas = force || !ideasState || route.view === "ideas" || (now - lastIdeasMs >= 30000);
    const needGuardian = force || !guardianUi.status || route.view === "guardian" || (now - lastGuardianMs >= 30000);
    const needAgyQuick = force || !agyUi.info || (now - lastAgyInfoMs >= 20000);

    await Promise.all([
      needOverview ? fetchOverview() : Promise.resolve(),
      needIdeas ? fetchIdeas() : Promise.resolve(),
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
  closeIdeaComposer();
  closeReadmeTocSheet();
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
  } else if (route.view === "guardian") {
    if (!guardianUi.loaded) render(true);
    await loadGuardianView();
  } else if (route.view === "ideas") {
    await fetchIdeas();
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

(async () => {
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

