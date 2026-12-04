#!/usr/bin/env bash
# verify-cluster.sh
# Runs deterministic end-to-end verification across the cluster.
#
# Usage:
#   ./scripts/verify-cluster.sh [--bt] [--failover] [--no-git] [--json]

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
exec node "$REPO_ROOT/controller/clusterctl.js" verify "$@"
