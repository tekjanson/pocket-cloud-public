#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
if [ -f "$REPO_ROOT/.cluster/site-config.env" ]; then
  # shellcheck disable=SC1091
  source "$REPO_ROOT/.cluster/site-config.env"
fi

PORT="${1:-/dev/ttyUSB0}"
SSID="${ATOM_WIFI_SSID:-${WIFI_SSID:-}}"
POCKET_URL="${ATOM_POCKET_URL:-http://pocket-cloud.local:8080}"

if [ -z "$SSID" ]; then
  echo "ATOM_WIFI_SSID (or WIFI_SSID) must be set (e.g. in .cluster/site-config.env or environment)." >&2
  exit 1
fi

if [ ! -e "$PORT" ]; then
  echo "Serial port not found: $PORT" >&2
  exit 1
fi
if [ ! -w "$PORT" ]; then
  echo "Serial port not writable: $PORT (run sudo ./scripts/fix-usb-serial-perms.sh)" >&2
  exit 1
fi

PSK="${ATOM_WIFI_PSK:-$(nmcli -s -g 802-11-wireless-security.psk connection show "$SSID" 2>/dev/null || true)}"
if [ -z "$PSK" ]; then
  echo "Unable to read Wi-Fi PSK for '$SSID' via nmcli (set ATOM_WIFI_PSK env var)." >&2
  exit 1
fi

TOKEN="${CLUSTER_TOKEN:-}"
if [ -z "$TOKEN" ] && [ -f "$HOME/.cluster/node.env" ]; then
  TOKEN="$(grep -E '^(export )?CLUSTER_TOKEN=' "$HOME/.cluster/node.env" | head -n1 | sed -E 's/^(export )?CLUSTER_TOKEN=//; s/^["'\'']//; s/["'\'']$//')"
fi
if [ -z "$TOKEN" ]; then
  echo "Unable to read CLUSTER_TOKEN from environment or ~/.cluster/node.env" >&2
  exit 1
fi

export PORT SSID PSK POCKET_URL TOKEN

python3 - <<'PY'
import fcntl
import os
import re
import select
import struct
import sys
import termios
import time

port = os.environ["PORT"]
ssid = os.environ["SSID"]
psk = os.environ["PSK"]
url = os.environ["POCKET_URL"]
token = os.environ["TOKEN"]

TIOCMGET = getattr(termios, "TIOCMGET", 0x5415)
TIOCMSET = getattr(termios, "TIOCMSET", 0x5418)
TIOCM_DTR = getattr(termios, "TIOCM_DTR", 0x002)
TIOCM_RTS = getattr(termios, "TIOCM_RTS", 0x004)

fd = os.open(port, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)

def configure(fd):
    attrs = termios.tcgetattr(fd)
    attrs[0] &= ~(termios.IGNBRK | termios.BRKINT | termios.PARMRK | termios.ISTRIP |
                  termios.INLCR | termios.IGNCR | termios.ICRNL | termios.IXON)
    attrs[1] &= ~termios.OPOST
    attrs[2] &= ~(termios.CSIZE | termios.PARENB | termios.CSTOPB | getattr(termios, "CRTSCTS", 0))
    attrs[2] |= termios.CS8 | termios.CREAD | termios.CLOCAL
    attrs[3] &= ~(termios.ECHO | termios.ECHONL | termios.ICANON | termios.ISIG | termios.IEXTEN)
    attrs[6][termios.VMIN] = 0
    attrs[6][termios.VTIME] = 0
    if hasattr(termios, "cfsetspeed"):
        termios.cfsetspeed(attrs, termios.B115200)
    else:
        attrs[4] = termios.B115200
        attrs[5] = termios.B115200
    termios.tcsetattr(fd, termios.TCSANOW, attrs)

def release_dtr_rts(fd):
    buf = bytearray(struct.pack("I", 0))
    fcntl.ioctl(fd, TIOCMGET, buf, True)
    st = struct.unpack("I", buf)[0]
    st &= ~(TIOCM_DTR | TIOCM_RTS)
    fcntl.ioctl(fd, TIOCMSET, struct.pack("I", st))

def mask_secrets(text):
    out = text
    if psk:
        out = out.replace(psk, "***")
    if token:
        out = out.replace(token, "***")
    return out

def drain(fd, secs=0.4):
    end = time.time() + secs
    chunks = []
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if fd in r:
            try:
                data = os.read(fd, 4096)
                if data:
                    chunks.append(data.decode("utf-8", errors="replace"))
            except BlockingIOError:
                pass
    return "".join(chunks)

def send_line(fd, line):
    os.write(fd, (line + "\n").encode("utf-8"))

try:
    configure(fd)
    release_dtr_rts(fd)
    time.sleep(1.0)
    drain(fd, 0.3)

    for cmd in [
        f"SET ssid={ssid}",
        f"SET pass={psk}",
        f"SET url={url}",
        f"SET token={token}",
        "STATUS",
        "REBOOT",
    ]:
        send_line(fd, cmd)
        time.sleep(0.15)
        resp = drain(fd, 0.25)
        if resp.strip():
            for ln in resp.strip().splitlines():
                print("[serial]", mask_secrets(ln))

    # Wait for Wi-Fi connection after reboot
    deadline = time.time() + 22.0
    buf = ""
    ip_found = None
    failed = False
    while time.time() < deadline:
        r, _, _ = select.select([fd], [], [], 0.2)
        if fd in r:
            try:
                chunk = os.read(fd, 4096).decode("utf-8", errors="replace")
            except BlockingIOError:
                chunk = ""
            if chunk:
                buf += chunk
                while "\n" in buf:
                    ln, buf = buf.split("\n", 1)
                    ln = ln.strip()
                    if not ln:
                        continue
                    print("[boot]", mask_secrets(ln))
                    m = re.search(r"\[wifi\]\s+Connected!\s+IP=(\d+\.\d+\.\d+\.\d+)", ln)
                    if m:
                        ip_found = m.group(1)
                    if "[wifi] Connection failed" in ln or "[portal]" in ln:
                        failed = True
        if ip_found or failed:
            break

    if not ip_found:
        print("ERROR: ATOM Echo did not connect to Wi-Fi within timeout.", file=sys.stderr)
        sys.exit(2)

    send_line(fd, "STATUS")
    time.sleep(0.3)
    st_out = drain(fd, 0.4)
    for ln in st_out.strip().splitlines():
        print("[status]", mask_secrets(ln))
    print(f"ATOM_ECHO_IP={ip_found}")
finally:
    os.close(fd)
PY
