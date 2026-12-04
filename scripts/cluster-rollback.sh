#!/usr/bin/env bash
# cluster-rollback.sh
# Roll back hosted cluster apps (on-device .prev swap) or git repo revisions (+ optional OTA push).
#
# Usage:
#   ./scripts/cluster-rollback.sh --list
#   ./scripts/cluster-rollback.sh --app <app-name> [--node <node-id>|all]
#   ./scripts/cluster-rollback.sh --to <git-tag-or-commit> [--push-ota]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

MODE=""
APP_NAME=""
NODE_ID="all"
GIT_REF=""
PUSH_OTA=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --list)
      MODE="list"
      shift
      ;;
    --app)
      MODE="app"
      APP_NAME="${2:-}"
      shift 2
      ;;
    --node)
      NODE_ID="${2:-all}"
      shift 2
      ;;
    --to)
      MODE="git"
      GIT_REF="${2:-}"
      shift 2
      ;;
    --push-ota)
      PUSH_OTA=1
      shift
      ;;
    -h|--help)
      sed -n '2,9p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [ -z "$MODE" ] || [ "$MODE" = "list" ]; then
  echo "=== Git Commits & Tags ==="
  git -C "$REPO_ROOT" log --oneline --decorate -n 15
  echo ""
  echo "=== Hosted Cluster Apps ==="
  node "$REPO_ROOT/controller/clusterctl.js" apps list || true
  exit 0
fi

if [ "$MODE" = "app" ]; then
  if [ -z "$APP_NAME" ]; then
    echo "ERROR: Missing app name for --app" >&2
    exit 1
  fi
  exec node "$REPO_ROOT/controller/clusterctl.js" apps rollback "$APP_NAME" --node "$NODE_ID"
fi

if [ "$MODE" = "git" ]; then
  if [ -z "$GIT_REF" ]; then
    echo "ERROR: Missing git tag/commit for --to" >&2
    exit 1
  fi
  if [ -n "$(git -C "$REPO_ROOT" status --porcelain)" ]; then
    echo "ERROR: Working tree has uncommitted changes. Commit or stash first before rolling back git." >&2
    exit 1
  fi
  if ! git -C "$REPO_ROOT" rev-parse --verify "${GIT_REF}^{commit}" >/dev/null 2>&1; then
    echo "ERROR: Git ref not found: ${GIT_REF}" >&2
    exit 1
  fi

  CUR_HASH="$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
  BACKUP_TAG="pre-rollback-${CUR_HASH}-$(date +%Y%m%d%H%M%S)"
  git -C "$REPO_ROOT" tag "$BACKUP_TAG"
  echo "[rollback] Saved safety tag '${BACKUP_TAG}' at current HEAD (${CUR_HASH})."

  git -C "$REPO_ROOT" checkout --detach "$GIT_REF"
  echo "[rollback] Checked out '${GIT_REF}' ($(git -C "$REPO_ROOT" rev-parse --short HEAD))."
  echo "[rollback] To return to main later: git checkout main"

  if [ "$PUSH_OTA" -eq 1 ]; then
    echo "[rollback] Pushing rolled-back code OTA to all nodes..."
    "$SCRIPT_DIR/cluster-update.sh" --all
  fi
fi
