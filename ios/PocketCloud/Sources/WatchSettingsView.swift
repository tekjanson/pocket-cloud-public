import SwiftUI

struct WatchSettingsView: View {
    @ObservedObject var config: AppConfig
    @ObservedObject var sessionStore: PortalSessionStore
    @ObservedObject var audioManager: CallAudioManager
    let relayClient: PocketCloudRelayClient
    @ObservedObject var watchManager: WatchBridgeManager
    @ObservedObject var pushManager: PushNotificationManager
    var onSelectProfile: ((ClusterProfile) -> Void)?

    @State private var showSwitcher = false
    @State private var editorDraft: ClusterProfileDraft?

    private let logTimeFormatter: DateFormatter = {
        let df = DateFormatter()
        df.dateFormat = "HH:mm:ss"
        return df
    }()

    var body: some View {
        NavigationView {
            List {
                statusPillsSection
                pushNotificationsSection
                clustersAndAccountsSection
                browserFallbackSection
                watchRelayControlsSection
                relayLogSection
            }
            .listStyle(.insetGrouped)
            .navigationTitle("Watch & Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        showSwitcher = true
                    } label: {
                        Label("Clusters", systemImage: "square.stack.3d.up")
                    }
                }
            }
            .sheet(isPresented: $showSwitcher) {
                ClusterSwitcherSheet(
                    config: config,
                    relayClient: relayClient,
                    onSelectProfile: { target in
                        selectProfile(target)
                    },
                    onActiveProfileUpdated: { _ in
                        sessionStore.reloadAll()
                    }
                )
            }
            .sheet(item: $editorDraft) { draft in
                ClusterProfileEditorSheet(
                    initialDraft: draft,
                    config: config,
                    relayClient: relayClient,
                    onSaved: { saved, wasNew in
                        if wasNew {
                            selectProfile(saved)
                        } else if config.activeProfile?.id == saved.id {
                            sessionStore.reloadAll()
                        }
                    }
                )
            }
        }
        .navigationViewStyle(.stack)
    }

    private var statusPillsSection: some View {
        Section("Live Status") {
            HStack {
                Label("Audio Route", systemImage: audioManager.isBluetoothRoute ? "airpodspro" : "speaker.wave.2.fill")
                Spacer()
                Text(audioManager.currentRouteName)
                    .font(.subheadline)
                    .foregroundColor(.secondary)
                    .lineLimit(1)
                statusBadge(
                    audioManager.isCallActive ? (audioManager.isMuted ? "Muted" : "Call") : "Idle",
                    color: audioManager.isCallActive ? (audioManager.isMuted ? .orange : .green) : .secondary
                )
            }

            HStack {
                Label("CallKit", systemImage: "phone.connection")
                Spacer()
                Text(audioManager.lastCallKitStatus)
                    .font(.subheadline)
                    .foregroundColor(.secondary)
                    .lineLimit(1)
                statusBadge(
                    audioManager.isCallKitActive ? "Active" : (audioManager.lastCallKitStatus.hasPrefix("Error") ? "Error" : "Idle"),
                    color: audioManager.isCallKitActive ? .green : (audioManager.lastCallKitStatus.hasPrefix("Error") ? .red : .secondary)
                )
            }

            HStack {
                Label("Waveshare Watch", systemImage: "applewatch.radiowaves.left.and.right")
                Spacer()
                Text(watchManager.watchName)
                    .font(.subheadline)
                    .foregroundColor(.secondary)
                    .lineLimit(1)
                statusBadge(
                    watchManager.bridgeReady ? "Ready" : (watchManager.isConnected ? "Linking" : (watchManager.isScanning ? "Scanning" : "Offline")),
                    color: watchManager.bridgeReady ? .green : (watchManager.isConnected ? .orange : .secondary)
                )
            }

            HStack {
                Label("Relay Telemetry", systemImage: "antenna.radiowaves.left.and.right")
                Spacer()
                Text("BT: \(watchManager.bluetoothState) · Net: \(watchManager.internetAvailable ? "Online" : "Offline")")
                    .font(.caption)
                    .foregroundColor(.secondary)
            }

            HStack(spacing: 12) {
                telemetryChip(title: "Batt", value: watchManager.telemetry.battery.map { "\($0)%" } ?? "—")
                telemetryChip(title: "FW", value: watchManager.telemetry.firmware)
                telemetryChip(title: "ZB", value: "\(watchManager.telemetry.zigbeeEventsRelayed)")
                telemetryChip(title: "Cookies", value: "\(config.syncedCookieCount)")
            }
            .padding(.vertical, 2)
        }
    }

    private var pushNotificationsSection: some View {
        Section("Push Notifications (APNs)") {
            HStack {
                Label("Permission", systemImage: "bell.badge.fill")
                Spacer()
                statusBadge(
                    pushManager.permissionLabel,
                    color: (pushManager.authorizationStatus == .authorized || pushManager.authorizationStatus == .provisional)
                        ? .green
                        : (pushManager.authorizationStatus == .denied ? .red : .orange)
                )
            }

            HStack {
                Label("Device Registration", systemImage: "iphone.radiowaves.left.and.right")
                Spacer()
                statusBadge(
                    pushManager.isRegistered ? "Registered" : (pushManager.deviceTokenHex.isEmpty ? "No Token" : "Pending"),
                    color: pushManager.isRegistered ? .green : .orange
                )
            }

            HStack(spacing: 12) {
                telemetryChip(title: "Env", value: pushManager.environment == "sandbox" ? "Sandbox" : "Prod")
                telemetryChip(title: "Token", value: pushManager.tokenSuffix.isEmpty ? "—" : "…\(pushManager.tokenSuffix)")
                telemetryChip(title: "Host", value: pushManager.lastRegisteredHost.isEmpty ? "—" : pushManager.lastRegisteredHost)
            }
            .padding(.vertical, 2)

            if !pushManager.lastRegistrationError.isEmpty {
                Text(pushManager.lastRegistrationError)
                    .font(.caption)
                    .foregroundColor(.orange)
            }

            if !pushManager.lastTestResult.isEmpty {
                Text(pushManager.lastTestResult)
                    .font(.caption)
                    .foregroundColor(pushManager.lastTestResult.contains("sent") ? .green : .orange)
            }

            HStack(spacing: 10) {
                if pushManager.authorizationStatus == .denied {
                    Button("Open Settings") {
                        pushManager.openIOSSettings()
                    }
                    .buttonStyle(.borderedProminent)
                } else {
                    Button(pushManager.isRegistered ? "Re-Register" : "Enable Push") {
                        if pushManager.authorizationStatus == .authorized || pushManager.authorizationStatus == .provisional {
                            pushManager.syncRegistrationIfNeeded(force: true)
                        } else {
                            pushManager.requestAuthorizationAndRegister()
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(pushManager.isBusy)
                }

                Button("Send Test Push") {
                    pushManager.sendTestPush()
                }
                .buttonStyle(.bordered)
                .disabled(pushManager.isBusy || !pushManager.isRegistered)
            }
        }
    }

    private var clustersAndAccountsSection: some View {
        Section("Clusters & Accounts") {
            if let active = config.activeProfile {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                        Circle()
                            .fill(active.accent.color)
                            .frame(width: 10, height: 10)
                        Text(active.displayName)
                            .font(.headline)
                            .lineLimit(1)
                        if !active.accountLabel.isEmpty {
                            statusBadge(active.accountLabel, color: active.accent.color)
                        }
                        Spacer()
                        statusBadge(active.useFallbackForPortal ? "LAN" : "Active", color: active.useFallbackForPortal ? .orange : .green)
                    }

                    Text(active.primaryBaseURL)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundColor(.secondary)
                        .textSelection(.enabled)

                    if !active.cleanFallbackBaseURL.isEmpty {
                        Text("Fallback: \(active.cleanFallbackBaseURL)")
                            .font(.system(.caption2, design: .monospaced))
                            .foregroundColor(.secondary)
                    }

                    HStack(spacing: 10) {
                        Button("Switch") {
                            showSwitcher = true
                        }
                        .buttonStyle(.borderedProminent)

                        Button("Edit") {
                            let token = config.bearerToken(for: active.id)
                            editorDraft = ClusterProfileDraft.from(profile: active, bearerToken: token)
                        }
                        .buttonStyle(.bordered)
                    }
                }
                .padding(.vertical, 2)

                if !active.cleanFallbackBaseURL.isEmpty {
                    Toggle(
                        "Use LAN Fallback for WebViews",
                        isOn: Binding(
                            get: { config.useFallbackForPortal },
                            set: { config.useFallbackForPortal = $0 }
                        )
                    )
                }

                let others = config.profiles.filter { $0.id != active.id }
                if !others.isEmpty {
                    ForEach(others) { profile in
                        Button {
                            selectProfile(profile)
                        } label: {
                            HStack(spacing: 10) {
                                Circle()
                                    .fill(profile.accent.color)
                                    .frame(width: 9, height: 9)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(profile.displayName)
                                        .font(.subheadline)
                                        .foregroundColor(.primary)
                                    Text(profile.subtitle)
                                        .font(.system(.caption2, design: .monospaced))
                                        .foregroundColor(.secondary)
                                        .lineLimit(1)
                                }
                                Spacer()
                                Image(systemName: "arrow.right.circle")
                                    .foregroundColor(.secondary)
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            Button {
                let all = ProfileAccent.allCases
                editorDraft = ClusterProfileDraft(accent: all[config.profiles.count % all.count])
            } label: {
                Label("Add Cluster or Account", systemImage: "plus.circle.fill")
            }

            HStack(spacing: 10) {
                Button("Test Relay") {
                    watchManager.testPocketCloudConnection()
                }
                .buttonStyle(.borderedProminent)

                Button("Sync Cookies") {
                    Task { await config.syncWebCookiesToSharedStorage() }
                }
                .buttonStyle(.bordered)

                Button("Reload Tabs") {
                    sessionStore.reloadAll()
                }
                .buttonStyle(.bordered)
            }

            if !watchManager.lastClusterTest.isEmpty {
                Text(watchManager.lastClusterTest)
                    .font(.caption)
                    .foregroundColor(.secondary)
            }
        }
    }

    private var browserFallbackSection: some View {
        Section("Browser Fallback") {
            Toggle("Prefer Google Chrome for Fallback", isOn: $config.preferChromeFallback)

            HStack {
                Label("Google Chrome", systemImage: "globe")
                Spacer()
                Text(BrowserLauncher.isChromeInstalled ? "Installed" : "Not detected (uses Safari)")
                    .font(.caption)
                    .foregroundColor(BrowserLauncher.isChromeInstalled ? .green : .secondary)
            }

            if !config.chromePreferredAppNames.isEmpty {
                HStack {
                    Text("\(config.chromePreferredAppNames.count) app(s) set to always open in Chrome")
                        .font(.caption)
                        .foregroundColor(.secondary)
                    Spacer()
                    Button("Reset") {
                        config.clearChromePreferredApps()
                    }
                    .font(.caption.bold())
                }
            }
        }
    }

    private var watchRelayControlsSection: some View {
        Section("BLE & Zigbee Bridge Controls") {
            if watchManager.bluetoothState == "Unauthorized" {
                Label("Bluetooth permission is denied — enable Bluetooth for Pocket Cloud in iOS Settings.", systemImage: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundColor(.orange)
            } else if watchManager.bluetoothState == "Powered Off" {
                Label("Bluetooth is turned off on this iPhone.", systemImage: "bluetooth")
                    .font(.caption)
                    .foregroundColor(.orange)
            } else if let last = watchManager.telemetry.lastUpdated {
                Text("Auto-connect active · Last watch telemetry at \(logTimeFormatter.string(from: last))")
                    .font(.caption2)
                    .foregroundColor(.secondary)
            } else {
                Text("Auto-connect active · Waiting for Waveshare PocketCloud watch...")
                    .font(.caption2)
                    .foregroundColor(.secondary)
            }

            HStack(spacing: 10) {
                Button(watchManager.isConnected ? "Disconnect" : "Connect Watch") {
                    if watchManager.isConnected {
                        watchManager.disconnect()
                    } else {
                        watchManager.connectOrScan()
                    }
                }
                .buttonStyle(.borderedProminent)
                .tint(watchManager.isConnected ? .red : .accentColor)

                Button("Fresh Rescan") {
                    watchManager.freshRescan()
                }
                .buttonStyle(.bordered)
            }

            HStack(spacing: 10) {
                Button("Sync Time") {
                    watchManager.syncTimeNow()
                }
                .buttonStyle(.bordered)
                .disabled(!watchManager.bridgeReady)

                Button("Push Status") {
                    watchManager.pushClusterStatusToWatch()
                }
                .buttonStyle(.bordered)
                .disabled(!watchManager.bridgeReady)

                Button("Test Notify") {
                    watchManager.sendNotification(title: "Pocket Cloud", body: "iOS ↔ Watch bridge is live!", source: "PC")
                }
                .buttonStyle(.bordered)
                .disabled(!watchManager.bridgeReady)
            }

            HStack(spacing: 10) {
                Button("Ping Polly") {
                    watchManager.triggerQuickAction("ping-polly")
                }
                .buttonStyle(.bordered)

                Button("Lock All") {
                    watchManager.triggerQuickAction("lock-all")
                }
                .buttonStyle(.bordered)

                Button("Play/Pause") {
                    watchManager.triggerQuickAction("media-toggle")
                }
                .buttonStyle(.bordered)
            }

            if !watchManager.bridgeReady && !watchManager.candidates.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Paired / Nearby BLE Devices")
                        .font(.caption.bold())
                        .foregroundColor(.secondary)
                    ForEach(watchManager.candidates) { candidate in
                        HStack(spacing: 8) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(candidate.name)
                                    .font(.subheadline)
                                    .lineLimit(1)
                                HStack(spacing: 6) {
                                    statusBadge(
                                        candidate.source,
                                        color: candidate.source == "Paired iOS" ? .blue : .secondary
                                    )
                                    if let rssi = candidate.rssi {
                                        Text("\(rssi) dBm")
                                            .font(.system(.caption2, design: .monospaced))
                                            .foregroundColor(.secondary)
                                    }
                                }
                            }
                            Spacer()
                            Button("Connect") {
                                watchManager.connectToCandidate(id: candidate.id)
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                        .padding(.vertical, 2)
                    }
                }
                .padding(.top, 4)
            }
        }
    }

    private var relayLogSection: some View {
        Section {
            if watchManager.logs.isEmpty {
                Text("No relay frames yet.")
                    .font(.caption)
                    .foregroundColor(.secondary)
            } else {
                ForEach(watchManager.logs.prefix(60)) { entry in
                    HStack(alignment: .top, spacing: 8) {
                        Text(entry.direction.rawValue)
                            .font(.system(.caption2, design: .monospaced).bold())
                            .foregroundColor(color(for: entry.direction))
                            .frame(width: 34, alignment: .leading)
                        Text(entry.summary)
                            .font(.system(.caption, design: .monospaced))
                            .textSelection(.enabled)
                        Spacer(minLength: 4)
                        Text(logTimeFormatter.string(from: entry.timestamp))
                            .font(.system(.caption2, design: .monospaced))
                            .foregroundColor(.secondary)
                    }
                }
            }
        } header: {
            HStack {
                Text("Live TX / RX / HTTP / ZB Log")
                Spacer()
                if !watchManager.logs.isEmpty {
                    Button("Clear") {
                        watchManager.clearLogs()
                    }
                    .font(.caption)
                }
            }
        }
    }

    private func selectProfile(_ target: ClusterProfile) {
        if let onSelectProfile = onSelectProfile {
            onSelectProfile(target)
        } else {
            if audioManager.isCallActive {
                audioManager.setCallAudioActive(false)
            }
            config.selectProfile(target.id)
            sessionStore.reloadAll()
        }
    }

    private func statusBadge(_ text: String, color: Color) -> some View {
        Text(text)
            .font(.caption2.bold())
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(color.opacity(0.18))
            .foregroundColor(color)
            .clipShape(Capsule())
    }

    private func telemetryChip(title: String, value: String) -> some View {
        VStack(spacing: 2) {
            Text(title)
                .font(.caption2)
                .foregroundColor(.secondary)
            Text(value)
                .font(.system(.caption, design: .monospaced).bold())
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 6)
        .background(Color.secondary.opacity(0.12))
        .cornerRadius(8)
    }

    private func color(for direction: BridgeLogEntry.Direction) -> Color {
        switch direction {
        case .tx: return .blue
        case .rx: return .green
        case .http: return .cyan
        case .zb: return .purple
        case .sys: return .secondary
        case .err: return .red
        }
    }
}
