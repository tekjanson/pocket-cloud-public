"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  parseDevToolsActivePort,
  discoverCdpEndpoint,
  detectHumanGate,
  fillVaultIntoTab,
  waitForHumanResume,
} = require("../lib/desktop-browser");

test("parseDevToolsActivePort parses valid files and rejects malformed content", () => {
  const parsed = parseDevToolsActivePort("9222\n/devtools/browser/abc-123\n");
  assert.deepEqual(parsed, {
    port: 9222,
    wsPath: "/devtools/browser/abc-123",
    wsUrl: "ws://127.0.0.1:9222/devtools/browser/abc-123",
  });
  assert.equal(parseDevToolsActivePort("9222\n"), null);
  assert.equal(parseDevToolsActivePort("not-a-port\n/devtools/browser/abc"), null);
  assert.equal(parseDevToolsActivePort("9222\nno-leading-slash"), null);
  assert.equal(parseDevToolsActivePort("70000\n/devtools/browser/abc"), null);
});

test("discoverCdpEndpoint prefers DevToolsActivePort and falls back to HTTP /json/version", async () => {
  const braveDir = "/mock/home/.config/BraveSoftware/Brave-Browser";
  const fakeFs = {
    existsSync: (p) => p === path.join(braveDir, "DevToolsActivePort"),
    readFileSync: () => "9222\n/devtools/browser/live-brave-id\n",
  };
  let fetchCalled = false;
  const fromFile = await discoverCdpEndpoint({
    userDataDirs: [braveDir],
    fsImpl: fakeFs,
    fetchFn: async () => {
      fetchCalled = true;
      throw new Error("should not call fetch when DevToolsActivePort exists");
    },
  });
  assert.equal(fromFile.found, true);
  assert.equal(fromFile.source, "DevToolsActivePort");
  assert.equal(fromFile.browser, "Brave");
  assert.equal(fromFile.wsUrl, "ws://127.0.0.1:9222/devtools/browser/live-brave-id");
  assert.equal(fetchCalled, false);

  const emptyFs = { existsSync: () => false, readFileSync: () => "" };
  const fromHttp = await discoverCdpEndpoint({
    userDataDirs: ["/mock/chrome"],
    port: 9333,
    fsImpl: emptyFs,
    fetchFn: async (url) => {
      assert.equal(url, "http://127.0.0.1:9333/json/version");
      return {
        ok: true,
        text: async () =>
          JSON.stringify({
            Browser: "Chrome/132.0",
            webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/browser/http-id",
          }),
      };
    },
  });
  assert.equal(fromHttp.found, true);
  assert.equal(fromHttp.source, "http_json_version");
  assert.equal(fromHttp.wsUrl, "ws://127.0.0.1:9333/devtools/browser/http-id");
});

test("detectHumanGate detects CAPTCHAs, bot checks, and 2FA without false positives on clean login forms", () => {
  const recaptcha = detectHumanGate({
    url: "https://example.com/signup",
    title: "Sign up",
    iframes: ["https://www.google.com/recaptcha/api2/anchor?k=abc"],
    elements: [],
    inputs: [],
    bodyText: "Create your account",
  });
  assert.equal(recaptcha.detected, true);
  assert.equal(recaptcha.gateType, "captcha");

  const hcaptcha = detectHumanGate({
    elements: ["DIV h-captcha data-sitekey"],
    bodyText: "",
  });
  assert.equal(hcaptcha.detected, true);
  assert.equal(hcaptcha.gateType, "captcha");

  const turnstile = detectHumanGate({
    iframes: ["https://challenges.cloudflare.com/cdn-cgi/challenge-platform"],
    bodyText: "Just a moment...",
  });
  assert.equal(turnstile.detected, true);
  assert.equal(turnstile.gateType, "captcha");

  const altcha = detectHumanGate({
    elements: ["ALTCHA-WIDGET"],
    bodyText: "Verify you are human",
  });
  assert.equal(altcha.detected, true);
  assert.equal(altcha.gateType, "captcha");

  const twoFa = detectHumanGate({
    url: "https://example.com/verify",
    title: "Two-Factor Authentication",
    bodyText: "Enter the 6-digit code from your authenticator app",
    inputs: [{ type: "text", name: "code", autocomplete: "one-time-code" }],
  });
  assert.equal(twoFa.detected, true);
  assert.equal(twoFa.gateType, "2fa");

  const botCheck = detectHumanGate({
    title: "Just a moment...",
    bodyText: "Checking your browser before accessing example.com",
  });
  assert.equal(botCheck.detected, true);
  assert.equal(botCheck.gateType, "bot_check");

  const cleanLogin = detectHumanGate({
    url: "https://example.com/login",
    title: "Log in — Example",
    bodyText: "Email address Password Sign in",
    iframes: [],
    elements: [],
    inputs: [
      { type: "email", name: "email", autocomplete: "username" },
      { type: "password", name: "password", autocomplete: "current-password" },
    ],
  });
  assert.equal(cleanLogin.detected, false);
  assert.equal(cleanLogin.gateType, null);
  assert.deepEqual(cleanLogin.signals, []);
});

function createMockCdp({ pages, inspectSnapshots = [] }) {
  let inspectIdx = 0;
  const evalCalls = [];
  const fnCalls = [];
  return {
    evalCalls,
    fnCalls,
    listPages: async () => pages,
    openTab: async (url) => ({ targetId: "tab-new", url, focused: true }),
    attachToPage: async (targetId) => `session-${targetId}`,
    evalInPage: async (sessionId, expression, opts = {}) => {
      evalCalls.push({ sessionId, expression, opts });
      if (opts.returnByValue === false) {
        if (expression.includes('querySelectorAll(\'input[type="password"]\')')) return { objectId: "obj-pass" };
        if (expression.includes('button[type="submit"]')) return { objectId: "obj-submit" };
        return { objectId: "obj-user" };
      }
      const snap = inspectSnapshots[Math.min(inspectIdx++, inspectSnapshots.length - 1)] || {};
      return snap;
    },
    callFunctionOnObject: async (sessionId, objectId, fnDecl, args = []) => {
      fnCalls.push({ sessionId, objectId, fnDecl, args });
      return true;
    },
    close: async () => {},
  };
}

test("fillVaultIntoTab fills via callFunctionOn args without leaking password and detects post-submit 2FA", async () => {
  const secretPass = "SuperSecret!VaultPass#98765";
  const cdp = createMockCdp({
    pages: [{ targetId: "t1", title: "Login", url: "https://example.com/login" }],
    inspectSnapshots: [
      {
        url: "https://example.com/login",
        title: "Login",
        bodyText: "Sign in",
        iframes: [],
        elements: [],
        inputs: [
          { type: "email", name: "email" },
          { type: "password", name: "password" },
        ],
        form: { hasUsername: true, hasPassword: true, hasSubmit: true, usernameSelector: "#email", passwordSelector: "#password" },
      },
      {
        url: "https://example.com/2fa",
        title: "Two-factor verification",
        bodyText: "Enter the 6-digit code from your authenticator app",
        iframes: [],
        elements: [],
        inputs: [{ type: "text", autocomplete: "one-time-code" }],
        form: { hasUsername: true, hasPassword: false, hasSubmit: true },
      },
    ],
  });
  const vaultClient = {
    resolveSecret: async (q) => ({
      site: "Example",
      source: "waymark",
      username: "user@example.com",
      password: secretPass,
      serviceId: q,
    }),
  };

  const out = await fillVaultIntoTab({
    cdp,
    vaultClient,
    site: "example",
    tab: "example.com",
    submit: true,
    postSubmitWaitMs: 0,
  });

  // Never leaks plaintext secret in returned JSON
  assert.equal(JSON.stringify(out).includes(secretPass), false);
  // Never interpolates plaintext secret into JS evaluation source
  for (const call of cdp.evalCalls) {
    assert.equal(call.expression.includes(secretPass), false);
  }
  // Passes password strictly as callFunctionOn arg
  const passCall = cdp.fnCalls.find((c) => c.objectId === "obj-pass");
  assert.ok(passCall);
  assert.deepEqual(passCall.args, [secretPass]);
  assert.equal(out.filled.username, true);
  assert.equal(out.filled.password, true);
  assert.equal(out.submitted, true);
  assert.equal(out.pausedForHuman, true);
  assert.equal(out.gate.gateType, "2fa");
});

test("fillVaultIntoTab refuses to fill or submit on a CAPTCHA-gated tab", async () => {
  const cdp = createMockCdp({
    pages: [{ targetId: "t2", title: "Verify", url: "https://example.com/signup" }],
    inspectSnapshots: [
      {
        url: "https://example.com/signup",
        title: "Verify you are human",
        bodyText: "Please solve the captcha to continue",
        iframes: ["https://hcaptcha.com/captcha/v1"],
        elements: [],
        inputs: [{ type: "email", name: "email" }],
      },
    ],
  });
  let resolveCalled = false;
  const vaultClient = {
    resolveSecret: async () => {
      resolveCalled = true;
      return { username: "a", password: "b", source: "waymark" };
    },
  };

  const out = await fillVaultIntoTab({
    cdp,
    vaultClient,
    site: "example",
    tab: "t2",
    submit: true,
  });
  assert.equal(out.ok, false);
  assert.equal(out.pausedForHuman, true);
  assert.equal(out.gate.gateType, "captcha");
  assert.equal(resolveCalled, false);
  assert.equal(cdp.fnCalls.length, 0);
});

test("waitForHumanResume resolves via Pocket Call resume, gate clearing, or timeout", async () => {
  // 1. Pocket Call reports paused: false on second poll
  let polls = 0;
  let clock = 0;
  const viaCall = await waitForHumanResume({
    pocketCallUrl: "http://127.0.0.1:4400/pocket-call",
    workloadId: "wl_test_1",
    timeoutMs: 500,
    pollMs: 50,
    nowFn: () => clock,
    sleepFn: async (ms) => { clock += ms; },
    fetchFn: async () => {
      polls += 1;
      return {
        ok: true,
        json: async () => ({
          ok: true,
          paused: polls < 2,
          humanPause: { resumeNote: "done" },
        }),
      };
    },
  });
  assert.equal(viaCall.ok, true);
  assert.equal(viaCall.resumed, true);
  assert.equal(viaCall.via, "pocket_call");

  // 2. Gate clears and URL advances in Brave tab
  clock = 0;
  const resumePosts = [];
  const viaGate = await waitForHumanResume({
    pocketCallUrl: "http://127.0.0.1:4400/pocket-call",
    workloadId: "wl_test_2",
    cdp: { mock: true },
    tab: "t1",
    initialUrl: "https://example.com/challenge",
    timeoutMs: 500,
    pollMs: 50,
    nowFn: () => clock,
    sleepFn: async (ms) => { clock += ms; },
    fetchFn: async (url, init = {}) => {
      if (init.method === "POST") resumePosts.push(url);
      return { ok: true, json: async () => ({ ok: true, paused: true }) };
    },
    inspectFn: async () => ({
      url: "https://example.com/dashboard",
      gate: { detected: false, gateType: null, signals: [] },
    }),
  });
  assert.equal(viaGate.ok, true);
  assert.equal(viaGate.via, "gate_cleared");
  assert.equal(resumePosts.length, 1);

  // 3. Timeout cleanly
  clock = 0;
  const timedOut = await waitForHumanResume({
    pocketCallUrl: "http://127.0.0.1:4400/pocket-call",
    workloadId: "wl_test_3",
    timeoutMs: 120,
    pollMs: 50,
    nowFn: () => clock,
    sleepFn: async (ms) => { clock += ms; },
    fetchFn: async () => ({ ok: true, json: async () => ({ ok: true, paused: true }) }),
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.resumed, false);
  assert.equal(timedOut.timedOut, true);
});
