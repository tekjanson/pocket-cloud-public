"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createVaultClient, redactSecrets } = require("../../shared/vault");
const appKit = require("../../shared/app-kit");

const DEFAULT_POCKET_CALL_URL = "http://127.0.0.1:4400/pocket-call";
const DEFAULT_CDP_PORT = 9222;
const DEFAULT_CDP_TIMEOUT_MS = 10000;
const DEFAULT_WAIT_TIMEOUT_MS = 300000;
const DEFAULT_WAIT_POLL_MS = 2000;

function parseFlag(args, flag) {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return null;
}

function collectPositionalArgs(args = [], valueFlags = []) {
  const out = [];
  const valSet = new Set(valueFlags);
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (valSet.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith("--")) continue;
    out.push(a);
  }
  return out;
}

function resolveBrowserExecutable() {
  const candidates = [
    process.env.CLUSTER_BROWSER_BIN,
    "/usr/bin/brave-browser",
    "/opt/brave.com/brave/brave",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand)) return cand;
    } catch {}
  }
  return null;
}

function resolvePlaywrightAvailability() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    "playwright",
    "@playwright/test",
    path.resolve(__dirname, "..", "..", "..", "Waymark", "node_modules", "playwright"),
  ].filter(Boolean);
  for (const mod of candidates) {
    try {
      require.resolve(mod);
      return { available: true, module: mod };
    } catch {}
  }
  return { available: false, module: null };
}

function defaultUserDataDirs(overrideDir = "") {
  const home = os.homedir();
  const raw = [
    overrideDir,
    process.env.CLUSTER_BROWSER_USER_DATA_DIR,
    path.join(home, ".config", "BraveSoftware", "Brave-Browser"),
    path.join(home, ".config", "google-chrome"),
    path.join(home, ".config", "chromium"),
  ].filter(Boolean);
  return Array.from(new Set(raw.map((d) => String(d).trim()).filter(Boolean)));
}

function detectBrowserName(userDataDir = "", browserVersion = "") {
  const combined = `${userDataDir} ${browserVersion}`.toLowerCase();
  if (combined.includes("brave")) return "Brave";
  if (combined.includes("chromium")) return "Chromium";
  if (combined.includes("chrome")) return "Google Chrome";
  return browserVersion || "Unknown";
}

function readMcpChromeDevToolsStatus(mcpConfigPath = "") {
  const cfgPath = mcpConfigPath || process.env.MCP_CONFIG_PATH || path.join(os.homedir(), ".gemini", "config", "mcp_config.json");
  try {
    if (!fs.existsSync(cfgPath)) {
      return { mcpConfigured: false, mcpConfigPath: cfgPath, disabled: null };
    }
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const entry = parsed && parsed.mcpServers && parsed.mcpServers["chrome-devtools"];
    if (!entry || typeof entry !== "object") {
      return { mcpConfigured: false, mcpConfigPath: cfgPath, disabled: null };
    }
    return {
      mcpConfigured: entry.disabled !== true,
      mcpConfigPath: cfgPath,
      disabled: Boolean(entry.disabled),
    };
  } catch {
    return { mcpConfigured: false, mcpConfigPath: cfgPath, disabled: null };
  }
}

/**
 * Parse a Chromium/Brave `DevToolsActivePort` file into `{ port, wsPath, wsUrl }`.
 */
function parseDevToolsActivePort(rawText) {
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;
  const port = Number(lines[0]);
  const wsPath = lines[1];
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!wsPath.startsWith("/")) return null;
  return {
    port,
    wsPath,
    wsUrl: `ws://127.0.0.1:${port}${wsPath}`,
  };
}

/**
 * Discover a live local CDP WebSocket endpoint.
 * Primary: `DevToolsActivePort` (required for Brave's `chrome://inspect/#remote-debugging`,
 * where HTTP `/json/version` returns empty).
 * Fallback: HTTP `http://127.0.0.1:<port>/json/version`.
 */
async function discoverCdpEndpoint({
  userDataDir = "",
  userDataDirs = null,
  port = null,
  fetchFn = null,
  fsImpl = fs,
  timeoutMs = 2000,
} = {}) {
  const dirs = Array.isArray(userDataDirs) && userDataDirs.length > 0
    ? userDataDirs
    : defaultUserDataDirs(userDataDir);

  for (const dir of dirs) {
    const activePortPath = path.join(dir, "DevToolsActivePort");
    try {
      if (!fsImpl.existsSync(activePortPath)) continue;
      const parsed = parseDevToolsActivePort(fsImpl.readFileSync(activePortPath, "utf8"));
      if (parsed) {
        return {
          found: true,
          source: "DevToolsActivePort",
          activePortPath,
          userDataDir: dir,
          browser: detectBrowserName(dir, ""),
          port: parsed.port,
          wsPath: parsed.wsPath,
          wsUrl: parsed.wsUrl,
        };
      }
    } catch {
      // try next directory
    }
  }

  const doFetch = fetchFn || globalThis.fetch;
  const probePort = Number(port || process.env.CLUSTER_CDP_PORT || DEFAULT_CDP_PORT) || DEFAULT_CDP_PORT;
  if (typeof doFetch === "function") {
    try {
      const res = await doFetch(`http://127.0.0.1:${probePort}/json/version`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res && res.ok) {
        const text = await res.text();
        if (text && text.trim()) {
          const data = JSON.parse(text);
          if (data && typeof data.webSocketDebuggerUrl === "string" && data.webSocketDebuggerUrl.startsWith("ws")) {
            return {
              found: true,
              source: "http_json_version",
              activePortPath: null,
              userDataDir: dirs[0] || null,
              browser: detectBrowserName(dirs[0] || "", data.Browser || ""),
              port: probePort,
              wsPath: null,
              wsUrl: data.webSocketDebuggerUrl,
            };
          }
        }
      }
    } catch {
      // fallback unavailable
    }
  }

  return {
    found: false,
    source: null,
    activePortPath: null,
    userDataDir: dirs[0] || null,
    browser: null,
    port: probePort,
    wsPath: null,
    wsUrl: null,
  };
}

/**
 * Minimal Node built-in WebSocket CDP client (zero external npm dependencies).
 */
function createCdpClient({
  wsUrl,
  WebSocketCtor = globalThis.WebSocket,
  timeoutMs = DEFAULT_CDP_TIMEOUT_MS,
} = {}) {
  if (!wsUrl) throw new Error("Missing CDP wsUrl");
  if (typeof WebSocketCtor !== "function") {
    throw new Error("WebSocket API is unavailable in this Node runtime (requires Node 22+)");
  }

  let ws = null;
  let openPromise = null;
  let nextId = 1;
  let closed = false;
  const pending = new Map();

  function rejectAllPending(err) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  }

  function handleRawMessage(rawData) {
    let msg;
    try {
      const text =
        typeof rawData === "string"
          ? rawData
          : Buffer.isBuffer(rawData)
            ? rawData.toString("utf8")
            : rawData instanceof ArrayBuffer
              ? Buffer.from(rawData).toString("utf8")
              : String(rawData || "");
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || typeof msg.id !== "number") return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) {
      entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
    } else {
      entry.resolve(msg.result || {});
    }
  }

  function ensureOpen() {
    if (closed) return Promise.reject(new Error("CDP client is closed"));
    if (openPromise) return openPromise;
    openPromise = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { if (ws) ws.close(); } catch {}
          reject(new Error(`CDP connection timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      try {
        ws = new WebSocketCtor(wsUrl);
      } catch (err) {
        clearTimeout(timer);
        reject(err);
        return;
      }

      const onOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const onError = (err) => {
        const msg = (err && (err.message || (err.error && err.error.message))) || "CDP WebSocket error";
        const errorObj = new Error(String(msg));
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(errorObj);
        } else {
          rejectAllPending(errorObj);
        }
      };
      const onClose = () => {
        closed = true;
        rejectAllPending(new Error("CDP WebSocket closed"));
      };
      const onMessage = (ev) => {
        handleRawMessage(ev && ev.data !== undefined ? ev.data : ev);
      };

      if (typeof ws.addEventListener === "function") {
        ws.addEventListener("open", onOpen);
        ws.addEventListener("error", onError);
        ws.addEventListener("close", onClose);
        ws.addEventListener("message", onMessage);
      } else if (typeof ws.on === "function") {
        ws.on("open", onOpen);
        ws.on("error", onError);
        ws.on("close", onClose);
        ws.on("message", onMessage);
      } else {
        clearTimeout(timer);
        reject(new Error("Unsupported WebSocket implementation"));
      }
    });
    return openPromise;
  }

  async function send(method, params = {}, sessionId = undefined, customTimeoutMs = timeoutMs) {
    await ensureOpen();
    const id = nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${customTimeoutMs}ms`));
      }, customTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify(payload));
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async function listPages() {
    const res = await send("Target.getTargets", {});
    const infos = Array.isArray(res.targetInfos) ? res.targetInfos : [];
    return infos
      .filter((t) => t && t.type === "page")
      .map((t) => ({
        targetId: t.targetId,
        title: String(t.title || ""),
        url: String(t.url || ""),
        attached: Boolean(t.attached),
      }));
  }

  async function openTab(url, { focus = true } = {}) {
    const targetUrl = String(url || "about:blank").trim() || "about:blank";
    const created = await send("Target.createTarget", { url: targetUrl });
    const targetId = created && created.targetId ? created.targetId : "";
    if (focus && targetId) {
      await send("Target.activateTarget", { targetId }).catch(() => {});
    }
    return { targetId, url: targetUrl, focused: Boolean(focus && targetId) };
  }

  async function attachToPage(targetId) {
    const res = await send("Target.attachToTarget", { targetId, flatten: true });
    if (!res || !res.sessionId) {
      throw new Error(`Failed to attach to CDP target ${targetId}`);
    }
    return res.sessionId;
  }

  async function evalInPage(sessionId, expression, { returnByValue = true, awaitPromise = false } = {}) {
    const res = await send(
      "Runtime.evaluate",
      {
        expression,
        returnByValue,
        awaitPromise,
      },
      sessionId
    );
    if (res && res.exceptionDetails) {
      const desc =
        (res.exceptionDetails.exception && res.exceptionDetails.exception.description) ||
        res.exceptionDetails.text ||
        "Runtime.evaluate exception";
      throw new Error(desc);
    }
    return returnByValue ? (res && res.result ? res.result.value : undefined) : res && res.result;
  }

  async function callFunctionOnObject(sessionId, objectId, functionDeclaration, args = [], { returnByValue = true } = {}) {
    const formattedArgs = Array.isArray(args) ? args.map((v) => ({ value: v })) : [];
    const res = await send(
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration,
        arguments: formattedArgs,
        returnByValue,
      },
      sessionId
    );
    if (res && res.exceptionDetails) {
      const desc =
        (res.exceptionDetails.exception && res.exceptionDetails.exception.description) ||
        res.exceptionDetails.text ||
        "Runtime.callFunctionOn exception";
      throw new Error(desc);
    }
    return returnByValue ? (res && res.result ? res.result.value : undefined) : res && res.result;
  }

  async function close() {
    if (closed) return;
    closed = true;
    rejectAllPending(new Error("CDP client closed"));
    if (ws) {
      try { ws.close(); } catch {}
    }
  }

  return {
    wsUrl,
    send,
    listPages,
    openTab,
    attachToPage,
    evalInPage,
    callFunctionOnObject,
    close,
  };
}

const CAPTCHA_ELEMENT_PATTERNS = [
  { signal: "g-recaptcha", re: /\bg-recaptcha\b|google\.com\/recaptcha|recaptcha\/api/i },
  { signal: "h-captcha", re: /\bh-captcha\b|hcaptcha\.com/i },
  { signal: "cf-turnstile", re: /\bcf-turnstile\b|challenges\.cloudflare\.com/i },
  { signal: "altcha", re: /\baltcha(?:-widget)?\b/i },
  { signal: "arkose", re: /arkoselabs|funcaptcha/i },
  { signal: "datadome", re: /datadome/i },
];

const CAPTCHA_TEXT_PATTERNS = [
  { signal: "verify-human", re: /\b(?:verify|confirm)\s+(?:that\s+)?you\s+are\s+human\b/i },
  { signal: "not-a-robot", re: /\bi['’]?m\s+not\s+a\s+robot\b/i },
  { signal: "complete-captcha", re: /\b(?:complete|solve)\s+(?:the\s+)?(?:captcha|security\s+check)\b/i },
];

const BOT_CHECK_PATTERNS = [
  { signal: "checking-browser", re: /\bchecking\s+your\s+browser\b/i },
  { signal: "just-a-moment", re: /\bjust\s+a\s+moment\b/i },
  { signal: "security-check", re: /\bsecurity\s+check\b/i },
  { signal: "ddos-protection", re: /\battention\s+required\b|\bcloudflare\b.*\bchallenge\b/i },
];

const TWO_FA_TEXT_PATTERNS = [
  { signal: "two-factor", re: /\btwo[- ]factor\b|\b2fa\b|\bmfa\b/i },
  { signal: "totp-app", re: /\btotp\b|\bauthenticator\s+app\b/i },
  { signal: "verification-code", re: /\bverification\s+code\b|\bsecurity\s+code\b/i },
  { signal: "six-digit-code", re: /\b6[- ]digit\s+code\b|\bsms\s+code\b/i },
  { signal: "enter-code-sent", re: /\benter\s+the\s+code\s+sent\b|\bone[- ]time\s+password\b/i },
];

const PASSKEY_PATTERNS = [
  { signal: "passkey-prompt", re: /\buse\s+(?:a|your)\s+passkey\b|\bverify\s+with\s+(?:a\s+)?passkey\b|\btouch\s+your\s+security\s+key\b/i },
];

/**
 * Pure read-only detector for CAPTCHA, bot-check, 2FA/OTP, and passkey gates.
 * Standard email+password login forms return `{ detected: false, gateType: null, reason: "", signals: [] }`.
 */
function detectHumanGate(domInfo = {}) {
  const url = String(domInfo.url || "");
  const title = String(domInfo.title || "");
  const bodyText = String(domInfo.bodyText || "");
  const iframes = Array.isArray(domInfo.iframes) ? domInfo.iframes.map(String) : [];
  const elements = Array.isArray(domInfo.elements) ? domInfo.elements.map(String) : [];
  const inputs = Array.isArray(domInfo.inputs) ? domInfo.inputs : [];

  const structHay = [url, ...iframes, ...elements].join(" ");
  const textHay = `${title}\n${bodyText}`;

  const captchaSignals = [];
  for (const p of CAPTCHA_ELEMENT_PATTERNS) {
    if (p.re.test(structHay) || p.re.test(textHay)) captchaSignals.push(p.signal);
  }
  for (const p of CAPTCHA_TEXT_PATTERNS) {
    if (p.re.test(textHay)) captchaSignals.push(p.signal);
  }
  if (captchaSignals.length > 0) {
    return {
      detected: true,
      gateType: "captcha",
      reason: `CAPTCHA or human-verification challenge detected (${captchaSignals.join(", ")})`,
      signals: Array.from(new Set(captchaSignals)),
    };
  }

  const botSignals = [];
  for (const p of BOT_CHECK_PATTERNS) {
    if (p.re.test(`${title}\n${bodyText.slice(0, 1200)}`)) botSignals.push(p.signal);
  }
  if (botSignals.length > 0) {
    return {
      detected: true,
      gateType: "bot_check",
      reason: `Anti-bot check detected (${botSignals.join(", ")})`,
      signals: Array.from(new Set(botSignals)),
    };
  }

  const twoFaSignals = [];
  for (const inp of inputs) {
    if (!inp || typeof inp !== "object") continue;
    const ac = String(inp.autocomplete || "").toLowerCase();
    const meta = `${inp.name || ""} ${inp.id || ""} ${inp.placeholder || ""} ${inp.ariaLabel || ""}`;
    if (ac === "one-time-code") {
      twoFaSignals.push("autocomplete-otp");
    } else if (/\b(?:totp|2fa|mfa|otp|one[-_]?time|verification[-_]?code|security[-_]?code|auth[-_]?code)\b/i.test(meta)) {
      twoFaSignals.push("otp-input");
    }
  }
  for (const p of TWO_FA_TEXT_PATTERNS) {
    if (p.re.test(textHay)) twoFaSignals.push(p.signal);
  }
  if (twoFaSignals.length > 0) {
    return {
      detected: true,
      gateType: "2fa",
      reason: `Two-factor or verification code prompt detected (${Array.from(new Set(twoFaSignals)).join(", ")})`,
      signals: Array.from(new Set(twoFaSignals)),
    };
  }

  const passkeySignals = [];
  for (const p of PASSKEY_PATTERNS) {
    if (p.re.test(textHay)) passkeySignals.push(p.signal);
  }
  if (passkeySignals.length > 0) {
    return {
      detected: true,
      gateType: "passkey",
      reason: `Passkey or hardware security key prompt detected (${passkeySignals.join(", ")})`,
      signals: Array.from(new Set(passkeySignals)),
    };
  }

  return {
    detected: false,
    gateType: null,
    reason: "",
    signals: [],
  };
}

function buildReadOnlyInspectExpression() {
  return `(() => {
    const isVisible = (el) => {
      if (!el) return false;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const buildSel = (el) => {
      if (!el) return "";
      if (el.id) return "#" + CSS.escape(el.id);
      const name = el.getAttribute("name");
      if (name) return el.tagName.toLowerCase() + '[name="' + name.replace(/"/g, '\\\\"') + '"]';
      const type = el.getAttribute("type");
      if (type) return el.tagName.toLowerCase() + '[type="' + type.replace(/"/g, '\\\\"') + '"]';
      return el.tagName.toLowerCase();
    };
    const iframes = Array.from(document.querySelectorAll("iframe"))
      .map((f) => [f.getAttribute("src") || "", f.getAttribute("title") || "", f.className || "", f.id || ""].join(" "))
      .slice(0, 40);
    const elements = Array.from(
      document.querySelectorAll(
        ".g-recaptcha, .h-captcha, .cf-turnstile, altcha-widget, [data-sitekey], [id*='captcha' i], [class*='captcha' i], [class*='turnstile' i]"
      )
    )
      .map((el) => [el.tagName, el.id || "", el.className || "", el.getAttribute("data-sitekey") ? "data-sitekey" : ""].join(" "))
      .slice(0, 30);
    const rawInputs = Array.from(document.querySelectorAll("input"));
    const visibleInputs = rawInputs.filter((el) => el.type !== "hidden" && isVisible(el));
    const inputs = visibleInputs.slice(0, 40).map((el) => ({
      type: (el.getAttribute("type") || "text").toLowerCase(),
      name: el.getAttribute("name") || "",
      id: el.id || "",
      autocomplete: el.getAttribute("autocomplete") || "",
      placeholder: el.getAttribute("placeholder") || "",
      ariaLabel: el.getAttribute("aria-label") || "",
    }));
    const userEl =
      visibleInputs.find((el) => el.type === "email") ||
      visibleInputs.find((el) => /email|user|login|handle|identifier/i.test((el.name || "") + " " + (el.id || "") + " " + (el.autocomplete || "") + " " + (el.placeholder || ""))) ||
      visibleInputs.find((el) => el.type === "text") ||
      null;
    const passEl = visibleInputs.find((el) => el.type === "password") || null;
    const submitEl = Array.from(document.querySelectorAll('button[type="submit"], input[type="submit"], form button'))
      .find((el) => isVisible(el)) || null;
    const bodyText = ((document.body && document.body.innerText) || "").slice(0, 4000);
    return {
      url: location.href,
      title: document.title || "",
      bodyText,
      iframes,
      elements,
      inputs,
      form: {
        hasUsername: Boolean(userEl),
        hasPassword: Boolean(passEl),
        hasSubmit: Boolean(submitEl),
        usernameSelector: userEl ? buildSel(userEl) : "",
        passwordSelector: passEl ? buildSel(passEl) : "",
      },
    };
  })()`;
}

function resolveMatchingTab(pages = [], tabQuery = "") {
  const list = Array.isArray(pages) ? pages : [];
  if (!list.length) return null;
  const q = String(tabQuery || "").trim();
  if (!q) return list[0];
  const exactId = list.find((p) => p.targetId === q);
  if (exactId) return exactId;
  const ql = q.toLowerCase();
  const byUrl = list.find((p) => String(p.url || "").toLowerCase().includes(ql));
  if (byUrl) return byUrl;
  const byTitle = list.find((p) => String(p.title || "").toLowerCase().includes(ql));
  if (byTitle) return byTitle;
  return null;
}

/**
 * Inspect a live browser tab read-only (never reads input `.value`).
 */
async function inspectTab(cdp, { tab = "" } = {}) {
  const pages = await cdp.listPages();
  const target = resolveMatchingTab(pages, tab);
  if (!target) {
    throw new Error(tab ? `No open tab matching '${tab}'` : "No open browser tabs found");
  }
  const sessionId = await cdp.attachToPage(target.targetId);
  const snapshot = (await cdp.evalInPage(sessionId, buildReadOnlyInspectExpression())) || {};
  const gate = detectHumanGate({
    url: snapshot.url || target.url,
    title: snapshot.title || target.title,
    bodyText: snapshot.bodyText || "",
    iframes: snapshot.iframes || [],
    elements: snapshot.elements || [],
    inputs: snapshot.inputs || [],
  });
  return {
    ok: true,
    targetId: target.targetId,
    title: snapshot.title || target.title,
    url: snapshot.url || target.url,
    gate,
    form: snapshot.form || {
      hasUsername: false,
      hasPassword: false,
      hasSubmit: false,
      usernameSelector: "",
      passwordSelector: "",
    },
  };
}

function buildSelectorLookupExpression(selector, fallbackKind) {
  if (selector) {
    const jsonSel = JSON.stringify(String(selector));
    return `document.querySelector(${jsonSel})`;
  }
  if (fallbackKind === "password") {
    return `(() => {
      const els = Array.from(document.querySelectorAll('input[type="password"]'));
      return els.find((el) => {
        const st = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return st.display !== "none" && st.visibility !== "hidden" && r.width > 0 && r.height > 0;
      }) || els[0] || null;
    })()`;
  }
  return `(() => {
    const els = Array.from(document.querySelectorAll("input")).filter((el) => {
      if (el.type === "hidden" || el.type === "password") return false;
      const st = window.getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return st.display !== "none" && st.visibility !== "hidden" && r.width > 0 && r.height > 0;
    });
    return (
      els.find((el) => el.type === "email") ||
      els.find((el) => /email|user|login|handle|identifier/i.test((el.name || "") + " " + (el.id || "") + " " + (el.autocomplete || "") + " " + (el.placeholder || ""))) ||
      els.find((el) => el.type === "text") ||
      null
    );
  })()`;
}

function buildSubmitLookupExpression() {
  return `(() => {
    const els = Array.from(document.querySelectorAll('button[type="submit"], input[type="submit"], form button'));
    return els.find((el) => {
      const st = window.getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return st.display !== "none" && st.visibility !== "hidden" && r.width > 0 && r.height > 0;
    }) || null;
  })()`;
}

const REACT_SET_VALUE_FN = `function(val) {
  const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
  if (proto && typeof proto.set === "function") {
    proto.set.call(this, val);
  } else {
    this.value = val;
  }
  this.dispatchEvent(new Event("input", { bubbles: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}`;

const CLICK_ELEMENT_FN = `function() {
  this.click();
  return true;
}`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeErrorMessage(err, secrets = []) {
  const raw = err && err.message ? err.message : String(err || "Unknown error");
  const extra = secrets.filter((s) => typeof s === "string" && s.length > 0);
  if (typeof redactSecrets === "function") {
    return redactSecrets(raw, extra);
  }
  let out = raw;
  for (const s of extra) out = out.split(s).join("[REDACTED]");
  return out;
}

/**
 * Air-gapped Vault / LastPass form filler over CDP.
 * Secrets are resolved inside Node and passed only as `Runtime.callFunctionOn` arguments
 * (never interpolated into JS source, never logged, never returned).
 */
async function fillVaultIntoTab({
  cdp,
  vaultClient = null,
  site,
  source = "auto",
  tab = "",
  url = "",
  usernameSelector = "",
  passwordSelector = "",
  submit = false,
  postSubmitWaitMs = 800,
  inspectFn = null,
} = {}) {
  if (!cdp) throw new Error("Missing CDP client");
  const query = String(site || "").trim();
  if (!query) throw new Error("Missing --site query for Vault lookup");

  const doInspect = inspectFn || inspectTab;
  let pages = await cdp.listPages();
  let target = resolveMatchingTab(pages, tab || (url && !/^https?:\/\//i.test(url) ? url : ""));
  if (!target && url && /^https?:\/\//i.test(url)) {
    const opened = await cdp.openTab(url, { focus: true });
    target = { targetId: opened.targetId, url: opened.url, title: "" };
    await sleep(Math.min(postSubmitWaitMs, 800));
  } else if (!target && pages.length > 0 && !tab) {
    target = pages[0];
  }
  if (!target) {
    throw new Error(tab ? `No open tab matching '${tab}'` : "No open browser tab available");
  }

  const preCheck = await doInspect(cdp, { tab: target.targetId });
  if (preCheck && preCheck.gate && preCheck.gate.detected) {
    return {
      ok: false,
      pausedForHuman: true,
      gate: preCheck.gate,
      tab: { targetId: preCheck.targetId, title: preCheck.title, url: preCheck.url },
      site: query,
      source: null,
      filled: { username: false, password: false },
      submitted: false,
    };
  }

  const vc = vaultClient || createVaultClient();
  let cred = null;
  try {
    cred = await vc.resolveSecret(query, { source });
  } catch (err) {
    throw new Error(sanitizeErrorMessage(err));
  }

  const secretList = [cred && cred.password, cred && cred.username].filter(Boolean);
  const filled = { username: false, password: false };
  let submitted = false;

  try {
    const sessionId = await cdp.attachToPage(target.targetId);

    if (cred && cred.username) {
      const userObj = await cdp.evalInPage(
        sessionId,
        buildSelectorLookupExpression(usernameSelector, "username"),
        { returnByValue: false }
      );
      if (userObj && userObj.objectId) {
        await cdp.callFunctionOnObject(sessionId, userObj.objectId, REACT_SET_VALUE_FN, [String(cred.username)]);
        filled.username = true;
      }
    }

    if (cred && cred.password) {
      const passObj = await cdp.evalInPage(
        sessionId,
        buildSelectorLookupExpression(passwordSelector, "password"),
        { returnByValue: false }
      );
      if (passObj && passObj.objectId) {
        await cdp.callFunctionOnObject(sessionId, passObj.objectId, REACT_SET_VALUE_FN, [String(cred.password)]);
        filled.password = true;
      }
    }

    if (submit && (filled.username || filled.password)) {
      const submitObj = await cdp.evalInPage(sessionId, buildSubmitLookupExpression(), { returnByValue: false });
      if (submitObj && submitObj.objectId) {
        await cdp.callFunctionOnObject(sessionId, submitObj.objectId, CLICK_ELEMENT_FN, []);
        submitted = true;
      }
    }
  } catch (err) {
    throw new Error(sanitizeErrorMessage(err, secretList));
  }

  let postGate = { detected: false, gateType: null, reason: "", signals: [] };
  let finalTab = { targetId: preCheck.targetId, title: preCheck.title, url: preCheck.url };
  if (submitted) {
    if (postSubmitWaitMs > 0) await sleep(postSubmitWaitMs);
    const postCheck = await doInspect(cdp, { tab: target.targetId }).catch(() => null);
    if (postCheck) {
      postGate = postCheck.gate || postGate;
      finalTab = { targetId: postCheck.targetId, title: postCheck.title, url: postCheck.url };
    }
  }

  const pausedForHuman = Boolean(postGate && postGate.detected);
  return {
    ok: !pausedForHuman && (filled.username || filled.password),
    pausedForHuman,
    gate: postGate,
    site: cred && cred.site ? cred.site : query,
    source: cred && cred.source ? cred.source : source,
    tab: finalTab,
    filled,
    submitted,
  };
}

function normalizePocketCallUrl(rawUrl = "") {
  return String(rawUrl || process.env.POCKET_CALL_URL || DEFAULT_POCKET_CALL_URL)
    .trim()
    .replace(/\/+$/, "");
}

function makePocketCallHeaders(extra = {}) {
  const headers = { ...extra };
  try {
    const tok = appKit && typeof appKit.resolveClusterToken === "function" ? appKit.resolveClusterToken() : "";
    if (tok) headers["X-Cluster-Token"] = tok;
  } catch {}
  return headers;
}

async function notifyHumanPause({
  pocketCallUrl = "",
  workloadId,
  reason = "Human verification required in browser",
  gateType = "captcha",
  url = "",
  tabTitle = "",
  fetchFn = null,
} = {}) {
  const id = String(workloadId || "").trim();
  if (!id) throw new Error("Missing workloadId for human-pause");
  const doFetch = fetchFn || globalThis.fetch;
  const base = normalizePocketCallUrl(pocketCallUrl);
  const res = await doFetch(`${base}/api/workloads/${encodeURIComponent(id)}/human-pause`, {
    method: "POST",
    headers: makePocketCallHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      reason: String(reason || "Human verification required in browser").slice(0, 300),
      gateType: String(gateType || "captcha").slice(0, 40),
      url: String(url || "").slice(0, 500),
      tabTitle: String(tabTitle || "").slice(0, 200),
    }),
    signal: AbortSignal.timeout(5000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res || !res.ok || data.ok === false) {
    throw new Error(data.error || `Pocket Call human-pause HTTP ${res ? res.status : 0}`);
  }
  return data;
}

async function pollHumanPauseStatus({
  pocketCallUrl = "",
  workloadId,
  fetchFn = null,
} = {}) {
  const id = String(workloadId || "").trim();
  if (!id) throw new Error("Missing workloadId for human-pause status check");
  const doFetch = fetchFn || globalThis.fetch;
  const base = normalizePocketCallUrl(pocketCallUrl);
  const res = await doFetch(`${base}/api/workloads/${encodeURIComponent(id)}/human-pause`, {
    method: "GET",
    headers: makePocketCallHeaders(),
    signal: AbortSignal.timeout(5000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res || !res.ok || data.ok === false) {
    throw new Error(data.error || `Pocket Call human-pause status HTTP ${res ? res.status : 0}`);
  }
  return data;
}

async function resumeHumanPause({
  pocketCallUrl = "",
  workloadId,
  note = "Human step completed",
  fetchFn = null,
} = {}) {
  const id = String(workloadId || "").trim();
  if (!id) throw new Error("Missing workloadId for human-resume");
  const doFetch = fetchFn || globalThis.fetch;
  const base = normalizePocketCallUrl(pocketCallUrl);
  const res = await doFetch(`${base}/api/workloads/${encodeURIComponent(id)}/human-resume`, {
    method: "POST",
    headers: makePocketCallHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ note: String(note || "Human step completed").slice(0, 300) }),
    signal: AbortSignal.timeout(5000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res || !res.ok || data.ok === false) {
    throw new Error(data.error || `Pocket Call human-resume HTTP ${res ? res.status : 0}`);
  }
  return data;
}

/**
 * Poll cleanly until either Pocket Call reports `paused === false` or the target tab's
 * gate clears AND URL changed. Never clicks or interacts with the gate.
 */
async function waitForHumanResume({
  pocketCallUrl = "",
  workloadId = "",
  cdp = null,
  tab = "",
  initialUrl = "",
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
  pollMs = DEFAULT_WAIT_POLL_MS,
  fetchFn = null,
  inspectFn = null,
  nowFn = () => Date.now(),
  sleepFn = sleep,
} = {}) {
  const startMs = nowFn();
  const maxMs = Math.max(50, Number(timeoutMs) || DEFAULT_WAIT_TIMEOUT_MS);
  const intervalMs = Math.max(10, Number(pollMs) || DEFAULT_WAIT_POLL_MS);
  const doInspect = inspectFn || inspectTab;

  while (nowFn() - startMs < maxMs) {
    if (workloadId) {
      try {
        const st = await pollHumanPauseStatus({ pocketCallUrl, workloadId, fetchFn });
        if (st && st.paused === false) {
          return {
            ok: true,
            resumed: true,
            via: "pocket_call",
            workloadId,
            elapsedMs: Math.max(0, nowFn() - startMs),
            note: (st.humanPause && st.humanPause.resumeNote) || "",
          };
        }
      } catch {
        // transient Pocket Call error; keep polling
      }
    }

    if (cdp) {
      try {
        const check = await doInspect(cdp, { tab });
        const gateClear = Boolean(check && check.gate && !check.gate.detected);
        const urlChanged = Boolean(initialUrl && check && check.url && check.url !== initialUrl);
        if (gateClear && urlChanged) {
          if (workloadId) {
            await resumeHumanPause({
              pocketCallUrl,
              workloadId,
              note: "Human verification gate cleared in browser",
              fetchFn,
            }).catch(() => {});
          }
          return {
            ok: true,
            resumed: true,
            via: "gate_cleared",
            workloadId: workloadId || null,
            url: check.url,
            elapsedMs: Math.max(0, nowFn() - startMs),
          };
        }
      } catch {
        // tab closed or transient CDP error; keep polling
      }
    }

    if (nowFn() - startMs + intervalMs > maxMs) {
      break;
    }
    await sleepFn(intervalMs);
  }

  return {
    ok: false,
    resumed: false,
    timedOut: true,
    workloadId: workloadId || null,
    elapsedMs: Math.max(0, nowFn() - startMs),
  };
}

async function getBrowserStatus(opts = {}) {
  const endpoint = await discoverCdpEndpoint({
    userDataDir: opts.userDataDir || "",
    userDataDirs: opts.userDataDirs || null,
    port: opts.port || null,
    fetchFn: opts.fetchFn || null,
    fsImpl: opts.fsImpl || fs,
  });
  const mcp = readMcpChromeDevToolsStatus(opts.mcpConfigPath || "");
  const pw = resolvePlaywrightAvailability();
  const binaryPath = resolveBrowserExecutable();
  const vault = opts.vaultClient || createVaultClient();
  let vaultMeta = { configured: false, providers: [], lastpassLoggedIn: false };
  try {
    const st = await vault.getMetadataStatus();
    vaultMeta = {
      configured: Boolean(st.configured),
      providers: Array.isArray(st.providers) ? st.providers : [],
      entriesCount: Array.isArray(st.entries) ? st.entries.length : 0,
      lastpassLoggedIn: Boolean(st.lastpass && st.lastpass.loggedIn),
    };
  } catch {
    // ignore vault metadata probe error
  }

  let connected = false;
  let openTabsCount = 0;
  let connectError = null;
  if (endpoint.found && endpoint.wsUrl) {
    const cdp = createCdpClient({
      wsUrl: endpoint.wsUrl,
      WebSocketCtor: opts.WebSocketCtor || globalThis.WebSocket,
      timeoutMs: opts.timeoutMs || 4000,
    });
    try {
      const pages = await cdp.listPages();
      connected = true;
      openTabsCount = pages.length;
    } catch (err) {
      connectError = sanitizeErrorMessage(err);
    } finally {
      await cdp.close();
    }
  }

  return {
    ok: true,
    connected,
    browser: endpoint.browser || (binaryPath ? detectBrowserName(binaryPath, "") : null),
    discoverySource: endpoint.source,
    wsUrl: endpoint.wsUrl,
    port: endpoint.port,
    userDataDir: endpoint.userDataDir,
    openTabsCount,
    display: process.env.DISPLAY || null,
    waylandDisplay: process.env.WAYLAND_DISPLAY || null,
    binaryPath,
    mcpConfigured: mcp.mcpConfigured,
    mcpConfigPath: mcp.mcpConfigPath,
    playwrightAvailable: pw.available,
    playwrightModule: pw.module,
    vault: vaultMeta,
    ...(connectError ? { connectError } : {}),
  };
}

async function withLiveCdp(opts, fn) {
  const endpoint = await discoverCdpEndpoint({
    userDataDir: opts.userDataDir || "",
    port: opts.port || null,
  });
  if (!endpoint.found || !endpoint.wsUrl) {
    throw new Error(
      "No live desktop browser CDP endpoint found. Open Brave and enable remote debugging at chrome://inspect/#remote-debugging."
    );
  }
  const cdp = createCdpClient({
    wsUrl: endpoint.wsUrl,
    timeoutMs: opts.timeoutMs || DEFAULT_CDP_TIMEOUT_MS,
  });
  try {
    return await fn(cdp, endpoint);
  } finally {
    await cdp.close();
  }
}

async function handleBrowserCommand(args = []) {
  const sub = args[0] && !args[0].startsWith("-") ? args[0] : "status";
  const rest = args[0] && !args[0].startsWith("-") ? args.slice(1) : args;
  const asJson = args.includes("--json");

  if (sub === "status") {
    const st = await getBrowserStatus({
      userDataDir: parseFlag(rest, "--user-data-dir") || "",
      port: parseFlag(rest, "--port"),
    });
    if (asJson) {
      console.log(JSON.stringify(st, null, 2));
      return;
    }
    console.log("Pocket Cloud Live Desktop Browser");
    console.log(`  Connected:     ${st.connected ? "yes" : "no"}${st.connectError ? ` (${st.connectError})` : ""}`);
    console.log(`  Browser:       ${st.browser || "(unknown)"}${st.binaryPath ? ` (${st.binaryPath})` : ""}`);
    console.log(`  CDP Endpoint:  ${st.wsUrl || "(not found)"}${st.discoverySource ? ` [${st.discoverySource}]` : ""}`);
    console.log(`  Open Tabs:     ${st.openTabsCount}`);
    console.log(`  Display:       DISPLAY=${st.display || "-"} WAYLAND=${st.waylandDisplay || "-"}`);
    console.log(`  MCP DevTools:  ${st.mcpConfigured ? "configured" : "missing"} (${st.mcpConfigPath})`);
    console.log(`  Playwright:    ${st.playwrightAvailable ? `available (${st.playwrightModule})` : "missing"}`);
    console.log(`  Vault:         configured=${st.vault.configured} providers=[${(st.vault.providers || []).join(",")}] lpassLoggedIn=${st.vault.lastpassLoggedIn}`);
    return;
  }

  if (sub === "tabs") {
    const pages = await withLiveCdp({}, (cdp) => cdp.listPages());
    if (asJson) {
      console.log(JSON.stringify({ ok: true, count: pages.length, tabs: pages }, null, 2));
      return;
    }
    if (!pages.length) {
      console.log("No open browser tabs found.");
      return;
    }
    for (let i = 0; i < pages.length; i += 1) {
      const p = pages[i];
      console.log(`  ${i + 1}. ${p.title || "(untitled)"} — ${p.url} [${p.targetId}]`);
    }
    return;
  }

  if (sub === "open") {
    const pos = collectPositionalArgs(rest, ["--user-data-dir", "--port"]);
    const url = pos[0];
    if (!url) throw new Error("Usage: clusterctl browser open <url> [--focus] [--json]");
    const focus = rest.includes("--focus") || !rest.includes("--background");
    const out = await withLiveCdp({}, (cdp) => cdp.openTab(url, { focus }));
    const res = { ok: true, ...out };
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`Opened tab ${out.targetId}: ${out.url}`);
    return;
  }

  if (sub === "inspect") {
    const tab = parseFlag(rest, "--tab") || "";
    const out = await withLiveCdp({}, (cdp) => inspectTab(cdp, { tab }));
    if (asJson) {
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    console.log(`Tab:   ${out.title || "(untitled)"} — ${out.url}`);
    console.log(`Gate:  ${out.gate.detected ? `PAUSED (${out.gate.gateType}) — ${out.gate.reason}` : "none"}`);
    console.log(`Form:  username=${out.form.hasUsername} password=${out.form.hasPassword} submit=${out.form.hasSubmit}`);
    return;
  }

  if (sub === "fill-vault") {
    const site = parseFlag(rest, "--site");
    if (!site) {
      throw new Error("Usage: clusterctl browser fill-vault --site <q> [--source auto|waymark|lastpass] [--tab <q>] [--url <u>] [--submit] [--json]");
    }
    const source = parseFlag(rest, "--source") || "auto";
    if (!["auto", "waymark", "lastpass"].includes(source)) {
      throw new Error(`Invalid --source '${source}' (expected auto|waymark|lastpass)`);
    }
    const out = await withLiveCdp({}, (cdp) =>
      fillVaultIntoTab({
        cdp,
        site,
        source,
        tab: parseFlag(rest, "--tab") || "",
        url: parseFlag(rest, "--url") || "",
        usernameSelector: parseFlag(rest, "--username-selector") || "",
        passwordSelector: parseFlag(rest, "--password-selector") || "",
        submit: rest.includes("--submit"),
      })
    );
    if (asJson) {
      console.log(JSON.stringify(out, null, 2));
    } else if (out.pausedForHuman) {
      console.log(`PAUSED FOR HUMAN (${out.gate.gateType}): ${out.gate.reason}`);
    } else {
      console.log(
        `Filled '${out.site}' from ${out.source}: username=${out.filled.username} password=${out.filled.password} submitted=${out.submitted}`
      );
    }
    if (!out.ok && !out.pausedForHuman) process.exitCode = 1;
    return;
  }

  if (sub === "pause-for-human") {
    const reason = parseFlag(rest, "--reason") || "Please complete verification in the open browser tab.";
    const workloadId = parseFlag(rest, "--workload-id") || process.env.POCKET_CALL_WORKLOAD_ID || "";
    const gateType = parseFlag(rest, "--gate") || "captcha";
    const tab = parseFlag(rest, "--tab") || "";
    const shouldWait = rest.includes("--wait");
    const timeoutSec = Math.max(5, Number(parseFlag(rest, "--timeout-sec") || 300) || 300);
    const pocketCallUrl = parseFlag(rest, "--pocket-call-url") || "";

    let tabInfo = { url: "", title: "", targetId: "" };
    const endpoint = await discoverCdpEndpoint({});
    if (endpoint.found && endpoint.wsUrl) {
      const cdp = createCdpClient({ wsUrl: endpoint.wsUrl, timeoutMs: 4000 });
      try {
        const info = await inspectTab(cdp, { tab }).catch(() => null);
        if (info) tabInfo = info;
      } finally {
        await cdp.close();
      }
    }

    let pauseResult = null;
    if (workloadId) {
      pauseResult = await notifyHumanPause({
        pocketCallUrl,
        workloadId,
        reason,
        gateType,
        url: tabInfo.url || "",
        tabTitle: tabInfo.title || "",
      });
    }

    if (!shouldWait) {
      const out = {
        ok: true,
        paused: true,
        workloadId: workloadId || null,
        gateType,
        reason,
        tab: tabInfo.url ? { targetId: tabInfo.targetId, title: tabInfo.title, url: tabInfo.url } : null,
        notified: Boolean(pauseResult),
      };
      if (asJson) console.log(JSON.stringify(out, null, 2));
      else console.log(`Paused for human (${gateType}): ${reason}`);
      return;
    }

    let waitResult;
    if (endpoint.found && endpoint.wsUrl) {
      waitResult = await withLiveCdp({}, (cdp) =>
        waitForHumanResume({
          pocketCallUrl,
          workloadId,
          cdp,
          tab: tabInfo.targetId || tab,
          initialUrl: tabInfo.url || "",
          timeoutMs: timeoutSec * 1000,
        })
      );
    } else {
      waitResult = await waitForHumanResume({
        pocketCallUrl,
        workloadId,
        timeoutMs: timeoutSec * 1000,
      });
    }
    if (asJson) console.log(JSON.stringify(waitResult, null, 2));
    else if (waitResult.resumed) console.log(`Resumed via ${waitResult.via}.`);
    else console.log(`Timed out waiting for human verification after ${timeoutSec}s.`);
    if (!waitResult.resumed) process.exitCode = 1;
    return;
  }

  if (sub === "resume") {
    const pos = collectPositionalArgs(rest, ["--note", "--pocket-call-url"]);
    const workloadId = pos[0] || parseFlag(rest, "--workload-id") || process.env.POCKET_CALL_WORKLOAD_ID || "";
    if (!workloadId) {
      throw new Error("Usage: clusterctl browser resume <workloadId> [--note \"...\"] [--json]");
    }
    const note = parseFlag(rest, "--note") || "Human step completed";
    const pocketCallUrl = parseFlag(rest, "--pocket-call-url") || "";
    const data = await resumeHumanPause({ pocketCallUrl, workloadId, note });
    if (asJson) console.log(JSON.stringify(data, null, 2));
    else console.log(`Resumed workload ${workloadId}: ${note}`);
    return;
  }

  throw new Error(
    `Unknown browser subcommand '${sub}' (expected status|tabs|open|inspect|fill-vault|pause-for-human|resume)`
  );
}

module.exports = {
  DEFAULT_POCKET_CALL_URL,
  DEFAULT_CDP_PORT,
  parseDevToolsActivePort,
  discoverCdpEndpoint,
  createCdpClient,
  detectHumanGate,
  inspectTab,
  fillVaultIntoTab,
  notifyHumanPause,
  pollHumanPauseStatus,
  resumeHumanPause,
  waitForHumanResume,
  getBrowserStatus,
  handleBrowserCommand,
};
