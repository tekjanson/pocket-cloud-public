#!/usr/bin/env bash
# cluster-update.sh
# Zero-USB remote update wrapper for single nodes or the entire Android cluster.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
exec node "$REPO_ROOT/controller/clusterctl.js" update "$@"
