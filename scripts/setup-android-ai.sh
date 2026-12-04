#!/usr/bin/env bash
# setup-android-ai.sh
# Idempotently provisions ONNX Runtime, llama-cpp (Vulkan), stable-diffusion.cpp,
# AI models, and the vision-worker runit service across Android cluster nodes.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
WORKER_SRC="$REPO_ROOT/apps/vision-lab/worker/vision_worker.py"

TARGET_NODE=""
TIER_OVERRIDE=""
RUN_ALL=0

while [ $# -gt 0 ]; do
  case "$1" in
    --all) RUN_ALL=1; shift ;;
    --node) TARGET_NODE="${2:-}"; shift 2 ;;
    --tier) TIER_OVERRIDE="${2:-}"; shift 2 ;;
    -h|--help)
      cat <<USAGE
Usage: $0 [--all | --node <node-id>] [--tier light|vision|flagship]
USAGE
      exit 0
      ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

if [ "$RUN_ALL" -eq 0 ] && [ -z "$TARGET_NODE" ]; then
  RUN_ALL=1
fi

tier_for_node() {
  if [ -n "$TIER_OVERRIDE" ]; then
    echo "$TIER_OVERRIDE"
    return
  fi
  node -e '
const fs = require("fs"), path = require("path");
const invPath = path.join(process.argv[1], "inventory/nodes.json");
const id = process.argv[2];
try {
  const inv = JSON.parse(fs.readFileSync(invPath, "utf8"));
  const n = (inv.nodes || []).find((x) => x.id === id);
  if (n && n.aiTier) { console.log(n.aiTier); process.exit(0); }
  const ram = Number((n && (n.memTotalMB || n.ramMB)) || 0);
  const caps = Array.isArray(n && n.capabilities) ? n.capabilities : [];
  if (caps.includes("ai-flagship") || ram >= 7000) console.log("flagship");
  else if (caps.includes("ai-vlm") || ram >= 3800) console.log("vision_vlm");
  else if (caps.includes("ai-vision") || ram >= 3000) console.log("vision");
  else console.log("light");
} catch { console.log("light"); }
' "$REPO_ROOT" "$1"
}

provision_one() {
  local node="$1"
  local tier
  tier="$(tier_for_node "$node")"
  local pkgs="python-onnxruntime python-numpy python-pillow"
  if [ "$tier" = "vision_vlm" ] || [ "$tier" = "flagship" ]; then
    pkgs="$pkgs llama-cpp llama-cpp-backend-vulkan vulkan-loader-android"
  fi
  if [ "$tier" = "flagship" ]; then
    pkgs="$pkgs cmake ninja shaderc glslang vulkan-headers vulkan-tools libopenblas git"
  fi

  echo "[$node] Provisioning tier=$tier..."
  ssh -o ConnectTimeout=8 "$node" "
    set -e
    pkg update -y >/dev/null 2>&1 || true
    pkg install -y $pkgs >/dev/null 2>&1
    mkdir -p ~/models/vision ~/apps/vision-worker
    cd ~/models/vision
    [ -s yolo11n.onnx ] || curl -fsSL -o yolo11n.onnx 'https://huggingface.co/aaurelions/yolo11n.onnx/resolve/main/yolo11n.onnx'
    if [ '$tier' != 'light' ]; then
      [ -s mobile_sam_image_encoder.onnx ] || curl -fsSL -o mobile_sam_image_encoder.onnx 'https://huggingface.co/Acly/MobileSAM/resolve/main/mobile_sam_image_encoder.onnx'
      [ -s sam_mask_decoder_single.onnx ] || curl -fsSL -o sam_mask_decoder_single.onnx 'https://huggingface.co/Acly/MobileSAM/resolve/main/sam_mask_decoder_single.onnx'
      [ -s depth_anything_v2_small.onnx ] || curl -fsSL -o depth_anything_v2_small.onnx 'https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/main/onnx/model_quantized.onnx'
    fi
    if [ '$tier' = 'vision_vlm' ] || [ '$tier' = 'flagship' ]; then
      [ -s SmolVLM-500M-Instruct-Q8_0.gguf ] || curl -fsSL -o SmolVLM-500M-Instruct-Q8_0.gguf 'https://huggingface.co/ggml-org/SmolVLM-500M-Instruct-GGUF/resolve/main/SmolVLM-500M-Instruct-Q8_0.gguf'
      [ -s mmproj-SmolVLM-500M-Instruct-Q8_0.gguf ] || curl -fsSL -o mmproj-SmolVLM-500M-Instruct-Q8_0.gguf 'https://huggingface.co/ggml-org/SmolVLM-500M-Instruct-GGUF/resolve/main/mmproj-SmolVLM-500M-Instruct-Q8_0.gguf'
    fi
    if [ '$tier' = 'flagship' ]; then
      [ -s sd_turbo_q4_0.gguf ] || curl -fsSL -o sd_turbo_q4_0.gguf 'https://huggingface.co/samoudi/sd-turbo-gguf/resolve/main/sd_turbo_q4_0.gguf'
      cd ~/apps
      if [ ! -d stable-diffusion.cpp ]; then
        git clone --recursive --depth 1 https://github.com/leejet/stable-diffusion.cpp.git
      fi
      cd stable-diffusion.cpp
      if [ ! -x build/bin/sd-cli ] && [ ! -x build/bin/sd ]; then
        mkdir -p build
        cmake -B build -G Ninja -DSD_VULKAN=ON -DSD_WEBP=OFF -DSD_WEBM=OFF -DSD_BUILD_EXAMPLES=ON -DCMAKE_BUILD_TYPE=Release && cmake --build build -j6 || {
          rm -rf build
          cmake -B build -G Ninja -DSD_OPENBLAS=ON -DSD_WEBP=OFF -DSD_WEBM=OFF -DSD_BUILD_EXAMPLES=ON -DCMAKE_BUILD_TYPE=Release
          cmake --build build -j6
        }
      fi
    fi
  "

  if [ -f "$WORKER_SRC" ]; then
    echo "[$node] Deploying vision_worker.py & runit service..."
    ssh -o ConnectTimeout=8 "$node" 'cat > ~/apps/vision-worker/vision_worker.py.tmp && mv ~/apps/vision-worker/vision_worker.py.tmp ~/apps/vision-worker/vision_worker.py' < "$WORKER_SRC"
    ssh -o ConnectTimeout=8 "$node" "
      NODE_ID_VAL='$node'
      if [ -f ~/.cluster/node.env ]; then
        NODE_ID_VAL=\$(grep -E '^NODE_ID=' ~/.cluster/node.env | head -n1 | cut -d= -f2- | tr -d '\"' || echo '$node')
      fi
      SV=\$PREFIX/var/service/vision-worker
      mkdir -p \"\$SV/log\" \"\$PREFIX/var/log/sv/vision-worker\"
      cat > \"\$SV/run\" <<RUNEOF
#!/data/data/com.termux/files/usr/bin/sh
exec 2>&1
if [ -f \"\\\$HOME/.cluster/node.env\" ]; then
  set -a
  . \"\\\$HOME/.cluster/node.env\"
  set +a
fi
export NODE_ID=\"\${NODE_ID:-\$NODE_ID_VAL}\"
export PORT=3710
export PYTHONUNBUFFERED=1
exec python3 \"\\\$HOME/apps/vision-worker/vision_worker.py\"
RUNEOF
      cat > \"\$SV/log/run\" <<LOGEOF
#!/data/data/com.termux/files/usr/bin/sh
exec svlogd -tt \"\\\$PREFIX/var/log/sv/vision-worker\"
LOGEOF
      chmod 755 \"\$SV/run\" \"\$SV/log/run\"
      sv restart \"\$SV\" >/dev/null 2>&1 || sv up \"\$SV\" >/dev/null 2>&1 || true
    "
  fi
  echo "[$node] Done!"
}

if [ "$RUN_ALL" -eq 1 ]; then
  mapfile -t NODES < <(node -e '
const fs = require("fs"), path = require("path");
try {
  const inv = JSON.parse(fs.readFileSync(path.join(process.argv[1], "inventory/nodes.json"), "utf8"));
  for (const n of inv.nodes || []) {
    if (n && n.id && (!n.platform || n.platform === "android")) console.log(n.id);
  }
} catch {}
' "$REPO_ROOT")
else
  NODES=("$TARGET_NODE")
fi
if [ "${#NODES[@]}" -eq 0 ]; then
  echo "[setup-android-ai] No Android nodes found (pass --node <id> or run clusterctl sync)." >&2
  exit 1
fi

for n in "${NODES[@]}"; do
  provision_one "$n" &
done
wait
echo "[setup-android-ai] All target nodes finished."
