#!/usr/bin/env bash
# mac-media — Lightweight CD/DVD ripper & VLC cluster streamer for OS X 10.9.5
set -euo pipefail

export PATH="$HOME/.local/bin:/opt/local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export DYLD_FALLBACK_LIBRARY_PATH="/opt/local/lib${DYLD_FALLBACK_LIBRARY_PATH:+:$DYLD_FALLBACK_LIBRARY_PATH}"

MEDIA_ROOT="${MEDIA_ROOT:-$HOME/MediaRips}"
MEDIA_PORT="${MEDIA_PORT:-8095}"
STREAM_PORT_DEFAULT="${STREAM_PORT:-8096}"
CLUSTER_DIR="$HOME/.cluster"
PID_FILE="$CLUSTER_DIR/media-stream.pid"
PLAYER_PID_FILE="$CLUSTER_DIR/media-player.pid"
STATE_FILE="$CLUSTER_DIR/media-stream.state"
HLS_DIR="$CLUSTER_DIR/hls"
STREAM_LOG="$CLUSTER_DIR/logs/media-stream.log"
VLC_BIN="/Applications/VLC.app/Contents/MacOS/VLC"

mkdir -p "$MEDIA_ROOT/CD" "$MEDIA_ROOT/DVD" "$CLUSTER_DIR/logs"

host_fqdn() {
  local h
  h="$(scutil --get LocalHostName 2>/dev/null || hostname -s 2>/dev/null || echo mac-host-1)"
  printf '%s.local\n' "${h%.local}"
}

run_with_timeout() {
  local secs="${1:-5}"
  shift || true
  if [ "$#" -eq 0 ]; then
    return 0
  fi
  if command -v perl >/dev/null 2>&1; then
    perl -MPOSIX -e '
      my $t = shift @ARGV;
      my $pid = fork();
      if (!defined $pid) { exit 125; }
      if ($pid == 0) {
        POSIX::setsid();
        exec @ARGV;
        POSIX::_exit(127);
      }
      my $timed_out = 0;
      local $SIG{ALRM} = sub {
        $timed_out = 1;
        kill "TERM", -$pid;
        my $dead = 0;
        for (1..6) {
          select(undef, undef, undef, 0.05);
          if (waitpid($pid, POSIX::WNOHANG) == $pid) {
            $dead = 1;
            last;
          }
        }
        if (!$dead) {
          kill "KILL", -$pid;
          waitpid($pid, 0);
        }
        exit 124;
      };
      alarm($t);
      waitpid($pid, 0);
      my $st = $?;
      alarm(0);
      if ($timed_out) { exit 124; }
      if ($st == -1) { exit 125; }
      if ($st & 127) { exit(128 + ($st & 127)); }
      exit($st >> 8);
    ' "$secs" "$@"
  else
    "$@"
  fi
}

detect_optical_dev() {
  local dev=""
  dev="$(run_with_timeout 4 drutil status 2>/dev/null | awk '/Name:/ {for (i=1; i<=NF; i++) if ($i=="Name:") {print $(i+1); exit}}' || true)"
  if [ -z "$dev" ]; then
    dev="$(run_with_timeout 4 diskutil list 2>/dev/null | awk '/^\/dev\/disk/ {d=$1} /CD_ROM|DVD|Audio CD|UDF|ISO_9660/ {print d; exit}' || true)"
  fi
  printf '%s\n' "$dev"
}

detect_optical_mount() {
  local dev="${1:-}" mnt=""
  [ -n "$dev" ] || return 0
  mnt="$(run_with_timeout 4 diskutil info "$dev" 2>/dev/null | awk -F: '/^[[:space:]]*Mount Point:/ {sub(/^[[:space:]]*Mount Point:[[:space:]]*/, ""); print; exit}' || true)"
  case "$mnt" in
    ""|"Not applicable"*) mnt="" ;;
  esac
  if [ -z "$mnt" ]; then
    mnt="$(run_with_timeout 4 mount 2>/dev/null | awk -v d="$dev" '$1==d && $2=="on" {
      line=$0
      sub(/^[^ ]+ on /, "", line)
      sub(/ \([^)]*\)$/, "", line)
      print line
      exit
    }' || true)"
  fi
  printf '%s\n' "$mnt"
}

is_drive_empty() {
  local out=""
  out="$(run_with_timeout 4 drutil status 2>/dev/null || true)"
  [ -n "$out" ] && printf '%s\n' "$out" | grep -qi "No Media Inserted"
}

wait_for_drive_empty() {
  local max_tenths="${1:-30}" elapsed=0
  while [ "$elapsed" -lt "$max_tenths" ]; do
    if is_drive_empty; then
      return 0
    fi
    sleep 0.3
    elapsed=$((elapsed + 3))
  done
  is_drive_empty
}

kill_pid_graceful() {
  local pid="${1:-}" comm="" base="" i
  case "$pid" in
    ''|*[!0-9]*) return 0 ;;
  esac
  if [ "$pid" = "1" ] || [ "$pid" = "$$" ] || [ "$pid" = "$PPID" ]; then
    return 0
  fi
  kill -0 "$pid" 2>/dev/null || return 0
  comm="$(ps -p "$pid" -o comm= 2>/dev/null || true)"
  base="$(basename "${comm:-}")"
  case "$base" in
    node|launchd|diskarbitrationd|WindowServer|loginwindow|sshd) return 0 ;;
  esac
  kill "$pid" 2>/dev/null || true
  for i in 1 2 3 4 5; do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.1
  done
  kill -9 "$pid" 2>/dev/null || true
}

raw_dev_of() {
  local d="$1"
  case "$d" in
    /dev/disk*) printf '/dev/rdisk%s\n' "${d#/dev/disk}" ;;
    *) printf '%s\n' "$d" ;;
  esac
}

stream_is_running() {
  if [ -f "$PID_FILE" ]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      printf '%s\n' "$pid"
      return 0
    fi
  fi
  return 1
}

cmd_status() {
  local dev rdev pid host cd_count dvd_count
  host="$(host_fqdn)"
  dev="$(detect_optical_dev)"
  rdev="${dev:+$(raw_dev_of "$dev")}"
  echo "=== Optical Drive ==="
  drutil status 2>/dev/null || echo "drutil unavailable"
  echo "Detected device: ${dev:-none} (raw: ${rdev:-none})"
  if [ -n "$dev" ]; then
    echo ""
    echo "=== Disc Probe ==="
    if lsdvd "$rdev" 2>/dev/null | head -n 15; then
      :
    elif cdparanoia -Q -d "$dev" 2>&1 | head -n 20; then
      :
    else
      echo "Could not probe disc tracks/titles automatically."
    fi
  fi
  echo ""
  echo "=== Live Stream ==="
  if pid="$(stream_is_running)"; then
    echo "RUNNING (pid=$pid)"
    [ -f "$STATE_FILE" ] && cat "$STATE_FILE"
  else
    echo "STOPPED"
  fi
  cd_count="$(find "$MEDIA_ROOT/CD" -type f \( -name '*.flac' -o -name '*.mp3' -o -name '*.wav' \) 2>/dev/null | wc -l | tr -d ' ')"
  dvd_count="$(find "$MEDIA_ROOT/DVD" -type f \( -name '*.VOB' -o -name '*.vob' -o -name '*.mp4' -o -name '*.mkv' \) 2>/dev/null | wc -l | tr -d ' ')"
  echo ""
  echo "=== Media Library ($MEDIA_ROOT) ==="
  echo "CD audio files: $cd_count | DVD video files: $dvd_count"
  echo "Cluster Media UI: http://${host}:${MEDIA_PORT}/"
  echo "Playlist URL:     http://${host}:${MEDIA_PORT}/playlist.m3u"
}

cmd_stop_stream() {
  local pid i _p="" args=""
  if pid="$(stream_is_running)"; then
    kill "$pid" 2>/dev/null || true
    for i in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.1
    done
    kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null || true
    echo "Stopped live media stream (pid=$pid)."
  else
    echo "No active live media stream."
  fi
  for _p in $(pgrep -x VLC 2>/dev/null || true); do
    [ -n "$_p" ] || continue
    args="$(ps -p "$_p" -o args= 2>/dev/null || true)"
    case "$args" in
      *"-I dummy"*)
        case "$args" in
          *dvdsimple://*|*cdda://*|*--http-port*|*/stream.ts*|*/stream.mp3*)
            kill_pid_graceful "$_p"
            echo "Stopped orphaned optical-stream VLC (pid=$_p)."
            ;;
        esac
        ;;
    esac
  done
  pkill -x crash_report_sender >/dev/null 2>&1 || true
  rm -rf "$PID_FILE" "$STATE_FILE" "$HLS_DIR"
}

cmd_stream_disc() {
  local kind=""
  local port="$STREAM_PORT_DEFAULT"
  local control_port="${STREAM_CONTROL_PORT:-8097}"
  local bitrate=2200
  local title=""
  local chapter=""
  local audio_lang="en"
  local transcode=0
  local start_time=0
  local stream_gen=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      cd|dvd) kind="$1"; shift ;;
      --port) port="${2:-$STREAM_PORT_DEFAULT}"; shift 2 ;;
      --control-port) control_port="${2:-8097}"; shift 2 ;;
      --bitrate) bitrate="${2:-2200}"; shift 2 ;;
      --title) title="${2:-}"; shift 2 ;;
      --chapter) chapter="${2:-}"; shift 2 ;;
      --audio-lang) audio_lang="${2:-en}"; shift 2 ;;
      --start-time) start_time="${2:-0}"; shift 2 ;;
      --transcode) transcode=1; shift ;;
      *) echo "Unknown option: $1" >&2; exit 1 ;;
    esac
  done
  case "$bitrate" in
    ''|*[!0-9]*) bitrate=2200 ;;
  esac
  case "$start_time" in
    ''|*[!0-9]*) start_time=0 ;;
  esac
  case "$chapter" in
    ''|*[!0-9]*) chapter="" ;;
  esac
  if [ -n "$chapter" ] && [ "$chapter" -le 0 ]; then
    chapter=""
  fi
  [ "$bitrate" -lt 800 ] && bitrate=800
  [ "$bitrate" -gt 6000 ] && bitrate=6000

  if [ ! -x "$VLC_BIN" ]; then
    echo "ERROR: VLC not found at $VLC_BIN" >&2
    exit 1
  fi

  local dev rdev host url mrl sout maxrate bufsize
  dev="$(detect_optical_dev)"
  if [ -z "$dev" ]; then
    echo "ERROR: No optical disc detected in drive. Insert a CD or DVD first." >&2
    exit 1
  fi
  rdev="$(raw_dev_of "$dev")"
  if [ -z "$kind" ]; then
    if lsdvd "$rdev" >/dev/null 2>&1; then
      kind="dvd"
    else
      kind="cd"
    fi
  fi

  cmd_stop_stream >/dev/null 2>&1 || true
  host="$(host_fqdn)"
  local -a extra_args=(--aout=dummy --vout=dummy --extraintf http --http-host 127.0.0.1 --http-port "$control_port" --http-password disc)
  if [ "$start_time" -gt 0 ]; then
    extra_args+=(--start-time="$start_time")
  fi
  if [ "$kind" = "dvd" ]; then
    if [ -z "$title" ]; then
      title="$(lsdvd "$rdev" 2>/dev/null | awk '/Longest track:/ {print $3; exit}' || true)"
      title="${title:-1}"
    fi
    if [ -n "$chapter" ]; then
      mrl="dvdsimple://${rdev}#${title}:${chapter}"
    else
      mrl="dvdsimple://${rdev}#${title}"
    fi
    extra_args+=(--audio-language="$audio_lang" --no-sout-spu --no-sout-all --sout-avcodec-strict=-2 --disc-caching=1000 --sout-mux-caching=1000)
    if [ "$transcode" -eq 1 ]; then
      rm -rf "$HLS_DIR"
      mkdir -p "$HLS_DIR"
      stream_gen="$(date +%s)-$$"
      maxrate=$((bitrate * 125 / 100))
      bufsize=$((bitrate * 2))
      sout="#transcode{vcodec=h264,vb=${bitrate},fps=29.97,venc=x264{preset=ultrafast,tune=zerolatency,profile=baseline,keyint=30,min-keyint=30,scenecut=0,vbv-maxrate=${maxrate},vbv-bufsize=${bufsize}},acodec=mp3,ab=192,channels=2,samplerate=48000}:duplicate{dst=std{access=http,mux=ts,dst=0.0.0.0:${port}/stream.ts},dst=std{access=livehttp{seglen=1,delsegs=true,numsegs=12,index=${HLS_DIR}/stream.m3u8,index-url=s${stream_gen}-########.ts},mux=ts{use-key-frames},dst=${HLS_DIR}/s${stream_gen}-########.ts}}"
    else
      sout="#standard{access=http,mux=ts,dst=0.0.0.0:${port}/stream.ts}"
    fi
    url="http://${host}:${port}/stream.ts"
  else
    mrl="cdda://${rdev}"
    sout="#transcode{acodec=mp3,ab=320}:standard{access=http,mux=raw,dst=0.0.0.0:${port}/stream.mp3}"
    url="http://${host}:${port}/stream.mp3"
  fi

  nohup "$VLC_BIN" -I dummy --no-video-title-show ${extra_args[@]+"${extra_args[@]}"} "$mrl" --sout "$sout" </dev/null >"$STREAM_LOG" 2>&1 &
  local vlc_pid=$!
  echo "$vlc_pid" > "$PID_FILE"
  cat > "$STATE_FILE" <<EOF
PID=$vlc_pid
TYPE=$kind
DEVICE=$rdev
TITLE=${title:-}
CHAPTER=${chapter:-}
AUDIO_LANG=${audio_lang:-}
TRANSCODE=$transcode
BITRATE=${bitrate}
START_TIME=${start_time}
PORT=$port
CONTROL_PORT=${control_port}
URL=$url
HLS_DIR=${HLS_DIR}
HLS_GEN=${stream_gen:-}
STARTED=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
EOF
  sleep 0.25
  if ! kill -0 "$vlc_pid" 2>/dev/null; then
    echo "ERROR: VLC stream failed to stay running. Log:" >&2
    tail -n 20 "$STREAM_LOG" >&2 || true
    rm -f "$PID_FILE" "$STATE_FILE"
    exit 1
  fi
  echo "Streaming $kind from $rdev (title=${title:-n/a}, transcode=$transcode, pid=$vlc_pid)"
  echo "Stream URL: $url"
}

cmd_rip_cd() {
  local fmt="flac"
  local album="CD-$(date +%Y%m%d-%H%M%S)"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --format) fmt="${2:-flac}"; shift 2 ;;
      --name) album="${2:-$album}"; shift 2 ;;
      *) echo "Unknown option: $1" >&2; exit 1 ;;
    esac
  done
  album="$(printf '%s' "$album" | tr -cd 'a-zA-Z0-9._ -' | tr ' ' '_')"
  [ -n "$album" ] || album="CD-$(date +%Y%m%d-%H%M%S)"

  local dev out_dir host
  dev="$(detect_optical_dev)"
  if [ -z "$dev" ]; then
    echo "ERROR: No audio CD detected in drive." >&2
    exit 1
  fi

  out_dir="$MEDIA_ROOT/CD/$album"
  mkdir -p "$out_dir"
  cd "$out_dir"
  echo "=== Ripping Audio CD from $dev into $out_dir (format=$fmt) ==="
  cdparanoia -B -d "$dev"

  if [ "$fmt" = "flac" ]; then
    for w in *.wav; do
      [ -f "$w" ] || continue
      flac --best --delete-input-file "$w"
    done
  elif [ "$fmt" = "mp3" ]; then
    for w in *.wav; do
      [ -f "$w" ] || continue
      lame -V 0 "$w" "${w%.wav}.mp3" && rm -f "$w"
    done
  fi

  host="$(host_fqdn)"
  : > "$out_dir/playlist.m3u"
  echo "#EXTM3U" >> "$out_dir/playlist.m3u"
  for f in "$out_dir"/*; do
    [ -f "$f" ] || continue
    case "$f" in
      *.flac|*.mp3|*.wav)
        echo "http://${host}:${MEDIA_PORT}/media/CD/${album}/$(basename "$f")" >> "$out_dir/playlist.m3u"
        ;;
    esac
  done
  echo "CD rip complete: $out_dir"
  echo "Playlist: http://${host}:${MEDIA_PORT}/media/CD/${album}/playlist.m3u"
}

cmd_rip_dvd() {
  local title="DVD-$(date +%Y%m%d-%H%M%S)"
  local mode="-F"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --name) title="${2:-$title}"; shift 2 ;;
      --mirror) mode="-M"; shift ;;
      *) echo "Unknown option: $1" >&2; exit 1 ;;
    esac
  done
  title="$(printf '%s' "$title" | tr -cd 'a-zA-Z0-9._ -' | tr ' ' '_')"
  [ -n "$title" ] || title="DVD-$(date +%Y%m%d-%H%M%S)"

  local dev rdev out_dir host
  dev="$(detect_optical_dev)"
  if [ -z "$dev" ]; then
    echo "ERROR: No DVD detected in drive." >&2
    exit 1
  fi
  rdev="$(raw_dev_of "$dev")"
  out_dir="$MEDIA_ROOT/DVD/$title"
  mkdir -p "$out_dir"
  echo "=== Ripping DVD from $rdev into $out_dir (mode=$mode) ==="
  dvdbackup "$mode" -i "$rdev" -o "$out_dir" -n "$title"

  host="$(host_fqdn)"
  : > "$out_dir/playlist.m3u"
  echo "#EXTM3U" >> "$out_dir/playlist.m3u"
  find "$out_dir" -type f \( -name '*.VOB' -o -name '*.vob' \) | sort | while IFS= read -r vob; do
    local rel="${vob#$MEDIA_ROOT/}"
    echo "http://${host}:${MEDIA_PORT}/media/${rel}" >> "$out_dir/playlist.m3u"
  done
  echo "DVD rip complete: $out_dir"
  echo "Playlist: http://${host}:${MEDIA_PORT}/media/DVD/${title}/playlist.m3u"
}

kill_known_optical_holders() {
  local dev="${1:-}" mnt="${2:-}" ppid="" _p="" args="" _b="" pid="" i
  cmd_stop_stream >/dev/null 2>&1 || true

  if [ -f "$PLAYER_PID_FILE" ]; then
    ppid="$(cat "$PLAYER_PID_FILE" 2>/dev/null || true)"
    if [ -n "$ppid" ]; then
      kill_pid_graceful "$ppid"
    fi
    rm -f "$PLAYER_PID_FILE"
  fi

  for _p in $(pgrep -x VLC 2>/dev/null || true); do
    args="$(ps -p "$_p" -o args= 2>/dev/null || true)"
    case "$args" in
      *dvdsimple*|*cdda*|*/dev/rdisk*|*/dev/disk*|*/Volumes/*)
        kill_pid_graceful "$_p"
        ;;
      *)
        if [ -n "$mnt" ] && printf '%s\n' "$args" | grep -Fq "$mnt"; then
          kill_pid_graceful "$_p"
        fi
        ;;
    esac
  done

  for _p in $(pgrep -x "DVD Player" 2>/dev/null || true); do
    kill_pid_graceful "$_p"
  done

  for _b in lsdvd dvdbackup cdparanoia flac lame HandBrakeCLI makemkvcon crash_report_sender; do
    pkill -x "$_b" >/dev/null 2>&1 || true
  done
  sleep 0.2
  for _b in lsdvd dvdbackup cdparanoia flac lame HandBrakeCLI makemkvcon crash_report_sender; do
    pkill -9 -x "$_b" >/dev/null 2>&1 || true
  done

  # Reap any orphaned lsof processes stuck scanning optical disk devices
  local lsof_cmd=""
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    line="${line#"${line%%[![:space:]]*}"}"
    pid="${line%%[[:space:]]*}"
    args="${line#"$pid"}"
    args="${args#"${args%%[![:space:]]*}"}"
    case "$pid" in
      ''|*[!0-9]*) continue ;;
    esac
    lsof_cmd="${args%%[[:space:]]*}"
    case "$(basename "${lsof_cmd:-}")" in
      lsof)
        case "$args" in
          */dev/disk*|*/dev/rdisk*)
            if [ "$pid" != "$$" ] && [ "$pid" != "$PPID" ]; then
              kill -9 "$pid" 2>/dev/null || true
            fi
            ;;
        esac
        ;;
    esac
  done < <(ps -eo pid=,args= 2>/dev/null || true)
}

release_optical_holders() {
  local dev="${1:-}" mnt="${2:-}" rdev="" line="" pid="" comm="" base="" pid_csv="" cur_pid="" val="" matched=""
  local -a cand_pids=()
  local -a hit_pids=()
  local run_user="${USER:-}"

  kill_known_optical_holders "$dev" "$mnt"

  [ -n "$dev" ] && rdev="$(raw_dev_of "$dev")"
  [ -n "$run_user" ] || run_user="$(id -un 2>/dev/null || true)"

  # Build a scoped candidate PID list — never call unscoped global lsof on OS X 10.9.5
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    line="${line#"${line%%[![:space:]]*}"}"
    pid="${line%%[[:space:]]*}"
    comm="${line#"$pid"}"
    comm="${comm#"${comm%%[![:space:]]*}"}"
    case "$pid" in
      ''|*[!0-9]*) continue ;;
    esac
    if [ "$pid" = "1" ] || [ "$pid" = "$$" ] || [ "$pid" = "$PPID" ]; then
      continue
    fi
    base="$(basename "${comm:-}")"
    case "$base" in
      node|Finder|launchd|diskarbitrationd|WindowServer|loginwindow|sshd|bash|sh)
        continue
        ;;
      VLC|"DVD Player"|iTunes|"QuickTime Player"|mpv|ffmpeg|ffprobe|HandBrake|HandBrakeCLI|MakeMKV|makemkvcon|lsdvd|dvdbackup|cdparanoia|Preview|mdworker)
        cand_pids+=("$pid")
        ;;
    esac
  done < <(
    if [ -n "$run_user" ]; then
      ps -u "$run_user" -o pid=,comm= 2>/dev/null || ps -eo pid=,comm= 2>/dev/null || true
    else
      ps -eo pid=,comm= 2>/dev/null || true
    fi
  )

  if [ "${#cand_pids[@]}" -gt 0 ]; then
    pid_csv=""
    for pid in "${cand_pids[@]}"; do
      if [ -z "$pid_csv" ]; then
        pid_csv="$pid"
      else
        pid_csv="${pid_csv},${pid}"
      fi
    done

    while IFS= read -r line; do
      [ -n "$line" ] || continue
      case "$line" in
        p*)
          cur_pid="${line#p}"
          ;;
        n*)
          val="${line#n}"
          matched=0
          if [ -n "$dev" ]; then
            case "$val" in
              "$dev"|"$dev"s[0-9]*) matched=1 ;;
            esac
          fi
          if [ "$matched" -eq 0 ] && [ -n "$rdev" ] && [ "$rdev" != "$dev" ]; then
            case "$val" in
              "$rdev"|"$rdev"s[0-9]*) matched=1 ;;
            esac
          fi
          if [ "$matched" -eq 0 ] && [ -n "$mnt" ]; then
            case "$val" in
              "$mnt"|"$mnt"/*) matched=1 ;;
            esac
          fi
          if [ "$matched" -eq 1 ] && [ -n "$cur_pid" ]; then
            hit_pids+=("$cur_pid")
          fi
          ;;
      esac
    done < <(run_with_timeout 2 lsof -n -P -F pn -p "$pid_csv" 2>/dev/null || true)

    if [ "${#hit_pids[@]}" -gt 0 ]; then
      local -a uniq_pids=()
      while IFS= read -r pid; do
        [ -n "$pid" ] && uniq_pids+=("$pid")
      done < <(printf '%s\n' "${hit_pids[@]}" | sort -u)
      if [ "${#uniq_pids[@]}" -gt 0 ]; then
        for pid in "${uniq_pids[@]}"; do
          kill_pid_graceful "$pid"
        done
      fi
    fi
  fi
}

cmd_eject() {
  local dev="" rdev="" mnt=""

  dev="$(detect_optical_dev)"
  rdev="${dev:+$(raw_dev_of "$dev")}"
  mnt="$(detect_optical_mount "$dev")"

  kill_known_optical_holders "$dev" "$mnt"

  if [ -z "$dev" ] && is_drive_empty; then
    echo "Optical drive is already empty."
    exit 0
  fi

  release_optical_holders "$dev" "$mnt"

  # Stage 1: Clean unmount + diskutil eject
  [ -n "$mnt" ] && run_with_timeout 5 diskutil unmount force "$mnt" 2>&1 || true
  if [ -n "$dev" ]; then
    run_with_timeout 5 diskutil unmountDisk force "$dev" 2>&1 || true
    run_with_timeout 8 diskutil eject "$dev" 2>&1 || true
  else
    run_with_timeout 8 drutil tray eject 2>&1 || run_with_timeout 8 drutil eject 2>&1 || true
  fi
  if wait_for_drive_empty 30; then
    echo "Disc ejected cleanly."
    exit 0
  fi

  # Stage 2: Re-release holders + hdiutil detach -force + drutil tray eject
  dev="$(detect_optical_dev)"
  mnt="$(detect_optical_mount "$dev")"
  release_optical_holders "$dev" "$mnt"
  [ -n "$mnt" ] && run_with_timeout 5 diskutil unmount force "$mnt" 2>&1 || true
  if [ -n "$dev" ]; then
    run_with_timeout 5 diskutil unmountDisk force "$dev" 2>&1 || true
    run_with_timeout 6 hdiutil detach -force "$dev" 2>&1 || true
  fi
  run_with_timeout 8 drutil tray eject 2>&1 || run_with_timeout 8 drutil eject 2>&1 || true
  if wait_for_drive_empty 35; then
    echo "Disc ejected cleanly (force detach + drutil)."
    exit 0
  fi

  # Stage 3: Final fallback (umount -f + hdiutil eject -force + diskutil eject + drutil eject)
  dev="$(detect_optical_dev)"
  mnt="$(detect_optical_mount "$dev")"
  release_optical_holders "$dev" "$mnt"
  [ -n "$mnt" ] && run_with_timeout 4 umount -f "$mnt" 2>&1 || true
  if [ -n "$dev" ]; then
    run_with_timeout 5 diskutil unmountDisk force "$dev" 2>&1 || true
    run_with_timeout 6 hdiutil eject -force "$dev" 2>&1 || true
    run_with_timeout 6 diskutil eject "$dev" 2>&1 || true
  fi
  run_with_timeout 8 drutil eject 2>&1 || true
  if wait_for_drive_empty 40; then
    echo "Disc ejected cleanly (fallback recovery)."
    exit 0
  fi

  echo "ERROR: Optical disc still present after eject attempt." >&2
  run_with_timeout 3 drutil status 2>&1 || true
  exit 1
}

usage() {
  cat <<EOF
Usage: mac-media <command> [options]

Commands:
  status                                  Show SuperDrive status, disc info, live stream & library counts
  rip-cd [--format flac|mp3|wav] [--name ALBUM]   Rip audio CD tracks to ~/MediaRips/CD/
  rip-dvd [--name TITLE] [--mirror]       Rip DVD main feature (or full mirror) to ~/MediaRips/DVD/
  stream-disc [cd|dvd] [--title N] [--transcode] [--port 8096]
                                          Stream inserted disc live over HTTP via VLC
  stop-stream                             Stop active VLC disc stream
  eject                                   Stop stream (if running) and eject optical disc
EOF
}

SUB="${1:-status}"
shift || true
case "$SUB" in
  status) cmd_status "$@" ;;
  rip-cd) cmd_rip_cd "$@" ;;
  rip-dvd) cmd_rip_dvd "$@" ;;
  stream-disc) cmd_stream_disc "$@" ;;
  stop-stream) cmd_stop_stream "$@" ;;
  eject) cmd_eject "$@" ;;
  -h|--help|help) usage ;;
  *) echo "Unknown command: $SUB" >&2; usage >&2; exit 1 ;;
esac
