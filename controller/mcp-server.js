#!/usr/bin/env node
"use strict";

const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const readline = require("readline");
const { REPO_ROOT, getNode, loadInventory, nodeRequest } = require("./lib/cluster");
const { loadSiteConfig } = require("../shared/app-kit/site-config");
const { getFleetStatus, dispatchWorkload, broadcastCommand, deployDirectoryToNodes, cleanupCluster } = require("./lib/ops");
const { loadCatalog, loadVersionHistory, listClusterApps, deployCatalogApp, bumpAppVersion, appAction, setAppEnv } = require("./lib/apps");
const { updateCluster } = require("./lib/updater");
const { syncCluster, runDoctor } = require("./lib/doctor");
const { verifyCluster } = require("./lib/verify");
const { getGraphStore, syncGraph, callMediaApi, callSoundCasterApi, callHomeHubApi, executeCachedAction } = require("./lib/graph");
const { listGamepadTargets, getGamepadStatus, routeGamepad, setGamepadMode, pairGamepad, testGamepad, deployGamepad } = require("./lib/gamepad");

const RESOURCES = [
  {
    uri: "pocketcloud://graph/summary",
    name: "Pocket Cloud Knowledge Graph Summary",
    description: "Live summary of cluster hosts, active singletons, apps, smart-home rooms/devices, media targets, and cached actions.",
    mimeType: "application/json",
  },
  {
    uri: "pocketcloud://graph/actions",
    name: "Pocket Cloud Cached Agentic Actions",
    description: "Verified builtin and learned agentic action recipes with live graph freshness status.",
    mimeType: "application/json",
  },
];

const TOOLS = [
  {
    name: "cluster_status",
    description: "Get live telemetry, Tailscale/LAN IPs, CPU/RAM/disk, battery, services, and ClusterBridge status for all nodes or a single node.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string", description: "Optional node ID to filter" },
        role: { type: "string", description: "Optional role tag to filter" },
      },
    },
  },
  {
    name: "node_exec",
    description: "Execute a shell command inside Termux on a specific Android node (uses Tailscale, LAN mDNS, or Bluetooth relay automatically).",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string" },
        command: { type: "string" },
        cwd: { type: "string" },
        timeoutMs: { type: "number" },
        async: { type: "boolean" },
      },
      required: ["nodeId", "command"],
    },
  },
  {
    name: "cluster_broadcast",
    description: "Execute a command across all cluster nodes (or all nodes matching a role) in parallel.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        role: { type: "string" },
        timeoutMs: { type: "number" },
      },
      required: ["command"],
    },
  },
  {
    name: "cluster_dispatch",
    description: "Pick the healthiest Android node (most available RAM, lowest load, coolest battery) and execute a workload on it.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        role: { type: "string" },
        cwd: { type: "string" },
        timeoutMs: { type: "number" },
        async: { type: "boolean" },
      },
      required: ["command"],
    },
  },
  {
    name: "node_service",
    description: "List, start, stop, restart, enable, disable, create, or delete runit services on a node.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string" },
        action: { type: "string", enum: ["list", "start", "stop", "restart", "enable", "disable", "status", "create", "delete"] },
        name: { type: "string" },
        command: { type: "string", description: "Required for action=create" },
        workdir: { type: "string" },
        enable: { type: "boolean" },
      },
      required: ["nodeId", "action"],
    },
  },
  {
    name: "node_logs",
    description: "Fetch recent svlogd log lines for a runit service on a node.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string" },
        service: { type: "string" },
        lines: { type: "number" },
      },
      required: ["nodeId", "service"],
    },
  },
  {
    name: "node_files",
    description: "List directories, read files, write files, or delete files inside a node's Termux HOME.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string" },
        action: { type: "string", enum: ["get", "put", "delete"] },
        path: { type: "string" },
        content: { type: "string" },
        encoding: { type: "string", enum: ["utf8", "base64"] },
        mode: { type: "string" },
      },
      required: ["nodeId", "action", "path"],
    },
  },
  {
    name: "node_deploy",
    description: "Package and deploy a local project directory to one or all Android nodes and register it as a supervised runit service.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Node ID or 'all'" },
        localDir: { type: "string" },
        appName: { type: "string" },
        command: { type: "string" },
        port: { type: "number" },
        npmInstall: { type: "boolean" },
        pipInstall: { type: "boolean" },
      },
      required: ["target", "localDir", "appName", "command"],
    },
  },
  {
    name: "cluster_update",
    description: "Push atomic zero-USB remote updates (agent, mdns, boot, watchdog, bridge, apt) to one node or rolling across all nodes.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string", description: "Node ID or 'all'" },
        role: { type: "string" },
        components: { type: "array", items: { type: "string" } },
        continueOnError: { type: "boolean" },
      },
    },
  },
  {
    name: "node_hardware",
    description: "Control Android phone hardware via Termux:API and Tailscale intents (locate, torch, vibrate, tts, camera, sensors, wifi-scan, tailscale).",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string" },
        action: { type: "string", enum: ["locate", "torch", "vibrate", "tts", "notification", "wifi-scan", "sensors", "camera", "wakelock", "tailscale"] },
        params: { type: "object" },
      },
      required: ["nodeId", "action"],
    },
  },
  {
    name: "node_android",
    description: "Control Android OS, installed apps, Accessibility UI tree/taps/swipes, and Device Owner actions via ClusterBridge.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string" },
        action: { type: "string", enum: ["info", "apps", "launch", "ui_tree", "ui_click", "ui_tap", "ui_swipe", "ui_text", "ui_action", "reboot"] },
        params: { type: "object" },
      },
      required: ["nodeId", "action"],
    },
  },
  {
    name: "bt_mesh",
    description: "Inspect Bluetooth mesh peers, trigger BLE scan, send peer messages, or relay HTTP commands to Wi-Fi-offline nodes over Bluetooth.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string" },
        action: { type: "string", enum: ["peers", "inbox", "scan", "ping", "send", "relay"] },
        params: { type: "object" },
      },
      required: ["nodeId", "action"],
    },
  },
  {
    name: "device_preflight",
    description: "Read-only ADB inspection of a USB-connected Android phone before onboarding (ABI, OS, accounts, Device Owner eligibility, warnings, suggested node ID).",
    inputSchema: {
      type: "object",
      properties: {
        serial: { type: "string", description: "Optional ADB device serial" },
      },
    },
  },
  {
    name: "device_scrub",
    description: "Inspect (dry-run default) or deeply scrub non-cluster 3rd-party apps, user storage, and personal data/accounts/Wi-Fi history on a USB-connected Android phone (always protects Tailscale, Termux suite, and ClusterBridge).",
    inputSchema: {
      type: "object",
      properties: {
        serial: { type: "string", description: "Optional ADB device serial" },
        apply: { type: "boolean", description: "Execute uninstalls/wipes when true (default false dry-run)" },
        wipeStorage: { type: "boolean", description: "Clear personal user folders under /storage/self/primary (preserves Termux/ClusterBridge/Tailscale)" },
        wipePersonal: { type: "boolean", description: "Clear personal system apps, SMS/MMS/calls, non-active Wi-Fi history, backup manager, and set cluster device name" },
        nodeId: { type: "string", description: "Optional cluster node ID to set as device_name and bluetooth_name when wipePersonal=true" },
        openAccounts: { type: "boolean", description: "Open Settings -> Accounts on screen after apply if signed-in accounts remain" },
        keep: { type: "array", items: { type: "string" }, description: "Extra package names to protect in addition to cluster defaults" },
      },
    },
  },
  {
    name: "cluster_sync",
    description: "Sync live node IPs and versions into inventory/nodes.json, ~/.ssh/config, and every phone's ~/.cluster/peers.json.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "cluster_doctor",
    description: "Diagnose cluster drift, stopped services, HA VIP issues, or BT mesh issues; set fix=true to automatically self-heal.",
    inputSchema: {
      type: "object",
      properties: {
        fix: { type: "boolean", description: "Automatically heal safe drift/outages" },
        nodeId: { type: "string", description: "Optional single node ID" },
      },
    },
  },
  {
    name: "cluster_verify",
    description: "Run deterministic end-to-end cluster verification checks (node health, auth, Pocket Cloud HA UI, watchdog, MCP, optional BT & live HA failover).",
    inputSchema: {
      type: "object",
      properties: {
        bt: { type: "boolean", description: "Verify live phone-to-phone Bluetooth mesh" },
        failover: { type: "boolean", description: "Verify live pocket-cloud.local HA failover & recovery" },
        checkGit: { type: "boolean", description: "Verify git status exposes no secrets (default true)" },
      },
    },
  },
  {
    name: "cluster_apps",
    description:
      "List both cluster-hosted apps and auto-discovered Docker containers on compute nodes, deploy catalog apps (auto-incrementing patch semver by default), bump versions, start/stop/restart services or Docker containers, and manage rollback/remove/env for hosted apps.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "catalog", "history", "deploy", "bump", "start", "stop", "restart", "rollback", "remove", "set_env"],
        },
        appName: { type: "string", description: "App name (e.g. waymark, or 'all' for action=bump)" },
        target: { type: "string", description: "Node ID or 'all'" },
        env: { type: "object", description: "Key-value env overrides for deploy or set_env" },
        bump: {
          type: "string",
          enum: ["patch", "minor", "major", "none"],
          description: "Semver increment level for action=deploy or action=bump (default: patch)",
        },
        noBump: { type: "boolean", description: "Set true to skip auto-incrementing version on deploy" },
        version: { type: "string", description: "Optional explicit X.Y.Z semver version override" },
        purgeFiles: { type: "boolean", description: "Remove app files when action=remove" },
      },
      required: ["action"],
    },
  },
  {
    name: "cluster_energy",
    description: "Read live Zigbee2MQTT energy telemetry (Cluster Power Watts, Voltage, Current, kWh, cost, history), trigger MQTT refresh, or update broker config.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["status", "refresh", "config"] },
        host: { type: "string", description: "MQTT broker IP/host (default from cluster/site config)" },
        port: { type: "number", description: "MQTT broker port (default 1883)" },
        topic: { type: "string", description: "Zigbee2MQTT topic (default zigbee2mqtt/cluster-power)" },
        ratePerKwh: { type: "number", description: "Electricity rate $/kWh" },
      },
    },
  },
  {
    name: "cluster_cleanup",
    description: "Safely reap leaked termux-api child processes and prune safe caches (.npm, .cache, stale temp files, rotated svlogd archives) across all nodes or one node.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string", description: "Target node ID or 'all' (default 'all')" },
        includePrevBackups: { type: "boolean", description: "Also remove ~/apps/*.prev rollback directories" },
      },
    },
  },
  {
    name: "cluster_agy",
    description: "Interact with the Shared AGY Core (Antigravity CLI hosted on cluster workstations): check host availability/models/workspaces/sessions, ask a turn and stream the response, or manage the headless worker queue.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "info",
            "harnesses",
            "set_harness",
            "models",
            "usage",
            "workspaces",
            "sessions",
            "ask",
            "queue_list",
            "queue_add",
            "queue_cancel",
            "route",
            "threads",
            "active_thread",
            "handoff",
          ],
        },
        harness: { type: "string", description: "Target agent harness ID (agy, claude, codex, auto) for action=set_harness or models" },
        refresh: { type: "boolean", description: "Bypass cache and fetch fresh data (for models or usage)" },
        prompt: { type: "string", description: "Prompt text for action=ask, queue_add, or route" },
        title: { type: "string", description: "Optional title for session or queue job" },
        workspace: { type: "string", description: "Workspace folder name or path inside home directory" },
        model: { type: "string", description: "AGY model ID (e.g. gemini-pro-orchestrator-neon)" },
        mode: { type: "string", enum: ["auto", "plan", "safe"] },
        sessionId: { type: "string", description: "Existing Pocket Cloud AGY session ID to resume" },
        threadId: { type: "string", description: "Unified AI Context Router thread ID" },
        surface: { type: "string", description: "Source surface for action=route (default: mcp)" },
        targetSurface: { type: "string", description: "Target surface for action=handoff (e.g. even-ai, pocket-call, web-agy)" },
        handoffMode: { type: "string", enum: ["attach", "fork_with_capsule"], description: "Handoff mode for action=handoff" },
        sessionPolicy: { type: "string", description: "Session routing policy for action=route" },
        format: { type: "string", description: "Output contract format for action=route or handoff" },
        jobId: { type: "string", description: "Queue job ID for queue_cancel" },
      },
      required: ["action"],
    },
  },
  {
    name: "cluster_guardian",
    description: "Inspect or run the Pocket Cloud AI Self-Healing Guardian pipeline (health history, Society of Cogs absent-node grace lifecycle, autonomous diagnosis/healing, and sweep audit journal).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "run", "history", "runs", "config", "accept_absent", "reset_cog"],
        },
        dryRun: { type: "boolean", description: "When action=run, analyze & propose actions without executing mutations" },
        mode: { type: "string", enum: ["auto", "dry-run", "off"], description: "When action=config, set Guardian scheduler mode" },
        absenceGraceMinutes: { type: "number", description: "Minutes an offline node stays missing_transient before transitioning to absent_accepted" },
        model: { type: "string", description: "AGY model override for Guardian sweeps" },
        nodeId: { type: "string", description: "Target node ID for accept_absent or reset_cog" },
        reason: { type: "string", description: "Optional operator reason for accept_absent" },
        limit: { type: "number", description: "Max history snapshots or sweep runs to return" },
      },
      required: ["action"],
    },
  },
  {
    name: "cluster_mqtt_profile",
    description: "Inspect continuous MQTT traffic recordings and AI-ready human usage behavioral profiles (rooms, daily rhythms, routines, causal button->light chains, appliance sessions, anomalies, and AGY synthesis).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "profile", "ai_context", "events", "messages", "topics", "anomalies", "zigbee", "synthesize"],
          description: "Action to perform (default: ai_context)",
        },
        days: { type: "number", description: "Analysis window in days (1-180, default 7)" },
        budget: { type: "string", enum: ["compact", "standard", "deep"], description: "Markdown detail budget for ai_context" },
        room: { type: "string", description: "Optional room ID filter" },
        device: { type: "string", description: "Optional device friendly name filter" },
        topic: { type: "string", description: "Optional exact topic filter for messages" },
        q: { type: "string", description: "Optional search query" },
        limit: { type: "number", description: "Max rows to return (default 50)" },
        model: { type: "string", description: "Optional AGY model ID for action=synthesize" },
      },
    },
  },
  {
    name: "cluster_graph",
    description:
      "Query, traverse, impact-analyze, and execute cached agentic actions on the Pocket Cloud & Smart Home Systems Knowledge Graph (hosts, singletons, apps, rooms, Z2M devices, media targets, MQTT topics).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "summary",
            "sync",
            "query",
            "neighbors",
            "impact",
            "code_status",
            "code_index",
            "code_search",
            "code_file",
            "code_impact",
            "code_audit",
            "actions",
            "resolve",
            "record",
            "run",
            "audit",
            "proposals",
            "accept_proposal",
            "dismiss_proposal",
            "curate",
            "versions",
            "growth",
            "context_sync",
            "context_sync_status",
            "discourse_subgraphs",
            "capabilities",
            "explore_combos",
            "combo_benchmark",
            "combo_feedback",
          ],
          description: "Graph operation (default: summary)",
        },
        limit: { type: "number", description: "Max items for action=query or action=growth" },
        nodeId: { type: "string", description: "Node ID or label for neighbors/impact/curate (e.g. 'host:node-android-1', 'device:cluster_power', 'kodi:media-box-1')" },
        filePath: { type: "string", description: "Repo-relative file path for action=code_file" },
        target: { type: "string", description: "File, symbol, route, SQLite table, or owner ID for action=code_impact" },
        type: { type: "string", description: "Optional node type filter for action=query" },
        query: { type: "string", description: "Search query for action=query or action=actions" },
        room: { type: "string", description: "Optional room ID filter for action=query" },
        host: { type: "string", description: "Optional host ID filter for action=query" },
        depth: { type: "number", description: "Traversal depth for action=neighbors (1-4)" },
        intent: { type: "string", description: "Natural-language intent or actionId for resolve/run (e.g. 'play dvd upstairs')" },
        actionId: { type: "string", description: "Exact cached action ID for resolve/run" },
        params: { type: "object", description: "Explicit parameters for action=resolve or action=run" },
        recipe: { type: "object", description: "Action recipe { id, title, aliases, keywords, safetyLevel, graphBindings, steps } for action=record" },
        proposalId: { type: "string", description: "Proposal ID for action=accept_proposal or dismiss_proposal" },
        optionIndex: { type: "number", description: "0-based option index for action=accept_proposal (default 0)" },
        patch: { type: "object", description: "Curation patch { roomId, verified, label, aliases, notes, criticalWarning } for action=curate" },
        edge: { type: "object", description: "Custom edge { from, to, type } for action=curate" },
        live: { type: "boolean", description: "Whether action=sync fetches live fleet/home/disc/profiler state (default true)" },
        dryRun: { type: "boolean", description: "Resolve & preview steps without executing for action=run" },
        force: { type: "boolean", description: "Force rewrite of unchanged Drive docs/sheets for action=context_sync" },
        includeDocs: { type: "boolean", description: "Sync the 5 compact Google Docs for action=context_sync (default true)" },
        includeSheets: { type: "boolean", description: "Sync the 3 Waymark sheets for action=context_sync (default true)" },
        confirmCritical: { type: "boolean", description: "Explicitly confirm critical-plug actions (cluster-power, freezer, EV charger, workstation power)" },
      },
    },
  },
  {
    name: "cluster_media",
    description:
      "Control unified cluster media & Disc Caster (MacBook SuperDrive DVD/CD casting, Kodi TVs, VLC desktop, Android Bridge, browser player, durable resume & room-to-room handoff).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "sessions", "progress", "targets", "play", "control", "switch_target", "clear_progress", "eject"],
          description: "Media operation (default: status)",
        },
        target: { type: "string", description: "Target ID e.g. kodi:media-box-1, kodi:media-box-2, vlc:mac-host-1, browser:web" },
        source: { type: "string", enum: ["disc", "file"], description: "Media source type for action=play" },
        fileRel: { type: "string", description: "Relative library file path when source=file" },
        title: { type: ["number", "string"], description: "Optional DVD title number" },
        resume: { type: ["string", "number"], description: "Resume mode ('auto', 'restart', or numeric seconds)" },
        startAtSec: { type: "number", description: "Explicit seek start time in seconds" },
        command: { type: "string", description: "Playback control command for action=control (pause, resume, toggle, stop, seek, volume, mute, chapter, quality)" },
        sessionId: { type: "string", description: "Optional active media session ID" },
        value: { type: ["string", "number"], description: "Command value (e.g. seconds for seek, 0-100 for volume)" },
        mediaId: { type: "string", description: "Deterministic mediaId for action=clear_progress" },
      },
    },
  },
  {
    name: "cluster_sound",
    description:
      "Control whole-house Google Cast speakers & multi-room groups via Sound Caster (discover, play music/radio/chimes, volume, mute, pause/stop, switch rooms, and local TTS announcements).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "speakers", "discover", "play", "control", "volume", "mute", "stop", "switch_target", "announce", "intercoms", "intercom_create", "intercom_delete", "library", "presets"],
          description: "Sound Caster operation (default: status)",
        },
        target: { type: "string", description: "Cast target ID or friendly name (e.g. cast:group-all, cast:kitchen-display, 'Kitchen display')" },
        targetA: { type: "string", description: "Speaker A ID or name for action=intercom_create" },
        targetB: { type: "string", description: "Speaker B ID or name for action=intercom_create" },
        name: { type: "string", description: "Optional intercom pair name for action=intercom_create" },
        channelId: { type: "string", description: "Intercom channel ID for action=intercom_delete" },
        trackId: { type: "string", description: "Local library track ID for action=play" },
        presetId: { type: "string", description: "Radio/sound preset ID for action=play" },
        url: { type: "string", description: "Direct http(s) audio stream URL for action=play" },
        tone: { type: "string", description: "Built-in local chime or noise (pa, doorbell, dinner, bedtime, pink, brown)" },
        title: { type: "string", description: "Optional display title for URL playback" },
        text: { type: "string", description: "Speech text for action=announce" },
        chime: { type: "string", description: "Chime prefix for announce (pa, doorbell, dinner, bedtime, none)" },
        command: { type: "string", description: "Control command when action=control (pause, resume, stop, seek, volume, mute, next, prev)" },
        value: { type: ["string", "number"], description: "Value for volume (0-100) or seek (seconds)" },
        volume: { type: "number", description: "Optional volume level (0-100)" },
        muted: { type: "boolean", description: "Mute toggle boolean for action=mute" },
      },
    },
  },
  {
    name: "cluster_home",
    description:
      "Inspect and control Home Hub smart home rooms, Zigbee2MQTT lights/switches/locks, Google Mesh WiFi & network optimization, Home Assistant devices/entities (Govee strips, climate, water heaters, appliances), and Frigate cameras (enforces confirmation guard on critical power plugs).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["overview", "rooms", "room", "devices", "ha_devices", "control", "ha_service", "lock_all", "media", "wifi", "wifi_refresh", "wifi_discover"],
          description: "Home Hub operation (default: overview)",
        },
        room: { type: "string", description: "Room ID or name (e.g. kitchen, sitting_room, bedroom, office, foyer, basement, hot_tub)" },
        device: { type: "string", description: "Device friendly name or HA entity ID for control/devices filter" },
        state: { type: "string", description: "Target state for action=control (ON, OFF, TOGGLE, LOCK, UNLOCK, OPEN, CLOSE, etc.)" },
        brightness: { type: "number", description: "Optional brightness (1-254) for lights" },
        colorTemp: { type: "number", description: "Optional mired color_temp for lights" },
        color: { type: "string", description: "Optional light color name (e.g. green, red, blue) or #rrggbb hex" },
        rgbColor: { type: "array", items: { type: "number" }, description: "Optional [r, g, b] color array (0-255)" },
        temperature: { type: "number", description: "Optional target temperature for climate or water_heater" },
        hvacMode: { type: "string", description: "Optional HVAC mode for climate (heat, cool, heat_cool, off)" },
        operationMode: { type: "string", description: "Optional operation mode for water_heater (heat_pump, hybrid, electric, eco, off)" },
        source: { type: "string", enum: ["z2m", "ha"], description: "Optional explicit device source filter or routing override" },
        integration: { type: "string", description: "Optional HA integration domain filter (e.g. govee_light_local, yolink, nest, aosmith)" },
        domain: { type: "string", description: "Optional entity domain filter or HA service domain for action=ha_service" },
        service: { type: "string", description: "HA service name for action=ha_service (e.g. turn_on, set_temperature)" },
        serviceData: { type: "object", description: "Optional service payload for action=ha_service" },
        confirmCritical: { type: "boolean", description: "Must be true to turn OFF or TOGGLE critical power plugs (cluster-power, freezer, EV charger, workstation power)" },
      },
    },
  },
  {
    name: "cluster_gamepad",
    description:
      "Inspect, pair, route, test, and deploy the Pocket Cloud Stadia Bluetooth Gamepad Router across the RetroPie/Sunshine stream host and Pi media boxes.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "targets", "route", "mode", "pair", "test", "deploy"],
          description: "Gamepad operation (default: status)",
        },
        target: { type: "string", description: "Target node ID for route/test (e.g. game-host-1, media-box-1, media-box-2)" },
        mode: { type: "string", enum: ["auto", "manual"], description: "Routing mode for action=mode ('auto' follows active gaming/streaming; 'manual' pins target)" },
        node: { type: "string", description: "Receiver node ID for pair/deploy" },
        timeoutSec: { type: "number", description: "Optional BLE pairing scan timeout in seconds (default 30)" },
      },
    },
  },
  {
    name: "cluster_agents",
    description:
      "Manage Pocket Cloud Agent Studio triggers (schedule, http-poll, webhook), MQTT-driven autonomous agents (agy/http/mqtt/pipeline), blueprint packs (e.g. slop-ai-channel-pack), run logs, and cadence metrics.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "status",
            "list_triggers",
            "create_trigger",
            "fire_trigger",
            "list_agents",
            "create_agent",
            "run_agent",
            "publish_event",
            "list_runs",
            "metrics",
            "install_blueprint",
          ],
          description: "Agent Studio operation (default: status)",
        },
        id: { type: "string", description: "Trigger, agent, or blueprint ID" },
        topic: { type: "string", description: "MQTT topic for publish_event" },
        payload: { type: "object", description: "JSON payload for trigger, agent, or publish_event" },
        channel: { type: "string", description: "Metrics channel filter (default: all)" },
        windowHours: { type: "number", description: "Metrics time window in hours" },
        limit: { type: "number", description: "Result limit for list_runs/metrics" },
        enableImmediately: { type: "boolean", description: "Enable blueprint triggers/agents on install (default: false)" },
        accountId: { type: "string", description: "YouTube account ID for slop-ai-channel-pack" },
      },
    },
  },
  {
    name: "cluster_cad",
    description:
      "List, inspect, create, edit, and build parametric 3D CAD models in Pocket Cloud CAD Studio (build123d -> STL/STEP/GLB + 4-view preview.png).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "get", "create", "update", "build"],
          description: "CAD Studio operation (default: list)",
        },
        projectId: { type: "string", description: "Project ID (e.g. tablet-wall-mount)" },
        title: { type: "string", description: "Project title for create/update" },
        description: { type: "string", description: "Project description" },
        params: { type: "object", description: "Parametric dimensions/settings dictionary" },
        code: { type: "string", description: "Python build123d script (model.py)" },
        note: { type: "string", description: "Revision note for action=build" },
      },
    },
  },
  {
    name: "cluster_video",
    description:
      "Create, inspect, render, collect watch feedback, re-roll voice takes, and publish YouTube drafts in Pocket Cloud Video Studio (with local GPU voice cloning).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "status",
            "list",
            "get",
            "create",
            "update_storyboard",
            "build",
            "audit",
            "qa",
            "reroll_scene",
            "add_feedback",
            "revise",
            "voices",
            "packaging",
            "truth",
            "render_thumbnail",
            "publish_youtube",
            "update_youtube",
            "sync_workbench",
            "daily_config",
            "daily_research",
            "daily_run",
            "benchmark_status",
            "benchmark_config",
            "benchmark_run",
            "benchmark_report",
            "benchmark_rules",
            "benchmark_graph",
            "github_config",
            "github_inspect",
            "github_run",
            "github_watch_add",
            "github_watch_remove",
            "github_watch_check",
            "colab_status",
            "colab_connect",
            "colab_exchange_code",
            "colab_render",
            "colab_stop",
            "series_status",
            "series_create",
            "cel_series_status",
            "cel_series_create",
            "cel_series_reroll_beat",
            "burner_status",
            "burner_config",
            "burner_start",
            "burner_stop",
            "burner_spin",
            "burner_queue_add",
            "burner_queue_remove",
            "motion_ref_search",
            "motion_ref_list",
            "motion_ref_import",
            "motion_fit_evaluate",
            "motion_fit_optimize",
            "motion_fit_approve",
            "motion_fit_render_compare",
          ],
          description: "Video Studio operation (default: list)",
        },
        projectId: { type: "string", description: "Project ID" },
        title: { type: "string", description: "Video title / topic for create or daily_research/daily_run" },
        ramble: { type: "string", description: "Raw ramble / talking points for create" },
        format: { type: "string", enum: ["16:9", "9:16"], description: "Video aspect ratio" },
        formats: { type: "array", items: { type: "string", enum: ["9:16", "16:9"] }, description: "Target formats for daily_config / daily_run" },
        voiceId: { type: "string", description: "Cloned or Kokoro voice ID" },
        voiceMode: { type: "string", enum: ["cloned", "kokoro"], description: "Voice synthesis backend" },
        accountId: { type: "string", description: "Target YouTube account ID (defaults to Video Studio default account)" },
        dailyConfig: { type: "object", description: "Config patch for daily_config / benchmark_config" },
        burnerConfig: { type: "object", description: "Config patch for burner_config" },
        queries: { type: "array", items: { type: "string" }, description: "Search queries for benchmark_run" },
        githubConfig: { type: "object", description: "Config patch for github_config (mode, formats, accountId, privacyStatus, autoPublish, watchlist)" },
        repo: { type: "string", description: "GitHub repository slug or URL (owner/repo or https://github.com/owner/repo) for github_*" },
        repos: { type: "array", items: { type: "string" }, description: "Multiple GitHub repos for github_inspect / github_run (digest mode)" },
        mode: { type: "string", enum: ["overview", "changelog", "coach", "digest"], description: "GitHub video mode" },
        fromRef: { type: "string", description: "Base tag/commit ref for GitHub changelog compare" },
        toRef: { type: "string", description: "Head tag/branch ref for GitHub changelog compare" },
        focus: { type: "string", description: "Optional learning/coaching focus for GitHub video" },
        dryRun: { type: "boolean", description: "Run internet/GitHub inspection only without creating/building videos (for daily_run/github_run)" },
        storyboard: { type: "object", description: "Full storyboard.json payload for update_storyboard" },
        quality: { type: "string", enum: ["draft", "final"], description: "Render preset (draft=720p, final=1080p)" },
        revision: { type: "string", description: "Target build revision (e.g. v14) for action=audit or action=qa" },
        sampleCount: { type: "integer", description: "Number of stratified random timestamps to sample (1-24) for action=qa" },
        seed: { type: "string", description: "Optional deterministic PRNG seed for action=qa" },
        pipeFeedback: { type: "boolean", description: "Pipe QA failures into project feedback queue (default true for action=qa)" },
        includeWarnings: { type: "boolean", description: "Also pipe QA warnings into feedback queue for action=qa" },
        launchAgent: { type: "boolean", description: "Launch multimodal AGY visual QA agent ('bullshit detector') for action=qa" },
        autoRevise: { type: "boolean", description: "Automatically trigger AGY revision if QA finds open issues" },
        sceneId: { type: "string", description: "Target scene ID for reroll_scene, cel_series_reroll_beat, or add_feedback" },
        premiseId: { type: "string", description: "Premise ID for cel_series_create" },
        beatPatch: { type: "object", description: "Beat override fields for cel_series_reroll_beat" },
        timestampSec: { type: "number", description: "Video timestamp in seconds for add_feedback" },
        note: { type: "string", description: "Feedback text or build note" },
        description: { type: "string", description: "Video description override for update_youtube" },
        tags: { type: "array", items: { type: "string" }, description: "YouTube tags for update_youtube" },
        hashtags: { type: "array", items: { type: "string" }, description: "YouTube hashtags for update_youtube" },
        blogUrl: { type: "string", description: "Canonical public blog URL for update_youtube" },
        repoUrl: { type: "string", description: "Canonical public GitHub repo URL for update_youtube" },
        relatedVideoUrl: { type: "string", description: "Related YouTube video/Short URL for update_youtube" },
        rerenderThumbnail: { type: "boolean", description: "Re-render thumbnail.png before updating YouTube metadata" },
        force: { type: "boolean", description: "Override pre-publish packaging hard gate on publish_youtube or force re-render on colab_render" },
        gpu: { type: "string", enum: ["G4", "H100", "A100", "L4", "T4"], description: "Colab GPU accelerator for colab_render" },
        engine: { type: "string", enum: ["ltx2-i2v", "ltx2-t2v", "wan22-i2v", "ltx-i2v", "wan-i2v", "ltx-t2v", "wan-t2v"], description: "Colab video generation engine for colab_render" },
        codeOrUrl: { type: "string", description: "Google OAuth code or callback URL for colab_exchange_code" },
        keepSession: { type: "boolean", description: "Keep Colab VM running after colab_render completes" },
        privacyStatus: { type: "string", enum: ["public", "unlisted", "private"], description: "YouTube upload privacy (daily_run defaults to public; regular publish defaults to unlisted)" },
        refId: { type: "string", description: "Motion reference clip ID for motion_fit_*" },
        actorId: { type: "string", description: "StageKit actor ID for motion_fit_*" },
        query: { type: "string", description: "Search query for motion_ref_search" },
        creature: { type: "string", description: "Creature/character name for motion_ref_search / motion_ref_import" },
        actionName: { type: "string", description: "Target motion action (e.g. trot, jump, flap) for motion_ref_search / motion_ref_import" },
        clipUrl: { type: "string", description: "Direct or YouTube video URL for motion_ref_import" },
        maxIterations: { type: "integer", description: "Auto-Fit iteration budget (8-200) for motion_fit_optimize" },
        allowCadenceTune: { type: "boolean", description: "Allow optimizer to tune scene cadence FPS for motion_fit_optimize" },
        approve: { type: "boolean", description: "Automatically approve and apply winning fit for motion_fit_optimize" },
      },
    },
  },
  {
    name: "cluster_hud",
    description:
      "Render, update, toast-overlay, clear, or control the Even Realities G2 smart glasses HUD (apps/even-caster).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "display", "workflows", "activate_workflow", "create_workflow", "delete_workflow", "push", "channels", "render", "toast", "clear", "back", "profile", "preset", "ask", "pairing", "palace", "remember", "recap", "scribe", "comms"],
          description: "HUD / Display / Workflow / Mental Palace / AGY Comms operation (default: status)",
        },
        workflowId: { type: "string", description: "Workflow id for activate_workflow or delete_workflow (e.g. call, copilot, canvas)" },
        name: { type: "string", description: "Workflow name for create_workflow" },
        mode: { type: "string", enum: ["direct", "ambient", "passive"], description: "Workflow mode for create_workflow" },
        systemPrompt: { type: "string", description: "System prompt for create_workflow" },
        triggerPhrases: { type: "array", items: { type: "string" }, description: "Voice trigger phrases for create_workflow" },
        ttlSec: { type: "number", description: "Auto-clear TTL in seconds for display or create_workflow" },
        kind: {
          type: "string",
          enum: ["scene", "dashboard", "toast", "clear", "back", "preset", "channel", "wake", "sleep"],
          description: "Universal push kind for action=push (default: scene)",
        },
        channel: { type: "string", description: "Optional live HUD channel id (e.g. pocket-call, vision-lab)" },
        replace: { type: "boolean", description: "Replace active scene in-place without pushing history (action=push)" },
        activate: { type: "boolean", description: "Activate scene immediately on lenses (action=push)" },
        ifActiveChannel: { type: "boolean", description: "Only activate scene on lenses if channel is currently viewed" },
        wake: { type: "boolean", description: "Wake glasses display if Screen Off (action=push)" },
        alsoToast: { type: "object", description: "Optional toast overlay { title, body, priority, ttlMs } alongside scene push" },
        type: {
          type: "string",
          enum: ["card", "list", "stepper", "table", "visual", "blank"],
          description: "Scene type for action=render",
        },
        title: { type: "string", description: "Scene or toast title" },
        lines: { type: "array", items: { type: "string" }, description: "Short scannable lines (<=40 chars each)" },
        items: { type: "array", items: { type: "object" }, description: "List items [{ id, label, value, checked, confirm, action }]" },
        steps: { type: "array", items: { type: "object" }, description: "Stepper steps [{ title, text, timerSec }]" },
        columns: { type: "array", items: { type: "string" }, description: "Table column headers" },
        rows: { type: "array", items: { type: "array" }, description: "Table rows" },
        footer: { type: "string", description: "Optional footer hint" },
        pin: { type: "boolean", description: "Pin scene on lenses" },
        body: { type: "string", description: "Toast body or card text" },
        ttlMs: { type: "number", description: "Optional auto-expiry TTL in milliseconds" },
        priority: { type: "string", enum: ["normal", "high", "critical"], description: "Toast priority" },
        profile: { type: "string", enum: ["personal", "work", "home"], description: "Context profile for action=profile" },
        preset: { type: "string", description: "Preset name for action=preset (home-menu, palace, waymark, comms, status, home, checklist-demo, stepper-demo, pinout-demo, blank)" },
        prompt: { type: "string", description: "Natural language prompt for action=ask" },
        category: { type: "string", description: "Memory category for action=remember (Highlight, Commitment, Idea, Memory)" },
        tags: { type: "array", items: { type: "string" }, description: "Tags for action=remember" },
        active: { type: "boolean", description: "Scribe on/off state for action=scribe" },
        micSource: { type: "string", enum: ["glasses", "phone"], description: "Microphone source for action=scribe (default: glasses)" },
      },
    },
  },
  {
    name: "cluster_cmd",
    description:
      "Discover, resolve, dispatch, and inspect capabilities across the Universal Pocket Cloud Command Bus (Home Hub, BLE lights, Sound Caster, Disc Caster, Even Caster, Game Caster, Pocket Call, and cluster actions).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["catalog", "resolve", "dispatch", "history"],
          description: "Command bus operation (default: catalog)",
        },
        actionId: { type: "string", description: "Canonical action ID (e.g. home.group.control, lights.ble.set, sound.announce)" },
        intent: { type: "string", description: "Natural-language intent to resolve/dispatch" },
        params: { type: "object", description: "Action parameters object" },
        domain: { type: "string", description: "Filter catalog/history by domain (home, lights, sound, media, hud, gamepad, cluster)" },
        surface: { type: "string", description: "Source or filter surface (default: mcp)" },
        q: { type: "string", description: "Search query for action=catalog" },
        dryRun: { type: "boolean", description: "Validate/resolve without executing side effects" },
        confirmCritical: { type: "boolean", description: "Confirm execution of critical power/safety actions" },
        batch: { type: "array", items: { type: "object" }, description: "Optional batch of command payloads" },
        sequential: { type: "boolean", description: "Run batch sequentially instead of in parallel" },
        limit: { type: "number", description: "History limit for action=history (default: 30)" },
      },
    },
  },
];

async function runTool(name, args = {}) {
  if (name === "cluster_status") {
    return await getFleetStatus({ nodeId: args.nodeId, role: args.role });
  }
  if (name === "node_exec") {
    const r = await nodeRequest(
      args.nodeId,
      "POST",
      "/api/exec",
      {
        command: args.command,
        cwd: args.cwd,
        timeoutMs: args.timeoutMs,
        async: args.async,
      },
      { timeoutMs: Math.max((args.timeoutMs || 60000) + 5000, 15000) }
    );
    return r.data;
  }
  if (name === "cluster_broadcast") {
    return await broadcastCommand(args.command, { role: args.role, timeoutMs: args.timeoutMs });
  }
  if (name === "cluster_dispatch") {
    return await dispatchWorkload(args.command, {
      role: args.role,
      cwd: args.cwd,
      timeoutMs: args.timeoutMs,
      async: args.async,
    });
  }
  if (name === "node_service") {
    if (args.action === "list") {
      return (await nodeRequest(args.nodeId, "GET", "/api/services")).data;
    }
    if (args.action === "create") {
      return (
        await nodeRequest(args.nodeId, "POST", "/api/services", {
          name: args.name,
          command: args.command,
          workdir: args.workdir,
          enable: args.enable !== false,
        })
      ).data;
    }
    if (args.action === "delete") {
      return (await nodeRequest(args.nodeId, "DELETE", `/api/services/${encodeURIComponent(args.name)}`)).data;
    }
    return (
      await nodeRequest(
        args.nodeId,
        "POST",
        `/api/services/${encodeURIComponent(args.name)}/${encodeURIComponent(args.action)}`,
        {}
      )
    ).data;
  }
  if (name === "node_logs") {
    const lines = args.lines || 100;
    return (
      await nodeRequest(
        args.nodeId,
        "GET",
        `/api/services/${encodeURIComponent(args.service)}/logs?lines=${lines}`
      )
    ).data;
  }
  if (name === "node_files") {
    const q = `path=${encodeURIComponent(args.path)}${args.encoding ? `&encoding=${encodeURIComponent(args.encoding)}` : ""}`;
    if (args.action === "get") return (await nodeRequest(args.nodeId, "GET", `/api/files?${q}`)).data;
    if (args.action === "put") {
      return (
        await nodeRequest(args.nodeId, "PUT", `/api/files?${q}`, {
          content: args.content,
          encoding: args.encoding,
          mode: args.mode,
        })
      ).data;
    }
    if (args.action === "delete") return (await nodeRequest(args.nodeId, "DELETE", `/api/files?${q}`)).data;
  }
  if (name === "node_deploy") {
    return await deployDirectoryToNodes({
      target: args.target,
      localDir: args.localDir,
      appName: args.appName,
      command: args.command,
      port: args.port,
      npmInstall: Boolean(args.npmInstall),
      pipInstall: Boolean(args.pipInstall),
    });
  }
  if (name === "cluster_update") {
    return await updateCluster({
      nodeId: args.nodeId || "all",
      role: args.role || null,
      components: args.components || ["all"],
      continueOnError: Boolean(args.continueOnError),
    });
  }
  if (name === "node_hardware") {
    return (
      await nodeRequest(args.nodeId, "POST", `/api/hardware/${encodeURIComponent(args.action)}`, args.params || {})
    ).data;
  }
  if (name === "node_android") {
    const map = {
      info: ["GET", "/api/android/info"],
      apps: ["GET", "/api/android/apps"],
      launch: ["POST", "/api/android/apps/launch"],
      ui_tree: ["GET", "/api/android/ui/tree"],
      ui_click: ["POST", "/api/android/ui/click"],
      ui_tap: ["POST", "/api/android/ui/tap"],
      ui_swipe: ["POST", "/api/android/ui/swipe"],
      ui_text: ["POST", "/api/android/ui/text"],
      ui_action: ["POST", "/api/android/ui/action"],
      reboot: ["POST", "/api/android/admin/reboot"],
    };
    const spec = map[args.action];
    if (!spec) throw new Error(`Unknown android action: ${args.action}`);
    return (await nodeRequest(args.nodeId, spec[0], spec[1], spec[0] === "GET" ? null : args.params || {})).data;
  }
  if (name === "bt_mesh") {
    const method = args.action === "peers" || args.action === "inbox" ? "GET" : "POST";
    return (
      await nodeRequest(
        args.nodeId,
        method,
        `/api/bt/${encodeURIComponent(args.action)}`,
        method === "GET" ? null : args.params || {},
        { timeoutMs: 25000 }
      )
    ).data;
  }
  if (name === "device_preflight") {
    const scriptArgs = ["--json"];
    if (args.serial) scriptArgs.unshift("--serial", String(args.serial));
    const out = execFileSync(path.join(REPO_ROOT, "scripts", "preflight-device.sh"), scriptArgs, {
      encoding: "utf8",
      timeout: 15000,
    });
    return JSON.parse(out);
  }
  if (name === "device_scrub") {
    const scriptArgs = ["--json"];
    if (args.serial) scriptArgs.push("--serial", String(args.serial));
    if (args.apply) scriptArgs.push("--apply");
    if (args.wipeStorage) scriptArgs.push("--wipe-storage");
    if (args.wipePersonal) scriptArgs.push("--wipe-personal");
    if (args.nodeId) scriptArgs.push("--node-id", String(args.nodeId));
    if (args.openAccounts) scriptArgs.push("--open-accounts");
    if (Array.isArray(args.keep) && args.keep.length) {
      scriptArgs.push("--keep", args.keep.map((s) => String(s)).join(","));
    }
    const out = execFileSync(path.join(REPO_ROOT, "scripts", "scrub-device.sh"), scriptArgs, {
      encoding: "utf8",
      timeout: args.apply ? 180000 : 25000,
    });
    return JSON.parse(out);
  }
  if (name === "cluster_sync") {
    return await syncCluster();
  }
  if (name === "cluster_doctor") {
    return await runDoctor({ fix: Boolean(args.fix), nodeId: args.nodeId || null });
  }
  if (name === "cluster_verify") {
    return await verifyCluster({
      bt: Boolean(args.bt),
      failover: Boolean(args.failover),
      checkGit: args.checkGit !== false,
    });
  }
  if (name === "cluster_apps") {
    if (args.action === "catalog") return loadCatalog();
    if (args.action === "history") {
      const history = loadVersionHistory();
      if (args.appName) return history.apps[args.appName] || history.core[args.appName] || null;
      return history;
    }
    if (args.action === "list") return await listClusterApps();
    if (args.action === "bump") {
      const names = !args.appName || args.appName === "all" ? Object.keys(loadCatalog().apps || {}) : [args.appName];
      const results = names.map((n) =>
        bumpAppVersion(n, { bump: args.bump && args.bump !== "none" ? args.bump : "patch", version: args.version || null })
      );
      return names.length === 1 ? results[0] : { ok: true, results };
    }
    if (args.action === "deploy") {
      return await deployCatalogApp(args.appName, {
        target: args.target || "all",
        envOverrides: args.env || {},
        bump: args.bump || "patch",
        noBump: Boolean(args.noBump),
        version: args.version || null,
      });
    }
    if (args.action === "set_env") {
      return await setAppEnv(args.appName, args.env || {}, { target: args.target || "all", restart: true });
    }
    return await appAction(args.appName, args.action, {
      target: args.target || "all",
      purgeFiles: Boolean(args.purgeFiles),
    });
  }
  if (name === "cluster_energy") {
    const act = args.action || "status";
    if (act === "refresh") {
      const { getClusterConfig, loadInventory } = require("./lib/cluster");
      const tok = getClusterConfig().clusterToken;
      try {
        const res = await fetch("http://pocket-cloud.local:8080/api/energy/refresh", {
          method: "POST",
          headers: { "X-Cluster-Token": tok },
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) return await res.json();
      } catch {}
      const first = (loadInventory().nodes || [])[0];
      if (!first) throw new Error("No nodes available");
      return (await nodeRequest(first, "POST", "/api/energy/refresh", {})).data;
    }
    if (act === "config") {
      const { loadInventory } = require("./lib/cluster");
      const patch = {};
      if (args.host) patch.host = args.host;
      if (args.port) patch.port = args.port;
      if (args.topic) patch.topic = args.topic;
      if (args.ratePerKwh !== undefined) patch.ratePerKwh = args.ratePerKwh;
      const out = [];
      for (const n of loadInventory().nodes || []) {
        const r = await nodeRequest(n, "POST", "/api/energy/config", patch).catch((e) => ({ ok: false, data: { error: e.message } }));
        out.push({ nodeId: n.id, ok: r.ok, data: r.data });
      }
      return { ok: out.every((x) => x.ok), results: out };
    }
    const res = await fetch("http://pocket-cloud.local:8080/api/energy", { signal: AbortSignal.timeout(5000) });
    return await res.json();
  }
  if (name === "cluster_cleanup") {
    return await cleanupCluster({
      nodeId: args.nodeId || "all",
      includePrevBackups: args.includePrevBackups === true,
    });
  }
  if (name === "cluster_agy") {
    const { loadInventory, getNode, getClusterConfig } = require("./lib/cluster");
    const invNodes = loadInventory().nodes || [];
    const localHost = os.hostname();
    const hasAgyCap = (n) => Array.isArray(n.capabilities) && n.capabilities.includes("agy");
    const target =
      invNodes.find((n) => n.id === localHost && hasAgyCap(n)) ||
      invNodes.find((n) => n.platform !== "android" && hasAgyCap(n)) ||
      invNodes.find((n) => hasAgyCap(n)) ||
      invNodes.find((n) => Array.isArray(n.roles) && n.roles.includes("agy")) ||
      invNodes[0];
    if (!target) throw new Error("No cluster nodes found in inventory");

    const act = args.action || "info";
    if (act === "info") return (await nodeRequest(target, "GET", "/api/agy/info")).data;
    if (act === "harnesses") return (await nodeRequest(target, "GET", "/api/agy/harnesses")).data;
    if (act === "set_harness") {
      if (!args.harness) throw new Error("harness required for set_harness");
      return (await nodeRequest(target, "POST", "/api/agy/harness", { harness: args.harness })).data;
    }
    if (act === "models") {
      const qs = [];
      if (args.refresh) qs.push("refresh=1");
      if (args.harness) qs.push("harness=" + encodeURIComponent(args.harness));
      return (await nodeRequest(target, "GET", "/api/agy/models" + (qs.length ? "?" + qs.join("&") : ""))).data;
    }
    if (act === "usage") return (await nodeRequest(target, "GET", "/api/agy/usage" + (args.refresh ? "?refresh=1" : ""))).data;
    if (act === "workspaces") return (await nodeRequest(target, "GET", "/api/agy/workspaces")).data;
    if (act === "sessions") {
      const p = args.sessionId ? `/api/agy/sessions/${encodeURIComponent(args.sessionId)}` : "/api/agy/sessions";
      return (await nodeRequest(target, "GET", p)).data;
    }
    if (act === "queue_list") return (await nodeRequest(target, "GET", "/api/agy/queue")).data;
    if (act === "queue_cancel") {
      if (!args.jobId) throw new Error("jobId required for queue_cancel");
      return (await nodeRequest(target, "DELETE", `/api/agy/queue/${encodeURIComponent(args.jobId)}`)).data;
    }
    if (act === "queue_add") {
      if (!args.prompt) throw new Error("prompt required for queue_add");
      return (
        await nodeRequest(target, "POST", "/api/agy/queue", {
          title: args.title,
          prompt: args.prompt,
          workspace: args.workspace,
          model: args.model,
          mode: args.mode || "plan",
          source: "mcp",
        })
      ).data;
    }
    if (act === "ask") {
      if (!args.prompt) throw new Error("prompt required for ask");
      const started = await nodeRequest(target, "POST", "/api/agy/chat", {
        prompt: args.prompt,
        workspace: args.workspace,
        model: args.model,
        mode: args.mode || "auto",
        sessionId: args.sessionId || null,
        source: "mcp",
      });
      if (!started.ok || !started.data || !started.data.runId) {
        throw new Error(`Failed starting AGY run: ${JSON.stringify(started.data)}`);
      }
      const { runId, sessionId, hostNodeId } = started.data;
      const streamNode = (hostNodeId && getNode(hostNodeId)) || target;
      const streamHost = streamNode.lanIp || streamNode.mdnsHost || streamNode.tailscaleIp || "127.0.0.1";
      const streamPort = streamNode.agentPort || 8080;
      const { clusterToken } = getClusterConfig();
      const sRes = await fetch(`http://${streamHost}:${streamPort}/api/agy/stream/${encodeURIComponent(runId)}`, {
        headers: { "X-Cluster-Token": clusterToken },
        signal: AbortSignal.timeout(900000),
      });
      if (!sRes.ok || !sRes.body) throw new Error(`AGY stream failed (HTTP ${sRes.status})`);

      const reader = sRes.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let finalPayload = null;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let sep;
        while ((sep = buf.indexOf("\n\n")) >= 0) {
          const rawBlock = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          for (const line of rawBlock.split(/\r?\n/)) {
            if (!line.startsWith("data:")) continue;
            try {
              const ev = JSON.parse(line.slice(5).trim());
              if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") {
                finalPayload = ev;
              }
            } catch {}
          }
        }
      }
      const msg = (finalPayload && finalPayload.message) || {};
      return {
        ok: Boolean(finalPayload && finalPayload.type === "done"),
        runId,
        sessionId,
        conversationId: (finalPayload && finalPayload.conversationId) || null,
        response: msg.text || "",
        durationSec: msg.durationSec ?? null,
        error: (finalPayload && finalPayload.error) || msg.error || null,
      };
    }
    if (act === "threads") {
      const p = args.threadId ? `/api/ai/threads/${encodeURIComponent(args.threadId)}` : "/api/ai/threads";
      return (await nodeRequest(target, "GET", p)).data;
    }
    if (act === "active_thread") {
      if (args.threadId !== undefined) {
        return (await nodeRequest(target, "POST", "/api/ai/active-thread", { threadId: args.threadId || null })).data;
      }
      return (await nodeRequest(target, "GET", "/api/ai/active-thread")).data;
    }
    if (act === "handoff") {
      if (!args.threadId) throw new Error("threadId required for handoff");
      return (
        await nodeRequest(target, "POST", `/api/ai/threads/${encodeURIComponent(args.threadId)}/handoff`, {
          mode: args.handoffMode || "attach",
          targetSurface: args.targetSurface || "even-ai",
          ...(args.format ? { format: args.format } : {}),
          ...(args.prompt ? { prompt: args.prompt } : {}),
          ...(args.title ? { title: args.title } : {}),
          ...(args.workspace ? { workspace: args.workspace } : {}),
          ...(args.model ? { model: args.model } : {}),
          ...(args.mode ? { workerMode: args.mode } : {}),
        })
      ).data;
    }
    if (act === "route") {
      if (!args.prompt) throw new Error("prompt required for route");
      const routed = await nodeRequest(target, "POST", "/api/ai/route", {
        source: { surface: args.surface || "mcp", app: "mcp" },
        routing: {
          threadId: args.threadId || null,
          sessionPolicy: args.sessionPolicy || (args.threadId ? "thread_bound" : "follow_active"),
          targetAgySessionId: args.sessionId || null,
          workspace: args.workspace || null,
          model: args.model || "auto",
          mode: args.mode || "auto",
        },
        input: { modality: "text", text: args.prompt },
        ...(args.format ? { outputContract: { format: args.format } } : {}),
      });
      if (!routed.ok) {
        throw new Error(`Failed routing AI turn: ${JSON.stringify(routed.data)}`);
      }
      if (routed.data && routed.data.fastPath) {
        return routed.data;
      }
      const { runId, threadId, sessionId, hostNodeId } = routed.data || {};
      if (!runId) return routed.data;
      const streamNode = (hostNodeId && getNode(hostNodeId)) || target;
      const streamHost = streamNode.lanIp || streamNode.mdnsHost || streamNode.tailscaleIp || "127.0.0.1";
      const streamPort = streamNode.agentPort || 8080;
      const { clusterToken } = getClusterConfig();
      const sRes = await fetch(`http://${streamHost}:${streamPort}/api/ai/stream/${encodeURIComponent(runId)}`, {
        headers: { "X-Cluster-Token": clusterToken },
        signal: AbortSignal.timeout(900000),
      });
      if (!sRes.ok || !sRes.body) throw new Error(`AI router stream failed (HTTP ${sRes.status})`);

      const reader = sRes.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let deltaText = "";
      let finalPayload = null;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let sep;
        while ((sep = buf.indexOf("\n\n")) >= 0) {
          const rawBlock = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          for (const line of rawBlock.split(/\r?\n/)) {
            if (!line.startsWith("data:")) continue;
            try {
              const ev = JSON.parse(line.slice(5).trim());
              if (ev.type === "delta" && typeof ev.text === "string") deltaText += ev.text;
              if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") {
                finalPayload = ev;
              }
            } catch {}
          }
        }
      }
      const msg = (finalPayload && finalPayload.message) || {};
      return {
        ok: Boolean(finalPayload && finalPayload.type === "done"),
        threadId: threadId || (finalPayload && finalPayload.threadId) || null,
        sessionId: sessionId || (finalPayload && finalPayload.sessionId) || null,
        runId,
        response: (finalPayload && finalPayload.reply) || msg.text || deltaText || "",
        error: (finalPayload && finalPayload.error) || msg.error || null,
      };
    }
    throw new Error(`Unsupported cluster_agy action '${act}'`);
  }
  if (name === "cluster_guardian") {
    const { loadInventory } = require("./lib/cluster");
    const invNodes = loadInventory().nodes || [];
    const localHost = os.hostname();
    const hasAgyCap = (n) => Array.isArray(n.capabilities) && n.capabilities.includes("agy");
    const target =
      invNodes.find((n) => n.id === localHost && hasAgyCap(n)) ||
      invNodes.find((n) => n.platform !== "android" && hasAgyCap(n)) ||
      invNodes.find((n) => hasAgyCap(n)) ||
      invNodes.find((n) => Array.isArray(n.roles) && n.roles.includes("agy")) ||
      invNodes[0];
    if (!target) throw new Error("No nodes found in inventory");

    const act = args.action || "status";
    if (act === "status") return (await nodeRequest(target, "GET", "/api/guardian/status")).data;
    if (act === "history") return (await nodeRequest(target, "GET", `/api/guardian/history?limit=${args.limit || 24}`)).data;
    if (act === "runs") return (await nodeRequest(target, "GET", `/api/guardian/runs?limit=${args.limit || 10}`)).data;
    if (act === "run") {
      return (
        await nodeRequest(
          target,
          "POST",
          "/api/guardian/run",
          { trigger: "mcp", dryRun: Boolean(args.dryRun), model: args.model || null },
          { timeoutMs: 150000 }
        )
      ).data;
    }
    if (act === "config") {
      const patch = {};
      if (args.mode) {
        patch.mode = args.mode;
        patch.enabled = args.mode !== "off";
      }
      if (args.absenceGraceMinutes !== undefined) patch.absenceGraceMinutes = args.absenceGraceMinutes;
      if (args.model) patch.model = args.model;
      return (await nodeRequest(target, "POST", "/api/guardian/config", patch)).data;
    }
    if (act === "accept_absent") {
      if (!args.nodeId) throw new Error("nodeId required for accept_absent");
      return (
        await nodeRequest(
          target,
          "POST",
          `/api/guardian/cogs/${encodeURIComponent(args.nodeId)}/accept`,
          args.reason ? { reason: args.reason } : {}
        )
      ).data;
    }
    if (act === "reset_cog") {
      if (!args.nodeId) throw new Error("nodeId required for reset_cog");
      return (
        await nodeRequest(target, "POST", `/api/guardian/cogs/${encodeURIComponent(args.nodeId)}/reset`, {})
      ).data;
    }
    throw new Error(`Unsupported cluster_guardian action '${act}'`);
  }
  if (name === "cluster_mqtt_profile") {
    const { loadInventory, getClusterConfig, localHasTailscale } = require("./lib/cluster");
    const { clusterToken } = getClusterConfig();
    const act = args.action || "ai_context";
    const days = Math.min(Math.max(parseInt(args.days || "7", 10) || 7, 1), 180);
    const budget = ["compact", "standard", "deep"].includes(args.budget) ? args.budget : "standard";
    const limit = Math.min(Math.max(parseInt(args.limit || "50", 10) || 50, 1), 500);

    const callProfiler = async (apiRelPath, { method = "GET", body = null, timeoutMs = 8000 } = {}) => {
      const headers = {};
      if (clusterToken) headers["X-Cluster-Token"] = clusterToken;
      if (body !== null) headers["Content-Type"] = "application/json";

      const tryUrl = async (url, tMs) => {
        const res = await fetch(url, {
          method,
          headers,
          body: body !== null ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(tMs),
        });
        if (!res.ok && res.status >= 500) {
          throw new Error(`HTTP ${res.status}`);
        }
        const ct = String(res.headers.get("content-type") || "");
        const txt = await res.text();
        if (ct.includes("application/json")) {
          return JSON.parse(txt);
        }
        return txt;
      };

      try {
        return await tryUrl(`http://pocket-cloud.local:8080/mqtt-profiler${apiRelPath}`, timeoutMs);
      } catch {
        // Fallback directly to online web nodes on port 3200
      }

      const onTs = localHasTailscale();
      const webNodes = (loadInventory().nodes || []).filter(
        (n) => !Array.isArray(n.roles) || !n.roles.length || n.roles.includes("web")
      );
      for (const n of webNodes) {
        const hosts = onTs ? [n.tailscaleIp, n.lanIp, n.mdnsHost] : [n.lanIp, n.mdnsHost, n.tailscaleIp];
        for (const h of hosts.filter(Boolean)) {
          try {
            return await tryUrl(`http://${h}:3200/mqtt-profiler${apiRelPath}`, Math.min(timeoutMs, 5000));
          } catch {}
        }
      }
      throw new Error("mqtt-profiler is unreachable on pocket-cloud.local and all web nodes");
    };

    if (act === "status") return await callProfiler("/api/health");
    if (act === "profile") return await callProfiler(`/api/profile?days=${days}`);
    if (act === "ai_context") return await callProfiler(`/api/profile/ai-context?days=${days}&budget=${budget}&format=json`);
    if (act === "events") {
      const qs = new URLSearchParams({ limit: String(limit) });
      if (args.room) qs.set("room", args.room);
      if (args.device) qs.set("device", args.device);
      if (args.q) qs.set("q", args.q);
      return await callProfiler(`/api/events?${qs.toString()}`);
    }
    if (act === "messages") {
      const qs = new URLSearchParams({ limit: String(limit) });
      if (args.room) qs.set("room", args.room);
      if (args.device) qs.set("device", args.device);
      if (args.topic) qs.set("topic", args.topic);
      if (args.q) qs.set("q", args.q);
      return await callProfiler(`/api/messages?${qs.toString()}`);
    }
    if (act === "topics") {
      const qs = new URLSearchParams({ limit: String(limit) });
      if (args.q) qs.set("q", args.q);
      return await callProfiler(`/api/topics?${qs.toString()}`);
    }
    if (act === "anomalies") {
      const profRes = await callProfiler(`/api/profile?days=${days}`);
      const p = (profRes && profRes.profile) || {};
      return {
        ok: true,
        windowDays: days,
        rightNow: p.rightNow || null,
        automationOpportunities: p.automationOpportunities || [],
        lowBatteryDevices: (p.devices && p.devices.lowBatteryDevices) || [],
        silentDevices: (p.devices && p.devices.silentDevices) || [],
      };
    }
    if (act === "zigbee") {
      return await callProfiler("/api/zigbee/monitor");
    }
    if (act === "synthesize") {
      return await callProfiler("/api/ai/synthesize", {
        method: "POST",
        body: { days, model: args.model || null },
        timeoutMs: 20000,
      });
    }
    throw new Error(`Unsupported cluster_mqtt_profile action '${act}'`);
  }
  if (name === "cluster_graph") {
    const act = String(args.action || "summary").trim();
    if (act === "sync") {
      return await syncGraph({ live: args.live !== false });
    }
    const store = getGraphStore({ autoSyncIfEmpty: true });
    if (act === "summary") {
      return { ok: true, summary: store.summary() };
    }
    if (act === "query") {
      const nodes = store.findNodes({
        type: args.type || null,
        query: args.query || null,
        room: args.room || null,
        host: args.host || null,
        limit: args.limit || 50,
      });
      return { ok: true, count: nodes.length, nodes };
    }
    if (act === "neighbors") {
      if (!args.nodeId) throw new Error("Missing nodeId for cluster_graph action=neighbors");
      return { ok: true, ...store.neighbors(args.nodeId, { depth: args.depth || 1 }) };
    }
    if (act === "impact") {
      if (!args.nodeId) throw new Error("Missing nodeId for cluster_graph action=impact");
      return store.impactAnalysis(args.nodeId, { maxDepth: args.depth || 4 });
    }
    if (act === "code_status") {
      const { standards } = require("../shared/knowledge-graph");
      const cStore = standards.createCodeStore();
      return {
        ok: true,
        stats: cStore.getStats(),
        federation: cStore.federatedJoinWithCore(store.dbPath, { limit: 30 }),
      };
    }
    if (act === "code_index") {
      const { standards } = require("../shared/knowledge-graph");
      const cStore = standards.createCodeStore();
      const dStore = standards.createDiscourseStore();
      const indexed = standards.codeBridge.indexCodebase({
        rootDir: REPO_ROOT,
        discourseStore: dStore.isAvailable() ? dStore : null,
      });
      const saved = cStore.replaceIndex(indexed);
      return { ok: saved.ok, durationMs: indexed.meta.durationMs, stats: saved.stats };
    }
    if (act === "code_search") {
      const { standards } = require("../shared/knowledge-graph");
      const cStore = standards.createCodeStore();
      const hits = cStore.searchCode(args.query || "", { limit: args.limit || 20 });
      return { ok: true, count: hits.length, hits };
    }
    if (act === "code_file") {
      const { standards } = require("../shared/knowledge-graph");
      const cStore = standards.createCodeStore();
      const detail = cStore.getFileDetail(args.filePath || args.query || args.nodeId || "");
      return detail ? { ok: true, ...detail } : { ok: false, error: "File not indexed" };
    }
    if (act === "code_impact") {
      const { standards } = require("../shared/knowledge-graph");
      const cStore = standards.createCodeStore();
      const target = args.target || args.nodeId || args.query || "";
      if (!target) throw new Error("Missing target/nodeId/query for cluster_graph action=code_impact");
      return { ok: true, ...cStore.traceCodeImpact(target, { maxDepth: args.depth || 4, limit: args.limit || 80 }) };
    }
    if (act === "code_audit") {
      const { standards } = require("../shared/knowledge-graph");
      const cStore = standards.createCodeStore();
      const dStore = standards.createDiscourseStore();
      let audit = args.refresh ? null : cStore.getContractAudit();
      if (!audit) {
        const indexed = standards.codeBridge.indexCodebase({
          rootDir: REPO_ROOT,
          discourseStore: dStore.isAvailable() ? dStore : null,
        });
        audit = indexed.contractAudit || null;
        if (audit) cStore.saveContractAudit(audit);
      }
      return { ok: true, audit };
    }
    if (act === "actions") {
      const actions = store.listActions({ query: args.query || null });
      return { ok: true, count: actions.length, actions };
    }
    if (act === "resolve") {
      return { ok: true, ...store.resolveAction(args.actionId || args.intent || "", args.params || {}) };
    }
    if (act === "record") {
      if (!args.recipe) throw new Error("Missing recipe object for cluster_graph action=record");
      const entry = store.recordAction(args.recipe);
      return { ok: true, recorded: entry };
    }
    if (act === "run") {
      return await executeCachedAction({
        actionId: args.actionId || null,
        intent: args.intent || null,
        params: args.params || {},
        dryRun: Boolean(args.dryRun),
        confirmCritical: Boolean(args.confirmCritical),
        toolExecutor: runTool,
      });
    }
    if (act === "context_sync_status") {
      const { standards } = require("../shared/knowledge-graph");
      return standards.waymarkContextSync.getContextSyncStatus();
    }
    if (act === "discourse_subgraphs") {
      const { standards } = require("../shared/knowledge-graph");
      const dStore = standards.createDiscourseStore();
      return { ok: true, stats: dStore.getStats(), subgraphs: dStore.listSubgraphs() };
    }
    if (act === "capabilities") {
      const { standards } = require("../shared/knowledge-graph");
      const sq = store._sqliteStore;
      const recs = sq && typeof sq.listCapabilitySummaries === "function" ? sq.listCapabilitySummaries() : [];
      return {
        ok: true,
        count: recs.length,
        cards: recs.map((r) => r.capabilityCard).filter(Boolean),
        atlas: standards.capabilitySummarizer.buildCapabilityAtlas(recs.map((r) => r.capabilityCard).filter(Boolean)),
      };
    }
    if (act === "explore_combos") {
      const { standards } = require("../shared/knowledge-graph");
      const sq = store._sqliteStore;
      const cStore = standards.createCodeStore();
      const dStore = standards.createDiscourseStore();
      const stored = sq && typeof sq.listCapabilitySummaries === "function" ? sq.listCapabilitySummaries() : [];
      const cards = stored.length
        ? stored.filter((r) => r.kind === "app" || r.kind === "shared_lib").map((r) => r.capabilityCard).filter(Boolean)
        : (await standards.capabilitySummarizer.buildAllCapabilityCards({
            store,
            codeStore: cStore.isAvailable() ? cStore : null,
            discourseStore: dStore.isAvailable() ? dStore : null,
            repoRoot: REPO_ROOT,
            mode: "deterministic",
            includeIntegrations: false,
          })).cards;
      const vs = standards.semantic.createVectorStore(
        store.filePath ? store.filePath.replace(/\.json$/i, "") + ".vectors.json" : null,
        { sqliteStore: sq || null }
      );
      return await standards.bridgeExplorer.exploreBridgeCombos({
        store,
        codeStore: cStore.isAvailable() ? cStore : null,
        discourseStore: dStore.isAvailable() ? dStore : null,
        cards,
        vectorStore: vs,
        mode: "deterministic",
        top: args.limit || 20,
        ownerFilter: args.nodeId || null,
        persist: true,
      });
    }
    if (act === "combo_benchmark") {
      const { standards } = require("../shared/knowledge-graph");
      const sq = store._sqliteStore;
      const cStore = standards.createCodeStore();
      const dStore = standards.createDiscourseStore();
      const stored = sq && typeof sq.listCapabilitySummaries === "function" ? sq.listCapabilitySummaries() : [];
      const cards = stored.length
        ? stored.filter((r) => r.kind === "app" || r.kind === "shared_lib").map((r) => r.capabilityCard).filter(Boolean)
        : (await standards.capabilitySummarizer.buildAllCapabilityCards({
            store,
            codeStore: cStore.isAvailable() ? cStore : null,
            discourseStore: dStore.isAvailable() ? dStore : null,
            repoRoot: REPO_ROOT,
            mode: "deterministic",
            includeIntegrations: false,
          })).cards;
      const vs = standards.semantic.createVectorStore(
        store.filePath ? store.filePath.replace(/\.json$/i, "") + ".vectors.json" : null,
        { sqliteStore: sq || null }
      );
      return standards.bridgeExplorer.runRetrodictionBenchmark({
        store,
        codeStore: cStore.isAvailable() ? cStore : null,
        discourseStore: dStore.isAvailable() ? dStore : null,
        cards,
        vectorStore: vs,
      });
    }
    if (act === "combo_feedback") {
      const { standards } = require("../shared/knowledge-graph");
      const id = args.proposalId || args.target || "";
      if (!id) throw new Error("Missing proposalId for cluster_graph action=combo_feedback");
      return standards.bridgeExplorer.recordComboFeedback(store, id, {
        status: args.query || "accepted",
        feedbackNote: (args.params && args.params.note) || "",
      });
    }
    if (act === "context_sync") {
      const { standards } = require("../shared/knowledge-graph");
      const wcs = standards.waymarkContextSync;
      const cStore = standards.createCodeStore();
      const repoRoot = path.resolve(__dirname, "..");
      const compile = (knownIds = {}) =>
        wcs.compileContextBundle({
          store,
          codeStore: cStore && cStore.isAvailable() ? cStore : null,
          repoDir: repoRoot,
          privacyMax: "private",
          knownIds,
        });
      const prev = wcs.loadSyncState();
      const bundle = compile({
        folderId: prev.folderId,
        sheets: Object.fromEntries(Object.entries(prev.sheets || {}).map(([k, v]) => [k, v && v.sheetId])),
        docs: Object.fromEntries(Object.entries(prev.docs || {}).map(([k, v]) => [k, v && v.fileId])),
      });
      return await wcs.publishContextBundle({
        bundle,
        recompileWithIds: (ids) => compile(ids),
        dryRun: Boolean(args.dryRun),
        force: Boolean(args.force),
        includeDocs: args.includeDocs !== false,
        includeSheets: args.includeSheets !== false,
      });
    }
    if (act === "audit") {
      return { ok: true, audit: store.buildAuditReport(), summary: store.summary() };
    }
    if (act === "proposals") {
      const inf = store.state.inferences || {};
      return {
        ok: true,
        contradictions: inf.contradictions || [],
        proposals: inf.proposals || [],
        questions: inf.questions || [],
      };
    }
    if (act === "accept_proposal") {
      if (!args.proposalId) throw new Error("Missing proposalId for cluster_graph action=accept_proposal");
      return store.acceptProposal(args.proposalId, args.optionIndex || 0);
    }
    if (act === "dismiss_proposal") {
      if (!args.proposalId) throw new Error("Missing proposalId for cluster_graph action=dismiss_proposal");
      return store.dismissProposal(args.proposalId);
    }
    if (act === "curate") {
      const out = { ok: true };
      if (args.nodeId && args.patch) {
        out.node = store.patchNodeOverride(args.nodeId, args.patch);
      }
      if (args.edge) {
        out.edge = store.addCustomEdge(args.edge);
      }
      if (!out.node && !out.edge) {
        throw new Error("action=curate requires { nodeId, patch } or { edge }");
      }
      return out;
    }
    if (act === "versions") {
      return { ok: true, versionControl: store.getVersionReport() };
    }
    if (act === "growth") {
      return { ok: true, growth: store.getGrowthHistory(args.limit || 30) };
    }
    throw new Error(`Unsupported cluster_graph action '${act}'`);
  }
  if (name === "cluster_media") {
    return await callMediaApi({
      action: args.action || "status",
      target: args.target || null,
      source: args.source || null,
      fileRel: args.fileRel || null,
      title: args.title !== undefined ? args.title : null,
      resume: args.resume !== undefined ? args.resume : "auto",
      startAtSec: typeof args.startAtSec === "number" ? args.startAtSec : null,
      command: args.command || null,
      sessionId: args.sessionId || null,
      value: args.value !== undefined ? args.value : null,
      mediaId: args.mediaId || null,
    });
  }
  if (name === "cluster_sound") {
    return await callSoundCasterApi({
      action: args.action || "status",
      target: args.target || null,
      trackId: args.trackId || null,
      presetId: args.presetId || null,
      url: args.url || null,
      tone: args.tone || null,
      title: args.title || null,
      text: args.text || null,
      chime: args.chime || "pa",
      command: args.command || null,
      value: args.value !== undefined ? args.value : null,
      volume: typeof args.volume === "number" ? args.volume : null,
      muted: typeof args.muted === "boolean" ? args.muted : null,
      targetA: args.targetA || null,
      targetB: args.targetB || null,
      name: args.name || null,
      channelId: args.channelId || null,
    });
  }
  if (name === "cluster_home") {
    return await callHomeHubApi({
      action: args.action || "overview",
      room: args.room || null,
      device: args.device || null,
      state: args.state || null,
      brightness: typeof args.brightness === "number" ? args.brightness : null,
      colorTemp: typeof args.colorTemp === "number" ? args.colorTemp : null,
      color: args.color || null,
      rgbColor: Array.isArray(args.rgbColor) ? args.rgbColor : null,
      temperature: typeof args.temperature === "number" ? args.temperature : null,
      hvacMode: args.hvacMode || null,
      operationMode: args.operationMode || null,
      source: args.source || null,
      domain: args.domain || null,
      service: args.service || null,
      serviceData: args.serviceData && typeof args.serviceData === "object" ? args.serviceData : null,
      integration: args.integration || null,
      confirmCritical: Boolean(args.confirmCritical),
    });
  }
  if (name === "cluster_gamepad") {
    const act = args.action || "status";
    if (act === "targets") return { ok: true, targets: listGamepadTargets() };
    if (act === "route") {
      if (!args.target) throw new Error("target is required for action=route");
      return await routeGamepad(args.target, { actor: "mcp" });
    }
    if (act === "mode") {
      if (!args.mode) throw new Error("mode is required for action=mode");
      return await setGamepadMode(args.mode, { actor: "mcp" });
    }
    if (act === "pair") {
      return await pairGamepad(args.node || null, { timeoutSec: args.timeoutSec || 30 });
    }
    if (act === "test") {
      return await testGamepad(args.target || null);
    }
    if (act === "deploy") {
      return await deployGamepad({ nodeIds: args.node ? [args.node] : null });
    }
    return await getGamepadStatus();
  }
  if (name === "cluster_agents") {
    const act = args.action || "status";
    let baseUrl = "http://127.0.0.1:5100/agent-studio";
    try {
      const h = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (!h.ok) throw new Error("not ok");
    } catch {
      const site = loadSiteConfig();
      const wsId = (site.nodes && site.nodes.workstation) || "";
      const invNodes = (loadInventory() && loadInventory().nodes) || [];
      const hostNode = (wsId && getNode(wsId)) || invNodes.find((n) => (n.roles || []).includes("controller") || n.platform === "linux");
      const ip = (hostNode && (hostNode.lanIp || hostNode.tailscaleIp)) || (site.endpoints && site.endpoints.workstationIp) || "127.0.0.1";
      baseUrl = `http://${ip}:5100/agent-studio`;
    }
    const callAgents = async (method, p, body) => {
      const r = await fetch(`${baseUrl}${p}`, {
        method,
        headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30000),
      });
      const json = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(json.error || `Agent Studio HTTP ${r.status}`);
      return json;
    };
    if (act === "status") return await callAgents("GET", "/api/overview");
    if (act === "list_triggers") return await callAgents("GET", "/api/triggers");
    if (act === "create_trigger") return await callAgents("POST", "/api/triggers", args.payload || {});
    if (act === "fire_trigger") {
      if (!args.id) throw new Error("id is required for fire_trigger");
      return await callAgents("POST", `/api/triggers/${encodeURIComponent(args.id)}/fire`, { data: args.payload });
    }
    if (act === "list_agents") return await callAgents("GET", "/api/agents");
    if (act === "create_agent") return await callAgents("POST", "/api/agents", args.payload || {});
    if (act === "run_agent") {
      if (!args.id) throw new Error("id is required for run_agent");
      return await callAgents("POST", `/api/agents/${encodeURIComponent(args.id)}/run`, { data: args.payload || {} });
    }
    if (act === "publish_event") {
      if (!args.topic) throw new Error("topic is required for publish_event");
      return await callAgents("POST", "/api/bus/publish", { topic: args.topic, payload: args.payload || {} });
    }
    if (act === "list_runs") {
      const q = new URLSearchParams();
      if (args.id) q.set("agentId", args.id);
      if (args.limit) q.set("limit", String(args.limit));
      return await callAgents("GET", `/api/runs${q.toString() ? `?${q.toString()}` : ""}`);
    }
    if (act === "metrics") {
      const q = new URLSearchParams();
      if (args.channel) q.set("channel", args.channel);
      if (args.windowHours !== undefined) q.set("windowHours", String(args.windowHours));
      if (args.limit) q.set("limit", String(args.limit));
      return await callAgents("GET", `/api/metrics${q.toString() ? `?${q.toString()}` : ""}`);
    }
    if (act === "install_blueprint") {
      if (!args.id) throw new Error("id is required for install_blueprint");
      return await callAgents("POST", `/api/blueprints/${encodeURIComponent(args.id)}/install`, {
        enableImmediately: Boolean(args.enableImmediately),
        accountId: args.accountId || "slopaioftheday",
      });
    }
    throw new Error(`Unsupported cluster_agents action '${act}'`);
  }
  if (name === "cluster_cad") {
    const act = args.action || "list";
    let baseUrl = "http://127.0.0.1:3500/cad-studio";
    try {
      const h = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (!h.ok) throw new Error("not ok");
    } catch {
      const site = loadSiteConfig();
      const wsId = (site.nodes && site.nodes.workstation) || "";
      const invNodes = (loadInventory() && loadInventory().nodes) || [];
      const hostNode = (wsId && getNode(wsId)) || invNodes.find((n) => (n.roles || []).includes("controller") || n.platform === "linux");
      const ip = (hostNode && (hostNode.lanIp || hostNode.tailscaleIp)) || (site.endpoints && site.endpoints.workstationIp) || "127.0.0.1";
      baseUrl = `http://${ip}:3500/cad-studio`;
    }
    const callCad = async (method, p, body) => {
      const r = await fetch(`${baseUrl}${p}`, {
        method,
        headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(120000),
      });
      const json = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(json.error || `CAD Studio HTTP ${r.status}`);
      return json;
    };
    if (act === "list") return await callCad("GET", "/api/projects");
    if (act === "create") {
      return await callCad("POST", "/api/projects", {
        id: args.projectId,
        title: args.title,
        description: args.description,
        params: args.params,
        code: args.code,
      });
    }
    if (!args.projectId) throw new Error("projectId is required");
    const pid = encodeURIComponent(args.projectId);
    if (act === "get") return await callCad("GET", `/api/projects/${pid}`);
    if (act === "update") {
      return await callCad("PUT", `/api/projects/${pid}`, {
        title: args.title,
        description: args.description,
        params: args.params,
        code: args.code,
      });
    }
    if (act === "build") {
      return await callCad("POST", `/api/projects/${pid}/build`, {
        params: args.params,
        code: args.code,
        note: args.note || "MCP build",
      });
    }
    throw new Error(`Unsupported cluster_cad action '${act}'`);
  }
  if (name === "cluster_video") {
    const { callVideoStudio } = require("./lib/video");
    const act = args.action || "list";
    if (act === "status") {
      const [studio, voice, yt] = await Promise.all([
        callVideoStudio("GET", "/api/health"),
        callVideoStudio("GET", "/api/voices/health").catch((e) => ({ ok: false, error: e.message })),
        callVideoStudio("GET", "/api/youtube/status").catch((e) => ({ ok: false, error: e.message })),
      ]);
      return { ok: true, studio, voice, youtube: yt.youtube || yt };
    }
    if (act === "voices") return await callVideoStudio("GET", "/api/voices");
    if (act === "list") return await callVideoStudio("GET", "/api/projects");
    if (act === "sync_workbench") return await callVideoStudio("POST", "/api/workbench/sync", {});
    if (act === "daily_config") {
      if (args.dailyConfig && typeof args.dailyConfig === "object") {
        return await callVideoStudio("PUT", "/api/daily/config", args.dailyConfig);
      }
      return await callVideoStudio("GET", "/api/daily/config");
    }
    if (act === "daily_research") {
      return await callVideoStudio("POST", "/api/daily/research", {
        topic: args.title || undefined,
      });
    }
    if (act === "daily_run") {
      return await callVideoStudio("POST", "/api/daily/run", {
        topic: args.title || undefined,
        formats: args.formats || (args.format ? [args.format] : undefined),
        accountId: args.accountId || undefined,
        privacyStatus: args.privacyStatus || undefined,
        allowPublic: args.privacyStatus === "public" || undefined,
        dryRun: Boolean(args.dryRun),
      });
    }
    if (act === "benchmark_status") return await callVideoStudio("GET", "/api/benchmark/status");
    if (act === "benchmark_config") {
      if (args.dailyConfig && typeof args.dailyConfig === "object") {
        return await callVideoStudio("PUT", "/api/benchmark/config", args.dailyConfig);
      }
      return await callVideoStudio("GET", "/api/benchmark/config");
    }
    if (act === "benchmark_run") {
      return await callVideoStudio("POST", "/api/benchmark/run", {
        accountId: args.accountId || undefined,
        queries: Array.isArray(args.queries) ? args.queries : undefined,
        sampleSize: args.sampleCount || undefined,
      });
    }
    if (act === "benchmark_report") return await callVideoStudio("GET", "/api/benchmark/report");
    if (act === "benchmark_rules") return await callVideoStudio("GET", "/api/benchmark/rules");
    if (act === "benchmark_graph") {
      if (args.force) return await callVideoStudio("POST", "/api/benchmark/graph/rebuild", {});
      return await callVideoStudio("GET", "/api/benchmark/graph");
    }
    if (act === "github_config") {
      if (args.githubConfig && typeof args.githubConfig === "object") {
        return await callVideoStudio("PUT", "/api/github/config", args.githubConfig);
      }
      return await callVideoStudio("GET", "/api/github/config");
    }
    if (act === "github_inspect") {
      return await callVideoStudio("POST", "/api/github/inspect", {
        repo: args.repo || undefined,
        repos: args.repos || undefined,
        mode: args.mode || "overview",
        fromRef: args.fromRef || undefined,
        toRef: args.toRef || undefined,
        focus: args.focus || undefined,
      });
    }
    if (act === "github_run") {
      return await callVideoStudio("POST", "/api/github/run", {
        repo: args.repo || undefined,
        repos: args.repos || undefined,
        mode: args.mode || undefined,
        fromRef: args.fromRef || undefined,
        toRef: args.toRef || undefined,
        focus: args.focus || undefined,
        formats: args.formats || (args.format ? [args.format] : undefined),
        voiceMode: args.voiceMode || undefined,
        voiceId: args.voiceId || undefined,
        accountId: args.accountId || undefined,
        privacyStatus: args.privacyStatus || undefined,
        allowPublic: args.privacyStatus === "public" || undefined,
        dryRun: Boolean(args.dryRun),
      });
    }
    if (act === "github_watch_add") {
      if (!args.repo) throw new Error("repo is required for github_watch_add");
      return await callVideoStudio("POST", "/api/github/watchlist", {
        repo: args.repo,
        mode: args.mode || "changelog",
        focus: args.focus || "",
      });
    }
    if (act === "github_watch_remove") {
      if (!args.repo) throw new Error("repo is required for github_watch_remove");
      return await callVideoStudio("DELETE", `/api/github/watchlist?slug=${encodeURIComponent(args.repo)}`);
    }
    if (act === "github_watch_check") {
      return await callVideoStudio("POST", "/api/github/watchlist/check", {});
    }
    if (act === "colab_status") return await callVideoStudio("GET", "/api/colab/status");
    if (act === "colab_connect") return await callVideoStudio("POST", "/api/colab/connect", {});
    if (act === "colab_exchange_code") {
      return await callVideoStudio("POST", "/api/colab/exchange-code", { codeOrUrl: args.codeOrUrl || args.note || "" });
    }
    if (act === "colab_stop") {
      return await callVideoStudio("POST", "/api/colab/stop", { all: true });
    }
    if (act === "series_status") {
      return await callVideoStudio("GET", "/api/series/aquarium");
    }
    if (act === "series_create") {
      return await callVideoStudio("POST", "/api/series/aquarium/episodes", {
        ...(args.projectId ? { projectId: args.projectId } : {}),
        ...(args.title ? { title: args.title } : {}),
        ...(args.format ? { format: args.format } : {}),
        ...(args.voiceId ? { voice: { voiceId: args.voiceId, mode: args.voiceMode || "cloned" } } : {}),
      });
    }
    if (act === "cel_series_status") {
      return await callVideoStudio("GET", "/api/series/cel");
    }
    if (act === "cel_series_create") {
      return await callVideoStudio("POST", "/api/series/cel/episodes", {
        ...(args.projectId ? { projectId: args.projectId } : {}),
        ...(args.premiseId ? { premiseId: args.premiseId } : {}),
        ...(args.title ? { title: args.title } : {}),
        ...(args.format ? { format: args.format } : {}),
        ...(args.voiceId ? { voice: { voiceId: args.voiceId, mode: args.voiceMode || "baseline" } } : {}),
      });
    }
    if (act === "cel_series_reroll_beat") {
      if (!args.projectId || !args.sceneId) throw new Error("projectId and sceneId are required for cel_series_reroll_beat");
      return await callVideoStudio("POST", `/api/series/cel/episodes/${encodeURIComponent(args.projectId)}/reroll-beat`, {
        sceneId: args.sceneId,
        beatPatch: args.beatPatch && typeof args.beatPatch === "object" ? args.beatPatch : {},
      });
    }
    if (act === "burner_status") {
      return await callVideoStudio("GET", `/api/burner/status${args.force ? "?refresh=1" : ""}`);
    }
    if (act === "burner_config") {
      if (args.burnerConfig && typeof args.burnerConfig === "object") {
        return await callVideoStudio("PUT", "/api/burner/config", args.burnerConfig);
      }
      return await callVideoStudio("GET", "/api/burner/config");
    }
    if (act === "burner_start") {
      return await callVideoStudio("POST", "/api/burner/start", {
        ...(args.projectId ? { projectId: args.projectId } : {}),
        spinNow: args.dryRun ? false : true,
      });
    }
    if (act === "burner_stop") {
      return await callVideoStudio("POST", "/api/burner/stop", { cancelActive: Boolean(args.force) });
    }
    if (act === "burner_spin") {
      return await callVideoStudio("POST", "/api/burner/tick", {
        force: !args.dryRun,
        dryRun: Boolean(args.dryRun),
        ...(args.projectId ? { projectId: args.projectId } : {}),
      });
    }
    if (act === "burner_queue_add") {
      return await callVideoStudio("POST", "/api/burner/queue", {
        title: args.title || "",
        ramble: args.ramble || "",
        format: args.format || "9:16",
      });
    }
    if (act === "burner_queue_remove") {
      const tid = args.projectId || args.note || "";
      return await callVideoStudio("DELETE", `/api/burner/queue/${encodeURIComponent(tid)}`);
    }
    if (act === "colab_render") {
      if (!args.projectId) throw new Error("projectId is required for colab_render");
      return await callVideoStudio(
        "POST",
        `/api/projects/${encodeURIComponent(args.projectId)}/colab/render`,
        {
          gpu: args.gpu || undefined,
          engine: args.engine || undefined,
          quality: args.quality || "draft",
          force: Boolean(args.force),
          keepSession: Boolean(args.keepSession),
        },
        { timeoutMs: 1800000 }
      );
    }
    if (act === "create") {
      return await callVideoStudio("POST", "/api/projects", {
        id: args.projectId,
        title: args.title,
        topic: args.title,
        ramble: args.ramble || "",
        format: args.format || "16:9",
        voiceId: args.voiceId || "",
        voiceMode: args.voiceMode || (args.voiceId ? "cloned" : "kokoro"),
      });
    }
    if (!args.projectId) throw new Error("projectId is required");
    const pid = encodeURIComponent(args.projectId);
    if (act === "get") return await callVideoStudio("GET", `/api/projects/${pid}`);
    if (act === "update_storyboard") {
      return await callVideoStudio("PUT", `/api/projects/${pid}/storyboard`, { storyboard: args.storyboard });
    }
    if (act === "build") {
      return await callVideoStudio(
        "POST",
        `/api/projects/${pid}/build`,
        {
          quality: args.quality || "draft",
          voiceMode: args.voiceMode,
          voiceId: args.voiceId,
          note: args.note || "MCP build",
        },
        { timeoutMs: 900000 }
      );
    }
    if (act === "context_sync_status") {
      const { standards } = require("../shared/knowledge-graph");
      return standards.waymarkContextSync.getContextSyncStatus();
    }
    if (act === "discourse_subgraphs") {
      const { standards } = require("../shared/knowledge-graph");
      const dStore = standards.createDiscourseStore();
      return { ok: true, stats: dStore.getStats(), subgraphs: dStore.listSubgraphs() };
    }
    if (act === "capabilities") {
      const { standards } = require("../shared/knowledge-graph");
      const sq = store._sqliteStore;
      const recs = sq && typeof sq.listCapabilitySummaries === "function" ? sq.listCapabilitySummaries() : [];
      return {
        ok: true,
        count: recs.length,
        cards: recs.map((r) => r.capabilityCard).filter(Boolean),
        atlas: standards.capabilitySummarizer.buildCapabilityAtlas(recs.map((r) => r.capabilityCard).filter(Boolean)),
      };
    }
    if (act === "explore_combos") {
      const { standards } = require("../shared/knowledge-graph");
      const sq = store._sqliteStore;
      const cStore = standards.createCodeStore();
      const dStore = standards.createDiscourseStore();
      const stored = sq && typeof sq.listCapabilitySummaries === "function" ? sq.listCapabilitySummaries() : [];
      const cards = stored.length
        ? stored.filter((r) => r.kind === "app" || r.kind === "shared_lib").map((r) => r.capabilityCard).filter(Boolean)
        : (await standards.capabilitySummarizer.buildAllCapabilityCards({
            store,
            codeStore: cStore.isAvailable() ? cStore : null,
            discourseStore: dStore.isAvailable() ? dStore : null,
            repoRoot: REPO_ROOT,
            mode: "deterministic",
            includeIntegrations: false,
          })).cards;
      const vs = standards.semantic.createVectorStore(
        store.filePath ? store.filePath.replace(/\.json$/i, "") + ".vectors.json" : null,
        { sqliteStore: sq || null }
      );
      return await standards.bridgeExplorer.exploreBridgeCombos({
        store,
        codeStore: cStore.isAvailable() ? cStore : null,
        discourseStore: dStore.isAvailable() ? dStore : null,
        cards,
        vectorStore: vs,
        mode: "deterministic",
        top: args.limit || 20,
        ownerFilter: args.nodeId || null,
        persist: true,
      });
    }
    if (act === "combo_benchmark") {
      const { standards } = require("../shared/knowledge-graph");
      const sq = store._sqliteStore;
      const cStore = standards.createCodeStore();
      const dStore = standards.createDiscourseStore();
      const stored = sq && typeof sq.listCapabilitySummaries === "function" ? sq.listCapabilitySummaries() : [];
      const cards = stored.length
        ? stored.filter((r) => r.kind === "app" || r.kind === "shared_lib").map((r) => r.capabilityCard).filter(Boolean)
        : (await standards.capabilitySummarizer.buildAllCapabilityCards({
            store,
            codeStore: cStore.isAvailable() ? cStore : null,
            discourseStore: dStore.isAvailable() ? dStore : null,
            repoRoot: REPO_ROOT,
            mode: "deterministic",
            includeIntegrations: false,
          })).cards;
      const vs = standards.semantic.createVectorStore(
        store.filePath ? store.filePath.replace(/\.json$/i, "") + ".vectors.json" : null,
        { sqliteStore: sq || null }
      );
      return standards.bridgeExplorer.runRetrodictionBenchmark({
        store,
        codeStore: cStore.isAvailable() ? cStore : null,
        discourseStore: dStore.isAvailable() ? dStore : null,
        cards,
        vectorStore: vs,
      });
    }
    if (act === "combo_feedback") {
      const { standards } = require("../shared/knowledge-graph");
      const id = args.proposalId || args.target || "";
      if (!id) throw new Error("Missing proposalId for cluster_graph action=combo_feedback");
      return standards.bridgeExplorer.recordComboFeedback(store, id, {
        status: args.query || "accepted",
        feedbackNote: (args.params && args.params.note) || "",
      });
    }
    if (act === "context_sync") {
      const { standards } = require("../shared/knowledge-graph");
      const wcs = standards.waymarkContextSync;
      const cStore = standards.createCodeStore();
      const repoRoot = path.resolve(__dirname, "..");
      const compile = (knownIds = {}) =>
        wcs.compileContextBundle({
          store,
          codeStore: cStore && cStore.isAvailable() ? cStore : null,
          repoDir: repoRoot,
          privacyMax: "private",
          knownIds,
        });
      const prev = wcs.loadSyncState();
      const bundle = compile({
        folderId: prev.folderId,
        sheets: Object.fromEntries(Object.entries(prev.sheets || {}).map(([k, v]) => [k, v && v.sheetId])),
        docs: Object.fromEntries(Object.entries(prev.docs || {}).map(([k, v]) => [k, v && v.fileId])),
      });
      return await wcs.publishContextBundle({
        bundle,
        recompileWithIds: (ids) => compile(ids),
        dryRun: Boolean(args.dryRun),
        force: Boolean(args.force),
        includeDocs: args.includeDocs !== false,
        includeSheets: args.includeSheets !== false,
      });
    }
    if (act === "audit") {
      return await callVideoStudio("POST", `/api/projects/${pid}/audit`, {
        revision: args.revision || undefined,
      });
    }
    if (act === "qa") {
      return await callVideoStudio("POST", `/api/projects/${pid}/qa`, {
        revision: args.revision || undefined,
        sampleCount: args.sampleCount !== undefined ? args.sampleCount : undefined,
        seed: args.seed || undefined,
        pipeFeedback: args.pipeFeedback !== undefined ? Boolean(args.pipeFeedback) : true,
        includeWarnings: Boolean(args.includeWarnings),
        launchAgent: Boolean(args.launchAgent),
        autoRevise: Boolean(args.autoRevise),
      });
    }
    if (act === "packaging") {
      const q = args.revision ? `?revision=${encodeURIComponent(args.revision)}` : "";
      return await callVideoStudio("GET", `/api/projects/${pid}/packaging${q}`);
    }
    if (act === "truth") {
      return await callVideoStudio("GET", `/api/projects/${pid}/truth`);
    }
    if (act === "render_thumbnail") {
      return await callVideoStudio("POST", `/api/projects/${pid}/thumbnail`, {
        revision: args.revision || undefined,
      });
    }
    if (act === "reroll_scene") {
      if (!args.sceneId) throw new Error("sceneId is required");
      return await callVideoStudio(
        "POST",
        `/api/projects/${pid}/scenes/${encodeURIComponent(args.sceneId)}/reroll`,
        {
          quality: args.quality || "draft",
          rebuild: true,
        },
        { timeoutMs: 900000 }
      );
    }
    if (act === "add_feedback") {
      return await callVideoStudio("POST", `/api/projects/${pid}/feedback`, {
        timestampSec: args.timestampSec || 0,
        sceneId: args.sceneId || "",
        text: args.note || "",
      });
    }
    if (act === "revise") {
      return await callVideoStudio("POST", `/api/projects/${pid}/agy/revise`, {});
    }
    if (act === "publish_youtube") {
      return await callVideoStudio("POST", `/api/projects/${pid}/publish/youtube`, {
        privacyStatus: args.privacyStatus || "unlisted",
        accountId: args.accountId || undefined,
        force: Boolean(args.force) || undefined,
      });
    }
    if (act === "update_youtube") {
      return await callVideoStudio("PATCH", `/api/projects/${pid}/publish/youtube`, {
        title: args.title || undefined,
        description: args.description || undefined,
        tags: args.tags || undefined,
        hashtags: args.hashtags || undefined,
        blogUrl: args.blogUrl || undefined,
        repoUrl: args.repoUrl || undefined,
        relatedVideoUrl: args.relatedVideoUrl || undefined,
        revision: args.revision || undefined,
        accountId: args.accountId || undefined,
        privacyStatus: args.privacyStatus || undefined,
        rerenderThumbnail: Boolean(args.rerenderThumbnail),
      });
    }
    if (act === "motion_ref_list") {
      const qs = new URLSearchParams();
      if (args.query) qs.set("q", String(args.query));
      const suf = qs.toString() ? `?${qs.toString()}` : "";
      return await callVideoStudio("GET", `/api/motion-refs${suf}`);
    }
    if (act === "motion_ref_search") {
      return await callVideoStudio("POST", "/api/motion-refs/search", {
        query: args.query || "",
        creature: args.creature || "",
        action: args.actionName || "",
      });
    }
    if (act === "motion_ref_import") {
      if (!args.clipUrl) throw new Error("clipUrl is required for motion_ref_import");
      return await callVideoStudio("POST", "/api/motion-refs/import", {
        sourceType: "url",
        url: args.clipUrl,
        label: args.title || "",
        creature: args.creature || "",
        action: args.actionName || "",
      });
    }
    if (act === "motion_fit_evaluate") {
      if (!args.sceneId || !args.actorId || !args.refId) {
        throw new Error("sceneId, actorId, and refId are required for motion_fit_evaluate");
      }
      return await callVideoStudio(
        "POST",
        `/api/projects/${pid}/manual/scenes/${encodeURIComponent(args.sceneId)}/motion-fit/evaluate`,
        { actorId: args.actorId, refId: args.refId }
      );
    }
    if (act === "motion_fit_optimize") {
      if (!args.sceneId || !args.actorId || !args.refId) {
        throw new Error("sceneId, actorId, and refId are required for motion_fit_optimize");
      }
      const res = await callVideoStudio(
        "POST",
        `/api/projects/${pid}/manual/scenes/${encodeURIComponent(args.sceneId)}/motion-fit/optimize`,
        {
          actorId: args.actorId,
          refId: args.refId,
          maxIterations: args.maxIterations || 60,
          allowCadenceTune: Boolean(args.allowCadenceTune),
          sync: true,
        },
        { timeoutMs: 120000 }
      );
      if (args.approve && res && res.result) {
        await callVideoStudio(
          "POST",
          `/api/projects/${pid}/manual/scenes/${encodeURIComponent(args.sceneId)}/motion-fit/approve`,
          { actorId: args.actorId }
        );
      }
      return res;
    }
    if (act === "motion_fit_approve") {
      if (!args.sceneId || !args.actorId) {
        throw new Error("sceneId and actorId are required for motion_fit_approve");
      }
      return await callVideoStudio(
        "POST",
        `/api/projects/${pid}/manual/scenes/${encodeURIComponent(args.sceneId)}/motion-fit/approve`,
        { actorId: args.actorId }
      );
    }
    if (act === "motion_fit_render_compare") {
      if (!args.sceneId || !args.refId) {
        throw new Error("sceneId and refId are required for motion_fit_render_compare");
      }
      return await callVideoStudio(
        "POST",
        `/api/projects/${pid}/manual/scenes/${encodeURIComponent(args.sceneId)}/motion-fit/render-compare`,
        { actorId: args.actorId || "", refId: args.refId },
        { timeoutMs: 180000 }
      );
    }
    throw new Error(`Unsupported cluster_video action '${act}'`);
  }
  if (name === "cluster_hud") {
    const act = args.action || "status";
    let baseUrl = "http://127.0.0.1:4100/even-caster";
    try {
      const h = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (!h.ok) throw new Error("not ok");
    } catch {
      const site = loadSiteConfig();
      const wsId = (site.nodes && site.nodes.workstation) || "";
      const invNodes = (loadInventory() && loadInventory().nodes) || [];
      const hostNode = (wsId && getNode(wsId)) || invNodes.find((n) => (n.roles || []).includes("controller") || n.platform === "linux");
      const ip = (hostNode && (hostNode.lanIp || hostNode.tailscaleIp)) || (site.endpoints && site.endpoints.workstationIp) || "127.0.0.1";
      baseUrl = `http://${ip}:4100/even-caster`;
    }
    const callHud = async (method, p, body) => {
      const r = await fetch(`${baseUrl}${p}`, {
        method,
        headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15000),
      });
      const json = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(json.error || `Even Caster HTTP ${r.status}`);
      return json;
    };
    if (act === "status") return await callHud("GET", "/api/state");
    if (act === "display") {
      return await callHud("POST", "/api/display", {
        title: args.title,
        text: args.body || args.prompt,
        lines: args.lines,
        ttlSec: args.ttlSec,
        ttlMs: args.ttlMs,
        clear: Boolean(args.clear),
        wake: args.wake !== false,
        source: "mcp:cluster_hud",
      });
    }
    if (act === "workflows") return await callHud("GET", "/api/workflows");
    if (act === "activate_workflow") {
      return await callHud("POST", "/api/workflows/activate", { id: args.workflowId || args.id || "call" });
    }
    if (act === "create_workflow") {
      return await callHud("POST", "/api/workflows", {
        id: args.workflowId || args.id,
        name: args.name || args.title,
        description: args.description || args.body || "",
        mode: args.mode || "direct",
        systemPrompt: args.systemPrompt || args.prompt || "",
        triggerPhrases: args.triggerPhrases,
        ttlSec: args.ttlSec || 0,
        activate: args.activate === true,
      });
    }
    if (act === "delete_workflow") {
      const wfId = args.workflowId || args.id;
      if (!wfId) throw new Error("workflowId is required for delete_workflow");
      return await callHud("DELETE", `/api/workflows/${encodeURIComponent(wfId)}`);
    }
    if (act === "channels") return await callHud("GET", "/api/hud/channels");
    if (act === "pairing") return await callHud("GET", "/api/pairing");
    if (act === "push") {
      return await callHud("POST", "/api/hud/push", {
        kind: args.kind || "scene",
        channel: args.channel,
        type: args.type || "card",
        title: args.title,
        lines: args.lines,
        items: args.items,
        steps: args.steps,
        columns: args.columns,
        rows: args.rows,
        footer: args.footer,
        pin: args.pin,
        body: args.body,
        ttlMs: args.ttlMs,
        priority: args.priority,
        preset: args.preset,
        replace: args.replace,
        activate: args.activate,
        ifActiveChannel: args.ifActiveChannel,
        wake: args.wake,
        alsoToast: args.alsoToast,
        source: "mcp:cluster_hud",
      });
    }
    if (act === "render") {
      return await callHud("POST", "/api/hud/scene", {
        type: args.type || "card",
        title: args.title,
        lines: args.lines,
        items: args.items,
        steps: args.steps,
        columns: args.columns,
        rows: args.rows,
        footer: args.footer,
        pin: args.pin,
        body: args.body,
        ttlMs: args.ttlMs,
        source: "mcp:cluster_hud",
      });
    }
    if (act === "toast") {
      return await callHud("POST", "/api/hud/toast", {
        title: args.title || "Pocket Cloud",
        body: args.body || "",
        ttlMs: args.ttlMs,
        priority: args.priority || "normal",
        source: "mcp:cluster_hud",
      });
    }
    if (act === "clear") return await callHud("POST", "/api/hud/clear", { force: true });
    if (act === "back") return await callHud("POST", "/api/hud/back", {});
    if (act === "profile") return await callHud("POST", "/api/hud/profile", { profile: args.profile });
    if (act === "preset") return await callHud("POST", "/api/hud/preset", { preset: args.preset || "status" });
    if (act === "ask") return await callHud("POST", "/api/hud/ask", { prompt: args.prompt });
    if (act === "palace") return await callHud("GET", "/api/palace");
    if (act === "remember") {
      return await callHud("POST", "/api/palace/memory", {
        title: args.title,
        content: args.body || args.prompt || args.title,
        category: args.category || "Highlight",
        tags: args.tags || [],
        source: "mcp:cluster_hud",
      });
    }
    if (act === "recap") return await callHud("POST", "/api/palace/recap", {});
    if (act === "scribe") {
      return await callHud("POST", "/api/scribe/toggle", {
        active: args.active,
        micSource: args.micSource,
      });
    }
    if (act === "comms") return await callHud("GET", "/api/comms/sessions");
    throw new Error(`Unsupported cluster_hud action '${act}'`);
  }
  if (name === "cluster_cmd") {
    const { getClusterConfig } = require("./lib/cluster");
    const { clusterToken } = getClusterConfig();
    const act = String(args.action || "catalog").trim().toLowerCase();
    const callBus = async (apiPath, { method = "GET", body = null, timeoutMs = 10000 } = {}) => {
      const headers = { Accept: "application/json" };
      if (clusterToken) headers["X-Cluster-Token"] = clusterToken;
      if (body !== null) headers["Content-Type"] = "application/json";
      const baseUrls = [
        process.env.CLUSTER_AGENT_URL ? process.env.CLUSTER_AGENT_URL.replace(/\/+$/, "") : null,
        "http://127.0.0.1:8080",
        "http://pocket-cloud.local:8080",
      ].filter(Boolean);
      let lastErr = null;
      for (const base of baseUrls) {
        try {
          const res = await fetch(`${base}${apiPath}`, {
            method,
            headers,
            body: body !== null ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(timeoutMs),
          });
          const data = await res.json().catch(() => ({ ok: res.ok, status: res.status }));
          return { ...data, httpStatus: res.status };
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr || new Error("Unable to reach cluster-agent command bus");
    };

    if (act === "catalog") {
      const qs = new URLSearchParams();
      if (args.domain) qs.set("domain", args.domain);
      if (args.surface) qs.set("surface", args.surface);
      if (args.q) qs.set("q", args.q);
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return await callBus(`/api/cmd/catalog${suffix}`, { method: "GET" });
    }
    if (act === "history") {
      const qs = new URLSearchParams();
      if (args.limit) qs.set("limit", String(args.limit));
      if (args.domain) qs.set("domain", args.domain);
      if (args.surface) qs.set("surface", args.surface);
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      return await callBus(`/api/cmd/history${suffix}`, { method: "GET" });
    }
    if (act === "resolve") {
      return await callBus("/api/cmd/resolve", {
        method: "POST",
        body: {
          actionId: args.actionId || null,
          intent: args.intent || null,
          params: args.params || {},
          source: { surface: args.surface || "mcp", actor: "agent" },
          options: { dryRun: Boolean(args.dryRun), confirmCritical: Boolean(args.confirmCritical) },
        },
      });
    }
    if (act === "dispatch") {
      const payload = Array.isArray(args.batch)
        ? {
            batch: args.batch,
            sequential: Boolean(args.sequential),
            source: { surface: args.surface || "mcp", actor: "agent" },
            options: { dryRun: Boolean(args.dryRun), confirmCritical: Boolean(args.confirmCritical) },
          }
        : {
            actionId: args.actionId || null,
            intent: args.intent || null,
            params: args.params || {},
            source: { surface: args.surface || "mcp", actor: "agent" },
            options: { dryRun: Boolean(args.dryRun), confirmCritical: Boolean(args.confirmCritical) },
          };
      return await callBus("/api/cmd/dispatch", { method: "POST", body: payload });
    }
    throw new Error(`Unsupported cluster_cmd action '${act}'`);
  }
  throw new Error(`Unknown tool: ${name}`);
}

function readResource(uri) {
  const store = getGraphStore({ autoSyncIfEmpty: true });
  if (uri === "pocketcloud://graph/summary") {
    return { uri, mimeType: "application/json", text: JSON.stringify(store.summary(), null, 2) };
  }
  if (uri === "pocketcloud://graph/actions") {
    return { uri, mimeType: "application/json", text: JSON.stringify(store.listActions(), null, 2) };
  }
  throw new Error(`Unknown resource URI: ${uri}`);
}

function sendResponse(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}

function sendError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = msg;
  try {
    if (method === "notifications/initialized") return;
    if (method === "initialize") {
      const protocolVersion = (params && params.protocolVersion) || "2024-11-05";
      return sendResponse(id, {
        protocolVersion,
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "android-cluster", version: "1.1.0" },
      });
    }
    if (method === "ping") {
      return sendResponse(id, {});
    }
    if (method === "tools/list") {
      return sendResponse(id, { tools: TOOLS });
    }
    if (method === "resources/list") {
      return sendResponse(id, { resources: RESOURCES });
    }
    if (method === "resources/read") {
      const uri = params && params.uri;
      const content = readResource(uri);
      return sendResponse(id, { contents: [content] });
    }
    if (method === "tools/call") {
      const toolName = params && params.name;
      const toolArgs = (params && params.arguments) || {};
      try {
        const result = await runTool(toolName, toolArgs);
        return sendResponse(id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        });
      } catch (err) {
        return sendResponse(id, {
          content: [{ type: "text", text: JSON.stringify({ error: err.message }, null, 2) }],
          isError: true,
        });
      }
    }
    if (id !== undefined) {
      return sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (id !== undefined) {
      return sendError(id, -32603, err.message);
    }
  }
});
