"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");

const { updateSingleNode } = require("../lib/updater");
const { inspectClusterState } = require("../lib/doctor");

const REPO_ROOT = path.resolve(__dirname, "../..");
const TIER1_SCRIPT = path.join(REPO_ROOT, "templates", "linux", "linux-watchdog.sh");
const TIER2_SCRIPT = path.join(REPO_ROOT, "templates", "linux", "linux-net-watchdog.sh");
const ROOT_INSTALLER = path.join(REPO_ROOT, "scripts", "install-linux-watchdog-root.sh");
const ONBOARD_HOST = path.join(REPO_ROOT, "scripts", "onboard-host.sh");

function createMockEnv(t, mockBins = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-wd-test-"));
  const binDir = path.join(dir, "bin");
  const homeDir = path.join(dir, "home");
  const logCallFile = path.join(dir, "calls.log");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".cluster", "logs"), { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".config", "systemd", "user"), { recursive: true });
  fs.writeFileSync(logCallFile, "");

  for (const [name, body] of Object.entries(mockBins)) {
    const p = path.join(binDir, name);
    fs.writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  }

  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { dir, binDir, homeDir, logCallFile };
}

function runScript(scriptPath, envOverrides) {
  return spawnSync("bash", [scriptPath], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      ...envOverrides,
    },
    encoding: "utf8",
    timeout: 10000,
  });
}

test("bash -n validates all watchdog scripts and systemd templates", () => {
  for (const script of [TIER1_SCRIPT, TIER2_SCRIPT, ROOT_INSTALLER, ONBOARD_HOST]) {
    execFileSync("bash", ["-n", script], { stdio: "pipe" });
  }

  const tier1Unit = fs.readFileSync(
    path.join(REPO_ROOT, "templates", "systemd", "pocket-cloud-watchdog.service"),
    "utf8"
  );
  assert.match(tier1Unit, /Type=simple/);
  assert.match(tier1Unit, /__NODE_ID__/);
  assert.match(tier1Unit, /MemoryMax=48M/);
  assert.match(tier1Unit, /ExecStart=%h\/\.cluster\/bin\/linux-watchdog\.sh/);

  const tier2Svc = fs.readFileSync(
    path.join(REPO_ROOT, "templates", "systemd", "pocket-cloud-net-watchdog.service"),
    "utf8"
  );
  assert.match(tier2Svc, /Type=oneshot/);
  assert.match(tier2Svc, /TimeoutStartSec=45/);
  assert.match(tier2Svc, /ExecStart=\/usr\/local\/sbin\/pocket-cloud-net-watchdog/);

  const tier2Timer = fs.readFileSync(
    path.join(REPO_ROOT, "templates", "systemd", "pocket-cloud-net-watchdog.timer"),
    "utf8"
  );
  assert.match(tier2Timer, /OnBootSec=90s/);
  assert.match(tier2Timer, /OnUnitActiveSec=60s/);
});

test("Tier 1 watchdog healthy pass writes state and touches tailscale-seen", (t) => {
  const { binDir, homeDir, logCallFile } = createMockEnv(t, {
    systemctl: `
      echo "systemctl $*" >> "$MOCK_CALLS"
      if [[ "$*" == *"show pocket-cloud-agent.service"* ]]; then
        printf "ActiveState=active\\nSubState=running\\n"
      fi
    `,
    curl: `
      echo "curl $*" >> "$MOCK_CALLS"
      exit 0
    `,
    ip: `
      if [[ "$*" == *"addr show"* ]]; then
        echo "3: tailscale0    inet 100.64.0.107/32 scope global tailscale0"
      fi
    `,
    tailscale: `exit 0`,
  });

  const res = runScript(TIER1_SCRIPT, {
    HOME: homeDir,
    PATH: `${binDir}:/usr/bin:/bin`,
    MOCK_CALLS: logCallFile,
    WATCHDOG_ONCE: "1",
    WATCHDOG_TIER2_STATUS_FILE: path.join(homeDir, "no-tier2.json"),
  });
  assert.equal(res.status, 0, res.stderr);

  const state = JSON.parse(fs.readFileSync(path.join(homeDir, ".cluster", "watchdog-state.json"), "utf8"));
  assert.equal(state.tier, 1);
  assert.equal(state.paused, false);
  assert.equal(state.agentHealthy, true);
  assert.equal(state.agentFails, 0);
  assert.equal(state.tailscaleIp, "100.64.0.107");
  assert.equal(state.tailscaleSeen, true);
  assert.equal(fs.existsSync(path.join(homeDir, ".cluster", "tailscale-seen")), true);
  assert.doesNotMatch(fs.readFileSync(logCallFile, "utf8"), /restart pocket-cloud-agent/);
});

test("Tier 1 watchdog restarts hung agent after 2 failures, respects intentional stop and pause", (t) => {
  const { dir, binDir, homeDir, logCallFile } = createMockEnv(t, {
    systemctl: `
      echo "systemctl $*" >> "$MOCK_CALLS"
      if [[ "$*" == *"show pocket-cloud-agent.service"* ]]; then
        cat "$MOCK_AGENT_STATE_FILE"
      fi
    `,
    curl: `
      echo "curl $*" >> "$MOCK_CALLS"
      exit 1
    `,
    ip: `exit 0`,
  });

  const agentStateFile = path.join(dir, "agent.state");
  fs.writeFileSync(agentStateFile, "ActiveState=active\nSubState=running\n");

  const env = {
    HOME: homeDir,
    PATH: `${binDir}:/usr/bin:/bin`,
    MOCK_CALLS: logCallFile,
    MOCK_AGENT_STATE_FILE: agentStateFile,
    WATCHDOG_ONCE: "1",
    WATCHDOG_TIER2_STATUS_FILE: path.join(homeDir, "no-tier2.json"),
  };

  // Tick 1: 1st fail -> no restart yet
  let res = runScript(TIER1_SCRIPT, env);
  assert.equal(res.status, 0);
  let state = JSON.parse(fs.readFileSync(path.join(homeDir, ".cluster", "watchdog-state.json"), "utf8"));
  assert.equal(state.agentFails, 1);
  assert.doesNotMatch(fs.readFileSync(logCallFile, "utf8"), /restart pocket-cloud-agent/);

  // Tick 2: 2nd fail -> restarts agent and resets counter
  res = runScript(TIER1_SCRIPT, env);
  assert.equal(res.status, 0);
  state = JSON.parse(fs.readFileSync(path.join(homeDir, ".cluster", "watchdog-state.json"), "utf8"));
  assert.equal(state.agentFails, 0);
  assert.match(fs.readFileSync(logCallFile, "utf8"), /systemctl --user restart pocket-cloud-agent\.service/);

  // Intentional stop (inactive/dead) -> resets fail count and does not restart
  fs.writeFileSync(logCallFile, "");
  fs.writeFileSync(agentStateFile, "ActiveState=inactive\nSubState=dead\n");
  res = runScript(TIER1_SCRIPT, env);
  assert.equal(res.status, 0);
  assert.doesNotMatch(fs.readFileSync(logCallFile, "utf8"), /restart pocket-cloud-agent/);

  // Pause lockfile -> skips all probes and marks paused: true
  fs.writeFileSync(logCallFile, "");
  fs.writeFileSync(agentStateFile, "ActiveState=active\nSubState=running\n");
  fs.writeFileSync(path.join(homeDir, ".cluster", "watchdog.pause"), "1");
  res = runScript(TIER1_SCRIPT, env);
  assert.equal(res.status, 0);
  state = JSON.parse(fs.readFileSync(path.join(homeDir, ".cluster", "watchdog-state.json"), "utf8"));
  assert.equal(state.paused, true);
  assert.equal(fs.readFileSync(logCallFile, "utf8").trim(), "");
});

test("Tier 1 watchdog restarts failed enabled non-oneshot unit with cooldown, skips oneshot, and rotates log", (t) => {
  const { binDir, homeDir, logCallFile } = createMockEnv(t, {
    systemctl: `
      echo "systemctl $*" >> "$MOCK_CALLS"
      if [[ "$*" == *"show pocket-cloud-agent.service"* ]]; then
        printf "ActiveState=active\\nSubState=running\\n"
      elif [[ "$*" == *"show pocket-cloud-mdns.service"* ]]; then
        printf "Type=simple\\nUnitFileState=enabled\\nActiveState=failed\\n"
      elif [[ "$*" == *"show pocket-cloud-usb-revive.service"* ]]; then
        printf "Type=oneshot\\nUnitFileState=enabled\\nActiveState=failed\\n"
      fi
    `,
    curl: `exit 0`,
    ip: `exit 0`,
  });

  const unitDir = path.join(homeDir, ".config", "systemd", "user");
  fs.writeFileSync(path.join(unitDir, "pocket-cloud-mdns.service"), "[Service]\nType=simple\n");
  fs.writeFileSync(path.join(unitDir, "pocket-cloud-usb-revive.service"), "[Service]\nType=oneshot\n");

  const logFile = path.join(homeDir, ".cluster", "logs", "watchdog.log");
  fs.writeFileSync(logFile, "x".repeat(300));

  const env = {
    HOME: homeDir,
    PATH: `${binDir}:/usr/bin:/bin`,
    MOCK_CALLS: logCallFile,
    WATCHDOG_ONCE: "1",
    WATCHDOG_LOG_MAX_BYTES: "200",
    WATCHDOG_UNIT_COOLDOWN_SEC: "300",
    WATCHDOG_TIER2_STATUS_FILE: path.join(homeDir, "no-tier2.json"),
  };

  const res1 = runScript(TIER1_SCRIPT, env);
  assert.equal(res1.status, 0);
  assert.equal(fs.existsSync(`${logFile}.1`), true);
  const calls1 = fs.readFileSync(logCallFile, "utf8");
  assert.match(calls1, /restart pocket-cloud-mdns\.service/);
  assert.doesNotMatch(calls1, /restart pocket-cloud-usb-revive\.service/);

  // Immediate second tick must obey 300s cooldown
  fs.writeFileSync(logCallFile, "");
  const res2 = runScript(TIER1_SCRIPT, env);
  assert.equal(res2.status, 0);
  assert.doesNotMatch(fs.readFileSync(logCallFile, "utf8"), /restart pocket-cloud-mdns\.service/);
});

test("Tier 2 dual-homed gpu-host-1 renews only failing NIC without touching healthy route", (t) => {
  const { dir, binDir, logCallFile } = createMockEnv(t, {
    "systemd-detect-virt": `exit 1`,
    systemctl: `
      echo "systemctl $*" >> "$MOCK_CALLS"
      if [[ "$*" == *"is-active systemd-networkd"* ]]; then echo "active"; exit 0; fi
      if [[ "$*" == *"is-active"* ]]; then echo "inactive"; exit 3; fi
      if [[ "$*" == *"is-enabled tailscaled"* ]]; then echo "disabled"; exit 1; fi
      if [[ "$*" == *"is-enabled ssh"* ]]; then echo "enabled"; exit 0; fi
      exit 1
    `,
    ip: `
      if [[ "$*" == *"route show default"* ]]; then
        echo "default via 192.168.1.1 dev enp2s0 proto dhcp metric 100"
        echo "default via 192.0.2.1 dev wlp3s0 proto dhcp metric 600"
      fi
    `,
    ping: `
      if [[ "$*" == *"-I enp2s0"* ]]; then exit 1; fi
      if [[ "$*" == *"-I wlp3s0"* ]]; then exit 0; fi
      exit 1
    `,
    networkctl: `
      echo "networkctl $*" >> "$MOCK_CALLS"
      exit 0
    `,
  });

  const env = {
    PATH: `${binDir}:/usr/bin:/bin`,
    MOCK_CALLS: logCallFile,
    WATCHDOG_CONFIG_FILE: path.join(dir, "missing.conf"),
    WATCHDOG_RUN_DIR: path.join(dir, "run"),
    WATCHDOG_STATE_DIR: path.join(dir, "state"),
    WATCHDOG_STATUS_FILE: path.join(dir, "run", "status.json"),
    WATCHDOG_LOCK_FILE: path.join(dir, "run", "lock"),
    WATCHDOG_LOG_FILE: path.join(dir, "net.log"),
  };

  // Run 2 ticks to trigger partial threshold=2
  assert.equal(runScript(TIER2_SCRIPT, env).status, 0);
  assert.equal(runScript(TIER2_SCRIPT, env).status, 0);

  const calls = fs.readFileSync(logCallFile, "utf8");
  assert.match(calls, /networkctl renew enp2s0/);
  assert.doesNotMatch(calls, /wlp3s0/);
  assert.doesNotMatch(calls, /systemctl restart systemd-networkd/);

  const status = JSON.parse(fs.readFileSync(env.WATCHDOG_STATUS_FILE, "utf8"));
  assert.equal(status.routesTotal, 2);
  assert.equal(status.routesHealthy, 1);
  assert.equal(status.routesFailing, 1);
  assert.equal(status.totalLanFails, 0);
});

test("Tier 2 total LAN loss escalates L1 -> L2 -> L3 across systemd-networkd, NetworkManager, and dhcpcd and obeys circuit breaker", (t) => {
  for (const mgr of ["systemd-networkd", "NetworkManager", "dhcpcd"]) {
    const { dir, binDir, logCallFile } = createMockEnv(t, {
      "systemd-detect-virt": `exit 1`,
      systemctl: `
        echo "systemctl $*" >> "$MOCK_CALLS"
        if [[ "$*" == "is-active ${mgr}" ]]; then echo "active"; exit 0; fi
        if [[ "$*" == "is-active ssh" ]]; then echo "active"; exit 0; fi
        if [[ "$*" == "is-active"* ]]; then echo "inactive"; exit 3; fi
        if [[ "$*" == "is-enabled tailscaled" ]]; then echo "disabled"; exit 1; fi
        if [[ "$*" == "is-enabled ssh" ]]; then echo "enabled"; exit 0; fi
        exit 0
      `,
      ip: `
        echo "ip $*" >> "$MOCK_CALLS"
        if [[ "$*" == *"route show default"* ]]; then
          echo "default via 192.0.2.1 dev wlan0 metric 300"
        fi
      `,
      ping: `exit 1`,
      networkctl: `echo "networkctl $*" >> "$MOCK_CALLS"; exit 0`,
      nmcli: `echo "nmcli $*" >> "$MOCK_CALLS"; exit 0`,
      dhcpcd: `echo "dhcpcd $*" >> "$MOCK_CALLS"; exit 0`,
    });

    const env = {
      PATH: `${binDir}:/usr/bin:/bin`,
      MOCK_CALLS: logCallFile,
      WATCHDOG_CONFIG_FILE: path.join(dir, "missing.conf"),
      WATCHDOG_RUN_DIR: path.join(dir, "run"),
      WATCHDOG_STATE_DIR: path.join(dir, "state"),
      WATCHDOG_STATUS_FILE: path.join(dir, "run", "status.json"),
      WATCHDOG_LOCK_FILE: path.join(dir, "run", "lock"),
      WATCHDOG_LOG_FILE: path.join(dir, "net.log"),
      WATCHDOG_L1_COOLDOWN_SEC: "0",
      WATCHDOG_L2_COOLDOWN_SEC: "0",
      WATCHDOG_L3_COOLDOWN_SEC: "0",
    };

    for (let i = 0; i < 6; i += 1) {
      assert.equal(runScript(TIER2_SCRIPT, env).status, 0);
    }
    const calls = fs.readFileSync(logCallFile, "utf8");
    if (mgr === "systemd-networkd") {
      assert.match(calls, /networkctl renew wlan0/);
      assert.match(calls, /networkctl reconfigure wlan0/);
      assert.match(calls, /systemctl restart systemd-networkd/);
    } else if (mgr === "NetworkManager") {
      assert.match(calls, /nmcli device reapply wlan0/);
      assert.match(calls, /nmcli device connect wlan0/);
      assert.match(calls, /systemctl restart NetworkManager/);
    } else {
      assert.match(calls, /dhcpcd -n wlan0/);
      assert.match(calls, /ip link set wlan0 down/);
      assert.match(calls, /systemctl restart dhcpcd/);
    }

    // Circuit breaker: cap at 3 recoveries/hr and verify no further restart happens
    fs.writeFileSync(logCallFile, "");
    env.WATCHDOG_MAX_RECOVERIES_HOUR = "3";
    assert.equal(runScript(TIER2_SCRIPT, env).status, 0);
    const st = JSON.parse(fs.readFileSync(env.WATCHDOG_STATUS_FILE, "utf8"));
    assert.equal(st.circuitBreakerOpen, true);
    assert.doesNotMatch(fs.readFileSync(logCallFile, "utf8"), /systemctl restart/);
  }
});

test("Tier 2 handles Crostini container skip, Tailscale Stopped vs NeedsLogin, SSH guard, and dry-run", (t) => {
  // 1. Container skip
  {
    const { dir, binDir, logCallFile } = createMockEnv(t, {
      "systemd-detect-virt": `echo "lxc"; exit 0`,
      ip: `echo "ip $*" >> "$MOCK_CALLS"`,
    });
    const env = {
      PATH: `${binDir}:/usr/bin:/bin`,
      MOCK_CALLS: logCallFile,
      WATCHDOG_CONFIG_FILE: path.join(dir, "missing.conf"),
      WATCHDOG_RUN_DIR: path.join(dir, "run"),
      WATCHDOG_STATE_DIR: path.join(dir, "state"),
      WATCHDOG_STATUS_FILE: path.join(dir, "run", "status.json"),
      WATCHDOG_LOCK_FILE: path.join(dir, "run", "lock"),
      WATCHDOG_LOG_FILE: path.join(dir, "net.log"),
    };
    assert.equal(runScript(TIER2_SCRIPT, env).status, 0);
    const st = JSON.parse(fs.readFileSync(env.WATCHDOG_STATUS_FILE, "utf8"));
    assert.equal(st.container, true);
    assert.equal(st.networkSkipped, true);
    assert.equal(fs.readFileSync(logCallFile, "utf8").trim(), "");
  }

  // 2. Tailscale Stopped triggers tailscale up (dry-run vs live) and NeedsLogin skips, plus SSH restart
  {
    const { dir, binDir, logCallFile } = createMockEnv(t, {
      "systemd-detect-virt": `exit 1`,
      systemctl: `
        echo "systemctl $*" >> "$MOCK_CALLS"
        if [[ "$*" == "is-active NetworkManager" ]]; then echo "active"; exit 0; fi
        if [[ "$*" == "is-enabled tailscaled" ]]; then echo "enabled"; exit 0; fi
        if [[ "$*" == "is-enabled ssh" ]]; then echo "enabled"; exit 0; fi
        if [[ "$*" == "is-active ssh" ]]; then echo "inactive"; exit 3; fi
        exit 0
      `,
      ip: `
        if [[ "$*" == *"route show default"* ]]; then
          echo "default via 192.0.2.1 dev wlan0 metric 300"
        fi
      `,
      ping: `exit 0`,
      tailscale: `
        if [[ "$1" == "status" ]]; then
          cat "$MOCK_TS_STATUS"
        else
          echo "tailscale $*" >> "$MOCK_CALLS"
        fi
        exit 0
      `,
    });
    const tsStatusFile = path.join(dir, "ts-status.json");
    fs.writeFileSync(tsStatusFile, JSON.stringify({ BackendState: "NeedsLogin" }));
    const env = {
      PATH: `${binDir}:/usr/bin:/bin`,
      MOCK_CALLS: logCallFile,
      MOCK_TS_STATUS: tsStatusFile,
      WATCHDOG_CONFIG_FILE: path.join(dir, "missing.conf"),
      WATCHDOG_RUN_DIR: path.join(dir, "run"),
      WATCHDOG_STATE_DIR: path.join(dir, "state"),
      WATCHDOG_STATUS_FILE: path.join(dir, "run", "status.json"),
      WATCHDOG_LOCK_FILE: path.join(dir, "run", "lock"),
      WATCHDOG_LOG_FILE: path.join(dir, "net.log"),
      WATCHDOG_DRY_RUN: "1",
    };

    assert.equal(runScript(TIER2_SCRIPT, env).status, 0);
    let calls = fs.readFileSync(logCallFile, "utf8");
    assert.doesNotMatch(calls, /tailscale up/);
    assert.doesNotMatch(calls, /systemctl restart ssh\.service/);
    assert.match(fs.readFileSync(env.WATCHDOG_LOG_FILE, "utf8"), /\[dry-run\] restarting ssh\.service/);

    // Switch to live + Stopped Tailscale
    env.WATCHDOG_DRY_RUN = "0";
    fs.writeFileSync(tsStatusFile, JSON.stringify({ BackendState: "Stopped" }));
    fs.writeFileSync(logCallFile, "");
    assert.equal(runScript(TIER2_SCRIPT, env).status, 0);
    assert.equal(runScript(TIER2_SCRIPT, env).status, 0);
    calls = fs.readFileSync(logCallFile, "utf8");
    assert.match(calls, /tailscale up --timeout=15s/);
    assert.match(calls, /systemctl restart ssh\.service/);
  }
});

test("updater routes watchdog on macOS as skipped and detects Linux watchdog in doctor", async () => {
  const macRes = await updateSingleNode(
    { id: "mac-test", platform: "macos", serviceManager: "launchd-user", transport: "ssh" },
    ["watchdog"],
    () => {}
  );
  assert.equal(macRes.ok, true);
  assert.equal(macRes.components.watchdog.skipped, true);

  const report = await inspectClusterState(
    [
      { id: "linux-missing", platform: "linux", serviceManager: "systemd-user", lanIp: "192.0.2.10" },
      { id: "linux-stopped", platform: "linux", serviceManager: "systemd-user", lanIp: "192.0.2.11" },
      { id: "crostini", platform: "linux", serviceManager: "systemd-user", lanIp: "192.0.2.12" },
    ],
    "1.13.17",
    "1.0.1",
    {
      checkHa: false,
      requestFn: async (node) => {
        if (node.id === "linux-missing") {
          return {
            ok: true,
            via: node.lanIp,
            data: {
              version: "1.13.17",
              platform: "linux",
              serviceManager: "systemd-user",
              lanIp: node.lanIp,
              services: [{ name: "pocket-cloud-agent", state: "run" }],
              watchdog: { tier2Installed: false, isContainer: false },
            },
          };
        }
        if (node.id === "linux-stopped") {
          return {
            ok: true,
            via: node.lanIp,
            data: {
              version: "1.13.17",
              platform: "linux",
              serviceManager: "systemd-user",
              lanIp: node.lanIp,
              services: [
                { name: "pocket-cloud-agent", state: "run" },
                { name: "watchdog", state: "down" },
              ],
              watchdog: { tier2Installed: true, isContainer: false },
            },
          };
        }
        return {
          ok: true,
          via: node.lanIp,
          data: {
            version: "1.13.17",
            platform: "linux",
            serviceManager: "systemd-user",
            lanIp: node.lanIp,
            services: [
              { name: "pocket-cloud-agent", state: "run" },
              { name: "watchdog", state: "run" },
            ],
            watchdog: { tier2Installed: false, isContainer: true },
          },
        };
      },
    }
  );

  assert.ok(report.issues.some((i) => i.nodeId === "linux-missing" && i.code === "service_missing" && i.service === "watchdog"));
  assert.ok(report.issues.some((i) => i.nodeId === "linux-missing" && i.code === "linux_net_watchdog_uninstalled"));
  assert.ok(report.issues.some((i) => i.nodeId === "linux-stopped" && i.code === "service_not_running" && i.service === "watchdog"));
  assert.equal(
    report.issues.some((i) => i.nodeId === "crostini" && i.code === "linux_net_watchdog_uninstalled"),
    false
  );
  assert.ok(
    report.remainingManualActions.some((a) => a.includes("install-linux-watchdog-root.sh") && a.includes("linux-missing"))
  );
});
