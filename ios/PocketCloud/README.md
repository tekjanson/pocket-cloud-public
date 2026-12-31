# Pocket Cloud iOS (V1 Base Platform)

Minimal native iOS shell (`com.swiftirons.pocketcloud`, iOS 16+) built with pure Swift, SwiftUI, UIKit, WebKit, AVFoundation, MediaPlayer, CoreBluetooth, Network, and Security. Zero third-party packages and zero Tailscale / VPN SDK dependencies.

## Architecture

- **Flexible multi-cluster & multi-account portal (no Tailscale):** First-run onboarding lets you pick any subdomain (e.g., `home`, `work`, `gobble-group-chip`), custom domain (defaults to `pocket-cloud.dev`), or full self-hosted server URL (`https://...` or `http://ip:port`) with zero hardcoded `home.pocket-cloud.dev` default. Supports unlimited saved profiles, multiple user/account labels on the same subdomain, optional per-profile LAN fallback (`NSAllowsLocalNetworking = true`, no global `NSAllowsArbitraryLoads`), and `pocketcloud://connect?...` deep-link prefill.
- **Native APNs push & deep-link routing (`pocketcloud://open`):** Receives direct Apple Push Notification service (APNs) HTTP/2 alerts with `POCKET_CALL_CALLBACK` (**Call Me Back**, **Read Summary**, **Dismiss**) and `AGY_SESSION` (**Open Session**, **Mark Read**) actions. Tapping an alert or action launches the Pocket Cloud iOS app directly, matches the cluster profile by host, switches to the target tab (`agy`, `call`, `apps`, or `watch`), and dispatches `pc-native-deep-link` to open the exact AGY session or Pocket Call callback/summary cleanly on both cold launch and warm resume without reloading active calls.
- **Per-profile isolated sessions & Keychain tokens:** On iOS 17+, every saved profile gets its own isolated `WKWebsiteDataStore(forIdentifier:)` and Keychain bearer token (`pc_bearer_token_<uuid>`) so cookies, localStorage, and accounts never bleed across subdomains or users. `PocketCloudRelayClient` uses an ephemeral `URLSession` that attaches only the active profile's matching cookies and bearer token.
- **All Pocket Cloud apps in-app + Google Chrome fallback:** The 4-tab shell (`Call`, `AGY`, `Apps`, `Watch`) includes a dynamic **Apps** launcher powered by `/api/cluster/apps` and `/api/apps/drawer` (with core fallback list until signed in). Every app renders inside a kept-alive in-app `WKWebView` with back/forward controls, `target="_blank"` / `window.open` same-origin routing (so clicking an app link from Call or AGY opens it in `Apps` without dropping your call), and AirPlay enabled for media/casting apps. Every app tile, active app bar, Call/AGY header, and error banner provides a 1-tap **Google Chrome** fallback (`googlechromes://` / `googlechrome://`, gracefully falling back to Safari if Chrome is not installed) plus a per-app **Always Open in Chrome** toggle.
- **Kept-alive WebViews:** Pocket Call (`/pocket-call/`), AGY Chat (`/#agy`), and the active `Apps` WebView stay mounted inside a `ZStack` toggling opacity/hit-testing so switching tabs mid-call never drops the WebSocket or `AudioWorklet`. Switching profiles cleanly recreates the WebViews with the new profile's isolated data store.
- **Native CallKit, `AVAudioEngine`, AirPods & background audio:** `CallAudioManager` integrates **CallKit** (`CXProvider` / `CXCallController`, `includesCallsInRecents = false`, using `voip` + `audio` in `UIBackgroundModes`) and owns a native in-process **`NativeCallAudioEngine`** (`AVAudioEngine` + `AVAudioSourceNode` + hardware voice processing) so `WKWebView` never calls `getUserMedia()` or fights CallKit for `AVAudioSession`. AirPods stem single-squeeze cleanly triggers `CXSetMutedCallAction` (mute/unmute) and double-squeeze triggers `CXEndCallAction` (hang up). Audio frames (16 kHz mono Int16 capture, 24 kHz mono Int16 playback) and native CallKit diagnostics (`pc-native-diag`) bridge directly over `WebBridge`.
- **Auto-granted mic permissions:** `WKUIDelegate.webView(_:requestMediaCapturePermissionFor:...)` automatically grants capture permission for configured trusted Pocket Cloud hosts.
- **Waveshare ESP32-C6 BLE & Zigbee relay:** Preserves v2.3.0 watch GATT UUIDs (`7A510001/02/03-5043-4C44-8A42-506F636B6574`), 180-byte MTU chunking, newline-delimited JSON framing, and background restoration (`com.swiftirons.pocketcloud.ble.central`). Uses strict PocketCloud candidate matching (never hijacks unrelated OS-bonded HID devices), 10s connect timeout, automatic foreground/periodic reconnect, serialized FIFO TX queue (zero chunk interleaving between `hello` and `time`), throttled telemetry relay (`POST /api/watch/telemetry`), and forward-compatible Zigbee relay hooks (`zb_event` -> `POST /api/watch/zigbee/event` -> `zb_ack`, downlink `zb_cmd`). Compact `http_res` omits `body` unless `wantBody: true` to stay within the watch's `BRIDGE_LINE_MAX = 768`.

## Source Files

- `Sources/PocketCloudApp.swift` — App entry point, deep-link handler, compact cluster bar, and 3-tab `RootPortalView` (Call, AGY, Watch).
- `Sources/ClusterProfile.swift` — `ClusterProfile`, `ClusterProfileDraft`, `ClusterConnectionMode`, `ProfileAccent`, and `ClusterAddressParser` (subdomain/domain/custom URL parsing + deep links).
- `Sources/ClusterViews.swift` — `ClusterOnboardingView`, `ClusterSwitcherSheet`, `ClusterProfileEditorSheet`, smart-paste form, and connection probe UI.
- `Sources/ClusterApps.swift` — `BrowserLauncher` (Chrome fallback + Safari safety net), `ClusterAppItem`, and `ClusterAppStore` (live `/api/cluster/apps` & drawer sync).
- `Sources/AppsHubView.swift` — Dynamic 2-column Apps launcher grid, search/filter pills, kept-alive in-app WebView bar, and Chrome fallback menus.
- `Sources/AppConfig.swift` — Multi-profile persistence, V1 migration, per-profile Keychain bearer tokens, isolated `WKWebsiteDataStore` helpers, and `PortalSessionStore`.
- `Sources/CallAudioManager.swift` — CallKit (`CXProvider`/`CXCallController`), `AVAudioSession`, AirPods stem controls, interruptions, and `MPRemoteCommandCenter`.
- `Sources/NativeCallAudioEngine.swift` — In-process `AVAudioEngine` capture (16 kHz Int16 PCM + VPIO) and ring-buffered playback (24 kHz Int16 PCM via `AVAudioSourceNode`).
- `Sources/WebBridge.swift` — `window.__POCKET_CLOUD_IOS_APP__` and `window.PocketCloudNative` script bridge (with weak delegate wrapper).
- `Sources/PortalWebView.swift` — Kept-alive per-profile `WKWebView` wrapper with trusted-origin media auto-grant.
- `Sources/BridgeProtocol.swift` — Watch GATT UUIDs, framing, line buffer, and HTTP relay path allowlist.
- `Sources/PocketCloudRelayClient.swift` — Ephemeral profile-scoped cookie + Bearer authenticated HTTP relay client and `probeConnection`.
- `Sources/WatchBridgeManager.swift` — CoreBluetooth central manager, network monitor, HTTP/Zigbee relay loop.
- `Sources/WatchSettingsView.swift` — Active cluster summary, quick switcher, audio/BLE status pills, and live TX/RX/HTTP/ZB log.

## Build & Signing

Uses the same XcodeGen + GitHub Actions `macos-15-intel` pipeline pattern as Blink the End:

```bash
# Linux/macOS structural validation
./scripts/build-pocket-cloud-ios.sh --check-only

# macOS unsigned IPA (SideStore / AltStore / Sideloadly)
./scripts/build-pocket-cloud-ios.sh --unsigned

# Setup App Store Connect Bundle ID & Provisioning Profile (reuses existing .p8 / .p12)
node scripts/setup-pocket-cloud-ios-signing.mjs

# macOS signed TestFlight archive & upload
./scripts/build-pocket-cloud-ios.sh --testflight
```

CI workflow: `.github/workflows/build-ios-pocket-cloud.yml`.
- Artifact `PocketCloud-ios-unsigned-ipa` builds immediately with zero App Store Connect setup.
- TestFlight upload runs when all 7 secrets are configured (reusing Blink's 6 Apple/ASC secrets plus `POCKET_CLOUD_PROVISIONING_PROFILE_BASE64`).

Note: `ios/PocketCloudWatch/` remains untouched until V1 is validated on device.
