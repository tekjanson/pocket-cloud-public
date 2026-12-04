#!/usr/bin/env bash
set -euo pipefail

if [ "${EUID:-$(id -u)}" -ne 0 ]; then
  echo "Run with sudo: sudo $0 [username]" >&2
  exit 1
fi

TARGET_USER="${1:-${SUDO_USER:-$USER}}"
RULES_FILE="/etc/udev/rules.d/99-pocket-cloud-esp.rules"

cat > "$RULES_FILE" <<'EOF'
# Pocket Cloud ESP Flasher USB-UART / Native USB permissions
# FTDI
SUBSYSTEM=="tty", ATTRS{idVendor}=="0403", MODE="0666", GROUP="dialout", TAG+="uaccess"
# Silicon Labs CP210x
SUBSYSTEM=="tty", ATTRS{idVendor}=="10c4", MODE="0666", GROUP="dialout", TAG+="uaccess"
# WCH CH340/CH341/CH9102/CH343
SUBSYSTEM=="tty", ATTRS{idVendor}=="1a86", MODE="0666", GROUP="dialout", TAG+="uaccess"
# Espressif Native USB
SUBSYSTEM=="tty", ATTRS{idVendor}=="303a", MODE="0666", GROUP="dialout", TAG+="uaccess"
EOF

chmod 644 "$RULES_FILE"
if id "$TARGET_USER" >/dev/null 2>&1; then
  usermod -aG dialout "$TARGET_USER" || true
fi

udevadm control --reload-rules
udevadm trigger --subsystem-match=tty

# Also update currently plugged ttyUSB*/ttyACM* nodes matching ESP USB bridges
for dev in /dev/ttyUSB* /dev/ttyACM*; do
  [ -e "$dev" ] || continue
  chmod 0666 "$dev" || true
done

echo "[fix-usb-serial-perms] Installed $RULES_FILE, added $TARGET_USER to dialout, and reloaded udev."
ls -la /dev/ttyUSB* /dev/ttyACM* 2>/dev/null || true
