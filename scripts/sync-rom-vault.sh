#!/usr/bin/env bash
set -euo pipefail

# Non-destructive ROM vault sync from configured RetroPie source to cluster targets.
# Preserves all original files on source until explicitly archived or verified elsewhere.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
if [ -f "$ROOT_DIR/.cluster/site-config.env" ]; then
  # shellcheck disable=SC1091
  source "$ROOT_DIR/.cluster/site-config.env"
fi
NODE_BIN="$(command -v node)"
MANIFEST_NAME="rom-vault-sync.json"

SRC_NODE="${ROM_SRC_NODE:-game-host-1}"
ANDROID_VAULT_NODE="${ROM_ANDROID_NODE:-node-android-1}"
DOCKER_VAULT_NODE="${ROM_DST_NODE:-server-1}"
TARGET="${ROM_SYNC_TARGET:-android}"
SYSTEMS_CSV="BIOS,nes,snes"
SYNC_ALL=0
DRY_RUN=0
INCLUDE_MEDIA=0
ROMS_ONLY=0

usage() {
  cat <<'EOF'
Usage: ./scripts/sync-rom-vault.sh [options]

Options:
  --source <node>      Source node id (default: $ROM_SRC_NODE or game-host-1)
  --target <target>    android | server | both | <node-id> (default: android)
  --systems <csv>      Comma-separated systems/folders (default: BIOS,nes,snes)
  --all                Sync all top-level directories in ~/RetroPie/roms plus BIOS
  --roms-only          Also skip boxart/images/downloaded_images for rapid ROM-only sync
  --include-media      Include large video snaps, wheels, marquees, cartart & flyers
  --dry-run            Preview sizes & files without copying
  -h, --help           Show help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --source) SRC_NODE="$2"; shift 2 ;;
    --target) TARGET="$2"; shift 2 ;;
    --systems) SYSTEMS_CSV="$2"; shift 2 ;;
    --all) SYNC_ALL=1; shift ;;
    --roms-only) ROMS_ONLY=1; shift ;;
    --include-media) INCLUDE_MEDIA=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

eval "$("$NODE_BIN" -e '
const fs = require("fs");
const path = require("path");
const inv = JSON.parse(fs.readFileSync(path.join(process.argv[1], "inventory/nodes.json"), "utf8"));
const map = Object.fromEntries((inv.nodes || []).map((n) => [n.id, n]));
function emit(prefix, id) {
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
emit("SRC", process.argv[2]);
const tMode = process.argv[3];
const andId = process.argv[4];
const docId = process.argv[5];
if (tMode === "both" || tMode === "android" || tMode === andId) emit("AND", andId);
if (tMode === "both" || tMode === "server" || tMode === docId) emit("SRV", docId);
' "$ROOT_DIR" "$SRC_NODE" "$TARGET" "$ANDROID_VAULT_NODE" "$DOCKER_VAULT_NODE")"

ssh_cmd() {
  local user="$1" host="$2" port="$3" key="$4"
  shift 4
  ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -p "$port" -i "$key" "${user}@${host}" "$@"
}

if [[ "$SYNC_ALL" -eq 1 ]]; then
  SYSTEMS_CSV="BIOS,$(ssh_cmd "$SRC_USER" "$SRC_HOST" "$SRC_PORT" "$SRC_KEY" 'ls -1 ~/RetroPie/roms 2>/dev/null | paste -sd, -')"
fi

TAR_EXCLUDES=""
if [[ "$INCLUDE_MEDIA" -eq 0 ]]; then
  TAR_EXCLUDES="--exclude=./snap --exclude=./videos --exclude=./wheel --exclude=./marquee --exclude=./cartart --exclude=./flyer --exclude=./manuals"
fi
if [[ "$ROMS_ONLY" -eq 1 ]]; then
  TAR_EXCLUDES="$TAR_EXCLUDES --exclude=./boxart --exclude=./images --exclude=./downloaded_images"
fi

IFS=',' read -r -a SYSTEMS <<< "$SYSTEMS_CSV"
echo "Source: $SRC_NODE ($SRC_USER@$SRC_HOST:$SRC_PORT)"
echo "Target: $TARGET | Systems: ${SYSTEMS[*]} | RomsOnly: $ROMS_ONLY | Media: $INCLUDE_MEDIA | Dry-run: $DRY_RUN"

sync_one_target() {
  local tgt_name="$1" t_user="$2" t_host="$3" t_port="$4" t_key="$5" base_dir="$6"
  echo "--- Syncing to $tgt_name ($t_user@$t_host:$t_port -> $base_dir) ---"
  local manifest_entries=()

  for sys in "${SYSTEMS[@]}"; do
    [[ -z "$sys" ]] && continue
    local src_rel dest_sub
    if [[ "$sys" == "BIOS" ]]; then
      src_rel="RetroPie/BIOS"
      dest_sub="BIOS"
    else
      src_rel="RetroPie/roms/$sys"
      dest_sub="roms/$sys"
    fi

    local size_kb
    size_kb="$(ssh_cmd "$SRC_USER" "$SRC_HOST" "$SRC_PORT" "$SRC_KEY" "du -sk \"\$HOME/$src_rel\" 2>/dev/null | awk '{print \$1}'" || echo 0)"
    size_kb="${size_kb:-0}"
    if [[ "$size_kb" == "0" ]]; then
      echo "  [skip] $sys (not found or empty on $SRC_NODE)"
      continue
    fi
    echo "  [$sys] source dir ~${size_kb} KB"

    if [[ "$DRY_RUN" -eq 1 ]]; then
      manifest_entries+=("{\"system\":\"$sys\",\"sizeKb\":$size_kb,\"dryRun\":true}")
      continue
    fi

    ssh_cmd "$t_user" "$t_host" "$t_port" "$t_key" "mkdir -p \"$base_dir/$dest_sub\""

    local tar_c_flags="-czf"
    local tar_x_flags="-xzf"
    case "$sys" in
      gc|wii|psx|ps2|dreamcast|psp|pspminis|segacd)
        tar_c_flags="-cf"
        tar_x_flags="-xf"
        ;;
    esac

    # Non-destructive tar over SSH (skip gzip for already-compressed disc systems)
    ssh_cmd "$SRC_USER" "$SRC_HOST" "$SRC_PORT" "$SRC_KEY" "tar -C \"\$HOME/$src_rel\" $TAR_EXCLUDES $tar_c_flags - ." \
      | ssh_cmd "$t_user" "$t_host" "$t_port" "$t_key" "tar -C \"$base_dir/$dest_sub\" $tar_x_flags -"

    local count
    count="$(ssh_cmd "$t_user" "$t_host" "$t_port" "$t_key" "find \"$base_dir/$dest_sub\" -type f 2>/dev/null | wc -l | tr -d ' '")"
    echo "  [$sys] synced -> $count files on $tgt_name"
    manifest_entries+=("{\"system\":\"$sys\",\"sizeKb\":$size_kb,\"files\":$count}")
  done

  if [[ "$DRY_RUN" -eq 0 ]]; then
    local ts
    ts="$(date -Iseconds)"
    local json_arr="[$(IFS=,; echo "${manifest_entries[*]-}")]"
    ssh_cmd "$t_user" "$t_host" "$t_port" "$t_key" "mkdir -p \"\$HOME/.cluster\" && cat > \"\$HOME/.cluster/$MANIFEST_NAME\" <<'JSON'
{\"source\":\"$SRC_NODE\",\"updatedAt\":\"$ts\",\"baseDir\":\"$base_dir\",\"systems\":$json_arr}
JSON"
  fi
}

if [[ "$TARGET" == "android" || "$TARGET" == "$ANDROID_VAULT_NODE" || "$TARGET" == "both" ]]; then
  sync_one_target "$ANDROID_VAULT_NODE" "$AND_USER" "$AND_HOST" "$AND_PORT" "$AND_KEY" "\$HOME/games-vault"
fi
if [[ "$TARGET" == "server" || "$TARGET" == "$DOCKER_VAULT_NODE" || "$TARGET" == "both" ]]; then
  sync_one_target "$DOCKER_VAULT_NODE" "$SRV_USER" "$SRV_HOST" "$SRV_PORT" "$SRV_KEY" "\$HOME/steam-headless/games"
fi

echo "Done (non-destructive copy; originals on $SRC_NODE preserved)."
