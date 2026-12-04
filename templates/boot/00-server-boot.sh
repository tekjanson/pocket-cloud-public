#!/data/data/com.termux/files/usr/bin/sh
export PREFIX=/data/data/com.termux/files/usr
export HOME=/data/data/com.termux/files/home
export PATH="$PREFIX/bin:$HOME/bin:$PATH"
export TMPDIR="$PREFIX/tmp"
export SVDIR="$PREFIX/var/service"
export LOGDIR="$PREFIX/var/log"
export LANG=en_US.UTF-8
if [ -f "$PREFIX/lib/libtermux-exec-ld-preload.so" ]; then
  export LD_PRELOAD="$PREFIX/lib/libtermux-exec-ld-preload.so"
elif [ -f "$PREFIX/lib/libtermux-exec.so" ]; then
  export LD_PRELOAD="$PREFIX/lib/libtermux-exec.so"
fi

mkdir -p "$HOME/logs" "$TMPDIR" "$PREFIX/var/run"

# Keep CPU awake while screen is off
termux-wake-lock || true

echo "$(date -Iseconds) server-boot starting (pid=$$)" >> "$HOME/logs/boot.log"

# Best-effort hooks to start ClusterBridge companion & connect Tailscale (only if not already up)
if [ -x "$PREFIX/bin/am" ]; then
  timeout 4 "$PREFIX/bin/am" startservice -n com.cluster.bridge/.ClusterBridgeService >/dev/null 2>&1 || true
  if ! "$PREFIX/bin/node" -e 'const i=require("os").networkInterfaces();process.exit(Object.values(i).flat().some(a=>a&&!a.internal&&a.family==="IPv4"&&/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address))?0:1)' 2>/dev/null; then
    timeout 4 "$PREFIX/bin/am" broadcast -n com.tailscale.ipn/.IPNReceiver -a com.tailscale.ipn.CONNECT_VPN >/dev/null 2>&1 || true
  fi
fi

# Avoid duplicate runsvdir if already running
if pgrep -f "runsvdir.*var/service" >/dev/null 2>&1; then
  echo "$(date -Iseconds) runsvdir already running; exiting cleanly" >> "$HOME/logs/boot.log"
  exit 0
fi

# Clear stale pidfile left across reboot and record our PID (preserved across exec)
rm -f "$PREFIX/var/run/service-daemon.pid"
printf '%s\n' "$$" > "$PREFIX/var/run/service-daemon.pid"
echo "$(date -Iseconds) exec runsvdir -P $SVDIR (pid=$$)" >> "$HOME/logs/boot.log"
cd "$PREFIX" || true
exec "$PREFIX/bin/runsvdir" -P "$SVDIR"
