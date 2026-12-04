#!/usr/bin/env bash
# cluster-init.sh
# Shared initialization helpers for cluster secrets (.cluster/cluster.env)
# and local node inventory (inventory/nodes.json).

cluster_repo_root() {
  local dir
  dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  printf '%s\n' "$dir"
}

init_cluster_env() {
  local root="${1:-$(cluster_repo_root)}"
  local cluster_dir="$root/.cluster"
  local env_file="$cluster_dir/cluster.env"
  local inv_file="$root/inventory/nodes.json"

  mkdir -p "$cluster_dir" "$root/inventory"
  chmod 700 "$cluster_dir"

  if [ ! -f "$env_file" ]; then
    local token
    token="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
    cat > "$env_file" <<EOF
CLUSTER_NAME="android-cluster"
CLUSTER_TOKEN="${token}"
EOF
    chmod 600 "$env_file"
  else
    chmod 600 "$env_file"
  fi

  # shellcheck disable=SC1090
  set -a
  . "$env_file"
  set +a

  if [ -z "${CLUSTER_TOKEN:-}" ]; then
    local token
    token="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
    printf 'CLUSTER_TOKEN="%s"\n' "$token" >> "$env_file"
    export CLUSTER_TOKEN="$token"
  fi

  if [ -z "${CLUSTER_NAME:-}" ]; then
    export CLUSTER_NAME="android-cluster"
  fi

  if [ ! -f "$inv_file" ]; then
    node -e '
      const fs = require("fs");
      const [file, name] = process.argv.slice(1);
      fs.writeFileSync(file, JSON.stringify({
        clusterName: name,
        updatedAt: new Date().toISOString(),
        nodes: []
      }, null, 2) + "\n");
    ' "$inv_file" "$CLUSTER_NAME"
  fi
}

upsert_node_inventory() {
  local root
  root="$(cluster_repo_root)"
  local inv_file="$root/inventory/nodes.json"
  local node_json="$1"

  init_cluster_env "$root"

  node -e '
    const fs = require("fs");
    const invFile = process.argv[1];
    const incoming = JSON.parse(process.argv[2]);
    const clusterName = process.argv[3] || "android-cluster";

    let inv = { clusterName, updatedAt: new Date().toISOString(), nodes: [] };
    if (fs.existsSync(invFile)) {
      try {
        inv = JSON.parse(fs.readFileSync(invFile, "utf8"));
      } catch {}
    }
    if (!Array.isArray(inv.nodes)) inv.nodes = [];

    const now = new Date().toISOString();
    const idx = inv.nodes.findIndex((n) => n.id === incoming.id);
    if (idx >= 0) {
      const prev = inv.nodes[idx];
      inv.nodes[idx] = {
        ...prev,
        ...incoming,
        addedAt: prev.addedAt || incoming.addedAt || now,
        lastUpdatedAt: now
      };
    } else {
      inv.nodes.push({
        ...incoming,
        addedAt: incoming.addedAt || now,
        lastUpdatedAt: now
      });
    }
    inv.clusterName = inv.clusterName || clusterName;
    inv.updatedAt = now;
    fs.writeFileSync(invFile, JSON.stringify(inv, null, 2) + "\n");
  ' "$inv_file" "$node_json" "${CLUSTER_NAME:-android-cluster}"
}
