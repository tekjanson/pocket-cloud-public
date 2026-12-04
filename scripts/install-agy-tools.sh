#!/usr/bin/env bash
# install-agy-tools.sh
# Idempotently registers the Pocket Cloud `android-cluster` MCP server into Antigravity's
# global MCP config (~/.gemini/config/mcp_config.json), validates workspace skills under
# `.agents/skills/`, verifies the MCP stdio protocol (tools/list + resources/list), and
# syncs the Pocket Cloud Systems Knowledge Graph.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
MCP_SERVER_JS="$REPO_ROOT/controller/mcp-server.js"
CONFIG_PATH="${MCP_CONFIG_PATH:-$HOME/.gemini/config/mcp_config.json}"
DRY_RUN=0
SKIP_SYNC=0

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --skip-sync)
      SKIP_SYNC=1
      shift
      ;;
    --config)
      CONFIG_PATH="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 [--dry-run] [--skip-sync] [--config <path>]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

echo "[agy-tools] Repo root : $REPO_ROOT"
echo "[agy-tools] MCP config: $CONFIG_PATH"

if [ ! -f "$MCP_SERVER_JS" ]; then
  echo "ERROR: MCP server not found: $MCP_SERVER_JS" >&2
  exit 1
fi

# 1. Validate workspace skills (.agents/skills/*/SKILL.md)
SKILL_COUNT=0
for skill_dir in "$REPO_ROOT"/.agents/skills/*; do
  [ -d "$skill_dir" ] || continue
  skill_file="$skill_dir/SKILL.md"
  if [ ! -f "$skill_file" ]; then
    echo "ERROR: Missing SKILL.md in $skill_dir" >&2
    exit 1
  fi
  if ! grep -q '^name:' "$skill_file" || ! grep -q '^description:' "$skill_file"; then
    echo "ERROR: Invalid YAML frontmatter in $skill_file" >&2
    exit 1
  fi
  SKILL_COUNT=$((SKILL_COUNT + 1))
  echo "[agy-tools] Validated skill: $(basename "$skill_dir")"
done
if [ "$SKILL_COUNT" -lt 1 ]; then
  echo "ERROR: No workspace skills found under $REPO_ROOT/.agents/skills/" >&2
  exit 1
fi

# 2. Idempotently register android-cluster in MCP config (preserving existing servers)
node - "$CONFIG_PATH" "$MCP_SERVER_JS" "$DRY_RUN" <<'NODE'
const fs = require("fs");
const path = require("path");

const configPath = process.argv[2];
const serverPath = process.argv[3];
const dryRun = process.argv[4] === "1";

let cfg = { mcpServers: {} };
if (fs.existsSync(configPath)) {
  const raw = fs.readFileSync(configPath, "utf8").trim();
  if (raw) {
    cfg = JSON.parse(raw);
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
      throw new Error(`Unexpected MCP config structure in ${configPath}`);
    }
  }
}
if (!cfg.mcpServers || typeof cfg.mcpServers !== "object" || Array.isArray(cfg.mcpServers)) {
  cfg.mcpServers = {};
}

const nextEntry = {
  command: "node",
  args: [serverPath],
};

const prev = cfg.mcpServers["android-cluster"];
const alreadyMatch =
  prev &&
  prev.command === nextEntry.command &&
  Array.isArray(prev.args) &&
  prev.args.length === 1 &&
  prev.args[0] === nextEntry.args[0];

if (alreadyMatch) {
  console.log("[agy-tools] MCP server 'android-cluster' is already registered and up-to-date.");
} else if (dryRun) {
  console.log("[agy-tools] [dry-run] Would set mcpServers['android-cluster'] =", JSON.stringify(nextEntry));
} else {
  cfg.mcpServers["android-cluster"] = nextEntry;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, configPath);
  console.log("[agy-tools] Registered mcpServers['android-cluster'] cleanly.");
}
console.log("[agy-tools] Registered MCP servers:", Object.keys(cfg.mcpServers).join(", "));
NODE

# 3. Smoke-test MCP stdio protocol (tools/list + resources/list + cluster_graph summary)
node - "$REPO_ROOT" <<'NODE'
const { spawn } = require("child_process");
const repoRoot = process.argv[2];

const child = spawn("node", ["controller/mcp-server.js"], {
  cwd: repoRoot,
  stdio: ["pipe", "pipe", "pipe"],
});

let stdout = "";
let stderr = "";
child.stdout.on("data", (d) => (stdout += d.toString()));
child.stderr.on("data", (d) => (stderr += d.toString()));

const reqs = [
  { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "install-agy-tools", version: "1.0" } } },
  { jsonrpc: "2.0", method: "notifications/initialized" },
  { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
  { jsonrpc: "2.0", id: 3, method: "resources/list", params: {} },
  { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "cluster_graph", arguments: { action: "summary" } } },
];

for (const r of reqs) child.stdin.write(JSON.stringify(r) + "\n");
child.stdin.end();

const timer = setTimeout(() => {
  try { child.kill("SIGKILL"); } catch {}
  console.error("ERROR: MCP smoke test timed out");
  process.exit(1);
}, 15000);

child.on("close", (code) => {
  clearTimeout(timer);
  if (code !== 0) {
    console.error(`ERROR: MCP exited ${code}: ${stderr}`);
    process.exit(1);
  }
  const lines = stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const byId = Object.fromEntries(lines.map((m) => [m.id, m]));
  const tools = (byId[2] && byId[2].result && byId[2].result.tools) || [];
  const resources = (byId[3] && byId[3].result && byId[3].result.resources) || [];
  const graphCall = byId[4];
  if (tools.length < 27) {
    console.error(`ERROR: Expected >=27 MCP tools, got ${tools.length}`);
    process.exit(1);
  }
  if (resources.length < 2) {
    console.error(`ERROR: Expected >=2 MCP resources, got ${resources.length}`);
    process.exit(1);
  }
  if (!graphCall || graphCall.error || (graphCall.result && graphCall.result.isError)) {
    console.error("ERROR: MCP cluster_graph summary failed:", JSON.stringify(graphCall));
    process.exit(1);
  }
  console.log(`[agy-tools] MCP stdio verified: ${tools.length} tools, ${resources.length} resources.`);
});
NODE

# 4. Populate/refresh Knowledge Graph
if [ "$DRY_RUN" -eq 0 ] && [ "$SKIP_SYNC" -eq 0 ]; then
  echo "[agy-tools] Syncing live Systems Knowledge Graph..."
  "$REPO_ROOT/scripts/clusterctl" graph sync >/dev/null
  "$REPO_ROOT/scripts/clusterctl" graph summary
fi

echo "[agy-tools] Done."
