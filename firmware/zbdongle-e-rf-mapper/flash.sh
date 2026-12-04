#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
GBL_PATH="${GBL_PATH:-$SCRIPT_DIR/build/pocketcloud-rf-mapper.gbl}"
DEVICE="/dev/ttyACM0"
SSH_TARGET=""
VERIFY=0

while [ $# -gt 0 ]; do
  case "$1" in
    --device) DEVICE="$2"; shift 2 ;;
    --ssh) SSH_TARGET="$2"; shift 2 ;;
    --gbl) GBL_PATH="$2"; shift 2 ;;
    --verify) VERIFY=1; shift ;;
    -h|--help)
      echo "Usage: $0 [--device /dev/ttyACM0] [--ssh user@host] [--gbl path.gbl] [--verify]"
      exit 0
      ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

if [ ! -f "$GBL_PATH" ]; then
  echo "ERROR: GBL not found at $GBL_PATH (run ./build.sh first)" >&2
  exit 1
fi

run_flash_and_verify() {
  local dev="$1"
  local gbl="$2"
  local do_verify="$3"

  local flasher
  flasher="$(command -v universal-silabs-flasher || true)"
  if [ -z "$flasher" ] && [ -x /tmp/usf-venv/bin/universal-silabs-flasher ]; then
    flasher="/tmp/usf-venv/bin/universal-silabs-flasher"
  fi
  if [ -z "$flasher" ]; then
    echo "[flash] Installing universal-silabs-flasher into /tmp/usf-venv..."
    python3 -m venv /tmp/usf-venv
    /tmp/usf-venv/bin/pip install --quiet --upgrade pip universal-silabs-flasher pyserial
    flasher="/tmp/usf-venv/bin/universal-silabs-flasher"
  fi

  local py_bin
  py_bin="$(dirname "$flasher")/python3"
  if [ ! -x "$py_bin" ]; then py_bin="python3"; fi

  # Check if the board is currently running Gecko Bootloader vs active UART menu (ITead Router/Mapper)
  echo "[flash] Flashing $dev with pocketcloud-rf-mapper.gbl..."
  "$flasher" --device "$dev" --probe-methods "bootloader:115200,router:115200" --bootloader-reset "rts_dtr" flash --firmware "$gbl" || {
    echo "[flash] Initial flash attempt needed bootloader nudge; attempting RTS/DTR bootloader entry..."
    "$py_bin" - "$dev" <<'PY'
import sys, time, serial
dev = sys.argv[1]
ser = serial.Serial(dev, 115200, timeout=0.5, dsrdtr=False, rtscts=False)
# On SONOFF ZBDongle-E auto-reset circuit: DTR=0, RTS=1 pulses nRST while Boot low
ser.setDTR(False)
ser.setRTS(True)
time.sleep(0.12)
ser.setDTR(True)
ser.setRTS(False)
time.sleep(0.15)
ser.setDTR(False)
ser.close()
PY
    sleep 1
    "$flasher" --device "$dev" --probe-methods "bootloader:115200" flash --firmware "$gbl"
  }

  echo "[flash] Exiting Gecko Bootloader to launch firmware..."
  "$py_bin" - "$dev" <<'PY'
import sys, time, serial
dev = sys.argv[1]
ser = serial.Serial(dev, 115200, timeout=0.5, dsrdtr=False, rtscts=False)
ser.setDTR(False)
ser.setRTS(False)
time.sleep(0.2)
ser.write(b"2\r\n")
ser.flush()
time.sleep(0.5)
ser.close()
PY

  if [ "$do_verify" = "1" ]; then
    echo "[verify] Querying flashed firmware (INFO, ED 11, BEACON 11)..."
    "$py_bin" - "$dev" <<'PY'
import json, sys, time, serial
dev = sys.argv[1]
ser = serial.Serial(dev, 115200, timeout=0.4, dsrdtr=False, rtscts=False)
ser.setDTR(False)
ser.setRTS(False)
time.sleep(0.4)
ser.reset_input_buffer()
for cmd in [b"INFO\r\n", b"CH 11\r\n", b"ED 11\r\n", b"BEACON 11 1\r\n"]:
    ser.write(cmd)
    ser.flush()
    time.sleep(0.3)

lines = []
rx_samples = 0
deadline = time.time() + 4.0
while time.time() < deadline:
    raw = ser.readline().decode("utf-8", "replace").strip()
    if not raw:
        continue
    lines.append(raw)
    try:
        obj = json.loads(raw)
        if obj.get("t") == "rx":
            rx_samples += 1
    except Exception:
        pass
    if len(lines) >= 20:
        break
ser.close()
for line in lines:
    print("  SERIAL:", line)
if not any('"pocketcloud-rf-mapper"' in l for l in lines):
    raise SystemExit("Did not receive INFO/boot response from pocketcloud-rf-mapper")
print(f"[verify] Verified pocketcloud-rf-mapper active ({len(lines)} lines, {rx_samples} rx packets observed)")
PY
  fi
}

if [ -n "$SSH_TARGET" ]; then
  REMOTE_GBL="/tmp/pocketcloud-rf-mapper.gbl"
  echo "[flash] Copying $GBL_PATH -> $SSH_TARGET:$REMOTE_GBL..."
  scp -q -o BatchMode=yes "$GBL_PATH" "$SSH_TARGET:$REMOTE_GBL"
  ssh -o BatchMode=yes "$SSH_TARGET" "DEVICE='$DEVICE' GBL='$REMOTE_GBL' VERIFY='$VERIFY' bash -s" <<EOF
set -euo pipefail
$(declare -f run_flash_and_verify)
run_flash_and_verify "\$DEVICE" "\$GBL" "\$VERIFY"
EOF
else
  run_flash_and_verify "$DEVICE" "$GBL_PATH" "$VERIFY"
fi
