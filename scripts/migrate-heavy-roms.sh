#!/usr/bin/env bash
set -euo pipefail

# Migrate high-horsepower RetroPie systems (GameCube, N64, Dreamcast, PSP, PS1)
# from the source RetroPie host to the target Docker host with SHA-256 verification before removing source files.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
if [ -f "$ROOT_DIR/.cluster/site-config.env" ]; then
  # shellcheck disable=SC1091
  source "$ROOT_DIR/.cluster/site-config.env"
fi
NODE_BIN="$(command -v node)"
LOG_FILE="${HEAVY_MIGRATE_LOG:-$HOME/.cluster/heavy-rom-migration.log}"

SRC_NODE="${ROM_SRC_NODE:-game-host-1}"
DST_NODE="${ROM_DST_NODE:-server-1}"
DEFAULT_DST_NODE="$DST_NODE"
DST_ETH_IP="${ROM_DST_ETH_IP:-}"
GAME_CASTER_URL="${GAME_CASTER_URL:-http://127.0.0.1:3400/game-caster}"
SYSTEMS_CSV="gc,n64,dreamcast,pspminis,psx"
MOVE_FILES=1
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: ./scripts/migrate-heavy-roms.sh [options]

Options:
  --source <node>      Source node id (default: $ROM_SRC_NODE or game-host-1)
  --target <node>      Target node id (default: $ROM_DST_NODE or server-1)
  --systems <csv>      Comma-separated systems in priority order (default: gc,n64,dreamcast,pspminis,psx)
  --move               Remove source ROM/save files after SHA-256 verification (default)
  --copy-only          Verify & copy without removing source files
  --dry-run            Preview files and sizes without transferring
  -h, --help           Show help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --source) SRC_NODE="$2"; shift 2 ;;
    --target) DST_NODE="$2"; shift 2 ;;
    --systems) SYSTEMS_CSV="$2"; shift 2 ;;
    --move) MOVE_FILES=1; shift ;;
    --copy-only) MOVE_FILES=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

mkdir -p "$(dirname "$LOG_FILE")"
log() {
  local line="[$(date '+%Y-%m-%d %H:%M:%S')] $*"
  echo "$line" | tee -a "$LOG_FILE"
}

eval "$("$NODE_BIN" -e '
const fs = require("fs");
const path = require("path");
const inv = JSON.parse(fs.readFileSync(path.join(process.argv[1], "inventory/nodes.json"), "utf8"));
const map = Object.fromEntries((inv.nodes || []).map((n) => [n.id, n]));
for (const [prefix, id] of [["SRC", process.argv[2]], ["DST", process.argv[3]]]) {
  const n = map[id];
  if (!n) throw new Error("Unknown node: " + id);
  const user = n.sshUser || "root";
  const host = n.lanIp || n.ip || n.tailscaleIp;
  const port = n.sshPort || (n.platform === "android" ? 8022 : 22);
  const key = n.sshKeyPath ? n.sshKeyPath.replace(/^~\//, process.env.HOME + "/") : path.join(process.env.HOME, ".ssh/id_ed25519");
  console.log(`${prefix}_USER=${JSON.stringify(user)}`);
  console.log(`${prefix}_HOST=${JSON.stringify(host)}`);
  console.log(`${prefix}_PORT=${JSON.stringify(String(port))}`);
  console.log(`${prefix}_KEY=${JSON.stringify(key)}`);
}
' "$ROOT_DIR" "$SRC_NODE" "$DST_NODE")"

# Prefer wired Ethernet override when reachable for max throughput
if [[ "$DST_NODE" == "$DEFAULT_DST_NODE" && -n "$DST_ETH_IP" ]]; then
  if ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=3 -p "$DST_PORT" -i "$DST_KEY" "${DST_USER}@${DST_ETH_IP}" "true" 2>/dev/null; then
    DST_HOST="$DST_ETH_IP"
  fi
fi

ssh_src() {
  ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -p "$SRC_PORT" -i "$SRC_KEY" "${SRC_USER}@${SRC_HOST}" "$@"
}

ssh_dst() {
  ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -p "$DST_PORT" -i "$DST_KEY" "${DST_USER}@${DST_HOST}" "$@"
}

DST_GAMES_ROOT="/home/${DST_USER}/steam-headless/games"
if [[ "$DST_NODE" != "$DEFAULT_DST_NODE" ]]; then
  DST_GAMES_ROOT="/home/${DST_USER}/RetroPie"
fi

log "Starting heavy ROM migration: ${SRC_NODE} (${SRC_HOST}) -> ${DST_NODE} (${DST_HOST}) | systems=${SYSTEMS_CSV} | move=${MOVE_FILES} | dryRun=${DRY_RUN}"

sync_bios() {
  log "[BIOS] Syncing RetroPie BIOS non-destructively to ${DST_GAMES_ROOT}/BIOS ..."
  if [[ "$DRY_RUN" -eq 1 ]]; then
    ssh_src 'du -sh ~/RetroPie/BIOS 2>/dev/null || echo "0"' | while read -r sz _; do log "  [BIOS dry-run] size=$sz"; done
    return
  fi
  ssh_dst "mkdir -p $(printf '%q' "${DST_GAMES_ROOT}/BIOS")"
  ssh_src 'tar -C "$HOME/RetroPie/BIOS" -cf - .' | ssh_dst "tar -C $(printf '%q' "${DST_GAMES_ROOT}/BIOS") -xf -"
  ssh_dst "chown -R 1000:1000 $(printf '%q' "${DST_GAMES_ROOT}/BIOS") 2>/dev/null || true"
  log "[BIOS] Sync complete."
}

migrate_system() {
  local sys="$1"
  local src_dir="RetroPie/roms/$sys"
  local dst_dir="${DST_GAMES_ROOT}/roms/$sys"

  local exists
  exists="$(ssh_src "[ -d \"\$HOME/$src_dir\" ] && echo 1 || echo 0")"
  if [[ "$exists" != "1" ]]; then
    log "[$sys] Source directory missing on $SRC_NODE; skipping."
    return
  fi

  local file_list
  file_list="$(ssh_src "python3 - <<'PY'
import os
root = os.path.expanduser('~/${src_dir}')
skip_dirs = {'snap', 'videos', 'wheel', 'marquee', 'cartart', 'flyer', 'manuals'}
items = []
for dirpath, dirnames, filenames in os.walk(root):
    dirnames[:] = sorted(d for d in dirnames if d not in skip_dirs and not d.startswith('.'))
    for fn in sorted(filenames):
        if fn.startswith('.') or fn.endswith('.part'):
            continue
        fp = os.path.join(dirpath, fn)
        rel = os.path.relpath(fp, root)
        try:
            sz = os.path.getsize(fp)
        except OSError:
            continue
        prio = 0 if ('Urbz' in fn and '${sys}' == 'gc') else 1
        items.append((prio, sz, rel))
items.sort()
for _, sz, rel in items:
    print(f'{sz}\\t{rel}')
PY
")"

  if [[ -z "$file_list" ]]; then
    log "[$sys] No files found on $SRC_NODE."
    return
  fi

  local total_files=0
  while IFS=$'\t' read -r sz rel; do
    [[ -z "$rel" ]] && continue
    total_files=$((total_files + 1))
  done <<< "$file_list"
  log "[$sys] Queued $total_files file(s) from $SRC_NODE -> $DST_NODE:$dst_dir"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    local shown=0
    while IFS=$'\t' read -r sz rel; do
      [[ -z "$rel" ]] && continue
      shown=$((shown + 1))
      if [[ "$shown" -le 12 ]]; then
        log "  [$sys dry-run] ($sz bytes) $rel"
      fi
    done <<< "$file_list"
    return
  fi

  ssh_dst "mkdir -p $(printf '%q' "$dst_dir")"

  local migrated_count=0
  local skipped_count=0
  local failed_count=0

  while IFS=$'\t' read -r src_sz rel; do
    [[ -z "$rel" ]] && continue
    local src_path="\$HOME/$src_dir/$rel"
    local dst_path="$dst_dir/$rel"
    local part_path="${dst_path}.part"
    local dst_parent
    dst_parent="$(dirname "$dst_path")"

    local q_rel q_dst q_part q_parent
    printf -v q_dst '%q' "$dst_path"
    printf -v q_part '%q' "$part_path"
    printf -v q_parent '%q' "$dst_parent"
    printf -v q_rel '%q' "$rel"

    # Check if already present with identical size
    local dst_sz
    dst_sz="$(ssh_dst "stat -c%s $q_dst 2>/dev/null || echo -1")"
    if [[ "$dst_sz" != "$src_sz" ]]; then
      log "  [$sys] Transferring ($src_sz B): $rel"
      ssh_dst "mkdir -p $q_parent && rm -f $q_part"
      if ! ssh_src "cat \"\$HOME/${src_dir}/${rel}\"" | ssh_dst "cat > $q_part"; then
        log "  [$sys] ERROR streaming $rel; cleaning partial."
        ssh_dst "rm -f $q_part" || true
        failed_count=$((failed_count + 1))
        continue
      fi
      local part_sz
      part_sz="$(ssh_dst "stat -c%s $q_part 2>/dev/null || echo -1")"
      if [[ "$part_sz" != "$src_sz" ]]; then
        log "  [$sys] SIZE MISMATCH for $rel (src=$src_sz dst=$part_sz); keeping source."
        ssh_dst "rm -f $q_part" || true
        failed_count=$((failed_count + 1))
        continue
      fi
      ssh_dst "mv -f $q_part $q_dst && chown 1000:1000 $q_dst 2>/dev/null || true"
    else
      skipped_count=$((skipped_count + 1))
    fi

    # Always verify SHA-256 before moving source file
    if [[ "$MOVE_FILES" -eq 1 ]]; then
      local ext_low
      ext_low="$(printf '%s' "${rel##*.}" | tr '[:upper:]' '[:lower:]')"
      # Never delete metadata/artwork so RetroPie UI metadata on source isn't broken prematurely; move ROMs & saves
      if [[ "$rel" == "gamelist.xml" || "$rel" == boxart/* || "$rel" == downloaded_images/* || "$rel" == images/* ]]; then
        continue
      fi
      local src_sha dst_sha
      src_sha="$(ssh_src "sha256sum \"\$HOME/${src_dir}/${rel}\" | awk '{print \$1}'")"
      dst_sha="$(ssh_dst "sha256sum $q_dst | awk '{print \$1}'")"
      if [[ -n "$src_sha" && "$src_sha" == "$dst_sha" ]]; then
        ssh_src "rm -f \"\$HOME/${src_dir}/${rel}\""
        log "  [$sys] Verified SHA-256 (${src_sha:0:12}...) & moved: $rel"
        migrated_count=$((migrated_count + 1))
      else
        log "  [$sys] SHA-256 MISMATCH for $rel (src=$src_sha dst=$dst_sha); keeping source!"
        failed_count=$((failed_count + 1))
      fi
    else
      log "  [$sys] Verified & copied: $rel"
      migrated_count=$((migrated_count + 1))
    fi
  done <<< "$file_list"

  log "[$sys] Finished: transferred/verified=$migrated_count skipped_existing=$skipped_count failed=$failed_count"
  curl -sS -m 5 -X POST "${GAME_CASTER_URL%/}/api/discover" >/dev/null 2>&1 || true
}

sync_bios
IFS=',' read -r -a SYSTEMS <<< "$SYSTEMS_CSV"
for sys in "${SYSTEMS[@]}"; do
  [[ -z "$sys" ]] && continue
  migrate_system "$sys"
done

log "All queued heavy ROM systems processed."
