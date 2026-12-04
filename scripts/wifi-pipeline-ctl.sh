#!/usr/bin/env bash
set -euo pipefail

# wifi-pipeline-ctl.sh — 100% Fallback & Verification Harness for Google Mesh WiFi + FriendlyWrt Pipeline

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
if [ -f "$REPO_ROOT/.cluster/site-config.env" ]; then
  # shellcheck disable=SC1091
  source "$REPO_ROOT/.cluster/site-config.env"
fi
BACKUP_DIR="$REPO_ROOT/.cluster/backups"
mkdir -p "$BACKUP_DIR"

ROOT_PUCK_IP="${WIFI_ROOT_IP:-192.0.2.2}"
PUCK_IPS="${WIFI_PUCK_IPS:-192.0.2.2}"
FRIENDLYWRT_IP="${FRIENDLYWRT_IP:-192.168.1.1}"
FRIENDLYWRT_SSH="${FRIENDLYWRT_SSH:-root@192.168.1.1}"
SERVER_HOST_IP="${SERVER_HOST_IP:-127.0.0.1}"
HOME_HUB_URL="${HOME_HUB_URL:-http://pocket-cloud.local:8080/home-hub}"

usage() {
  cat <<'EOF'
Usage: ./scripts/wifi-pipeline-ctl.sh <command> [args...]

Commands:
  baseline                              Capture timestamped golden network snapshot to .cluster/backups/
  verify                                Run 6-point pipeline verification (exits 0 only if all pass)
  status                                Show saved backups/baselines + live pipeline summary
  friendlywrt-backup [user@host]        Pull full OpenWrt config tarball via sysupgrade -b -
  friendlywrt-rollback-arm [sec] [host] Arm detached dead-man's-switch auto-revert on FriendlyWrt (default 120s)
  friendlywrt-rollback-disarm [host]    Disarm auto-revert after verify passes
EOF
}

cmd_baseline() {
  local ts out_file latest_file
  ts="$(date -u +%Y%m%d-%H%M%S)"
  out_file="$BACKUP_DIR/wifi-pipeline-baseline-$ts.json"
  latest_file="$BACKUP_DIR/wifi-pipeline-baseline-latest.json"

  node -e '
const fs = require("fs");
const http = require("http");
const dns = require("dns");
const { execSync } = require("child_process");

const rootIp = process.env.ROOT_PUCK_IP || "192.0.2.2";
const puckIps = (process.env.PUCK_IPS || rootIp).split(/\s+/).filter(Boolean);
const fwIp = process.env.FRIENDLYWRT_IP || "192.168.1.1";
const hhUrl = process.env.HOME_HUB_URL || "http://pocket-cloud.local:8080/home-hub";

function fetchJson(url, timeoutMs = 2500) {
  return new Promise(res => {
    const req = http.get(url, { timeout: timeoutMs }, r => {
      let b = ""; r.on("data", c => b += c);
      r.on("end", () => { try { res({ ok: r.statusCode < 400, status: r.statusCode, data: JSON.parse(b) }); } catch { res({ ok: false, status: r.statusCode, raw: b.slice(0,200) }); } });
    });
    req.on("error", e => res({ ok: false, error: e.message }));
    req.on("timeout", () => { req.destroy(); res({ ok: false, error: "timeout" }); });
  });
}

function dnsProbe(server, host = "google.com") {
  return new Promise(res => {
    const r = new dns.Resolver();
    r.setServers([server]);
    const t0 = Date.now();
    const timer = setTimeout(() => res({ server, ok: false, error: "timeout" }), 3000);
    r.resolve4(host, (err, addrs) => {
      clearTimeout(timer);
      res({ server, ok: !err, ms: Date.now() - t0, addr: addrs && addrs[0] || null, error: err ? err.code || err.message : null });
    });
  });
}

function runCmd(cmd) {
  try { return execSync(cmd, { encoding: "utf8", timeout: 5000 }).trim(); } catch (e) { return "ERR: " + e.message; }
}

(async () => {
  const pucks = {};
  for (const ip of puckIps) {
    pucks[ip] = await fetchJson(`http://${ip}/api/v1/status`);
  }
  const dnsTimings = await Promise.all([dnsProbe(rootIp), dnsProbe(fwIp), dnsProbe("1.1.1.1")]);
  const homeHubWifi = await fetchJson(`${hhUrl}/api/wifi`, 4000);
  const homeHubHealth = await fetchJson(`${hhUrl}/api/health`, 4000);

  const snapshot = {
    capturedAt: new Date().toISOString(),
    rootIp,
    friendlyWrtIp: fwIp,
    pucks,
    dnsTimings,
    routes: runCmd("ip route"),
    neighbors: runCmd("ip neigh show"),
    homeHubHealth,
    homeHubWifi: homeHubWifi.ok ? homeHubWifi.data : homeHubWifi,
  };
  fs.writeFileSync(process.argv[1], JSON.stringify(snapshot, null, 2) + "\n");
  fs.copyFileSync(process.argv[1], process.argv[2]);
  console.log("Baseline saved:", process.argv[1]);
  console.log("Pucks online:", Object.values(pucks).filter(p => p.ok).length + "/" + puckIps.length);
  console.log("DNS timings:", dnsTimings.map(d => `${d.server}=${d.ok ? d.ms + "ms" : d.error}`).join(", "));
})();
' "$out_file" "$latest_file"
}

cmd_verify() {
  local fails=0
  local pass_count=0

  check_step() {
    local label="$1"
    shift
    if "$@" >/dev/null 2>&1; then
      echo "[PASS] $label"
      pass_count=$((pass_count + 1))
    else
      echo "[FAIL] $label"
      fails=$((fails + 1))
    fi
  }

  check_root() {
    curl -fsS --max-time 3 "http://$ROOT_PUCK_IP/api/v1/status" | grep -q '"groupRole": "root"'
  }
  check_leaves() {
    for ip in $PUCK_IPS; do
      curl -fsS --max-time 3 "http://$ip/api/v1/status" | grep -q '"softwareVersion"' || return 1
    done
  }
  check_friendlywrt() {
    curl -fsS --max-time 3 "http://$FRIENDLYWRT_IP/" >/dev/null
  }
  check_external_wan() {
    ping -c 1 -W 2 1.1.1.1 >/dev/null && curl -fsSI --max-time 4 "https://1.1.1.1/" >/dev/null
  }
  check_server_host() {
    ping -c 1 -W 2 "$SERVER_HOST_IP" >/dev/null
  }
  check_home_hub() {
    curl -fsS --max-time 4 "$HOME_HUB_URL/api/health" | grep -q '"ok":true'
  }

  echo "=== Pocket Cloud Internet Pipeline Verification ==="
  check_step "1. Mesh WiFi Root ($ROOT_PUCK_IP) HTTP + role=root" check_root
  check_step "2. All Mesh WiFi Pucks ($PUCK_IPS)" check_leaves
  check_step "3. Upstream FriendlyWrt ($FRIENDLYWRT_IP) reachable" check_friendlywrt
  check_step "4. External Internet WAN (1.1.1.1 ICMP + HTTPS)" check_external_wan
  check_step "5. Dual-homed Server Host ($SERVER_HOST_IP) reachable" check_server_host
  check_step "6. Home Hub & Cluster ($HOME_HUB_URL/api/health)" check_home_hub

  echo "Result: $pass_count/6 passed, $fails failed"
  if [[ "$fails" -gt 0 ]]; then
    return 1
  fi
  return 0
}

cmd_friendlywrt_backup() {
  local target="${1:-$FRIENDLYWRT_SSH}"
  local ts out
  ts="$(date -u +%Y%m%d-%H%M%S)"
  out="$BACKUP_DIR/friendlywrt-backup-$ts.tar.gz"
  echo "Pulling OpenWrt sysupgrade backup from $target -> $out ..."
  ssh -o ConnectTimeout=6 -o BatchMode=yes "$target" "sysupgrade -b -" > "$out"
  if [[ ! -s "$out" ]] || ! gzip -t "$out" 2>/dev/null; then
    rm -f "$out"
    echo "ERROR: Backup failed or invalid gzip archive" >&2
    return 1
  fi
  echo "Saved FriendlyWrt backup ($(wc -c < "$out") bytes): $out"
}

cmd_friendlywrt_arm() {
  local secs="${1:-120}"
  local target="${2:-$FRIENDLYWRT_SSH}"
  echo "Arming ${secs}s dead-man's-switch auto-rollback on $target ..."
  ssh -o ConnectTimeout=6 -o BatchMode=yes "$target" "
    set -e
    rm -f /tmp/pw_rollback.ok
    tar -czf /tmp/pw_rollback.tar.gz /etc/config
    sh -c 'sleep $secs; if [ ! -f /tmp/pw_rollback.ok ]; then tar -xzf /tmp/pw_rollback.tar.gz -C / && /etc/init.d/network reload && /etc/init.d/firewall reload && /etc/init.d/dnsmasq reload; fi' >/dev/null 2>&1 &
    echo 'Armed PID:' \$!
  "
}

cmd_friendlywrt_disarm() {
  local target="${1:-$FRIENDLYWRT_SSH}"
  echo "Disarming auto-rollback on $target ..."
  ssh -o ConnectTimeout=6 -o BatchMode=yes "$target" "touch /tmp/pw_rollback.ok && echo 'Disarmed.'"
}

cmd_status() {
  echo "=== Pipeline Backups & Baselines ($BACKUP_DIR) ==="
  ls -lh "$BACKUP_DIR"/wifi-pipeline-baseline-*.json "$BACKUP_DIR"/friendlywrt-backup-*.tar.gz 2>/dev/null || echo "No baselines or FriendlyWrt backups captured yet."
  echo ""
  cmd_verify || true
}

SUB="${1:-status}"
shift || true
case "$SUB" in
  baseline) cmd_baseline "$@" ;;
  verify) cmd_verify "$@" ;;
  status) cmd_status "$@" ;;
  friendlywrt-backup) cmd_friendlywrt_backup "$@" ;;
  friendlywrt-rollback-arm) cmd_friendlywrt_arm "$@" ;;
  friendlywrt-rollback-disarm) cmd_friendlywrt_disarm "$@" ;;
  -h|--help|help) usage ;;
  *) echo "Unknown subcommand: $SUB" >&2; usage; exit 1 ;;
esac
