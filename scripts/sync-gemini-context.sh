#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_DIR="${HOME}/.cluster/logs"
LOCK_FILE="${LOG_DIR}/gemini-context-sync.lock"
LOG_FILE="${LOG_DIR}/gemini-context-sync.log"

mkdir -p "${LOG_DIR}"

exec 9>"${LOCK_FILE}"
if ! flock -n 9; then
  echo "[$(date -Is)] gemini-context-sync: already running, skipping" >> "${LOG_FILE}"
  exit 0
fi

{
  echo "[$(date -Is)] gemini-context-sync: start"
  cd "${REPO_ROOT}"
  ./scripts/clusterctl graph code index
  ./scripts/clusterctl graph sync
  ./scripts/clusterctl graph context-sync run
  echo "[$(date -Is)] gemini-context-sync: done"
} >> "${LOG_FILE}" 2>&1
