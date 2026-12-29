#!/usr/bin/env bash
set -euo pipefail

IFACE="wlan0"
SSID=""
PASS="12345678"
CAMERA_IP="192.168.1.254"

while [ $# -gt 0 ]; do
  case "$1" in
    --iface) IFACE="$2"; shift 2 ;;
    --ssid) SSID="$2"; shift 2 ;;
    --pass) PASS="$2"; shift 2 ;;
    --camera-ip) CAMERA_IP="$2"; shift 2 ;;
    *) shift ;;
  esac
done

sudo rfkill unblock wifi || true
sudo iw reg set US || true
sudo ip link set "$IFACE" up || true

if [ -z "$SSID" ]; then
  # Scan using iw first so we don't depend on wpa_supplicant already running
  SSID="$(sudo iw dev "$IFACE" scan 2>/dev/null \
    | awk -F'SSID: ' '/^\s*SSID: /{print $2}' \
    | grep -iE 'sjcam|c300|novatek|nvt' \
    | head -n1 || true)"
fi

if [ -z "$SSID" ]; then
  echo "{\"ok\":false,\"iface\":\"$IFACE\",\"ssid\":null,\"ip\":null,\"cameraReachable\":false,\"error\":\"No SJCAM/C300 Wi-Fi AP detected in scan\"}"
  exit 1
fi

WPA_CONF="/tmp/sjcam-wpa-${IFACE}.conf"
cat > "$WPA_CONF" <<EOF
ctrl_interface=DIR=/var/run/wpa_supplicant GROUP=netdev
update_config=1
country=US

network={
  ssid="$SSID"
  psk="$PASS"
  key_mgmt=WPA-PSK
}
EOF
chmod 600 "$WPA_CONF"

# Stop any prior instance managed by this script and start cleanly on $IFACE only
if [ -f "/tmp/sjcam-wpa-${IFACE}.pid" ]; then
  OLD_PID="$(cat "/tmp/sjcam-wpa-${IFACE}.pid" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ]; then
    sudo kill "$OLD_PID" 2>/dev/null || true
    sleep 0.5
  fi
fi
sudo pkill -f "wpa_supplicant.*-i[[:space:]]*$IFACE" 2>/dev/null || true
sudo rm -f "/var/run/wpa_supplicant/$IFACE" 2>/dev/null || true
sudo wpa_supplicant -B -i "$IFACE" -c "$WPA_CONF" -P "/tmp/sjcam-wpa-${IFACE}.pid"

# Wait up to 10s for L2 link
ASSOCIATED=0
for _ in $(seq 1 20); do
  if iw dev "$IFACE" link 2>/dev/null | grep -q "Connected to"; then
    ASSOCIATED=1
    break
  fi
  sleep 0.5
done

if [ "$ASSOCIATED" -eq 0 ]; then
  echo "{\"ok\":false,\"iface\":\"$IFACE\",\"ssid\":\"$SSID\",\"ip\":null,\"cameraReachable\":false,\"error\":\"Timed out associating to $SSID\"}"
  exit 1
fi

# Assign local subnet IP without disturbing eth0 default gateway
sudo ip addr flush dev "$IFACE" || true
sudo ip addr add 192.0.2.100/24 dev "$IFACE"
sudo ip route replace 192.0.2.0/24 dev "$IFACE" metric 200
sudo ip route del default dev "$IFACE" 2>/dev/null || true

CAMERA_REACHABLE=false
if curl -fsS --max-time 2 "http://${CAMERA_IP}/?custom=1&cmd=3012" >/dev/null 2>&1 || nc -z -w 2 "$CAMERA_IP" 80 2>/dev/null || nc -z -w 2 "$CAMERA_IP" 554 2>/dev/null; then
  CAMERA_REACHABLE=true
fi

echo "{\"ok\":true,\"iface\":\"$IFACE\",\"ssid\":\"$SSID\",\"ip\":\"192.0.2.100\",\"cameraIp\":\"$CAMERA_IP\",\"cameraReachable\":$CAMERA_REACHABLE}"
