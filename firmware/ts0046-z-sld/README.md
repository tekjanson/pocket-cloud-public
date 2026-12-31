# TS0046-z-SlD Custom Firmware (`v1.0.09`)

Custom firmware patch and wake-triggered OTA watcher for the Slacky-DIY
`TS0046-z-SlD` 6-button Zigbee remotes (`_TZ3000_iszegwpd` `TS0046` hardware
converted to `Slacky-DIY`).

This build is generic across every button endpoint configured in `toggle` mode
(`switch_type = toggle`, `switch_actions = toggle`) — there is no room- or
floor-specific hardcoding. The same binary powers the downstairs remotes
(`downstairs button`, `foyer remote`, `Remote-1` through `Remote-4`) and
upgrades the upstairs remotes (`Remote-5`, `Remote-6`) in place with zero
re-pairing and zero lost bindings.

## `v1.0.09` UX Mapping (`toggle` mode)

| Gesture | Action | Notes |
|---|---|---|
| **Single push** | `ZCL_CMD_ONOFF_TOGGLE` immediately, then `MoveToLevel(254, 5, with_on_off=false)` after 150 ms | Lights toggling ON go to 100%; lights toggling OFF stay OFF |
| **Double push** | `MoveToLevelWithOnOff(127, 5, with_on_off=true)` | Turns the group/bound light ON at 50% (half light, 0.5 s transition) |
| **Hold (>=500 ms)** | `ZCL_CMD_ONOFF_OFF` + 150 ms LED blink | Brute-force OFF restore regardless of bulb state |
| **4× quick taps (same button)** | `app_setPollRate(TIMEOUT_5MIN, 5)` + 2 s solid LED | Opens a 5-minute wake window for configuration or OTA |

Endpoints set to other modes (for example `multifunction` for Media Room / Lock
All Doors, or `brightness_level_up`/`down`) retain their standard Slacky-DIY
behavior (with the same 5-minute 4×-tap wake window).

> **Note:** On `Remote-5`, EP 3 (`brightness_level_up`) and EP 4
> (`brightness_level_down`) are not in `toggle` mode, so they keep dimming
> behavior unless changed to `toggle` in Zigbee2MQTT.

## Upstream & Staged OTA Artifact

- **Upstream source:** `Slacky-DIY/tuya_battery_switch_ts004x_zed` (base `v1.0.07`)
- **Patch file:** [`v1.0.09.patch`](./v1.0.09.patch) (`src/app_button.c`, `src/app_level.c`, `src/include/app_level.h`, `src/include/version_cfg.h`)
- **Binaries are intentionally not committed to git.** The compiled OTA image is staged on `<z2m-host>`:
  - Path: `$HOME/home-server/z2m_data/ota/6565-0226-10093001-tuya_battery_switch_ts004x_zed.zigbee` (170,866 bytes)
  - SHA-256: `061b137204ea4daccf7cc117db9d4404445099f803bf1c361785aa31ea586e23`
  - OTA header: `mfr=0x6565`, `imgType=0x0226`, `fileVer=0x10093001` (`269037569`), string `'Slacky-DIY OTA'`
  - Referenced by `$HOME/home-server/z2m_data/ota_override_index.json` with `"force": true`
  - `zigbee2mqtt` has `ota.disable_automatic_update_check: true`, so an MQTT watcher triggers updates on wake.

## Running the Auto-OTA Watcher on `<z2m-host>`

```bash
ssh <z2m-host> 'docker exec -i zigbee2mqtt sh -c "cat > /app/data/ota/ota-upstairs-v1009.py && chmod +x /app/data/ota/ota-upstairs-v1009.py"' < firmware/ts0046-z-sld/ota-watcher.py
ssh <z2m-host> '
  nohup python3 -u $HOME/home-server/z2m_data/ota/ota-upstairs-v1009.py \
    --targets Remote-5 Remote-6 \
    --target-version 269037569 \
    --timeout-hours 24 \
    > /tmp/ota-upstairs-v1009.log 2>&1 < /dev/null & echo $! > /tmp/ota-upstairs-v1009.pid
'
```

To check progress:

```bash
ssh <z2m-host> 'ps -p $(cat /tmp/ota-upstairs-v1009.pid) -o pid,etime,cmd; tail -n 30 /tmp/ota-upstairs-v1009.log'
```

## Waking an Upstairs Remote for Immediate OTA

The watcher ignores retained MQTT messages (`mosquitto_sub -R`), so it fires
only on a fresh live wake/report event:

1. Tap the **same button 4 times quickly** (`<0.5 s` between clicks), then stop.
2. Wait for the LED to glow **solid for ~2 seconds** (do not tap a 5th time).
3. The watcher publishes `{"id": "<target>"}` to
   `zigbee2mqtt/bridge/request/device/ota_update/update` within milliseconds.
4. Leave the remote undisturbed until `OTA_COMPLETE` is logged (~15–30 minutes
   depending on link quality). No re-pairing is required for `v1.0.07 -> v1.0.09`.
