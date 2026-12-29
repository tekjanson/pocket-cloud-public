#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DECK_USER="${DECK_USER:-user}"
DECK_ADDR="${DECK_ADDR:-192.0.2.58}"
DECK_HOST="${DECK_HOST:-${DECK_USER}@${DECK_ADDR}}"
REMOTE_DIR="${REMOTE_DIR:-\$HOME/Applications/PocketCloudGameStudio}"
BUILD_CACHE="$REPO_ROOT/.cache/steamdeck-build"
DOCKER_IMG="pocketcloud-steamdeck-builder:latest"
ACTION="${1:-status}"
shift || true

ensure_builder_image() {
  if docker image inspect "$DOCKER_IMG" >/dev/null 2>&1; then
    return 0
  fi
  echo "[steamdeck] Building cached Arch Linux x86_64 toolchain image ($DOCKER_IMG)..."
  docker build -t "$DOCKER_IMG" - <<'EOF'
FROM archlinux:latest
RUN pacman -Sy --noconfirm --needed gcc pkgconf sdl2 mesa libpng libjpeg-turbo libpulse && pacman -Scc --noconfirm
EOF
}

compile_binaries() {
  local target="${1:-all}"
  mkdir -p "$BUILD_CACHE/out" "$BUILD_CACHE/grid-art"
  ensure_builder_image

  if [ "$target" = "all" ] || [ "$target" = "blink-breaker" ]; then
    echo "[steamdeck] Compiling blink-breaker-steamdeck (x86_64 Arch/SteamOS, 0 warnings expected)..."
    docker run --rm \
      -v "$REPO_ROOT/apps/blink-breaker/pi-native:/src:ro" \
      -v "$BUILD_CACHE/out:/out" \
      "$DOCKER_IMG" bash -euo pipefail -c '
        cp /src/blink-breaker-pi.c /src/ui-font-metrics.h /tmp/
        cd /tmp
        gcc -O2 -std=c11 -Wall -Wextra blink-breaker-pi.c $(pkg-config --cflags --libs sdl2) -lpng -ljpeg -lm -o /out/blink-breaker-steamdeck
      '
  fi

  if [ "$target" = "all" ] || [ "$target" = "chrono-spark" ]; then
    echo "[steamdeck] Compiling chrono-spark-steamdeck (x86_64 Arch/SteamOS + GLES3 + PulseSimple)..."
    docker run --rm \
      -v "$REPO_ROOT/apps/chrono-spark/pi-native:/src:ro" \
      -v "$BUILD_CACHE/out:/out" \
      "$DOCKER_IMG" bash -euo pipefail -c '
        cp /src/chrono-spark-pi.c /src/ui-font-metrics.h /tmp/
        cd /tmp
        gcc -O2 -std=c11 -Wall -Wextra -DUSE_PULSE_SIMPLE chrono-spark-pi.c $(pkg-config --cflags --libs sdl2 glesv2 egl libpulse-simple) -lpng -ljpeg -lm -o /out/chrono-spark-steamdeck
      '
  fi
}

generate_grid_art() {
  echo "[steamdeck] Generating Steam Library grid artwork (920x430, 600x900, 1920x620, 256x256)..."
  mkdir -p "$BUILD_CACHE/grid-art"
  python3 - "$REPO_ROOT" "$BUILD_CACHE/grid-art" <<'PY'
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageOps

repo = Path(sys.argv[1])
out = Path(sys.argv[2])

items = [
    ("blink-breaker", "BLINK BREAKER", "2D ACTION ROGUELITE", repo / "apps/game-studio/public/assets/cover-blink-breaker.jpg", (56, 189, 248)),
    ("chrono-spark", "CHRONO-SPARK 3D", "SKY-REALMS OF TUESDAY", repo / "apps/game-studio/public/assets/cover-chrono-spark.jpg", (251, 191, 36)),
    ("game-studio", "GAME STUDIO", "POCKET CLOUD ROSTER", repo / "apps/blink-breaker/public/assets/title-hero.jpg", (129, 140, 248)),
]

def load_font(sz):
    for p in ("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"):
        if Path(p).exists():
            return ImageFont.truetype(p, sz)
    return ImageFont.load_default()

def make_art(key, title, sub, src, accent):
    im = Image.open(src).convert("RGB")
    for suffix, size, t_sz, s_sz, show_text in [
        (".png", (920, 430), 54, 24, True),
        ("p.png", (600, 900), 50, 22, True),
        ("_hero.png", (1920, 620), 86, 32, True),
        ("_icon.png", (256, 256), 0, 0, False),
    ]:
        canvas = ImageOps.fit(im, size, method=Image.Resampling.LANCZOS, centering=(0.5, 0.35))
        if show_text:
            overlay = Image.new("RGBA", size, (0, 0, 0, 0))
            d = ImageDraw.Draw(overlay)
            w, h = size
            grad_h = int(h * 0.48)
            for y in range(grad_h):
                alpha = int(215 * (y / max(1, grad_h)))
                d.line([(0, h - grad_h + y), (w, h - grad_h + y)], fill=(8, 12, 26, alpha))
            d.rectangle([(0, h - 8), (w, h)], fill=(*accent, 255))
            ft = load_font(t_sz)
            fs = load_font(s_sz)
            d.text((w // 2, int(h * 0.78)), title, font=ft, fill=(248, 250, 252, 255), anchor="mm")
            d.text((w // 2, int(h * 0.89)), sub, font=fs, fill=(*accent, 255), anchor="mm")
            canvas = Image.alpha_composite(canvas.convert("RGBA"), overlay).convert("RGB")
        canvas.save(out / f"{key}{suffix}", "PNG")

for args in items:
    make_art(*args)
print(f"Generated {len(items)*4} Steam grid PNGs in {out}")
PY
}

write_remote_launchers() {
  ssh -o BatchMode=yes "$DECK_HOST" "cat > '$REMOTE_DIR/blink-breaker/launch-blink-breaker.sh' <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
cd \"\$(dirname \"\$0\")\"
export XDG_RUNTIME_DIR=\"\${XDG_RUNTIME_DIR:-/run/user/\$(id -u)}\"
export PULSE_LATENCY_MSEC=\"\${PULSE_LATENCY_MSEC:-60}\"
exec ./blink-breaker-steamdeck \"\$@\"
EOF
cat > '$REMOTE_DIR/chrono-spark/launch-chrono-spark.sh' <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
cd \"\$(dirname \"\$0\")\"
export XDG_RUNTIME_DIR=\"\${XDG_RUNTIME_DIR:-/run/user/\$(id -u)}\"
export PULSE_LATENCY_MSEC=\"\${PULSE_LATENCY_MSEC:-60}\"
exec ./chrono-spark-steamdeck \"\$@\"
EOF
cat > '$REMOTE_DIR/launch-game-studio.sh' <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
URL=\"http://pocket-cloud.local:8080/game-studio/\"
if flatpak info org.mozilla.firefox >/dev/null 2>&1; then
  exec flatpak run org.mozilla.firefox --kiosk \"\$URL\"
fi
exec xdg-open \"\$URL\"
EOF
chmod +x '$REMOTE_DIR/blink-breaker/launch-blink-breaker.sh' '$REMOTE_DIR/chrono-spark/launch-chrono-spark.sh' '$REMOTE_DIR/launch-game-studio.sh'"
}

case "$ACTION" in
  deploy)
    TARGET="${1:-all}"
    compile_binaries "$TARGET"
    generate_grid_art

    echo "[steamdeck] Creating directory layout on $DECK_HOST..."
    ssh -o BatchMode=yes -o ConnectTimeout=8 "$DECK_HOST" "mkdir -p '$REMOTE_DIR/blink-breaker/assets' '$REMOTE_DIR/chrono-spark/assets/meshes' '$REMOTE_DIR/grid-art'"

    if [ "$TARGET" = "all" ] || [ "$TARGET" = "blink-breaker" ]; then
      echo "[steamdeck] Syncing Blink Breaker (2D)..."
      scp -q "$BUILD_CACHE/out/blink-breaker-steamdeck" "$DECK_HOST:$REMOTE_DIR/blink-breaker/"
      scp -rq "$REPO_ROOT/apps/blink-breaker/public/assets/"* "$DECK_HOST:$REMOTE_DIR/blink-breaker/assets/"
    fi

    if [ "$TARGET" = "all" ] || [ "$TARGET" = "chrono-spark" ]; then
      echo "[steamdeck] Syncing Chrono-Spark 3D..."
      scp -q "$BUILD_CACHE/out/chrono-spark-steamdeck" "$DECK_HOST:$REMOTE_DIR/chrono-spark/"
      scp -q "$REPO_ROOT/apps/chrono-spark/public/engine3d/balance-config.json" "$DECK_HOST:$REMOTE_DIR/chrono-spark/"
      scp -rq "$REPO_ROOT/apps/chrono-spark/public/assets/"* "$DECK_HOST:$REMOTE_DIR/chrono-spark/assets/"
    fi

    echo "[steamdeck] Syncing Steam grid art & launchers..."
    scp -rq "$BUILD_CACHE/grid-art/"* "$DECK_HOST:$REMOTE_DIR/grid-art/"
    write_remote_launchers
    scp -q "$REPO_ROOT/scripts/steamdeck-add-shortcuts.py" "$DECK_HOST:$REMOTE_DIR/steamdeck-add-shortcuts.py"

    echo "[steamdeck] Registering Non-Steam shortcuts, grid art & Desktop icons..."
    ssh -o BatchMode=yes "$DECK_HOST" "chmod +x '$REMOTE_DIR/blink-breaker/blink-breaker-steamdeck' '$REMOTE_DIR/chrono-spark/chrono-spark-steamdeck' && python3 '$REMOTE_DIR/steamdeck-add-shortcuts.py'"

    echo "[steamdeck] Verifying ldd, --self-test & --sim-audit on Steam Deck..."
    ssh -o BatchMode=yes "$DECK_HOST" "
      set -euo pipefail
      echo '--- ldd blink-breaker-steamdeck ---'
      ! ldd '$REMOTE_DIR/blink-breaker/blink-breaker-steamdeck' | grep -i 'not found'
      echo '--- ldd chrono-spark-steamdeck ---'
      ! ldd '$REMOTE_DIR/chrono-spark/chrono-spark-steamdeck' | grep -i 'not found'
      echo '--- blink-breaker self-test ---'
      (cd '$REMOTE_DIR/blink-breaker' && SDL_VIDEODRIVER=dummy SDL_AUDIODRIVER=dummy ./blink-breaker-steamdeck --self-test)
      echo '--- chrono-spark self-test ---'
      (cd '$REMOTE_DIR/chrono-spark' && SDL_VIDEODRIVER=offscreen ./chrono-spark-steamdeck --self-test)
      echo '--- chrono-spark sim-audit ---'
      (cd '$REMOTE_DIR/chrono-spark' && ./chrono-spark-steamdeck --sim-audit)
    "
    ;;
  status)
    ssh -o BatchMode=yes -o ConnectTimeout=6 "$DECK_HOST" "
      echo '=== Steam Deck Pocket Cloud Game Studio ==='
      du -sh '$REMOTE_DIR'/* 2>/dev/null || echo 'not installed'
      echo '=== Desktop Launchers ==='
      ls -1 ~/Desktop/*.desktop 2>/dev/null || true
    "
    ;;
  *)
    echo "Usage: $0 {deploy [all|blink-breaker|chrono-spark]|status}" >&2
    exit 1
    ;;
esac
