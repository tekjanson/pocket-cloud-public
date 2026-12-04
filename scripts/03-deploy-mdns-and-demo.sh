#!/usr/bin/env bash
# 03-deploy-mdns-and-demo.sh (compatibility wrapper -> 03-deploy-cluster-node.sh)
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec "$SCRIPT_DIR/03-deploy-cluster-node.sh" "$@"
