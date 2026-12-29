#!/usr/bin/env bash
# setup-llama-rpc.sh
# Idempotently builds and starts pinned llama.cpp (v1.2.0) ggml-rpc-server
# workers across Pocket Cloud (Android Termux runit + Linux Docker CPU/CUDA).
#
# Usage:
#   ./scripts/setup-llama-rpc.sh [--all | --android-only | --linux-only | --node <id>] [--rebuild] [--port 50052]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
LLAMA_CPP_TAG="${LLAMA_CPP_TAG:-v1.2.0}"
RPC_PORT="${RPC_PORT:-50052}"
MODE="all"
TARGET_NODE=""
REBUILD=0
LOG_DIR="${REPO_ROOT}/.cluster/logs/llama-rpc"
mkdir -p "$LOG_DIR"

while [ $# -gt 0 ]; do
  case "$1" in
    --all) MODE="all"; shift ;;
    --android-only) MODE="android"; shift ;;
    --linux-only) MODE="linux"; shift ;;
    --node) MODE="node"; TARGET_NODE="${2:-}"; shift 2 ;;
    --rebuild) REBUILD=1; shift ;;
    --port) RPC_PORT="${2:-50052}"; shift 2 ;;
    -h|--help)
      sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown arg: $1" >&2
      exit 2
      ;;
  esac
done

LOCAL_HOST="$(hostname 2>/dev/null || true)"
LOCAL_HOST="${LOCAL_HOST%.local}"

is_excluded() {
  local id="$1"
  case "$id" in
    media-box-1|media-box-2|mac-host-1) return 0 ;;
    *) return 1 ;;
  esac
}

list_targets() {
  node -e '
const fs = require("fs");
const path = require("path");
const { loadInventory, resolveSshTarget } = require(path.join(process.argv[1], "controller/lib/cluster.js"));
const mode = process.argv[2];
const targetNode = process.argv[3];
const excluded = new Set(String(process.env.LLM_EXCLUDED_NODES || "").split(",").filter(Boolean));

(async () => {
  const inv = loadInventory();
  const nodes = (inv.nodes || []).filter((n) => {
    if (!n || !n.id || excluded.has(n.id)) return false;
    if (mode === "node") return n.id === targetNode;
    const isAndroid = (n.capabilities || []).includes("termux") || /^android-|^boox$/i.test(n.id);
    if (mode === "android") return isAndroid;
    if (mode === "linux") return !isAndroid;
    return true;
  });

  for (const n of nodes) {
    const isAndroid = (n.capabilities || []).includes("termux") || /^android-|^boox$/i.test(n.id);
    const hasGpu = (n.capabilities || []).includes("gpu") || (n.roles || []).includes("gpu");
    const lanIp = n.lanIp || n.tailscaleIp || "";
    if (!lanIp) continue;
    let sshTarget = "";
    let sshPort = 22;
    try {
      const s = await resolveSshTarget(n);
      sshTarget = s.target;
      sshPort = s.port;
    } catch {
      sshTarget = "";
    }
    const kind = isAndroid ? "android" : (hasGpu ? "linux-cuda" : "linux-cpu");
    console.log([n.id, kind, lanIp, sshTarget, sshPort].join("|"));
  }
})();
' "$REPO_ROOT" "$MODE" "$TARGET_NODE"
}

provision_android() {
  local id="$1" lan_ip="$2" ssh_target="$3" ssh_port="$4"
  if [ -z "$ssh_target" ]; then
    echo "[$id] SKIP (unreachable via SSH)"
    return 0
  fi

  echo "[$id] Provisioning Termux llama.cpp ${LLAMA_CPP_TAG} (bind ${lan_ip}:${RPC_PORT})..."
  local ssh_opts=(-p "$ssh_port" -o BatchMode=yes -o ConnectTimeout=8 -o ServerAliveInterval=15 -o ServerAliveCountMax=6)

  # Check reachability first so offline nodes skip gracefully.
  if ! ssh "${ssh_opts[@]}" "$ssh_target" "true" >/dev/null 2>&1; then
    echo "[$id] SKIP (SSH offline)"
    return 0
  fi

  ssh "${ssh_opts[@]}" "$ssh_target" "
    set -euo pipefail
    export DEBIAN_FRONTEND=noninteractive
    export PREFIX=\"\${PREFIX:-/data/data/com.termux/files/usr}\"
    export SVDIR=\"\${SVDIR:-\$PREFIX/var/service}\"
    export PATH=\"\$PREFIX/bin:\$PATH\"

    AVAIL_MB=\$(awk '/MemAvailable/ {print int(\$2/1024)}' /proc/meminfo 2>/dev/null || echo 1500)
    JOBS=4
    if [ \"\$AVAIL_MB\" -lt 1500 ]; then
      JOBS=2
    elif [ \"\$AVAIL_MB\" -lt 2500 ]; then
      JOBS=3
    fi
    echo \"[$id] MemAvailable=\${AVAIL_MB}MB buildJobs=-j\${JOBS}\"

    NEED_PKGS=''
    for cmd_pkg in cmake:cmake ninja:ninja clang++:clang git:git; do
      cmd=\"\${cmd_pkg%%:*}\"
      pkg_name=\"\${cmd_pkg#*:}\"
      if ! command -v \"\$cmd\" >/dev/null 2>&1; then
        NEED_PKGS=\"\$NEED_PKGS \$pkg_name\"
      fi
    done
    if [ -n \"\$NEED_PKGS\" ]; then
      echo \"[$id] Installing missing Termux packages:\$NEED_PKGS\"
      pkg update -y -o Dpkg::Options::='--force-confold' >/dev/null 2>&1 || true
      pkg install -y -o Dpkg::Options::='--force-confold' \$NEED_PKGS >/dev/null
    fi

    BASE=\"\$HOME/apps/llama-rpc\"
    SRC=\"\$BASE/src\"
    BIN=\"\$BASE/bin\"
    VER_FILE=\"\$BIN/.tag\"
    mkdir -p \"\$BASE\" \"\$BIN\" \"\$HOME/.cache/llama.cpp/rpc\" \"\$HOME/models/llm\"

    NEED_BUILD=0
    if [ '$REBUILD' -eq 1 ] || [ ! -x \"\$BIN/ggml-rpc-server\" ] || [ ! -x \"\$BIN/llama-server\" ]; then
      NEED_BUILD=1
    elif [ ! -f \"\$VER_FILE\" ] || [ \"\$(cat \"\$VER_FILE\")\" != '${LLAMA_CPP_TAG}' ]; then
      NEED_BUILD=1
    fi

    if [ \"\$NEED_BUILD\" -eq 1 ]; then
      if [ ! -d \"\$SRC/.git\" ]; then
        echo \"[$id] Cloning llama.cpp ${LLAMA_CPP_TAG}...\"
        rm -rf \"\$SRC\"
        git clone --branch '${LLAMA_CPP_TAG}' --depth 1 https://github.com/ggml-org/llama.cpp.git \"\$SRC\"
      else
        CUR_TAG=\$(git -C \"\$SRC\" describe --tags --exact-match 2>/dev/null || echo '')
        if [ \"\$CUR_TAG\" != '${LLAMA_CPP_TAG}' ]; then
          echo \"[$id] Switching llama.cpp source to ${LLAMA_CPP_TAG}...\"
          git -C \"\$SRC\" fetch --depth 1 origin tag '${LLAMA_CPP_TAG}'
          git -C \"\$SRC\" checkout -f '${LLAMA_CPP_TAG}'
        fi
      fi

      echo \"[$id] Configuring & building ggml-rpc-server + llama-server (-j\${JOBS})...\"
      cmake -S \"\$SRC\" -B \"\$SRC/build\" -G Ninja \
        -DCMAKE_BUILD_TYPE=Release \
        -DBUILD_SHARED_LIBS=OFF \
        -DGGML_RPC=ON \
        -DGGML_NATIVE=ON \
        -DGGML_OPENMP=OFF \
        -DLLAMA_CURL=OFF \
        -DLLAMA_BUILD_TESTS=OFF \
        -DLLAMA_BUILD_EXAMPLES=OFF
      cmake --build \"\$SRC/build\" --target ggml-rpc-server llama-server -j\"\$JOBS\"
      cp -f \"\$SRC/build/bin/ggml-rpc-server\" \"\$BIN/ggml-rpc-server.tmp\"
      cp -f \"\$SRC/build/bin/llama-server\" \"\$BIN/llama-server.tmp\"
      chmod 755 \"\$BIN/ggml-rpc-server.tmp\" \"\$BIN/llama-server.tmp\"
      mv -f \"\$BIN/ggml-rpc-server.tmp\" \"\$BIN/ggml-rpc-server\"
      mv -f \"\$BIN/llama-server.tmp\" \"\$BIN/llama-server\"
      echo '${LLAMA_CPP_TAG}' > \"\$VER_FILE\"
    else
      echo \"[$id] Binaries already up to date (${LLAMA_CPP_TAG})\"
    fi

    CORES=\$(nproc 2>/dev/null || echo 4)
    THREADS=\$((CORES > 4 ? 4 : CORES))

    SV=\"\$SVDIR/llama-rpc\"
    mkdir -p \"\$SV/log\" \"\$PREFIX/var/log/sv/llama-rpc\"
    {
      printf '#!/data/data/com.termux/files/usr/bin/sh\nexec 2>&1\n'
      printf 'LAN_IP=%s\nRPC_PORT=%s\nTHREADS=%s\n' '${lan_ip}' '${RPC_PORT}' \"\$THREADS\"
      cat <<'RUNEOF'
export PREFIX=\"\${PREFIX:-/data/data/com.termux/files/usr}\"
export PATH=\"\$PREFIX/bin:\$PATH\"
export LLAMA_CACHE=\"\$HOME/.cache/llama.cpp\"
mkdir -p \"\$LLAMA_CACHE/rpc\"
exec \"\$HOME/apps/llama-rpc/bin/ggml-rpc-server\" -H \"\$LAN_IP\" -p \"\$RPC_PORT\" -t \"\$THREADS\" -c
RUNEOF
    } > \"\$SV/run\"
    chmod 755 \"\$SV/run\"
    cat > \"\$SV/log/run\" <<'LOGEOF'
#!/data/data/com.termux/files/usr/bin/sh
export PREFIX=\"\${PREFIX:-/data/data/com.termux/files/usr}\"
exec svlogd -tt \"\$PREFIX/var/log/sv/llama-rpc\"
LOGEOF
    chmod 755 \"\$SV/log/run\"
    rm -f \"\$SV/down\"
    if sv status \"\$SV\" >/dev/null 2>&1; then
      sv restart \"\$SV\" >/dev/null 2>&1 || sv up \"\$SV\" >/dev/null 2>&1 || true
    fi
    for _i in 1 2 3 4 5 6; do
      if sv status \"\$SV\" 2>/dev/null | grep -q '^run:'; then
        break
      fi
      sleep 1
    done
    sv status \"\$SV\" || true
    echo \"[$id] OK (${lan_ip}:${RPC_PORT}, tag=${LLAMA_CPP_TAG})\"
  "
}

provision_linux() {
  local id="$1" kind="$2" lan_ip="$3" ssh_target="$4" ssh_port="$5"
  local dockerfile="Dockerfile.cpu"
  local image_tag="pocketcloud-llama-rpc:${LLAMA_CPP_TAG}-cpu"
  local remote_dir="\$HOME/llama-rpc"
  local run_args="-t 10 -c"
  local docker_extra=""
  local build_jobs="0"

  if [ "$kind" = "linux-cuda" ]; then
    dockerfile="Dockerfile.cuda"
    image_tag="pocketcloud-llama-rpc:${LLAMA_CPP_TAG}-cuda"
    remote_dir="\$HOME/llama-rpc"
    # On the GPU coordinator keep the GPU free for the llama-server coordinator; expose host CPU RAM via RPC.
    run_args="-d CPU -t 6 -c"
    docker_extra="--gpus all"
  elif [ "$id" = "game-host-1" ]; then
    run_args="-t 4 -c"
    build_jobs="2"
  fi

  local is_local=0
  if [ "$id" = "$LOCAL_HOST" ]; then
    is_local=1
  fi

  local run_cmd=""
  read -r -d '' run_cmd <<CMDEOF || true
set -euo pipefail
mkdir -p ${remote_dir}/build ${remote_dir}/cache ${remote_dir}/models
rm -rf ${remote_dir}/build/*
CMDEOF

  local build_and_start=""
  read -r -d '' build_and_start <<CMDEOF || true
set -euo pipefail
cd ${remote_dir}
if [ "${REBUILD}" -eq 1 ] || ! docker image inspect "${image_tag}" >/dev/null 2>&1; then
  echo "[${id}] Building ${image_tag} (${dockerfile})..."
  docker build --build-arg LLAMA_CPP_TAG="${LLAMA_CPP_TAG}" --build-arg BUILD_JOBS="${build_jobs}" -f "${remote_dir}/build/${dockerfile}" -t "${image_tag}" "${remote_dir}/build"
else
  echo "[${id}] Image ${image_tag} already built"
fi

docker rm -f pocketcloud-llama-rpc >/dev/null 2>&1 || true
docker run -d \
  --name pocketcloud-llama-rpc \
  --restart unless-stopped \
  --network host \
  ${docker_extra} \
  -v "${remote_dir}/cache:/root/.cache/llama.cpp" \
  -v "${remote_dir}/models:/models" \
  -e LLAMA_CACHE=/root/.cache/llama.cpp \
  "${image_tag}" \
  -H "${lan_ip}" -p "${RPC_PORT}" ${run_args} >/dev/null

sleep 2
docker ps --filter name=pocketcloud-llama-rpc --format "{{.Names}} {{.Status}}"
docker logs --tail 10 pocketcloud-llama-rpc 2>&1 || true
echo "[${id}] OK (${lan_ip}:${RPC_PORT}, image=${image_tag})"
CMDEOF

  if [ "$is_local" -eq 1 ]; then
    echo "[$id] Provisioning local Docker llama.cpp ${LLAMA_CPP_TAG} (${kind}, bind ${lan_ip}:${RPC_PORT})..."
    mkdir -p "$HOME/llama-rpc/build" "$HOME/llama-rpc/cache" "$HOME/llama-rpc/models"
    cp -f "$REPO_ROOT/docker/llama-rpc/Dockerfile.cpu" "$REPO_ROOT/docker/llama-rpc/Dockerfile.cuda" "$HOME/llama-rpc/build/"
    bash -c "$build_and_start"
    return 0
  fi

  if [ -z "$ssh_target" ]; then
    echo "[$id] SKIP (unreachable via SSH)"
    return 0
  fi

  local ssh_opts=(-p "$ssh_port" -o BatchMode=yes -o ConnectTimeout=8 -o ServerAliveInterval=15 -o ServerAliveCountMax=6)
  if ! ssh "${ssh_opts[@]}" "$ssh_target" "true" >/dev/null 2>&1; then
    echo "[$id] SKIP (SSH offline)"
    return 0
  fi

  echo "[$id] Provisioning remote Docker llama.cpp ${LLAMA_CPP_TAG} (${kind}, bind ${lan_ip}:${RPC_PORT})..."
  tar -C "$REPO_ROOT/docker/llama-rpc" -cf - Dockerfile.cpu Dockerfile.cuda | \
    ssh "${ssh_opts[@]}" "$ssh_target" "${run_cmd}; tar -xf - -C ${remote_dir}/build"
  ssh "${ssh_opts[@]}" "$ssh_target" "$build_and_start"
}

main() {
  local targets=()
  while IFS= read -r line; do
    [ -n "$line" ] && targets+=("$line")
  done < <(list_targets)

  if [ "${#targets[@]}" -eq 0 ]; then
    echo "No eligible targets found (mode=$MODE, node=$TARGET_NODE)" >&2
    exit 1
  fi

  echo "=== Provisioning llama.cpp ${LLAMA_CPP_TAG} ggml-rpc-server (port ${RPC_PORT}) across ${#targets[@]} node(s) ==="
  local pids=()
  local ids=()
  local logs=()

  for row in "${targets[@]}"; do
    IFS='|' read -r id kind lan_ip ssh_target ssh_port <<< "$row"
    if is_excluded "$id"; then
      echo "[$id] SKIP (excluded)"
      continue
    fi
    local log_file="${LOG_DIR}/${id}.log"
    : > "$log_file"
    if [ "$kind" = "android" ]; then
      provision_android "$id" "$lan_ip" "$ssh_target" "$ssh_port" >"$log_file" 2>&1 &
    else
      provision_linux "$id" "$kind" "$lan_ip" "$ssh_target" "$ssh_port" >"$log_file" 2>&1 &
    fi
    pids+=("$!")
    ids+=("$id")
    logs+=("$log_file")
  done

  local failed=0
  for i in "${!pids[@]}"; do
    local pid="${pids[$i]}"
    local id="${ids[$i]}"
    local log_file="${logs[$i]}"
    if wait "$pid"; then
      echo "--- [$id] DONE ---"
    else
      echo "--- [$id] FAILED (see $log_file) ---" >&2
      failed=$((failed + 1))
    fi
    tail -n 20 "$log_file"
  done

  if [ "$failed" -gt 0 ]; then
    echo "Completed with ${failed} failure(s)." >&2
    exit 1
  fi
  echo "All provisioned targets succeeded."
}

main "$@"
