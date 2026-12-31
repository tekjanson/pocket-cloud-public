#!/usr/bin/env python3
"""Wake-triggered Zigbee2MQTT OTA watcher for TS0046-z-SlD remotes.

Uses only the Python 3 standard library and shells out to `docker exec mqtt
mosquitto_sub/mosquitto_pub` and `docker exec zigbee2mqtt` on your MQTT/Zigbee2MQTT host.
"""

import argparse
import json
import select
import subprocess
import sys
import time


DEFAULT_TARGET_VERSION = 269037569  # 0x10093001 (v1.0.09)
DEFAULT_TARGET_BUILD_ID = "v1.0.09"
RESPONSE_TOPIC = "zigbee2mqtt/bridge/response/device/ota_update/update"


def log(msg):
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{ts}] {msg}", flush=True)


def pub(topic, payload):
    r = subprocess.run(
        ["docker", "exec", "mqtt", "mosquitto_pub", "-t", topic, "-m", json.dumps(payload)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if r.returncode != 0:
        log(f"PUB_ERR topic={topic} err={r.stderr.strip()}")
        return False
    return True


def load_initial_status(targets, target_version, target_build_id):
    """Return (done, updating, ieee_to_name, last_seen_map) from Zigbee2MQTT state."""
    done = set()
    updating = set()
    ieee_to_name = {}
    last_seen_map = {}
    target_set = set(targets)

    # Read configuration.yaml + state.json + database.db inside zigbee2mqtt container
    # so this works regardless of host bind-mount file permissions.
    script = r"""
const fs = require("fs");
let state = {};
try { state = JSON.parse(fs.readFileSync("/app/data/state.json", "utf8")); } catch {}
const names = {};
try {
  const cfg = fs.readFileSync("/app/data/configuration.yaml", "utf8");
  let cur = null;
  for (const l of cfg.split("\n")) {
    const m1 = l.match(/^\s+'(0x[0-9a-f]+)':/i);
    if (m1) cur = m1[1];
    const m2 = l.match(/^\s+friendly_name:\s*(.+)$/);
    if (m2 && cur) names[m2[1].replace(/^['"]|['"]$/g, "")] = cur;
  }
} catch {}
const db = {};
try {
  for (const line of fs.readFileSync("/app/data/database.db", "utf8").split("\n")) {
    if (!line.trim()) continue;
    const d = JSON.parse(line);
    db[d.ieeeAddr] = d.swBuildId || null;
  }
} catch {}
console.log(JSON.stringify({ state, names, db }));
"""
    r = subprocess.run(
        ["docker", "exec", "zigbee2mqtt", "node", "-e", script],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if r.returncode != 0:
        log(f"INIT_STATE_WARN rc={r.returncode} err={r.stderr.strip()}")
        return done, updating, ieee_to_name, last_seen_map

    try:
        info = json.loads(r.stdout)
    except json.JSONDecodeError as exc:
        log(f"INIT_STATE_PARSE_WARN err={exc}")
        return done, updating, ieee_to_name, last_seen_map

    state = info.get("state") or {}
    names = info.get("names") or {}
    db = info.get("db") or {}

    for t in targets:
        if t not in target_set:
            continue
        ieee = names.get(t)
        if ieee:
            ieee_to_name[ieee] = t
        st = state.get(ieee) if ieee else None
        if not st:
            st = state.get(t)
        upd = (st or {}).get("update") or {}
        installed = upd.get("installed_version")
        upd_state = upd.get("state")
        sw = db.get(ieee) if ieee else None
        last_seen_map[t] = (st or {}).get("last_seen")

        if upd_state == "updating":
            updating.add(t)
            log(f"INIT_STATE target={t} ieee={ieee} sw={sw} update_state=updating pct={upd.get('progress')} last_seen={last_seen_map[t]}")
        elif (installed == target_version and upd_state == "idle") or (
            sw == target_build_id and upd_state != "updating"
        ):
            done.add(t)
            log(f"INIT_ALREADY_DONE target={t} ieee={ieee} sw={sw} installed_version={installed} state={upd_state} last_seen={last_seen_map[t]}")
        else:
            log(f"INIT_PENDING target={t} ieee={ieee} sw={sw} installed_version={installed} state={upd_state} last_seen={last_seen_map[t]}")

    return done, updating, ieee_to_name, last_seen_map


def build_topic_map(remaining):
    """Map exact subscribed topic strings -> (kind, target)."""
    topic_map = {RESPONSE_TOPIC: ("response", None)}
    for t in remaining:
        topic_map[f"zigbee2mqtt/{t}"] = ("state", t)
    return topic_map


def parse_mosquitto_line(line, topic_keys):
    """Safely split `mosquitto_sub -v` output even when topic names contain spaces."""
    line = line.rstrip("\r\n")
    if not line:
        return None, None
    for key in topic_keys:
        prefix = key + " "
        if line.startswith(prefix):
            return key, line[len(prefix):]
    return None, None


def start_subscriber(topics):
    cmd = ["docker", "exec", "mqtt", "mosquitto_sub", "-v", "-R"]
    for t in topics:
        cmd.extend(["-t", t])
    return subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )


def main():
    parser = argparse.ArgumentParser(description="Auto-trigger Z2M OTA when targets wake up.")
    parser.add_argument("--targets", nargs="+", default=["Remote-5", "Remote-6"], help="Z2M friendly names")
    parser.add_argument("--target-version", type=int, default=DEFAULT_TARGET_VERSION, help="OTA file_version integer")
    parser.add_argument("--target-build-id", default=DEFAULT_TARGET_BUILD_ID, help="Expected swBuildId string")
    parser.add_argument("--timeout-hours", type=float, default=24.0, help="Max runtime in hours")
    parser.add_argument("--retry-cooldown", type=float, default=15.0, help="Seconds between retries per target")
    parser.add_argument("--pending-timeout", type=float, default=90.0, help="Seconds before clearing stale trigger slot")
    parser.add_argument("--max-concurrent", type=int, default=2, help="Max concurrent OTA transfers")
    args = parser.parse_args()

    targets = list(dict.fromkeys(args.targets))
    done, initial_updating, ieee_to_name, last_seen_map = load_initial_status(
        targets, args.target_version, args.target_build_id
    )
    remaining = [t for t in targets if t not in done]

    if not remaining:
        log(f"ALL_ALREADY_DONE targets={targets} target_version={args.target_version}")
        return 0

    in_progress = {t: (t in initial_updating) for t in remaining}
    pending_trigger = {}
    last_trigger = {}
    last_pct = {}

    deadline = time.time() + args.timeout_hours * 3600.0
    watcher = None
    topic_map = build_topic_map(remaining)
    # Match longest topic first so `.../action` beats `...`
    topic_keys = sorted(topic_map.keys(), key=len, reverse=True)

    log(
        f"WATCHING_OTA targets={remaining} done={sorted(done)} "
        f"in_progress={[t for t, v in in_progress.items() if v]} "
        f"target_version={args.target_version} max_concurrent={args.max_concurrent} "
        f"timeout_hours={args.timeout_hours}"
    )

    try:
        while time.time() < deadline:
            remaining = [t for t in targets if t not in done]
            if not remaining:
                log(f"ALL_COMPLETE targets={targets}")
                return 0

            now = time.time()
            # Clear stale pending trigger slots so failures never wedge concurrency.
            for t in list(pending_trigger.keys()):
                if not in_progress.get(t) and now - pending_trigger[t] >= args.pending_timeout:
                    log(f"PENDING_TIMEOUT_CLEAR target={t} elapsed={int(now - pending_trigger[t])}s")
                    pending_trigger.pop(t, None)

            if watcher is None or watcher.poll() is not None:
                if watcher is not None:
                    err_out = ""
                    try:
                        err_out = watcher.stderr.read().strip()
                    except Exception:
                        pass
                    log(f"WATCHER_EXITED rc={watcher.returncode} err={err_out}; reconnecting in 3s")
                    time.sleep(3)
                topic_map = build_topic_map(remaining)
                topic_keys = sorted(topic_map.keys(), key=len, reverse=True)
                watcher = start_subscriber(topic_keys)
                log(f"SUBSCRIBED topics={topic_keys}")

            readable, _, _ = select.select([watcher.stdout], [], [], 5.0)
            if not readable:
                continue

            line = watcher.stdout.readline()
            if not line:
                continue

            topic, raw_payload = parse_mosquitto_line(line, topic_keys)
            if topic is None:
                continue

            kind, target = topic_map[topic]
            now = time.time()

            if kind == "response":
                try:
                    resp = json.loads(raw_payload)
                except json.JSONDecodeError:
                    continue
                data = resp.get("data") or {}
                raw_id = data.get("id")
                resp_id = ieee_to_name.get(raw_id, raw_id) if raw_id else None
                status = resp.get("status")
                err_msg = resp.get("error") or ""
                if not resp_id and err_msg:
                    for t in targets:
                        if f"'{t}'" in err_msg:
                            resp_id = t
                            break
                if not resp_id or resp_id not in targets:
                    continue
                if status == "error":
                    log(f"OTA_ERROR target={resp_id} err={err_msg}")
                    in_progress[resp_id] = False
                    pending_trigger.pop(resp_id, None)
                elif status == "ok":
                    to_info = data.get("to") or {}
                    to_sw = to_info.get("software_build_id")
                    to_fv = to_info.get("file_version")
                    if to_sw == args.target_build_id or to_fv == args.target_version:
                        done.add(resp_id)
                        in_progress[resp_id] = False
                        pending_trigger.pop(resp_id, None)
                        log(f"OTA_COMPLETE_RESP target={resp_id} sw={to_sw} file_version={to_fv}")
                    else:
                        log(f"OTA_OK_RESP target={resp_id} to={to_info}")
                continue

            # Device state topic
            if target in done:
                continue

            try:
                payload_obj = json.loads(raw_payload)
            except json.JSONDecodeError:
                continue

            if not isinstance(payload_obj, dict):
                continue

            upd = payload_obj.get("update") or {}
            upd_state = upd.get("state")
            installed = upd.get("installed_version")
            if upd_state == "updating":
                in_progress[target] = True
                pending_trigger.pop(target, None)
                pct = upd.get("progress")
                rem = upd.get("remaining")
                if pct != last_pct.get(target):
                    last_pct[target] = pct
                    log(f"OTA_PROGRESS target={target} pct={pct} rem={rem}s")
                continue
            if installed == args.target_version and upd_state == "idle":
                done.add(target)
                in_progress[target] = False
                pending_trigger.pop(target, None)
                log(f"OTA_COMPLETE target={target} version={installed}")
                continue

            # Ignore Z2M status/error republishes that carry a stale last_seen timestamp.
            msg_last_seen = payload_obj.get("last_seen")
            if not msg_last_seen or msg_last_seen == last_seen_map.get(target):
                continue
            last_seen_map[target] = msg_last_seen

            # Ignore button-press events (single press sleeps immediately, and tap #1
            # of a 4-tap wake is followed ~1s later by a non-action battery report that
            # opens the 20-second poll window).
            if payload_obj.get("action"):
                continue

            if in_progress.get(target):
                continue

            active_slots = {
                t for t in targets
                if t not in done and (in_progress.get(t) or t in pending_trigger)
            }
            if len(active_slots) >= args.max_concurrent and target not in active_slots:
                log(f"OTA_SLOT_BUSY target={target} active={sorted(active_slots)}")
                continue

            if now - last_trigger.get(target, 0.0) < args.retry_cooldown:
                continue

            if pub("zigbee2mqtt/bridge/request/device/ota_update/update", {"id": target}):
                last_trigger[target] = now
                pending_trigger[target] = now
                log(f"TRIGGERED_OTA target={target} reason=wake last_seen={msg_last_seen}")

        log(f"TIMEOUT_REACHED remaining={[t for t in targets if t not in done]}")
        return 0
    finally:
        if watcher is not None and watcher.poll() is None:
            watcher.terminate()
            try:
                watcher.wait(timeout=3)
            except subprocess.TimeoutExpired:
                watcher.kill()


if __name__ == "__main__":
    sys.exit(main())
