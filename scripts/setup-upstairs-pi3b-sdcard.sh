#!/usr/bin/env bash
# setup-upstairs-pi3b-sdcard.sh
# Formats and sets up a microSD card for the upstairs Raspberry Pi 3B TV cluster node.
# Clones and adapts the live configuration from the primary downstairs Raspberry Pi media node.
#
# Target: /dev/mmcblk0 (or specified via TARGET_DEV)
# Source: pi@<SOURCE_HOST> (e.g., media-box-1.local)
# Game host: <GAME_HOST_IP> (e.g., game-host.local)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
if [ -f "$REPO_ROOT/.cluster/site-config.env" ]; then
  # shellcheck disable=SC1091
  source "$REPO_ROOT/.cluster/site-config.env"
fi
if [ -f "$REPO_ROOT/.cluster/cluster.env" ]; then
  # shellcheck disable=SC1091
  source "$REPO_ROOT/.cluster/cluster.env"
fi

FIX_INPLACE=0
for arg in "$@"; do
  case "$arg" in
    --fix-inplace)
      FIX_INPLACE=1
      ;;
    -h|--help)
      echo "Usage: $0 [--fix-inplace]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 1
      ;;
  esac
done

TARGET_DEV="${TARGET_DEV:-/dev/mmcblk0}"
SOURCE_HOST="${SOURCE_HOST:-${PI_SOURCE_HOST:-media-box-1.local}}"
SOURCE_USER="${SOURCE_USER:-pi}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519}"
GAME_HOST_IP="${GAME_HOST_IP:-game-host.local}"
SOURCE_NODE_ID="${SOURCE_NODE_ID:-media-box-1}"
NEW_NODE_ID="${NEW_NODE_ID:-${PI_UPSTAIRS_NODE_ID:-media-box-2}}"
CLUSTER_TOKEN="${CLUSTER_TOKEN:?CLUSTER_TOKEN must be set (e.g. from .cluster/cluster.env)}"
WIFI_SSID="${WIFI_SSID:-${ATOM_WIFI_SSID:-}}"
WIFI_PSK="${WIFI_PSK:-}"
if [ -z "$WIFI_SSID" ] || [ -z "$WIFI_PSK" ]; then
  echo "ERROR: WIFI_SSID and WIFI_PSK must be set (e.g. in .cluster/site-config.env or environment)." >&2
  exit 1
fi
DISK_ID_HEX="a894b0ac" # PARTUUID a894b0ac-01 (boot), a894b0ac-02 (root)

echo "=== Preparing Upstairs Raspberry Pi 3 microSD Card ==="
echo "Target device: $TARGET_DEV"
echo "Source node:   $SOURCE_USER@$SOURCE_HOST"
echo "New Node ID:   $NEW_NODE_ID"
echo "Game Host:     $GAME_HOST_IP"
echo ""

if [ ! -b "$TARGET_DEV" ]; then
  echo "ERROR: Target device $TARGET_DEV not found!" >&2
  exit 1
fi

if [ ! -f "$SSH_KEY" ]; then
  echo "ERROR: SSH private key $SSH_KEY not found!" >&2
  exit 1
fi

# Check device size (must be at least 4 GB)
DEV_BASE="$(basename "$TARGET_DEV")"
DEV_SIZE_BYTES=$(cat "/sys/block/$DEV_BASE/size" 2>/dev/null || echo 0)
DEV_SIZE_GB=$(( DEV_SIZE_BYTES * 512 / 1024 / 1024 / 1024 ))
DEV_SIZE_MB=$(( DEV_SIZE_BYTES * 512 / 1024 / 1024 ))

echo "Target device capacity: ${DEV_SIZE_MB} MB (${DEV_SIZE_GB} GB)"

if [ "$DEV_SIZE_MB" -lt 4000 ]; then
  echo "ERROR: Target device $TARGET_DEV is too small (${DEV_SIZE_MB} MB)!" >&2
  DEV_NAME=$(cat "/sys/block/$DEV_BASE/device/name" 2>/dev/null || true)
  DEV_SERIAL=$(cat "/sys/block/$DEV_BASE/device/serial" 2>/dev/null || true)
  if [ "$DEV_NAME" = "SD032" ] && [ "$DEV_SERIAL" = "0xffffffff" ]; then
    echo "DIAGNOSTIC: Card reports name=SD032 and serial=0xffffffff (SanDisk controller ROM/dead-card mode; writes are dropped)." >&2
  fi
  echo "A healthy microSD card or USB drive of at least 8 GB (preferably 16GB or 32GB) is required." >&2
  exit 1
fi

# Ensure all partitions of target device are unmounted
echo "[1/6] Unmounting any mounted partitions on $TARGET_DEV..."
for part in "${TARGET_DEV}"p* "${TARGET_DEV}"[0-9]*; do
  if [ -b "$part" ]; then
    udisksctl unmount -b "$part" 2>/dev/null || true
  fi
done

if [ "$FIX_INPLACE" -eq 1 ]; then
  echo "[2/2] Running --fix-inplace ext4 feature strip + dhcpcd5 cleanup on $TARGET_DEV..."
  docker run --rm --privileged \
    -v /dev:/dev \
    alpine:latest sh -c "
      set -euo pipefail
      apk add --no-cache e2fsprogs e2fsprogs-extra util-linux >/dev/null
      if [ -b '${TARGET_DEV}p2' ]; then
        PART_ROOT='${TARGET_DEV}p2'
      elif [ -b '${TARGET_DEV}2' ]; then
        PART_ROOT='${TARGET_DEV}2'
      else
        echo 'ERROR: Could not find root partition (${TARGET_DEV}p2 or ${TARGET_DEV}2)!' >&2
        exit 1
      fi
      echo \"--> [Container] Pre-checking \$PART_ROOT with e2fsck before tune2fs...\"
      set +e
      e2fsck -fy \"\$PART_ROOT\"
      rc=\$?
      set -e
      if [ \"\$rc\" -gt 1 ]; then
        echo \"ERROR: pre-check e2fsck failed with exit code \$rc\" >&2
        exit \"\$rc\"
      fi
      echo \"--> [Container] Stripping unsupported ext4 features on \$PART_ROOT...\"
      tune2fs -O ^orphan_file,^metadata_csum_seed,^metadata_csum \"\$PART_ROOT\"
      echo \"--> [Container] Running post-tune2fs e2fsck on \$PART_ROOT...\"
      set +e
      e2fsck -fy \"\$PART_ROOT\"
      rc=\$?
      set -e
      if [ \"\$rc\" -gt 1 ]; then
        echo \"ERROR: post-tune2fs e2fsck failed with exit code \$rc\" >&2
        exit \"\$rc\"
      fi
      echo '--> [Container] Verified filesystem features:'
      tune2fs -l \"\$PART_ROOT\" | grep -i 'Filesystem features'
      mkdir -p /mnt/target
      mount \"\$PART_ROOT\" /mnt/target
      rm -rf /mnt/target/var/lib/dhcpcd5/*
      sync
      umount /mnt/target
      echo '--> [Container] In-place fix complete and unmounted!'
    "
  echo "Done! MicroSD card is patched, verified, and unmounted cleanly."
  exit 0
fi

# Run partitioning, filesystem creation, file transfer, and customization inside a privileged container
echo "[2/6] Launching containerized setup on $TARGET_DEV..."

docker run --rm --privileged \
  -v /dev:/dev \
  -v "$SSH_KEY":/id_ed25519:ro \
  alpine:latest sh -c "
    set -euo pipefail
    apk add --no-cache parted e2fsprogs dosfstools openssh-client tar gzip coreutils util-linux >/dev/null

    echo '--> [Container] Creating MBR partition table on $TARGET_DEV...'
    parted -s $TARGET_DEV mklabel msdos

    # Partition 1: FAT32 boot (256MB)
    parted -s $TARGET_DEV mkpart primary fat32 8192s 532479s
    parted -s $TARGET_DEV set 1 boot on

    # Partition 2: Linux root (remainder of disk)
    parted -s $TARGET_DEV mkpart primary ext4 532480s 100%

    # Write custom MBR disk identifier 0xa894b0ac at byte offset 440 AFTER parted:
    # (little endian: \xac\xb0\x94\xa8)
    printf '\xac\xb0\x94\xa8' | dd of=$TARGET_DEV bs=1 seek=440 count=4 conv=notrunc status=none
    sync

    # Inform kernel of partition changes
    partprobe $TARGET_DEV || true
    sleep 2

    # Write-retention check on MBR disk signature
    MBR_SIG=\$(dd if=$TARGET_DEV bs=1 skip=440 count=4 status=none | od -An -tx1 | tr -d ' \n')
    if [ \"\$MBR_SIG\" != \"acb094a8\" ]; then
      echo \"ERROR: Write-retention check failed! Expected MBR signature acb094a8, got '\$MBR_SIG'. Card may be dropping writes or write-protected.\" >&2
      exit 1
    fi
    echo \"--> [Container] MBR disk signature verified (\$MBR_SIG).\"

    # Identify partitions
    if [ -b '${TARGET_DEV}p1' ]; then
      PART_BOOT='${TARGET_DEV}p1'
      PART_ROOT='${TARGET_DEV}p2'
    else
      PART_BOOT='${TARGET_DEV}1'
      PART_ROOT='${TARGET_DEV}2'
    fi

    echo \"--> [Container] Formatting $TARGET_DEV partitions (Boot: \$PART_BOOT, Root: \$PART_ROOT)...\"
    mkfs.vfat -F 32 -n boot \"\$PART_BOOT\" >/dev/null
    mkfs.ext4 -F -q -O ^orphan_file,^metadata_csum_seed,^metadata_csum -L retropie \"\$PART_ROOT\"

    echo '--> [Container] Verifying PARTUUID assignment...'
    blkid \"\$PART_BOOT\"
    blkid \"\$PART_ROOT\"

    echo '--> [Container] Mounting partitions...'
    mkdir -p /mnt/target
    mount \"\$PART_ROOT\" /mnt/target
    mkdir -p /mnt/target/boot
    mount \"\$PART_BOOT\" /mnt/target/boot

    mkdir -p /mnt/target/proc /mnt/target/sys /mnt/target/dev /mnt/target/tmp /mnt/target/run /mnt/target/mnt /mnt/target/media /mnt/target/var/tmp
    chmod 1777 /mnt/target/tmp /mnt/target/var/tmp

    echo '--> [Container] Streaming /boot from $SOURCE_USER@$SOURCE_HOST...'
    ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes -i /id_ed25519 $SOURCE_USER@$SOURCE_HOST 'sudo tar -C /boot -cpf - .' | tar -C /mnt/target/boot --no-same-owner --no-same-permissions -xf -

    echo '--> [Container] Streaming root filesystem from $SOURCE_USER@$SOURCE_HOST (~3.9GB)...'
    ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes -i /id_ed25519 $SOURCE_USER@$SOURCE_HOST 'sudo tar --one-file-system --numeric-owner -C / \
      --exclude=\"./proc/*\" \
      --exclude=\"./sys/*\" \
      --exclude=\"./dev/*\" \
      --exclude=\"./tmp/*\" \
      --exclude=\"./run/*\" \
      --exclude=\"./mnt/*\" \
      --exclude=\"./media/*\" \
      --exclude=\"./lost+found\" \
      --exclude=\"./boot/*\" \
      --exclude=\"./var/swap\" \
      --exclude=\"./var/log/*\" \
      --exclude=\"./var/cache/apt/archives/*\" \
      --exclude=\"./var/lib/tailscale/*\" \
      --exclude=\"./var/lib/dhcpcd5/*\" \
      -cpf - .' | tar --numeric-owner -C /mnt/target -xpf -

    # Ensure excluded system directories exist cleanly
    mkdir -p /mnt/target/var/log /mnt/target/var/cache/apt/archives /mnt/target/var/lib/tailscale /mnt/target/var/lib/dhcpcd5
    chmod 0755 /mnt/target/var/log /mnt/target/var/cache/apt/archives /mnt/target/var/lib/tailscale /mnt/target/var/lib/dhcpcd5
    rm -rf /mnt/target/var/lib/dhcpcd5/*

    echo '--> [Container] Customizing upstairs node identity...'
    # Hostname & hosts
    echo '$NEW_NODE_ID' > /mnt/target/etc/hostname
    cat > /mnt/target/etc/hosts <<EOF
127.0.0.1       localhost
::1             localhost ip6-localhost ip6-loopback
ff02::1         ip6-allnodes
ff02::2         ip6-allrouters

127.0.1.1       $NEW_NODE_ID
EOF

    # Set Eastern timezone on cloned Pi rootfs
    echo 'America/New_York' > /mnt/target/etc/timezone
    ln -snf /usr/share/zoneinfo/America/New_York /mnt/target/etc/localtime

    # fstab with verified PARTUUIDs
    cat > /mnt/target/etc/fstab <<EOF
proc            /proc           proc    defaults          0       0
PARTUUID=${DISK_ID_HEX}-01  /boot           vfat    defaults          0       2
PARTUUID=${DISK_ID_HEX}-02  /               ext4    defaults,noatime  0       1
EOF

    # cmdline.txt with matching root PARTUUID
    cat > /mnt/target/boot/cmdline.txt <<EOF
console=serial0,115200 console=tty1 root=PARTUUID=${DISK_ID_HEX}-02 rootfstype=ext4 fsck.repair=yes rootwait loglevel=3 consoleblank=0 plymouth.enable=0
EOF

    # Ensure SSH is enabled
    touch /mnt/target/boot/ssh

    # Unblock Wi-Fi rfkill state (source media node runs on Ethernet with wlan rfkill=1)
    mkdir -p /mnt/target/var/lib/systemd/rfkill
    for f in /mnt/target/var/lib/systemd/rfkill/*wlan*; do
      [ -e \"\$f\" ] && printf '0\n' > \"\$f\"
    done
    printf '0\n' > /mnt/target/var/lib/systemd/rfkill/platform-3f300000.mmcnr:wlan
    printf '0\n' > /mnt/target/var/lib/systemd/rfkill/platform-fe300000.mmcnr:wlan

    # Write wpa_supplicant.conf to BOTH /boot (triggers raspberrypi-net-mods rfkill unblock) and /etc
    cat > /mnt/target/boot/wpa_supplicant.conf <<EOF
ctrl_interface=DIR=/var/run/wpa_supplicant GROUP=netdev
update_config=1
country=US

network={
    ssid=\"${WIFI_SSID}\"
    psk=\"${WIFI_PSK}\"
    key_mgmt=WPA-PSK
}
EOF
    cp /mnt/target/boot/wpa_supplicant.conf /mnt/target/etc/wpa_supplicant/wpa_supplicant.conf
    chmod 600 /mnt/target/etc/wpa_supplicant/wpa_supplicant.conf

    # Remove interfaces.d/wlan0 so dhcpcd5 natively manages eth0 and wlan0
    rm -f /mnt/target/etc/network/interfaces.d/wlan0

    # Ensure systemd user linger is enabled for pi so pocket-cloud-agent starts at boot
    mkdir -p /mnt/target/var/lib/systemd/linger
    touch /mnt/target/var/lib/systemd/linger/pi

    # Reset machine-id so systemd generates a fresh one
    rm -f /mnt/target/etc/machine-id /mnt/target/var/lib/dbus/machine-id
    touch /mnt/target/etc/machine-id

    # Regenerate fresh SSH host keys for this node
    rm -f /mnt/target/etc/ssh/ssh_host_*
    ssh-keygen -A -f /mnt/target
    chmod 600 /mnt/target/etc/ssh/ssh_host_*_key

    # Update pocket-cloud-agent systemd service description & clear stale logs
    if [ -f /mnt/target/home/pi/.config/systemd/user/pocket-cloud-agent.service ]; then
      sed -i \"s/${SOURCE_NODE_ID}/${NEW_NODE_ID}/g\" /mnt/target/home/pi/.config/systemd/user/pocket-cloud-agent.service
    fi
    rm -rf /mnt/target/home/pi/.cluster/logs/*

    # Update pocket-cloud-agent environment
    cat > /mnt/target/home/pi/.cluster/node.env <<EOF
NODE_ID=$NEW_NODE_ID
CLUSTER_NAME=android-cluster
CLUSTER_TOKEN=$CLUSTER_TOKEN
MDNS_HOSTNAME=${NEW_NODE_ID}.local
HA_HOSTNAME=pocket-cloud.local
AGENT_PORT=8080
PORT=8080
ROLES=media,tv,worker
NODE_PLATFORM=linux
SERVICE_MANAGER=systemd-user
BRIDGE_ENABLED=0
NODE_CAPABILITIES=kodi,tv,hdmi,moonlight
EOF
    chmod 600 /mnt/target/home/pi/.cluster/node.env

    # Configure Game Host Moonlight streaming in RetroPie
    mkdir -p /mnt/target/home/pi/RetroPie/roms/steam
    cat > /mnt/target/home/pi/RetroPie/roms/steam/desktop.ml <<EOF
config = /opt/retropie/configs/all/moonlight/global.conf
address = $GAME_HOST_IP
app = Desktop
EOF

    cat > /mnt/target/home/pi/RetroPie/roms/steam/steam-big-picture.ml <<EOF
config = /opt/retropie/configs/all/moonlight/global.conf
address = $GAME_HOST_IP
app = Steam Big Picture
EOF

    cat > /mnt/target/home/pi/RetroPie/roms/steam/gamehost-retropie.ml <<EOF
config = /opt/retropie/configs/all/moonlight/global.conf
address = $GAME_HOST_IP
app = RetroPie
EOF

    # Convenience launcher in Ports menu
    mkdir -p /mnt/target/home/pi/RetroPie/roms/ports
    cat > /mnt/target/home/pi/RetroPie/roms/ports/GameHost.sh <<EOF
#!/bin/bash
/opt/retropie/supplementary/moonlight/moonlight.sh stream $GAME_HOST_IP -app \"Desktop\"
EOF
    chmod +x /mnt/target/home/pi/RetroPie/roms/ports/GameHost.sh

    # Fix ownership only for modified files/directories under /home/pi
    chown -R 1000:1000 \
      /mnt/target/home/pi/.cluster \
      /mnt/target/home/pi/.config/systemd \
      /mnt/target/home/pi/RetroPie/roms/steam \
      /mnt/target/home/pi/RetroPie/roms/ports/GameHost.sh

    echo '--> [Container] Syncing disks and unmounting cleanly...'
    sync
    umount /mnt/target/boot
    umount /mnt/target
    echo '--> [Container] Done!'
"

echo "[3/6] MicroSD card successfully imaged and configured!"
