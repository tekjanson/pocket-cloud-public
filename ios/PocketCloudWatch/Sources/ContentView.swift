import SwiftUI

struct ContentView: View {
    @ObservedObject var manager: WatchBridgeManager
    @ObservedObject var client: PocketCloudClient

    @State private var brightness: Double = 175
    @State private var selectedScreen: String = "watch"
    @State private var notifTitle: String = "Pocket Cloud"
    @State private var notifBody: String = "Hello from iPhone!"

    var body: some View {
        TabView {
            watchTab
                .tabItem {
                    Label("Watch", systemImage: "applewatch")
                }

            pocketCloudTab
                .tabItem {
                    Label("Pocket Cloud", systemImage: "cloud.fill")
                }

            logTab
                .tabItem {
                    Label("Bridge Log", systemImage: "terminal")
                }

            setupTab
                .tabItem {
                    Label("Setup", systemImage: "info.circle")
                }
        }
        .tint(Color(red: 0.22, green: 0.74, blue: 0.97))
    }

    // MARK: - Watch Tab

    private var watchTab: some View {
        NavigationStack {
            List {
                Section {
                    HStack {
                        Circle()
                            .fill(manager.bridgeReady ? Color.green : (manager.isConnected ? Color.yellow : Color.red))
                            .frame(width: 12, height: 12)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(manager.watchName)
                                .font(.headline)
                            Text(connectionSubtitle)
                                .font(.caption)
                                .foregroundColor(.secondary)
                        }
                        Spacer()
                        Text(manager.internetAvailable ? "NET OK" : "NO NET")
                            .font(.caption2.bold())
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(manager.internetAvailable ? Color.green.opacity(0.2) : Color.orange.opacity(0.2))
                            .foregroundColor(manager.internetAvailable ? .green : .orange)
                            .clipShape(Capsule())
                    }

                    HStack(spacing: 12) {
                        Button {
                            manager.connectOrScan()
                        } label: {
                            Label(manager.isScanning ? "Scanning..." : "Connect / Scan", systemImage: "dot.radiowaves.left.and.right")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(manager.isScanning)

                        if manager.isConnected {
                            Button("Disconnect", role: .destructive) {
                                manager.disconnect()
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                }

                Section("Telemetry") {
                    LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 12) {
                        metricCard(
                            title: "Battery",
                            value: manager.telemetry.battery.map { $0 >= 0 ? "\($0)%" : "USB" } ?? "—",
                            accent: manager.telemetry.charging ? .orange : .green
                        )
                        metricCard(title: "Steps", value: "\(manager.telemetry.steps)", accent: .cyan)
                        metricCard(title: "Watch Wi-Fi", value: manager.telemetry.wifiConnected ? "Online" : "Off", accent: manager.telemetry.wifiConnected ? .green : .gray)
                        metricCard(title: "Firmware", value: manager.telemetry.firmware, accent: .blue)
                    }
                    .padding(.vertical, 4)
                }

                Section("Smart Controls") {
                    HStack {
                        Button("Sync Time") {
                            manager.syncTimeNow()
                        }
                        .buttonStyle(.bordered)
                        .disabled(!manager.bridgeReady)

                        Button("Push Cluster Status") {
                            manager.pushClusterStatusToWatch()
                        }
                        .buttonStyle(.bordered)
                        .disabled(!manager.bridgeReady)
                    }

                    VStack(alignment: .leading) {
                        Text("Brightness: \(Int(brightness))")
                            .font(.subheadline)
                        Slider(value: $brightness, in: 30...255, step: 5) { editing in
                            if !editing && manager.bridgeReady {
                                manager.sendWatchCommand("bright", value: Int(brightness))
                            }
                        }
                    }

                    Picker("Active Screen", selection: $selectedScreen) {
                        Text("Watch").tag("watch")
                        Text("iPhone").tag("iphone")
                        Text("Pocket").tag("pocket")
                        Text("Notifs").tag("notifs")
                    }
                    .pickerStyle(.segmented)
                    .onChange(of: selectedScreen) { newValue in
                        if manager.bridgeReady {
                            manager.sendWatchCommand("screen", value: newValue)
                        }
                    }
                }

                Section("Send Notification to Watch") {
                    TextField("Title", text: $notifTitle)
                    TextField("Message", text: $notifBody)
                    Button("Send Notification") {
                        manager.sendNotification(title: notifTitle, body: notifBody)
                    }
                    .disabled(!manager.bridgeReady)
                }
            }
            .navigationTitle("PocketCloud Watch")
        }
    }

    // MARK: - Pocket Cloud Tab

    private var pocketCloudTab: some View {
        NavigationStack {
            Form {
                Section("Endpoints") {
                    TextField("Primary URL (Cloudflare / HTTPS)", text: $client.primaryBaseURL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                    TextField("Fallback URL (LAN / Tailscale)", text: $client.fallbackBaseURL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                    SecureField("Bearer Token (optional)", text: $client.bearerToken)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }

                Section("Connection Check") {
                    Button("Test Connection") {
                        manager.testPocketCloudConnection()
                    }
                    if !manager.lastClusterTest.isEmpty {
                        Text(manager.lastClusterTest)
                            .font(.caption)
                            .foregroundColor(manager.lastClusterTest.hasPrefix("Failed") ? .red : .green)
                    }
                }

                Section("Quick Actions") {
                    Button("Lock All Doors") {
                        manager.triggerQuickAction("lock-all")
                    }
                    Button("Play / Pause Media") {
                        manager.triggerQuickAction("media-toggle")
                    }
                    Button("Ping Polly (Push Status)") {
                        manager.triggerQuickAction("ping-polly")
                    }
                }
            }
            .navigationTitle("Pocket Cloud")
        }
    }

    // MARK: - Bridge Log Tab

    private var logTab: some View {
        NavigationStack {
            List(manager.logs) { entry in
                HStack(alignment: .top, spacing: 8) {
                    Text(entry.direction.rawValue)
                        .font(.caption2.monospaced().bold())
                        .padding(.horizontal, 5)
                        .padding(.vertical, 2)
                        .background(logColor(entry.direction).opacity(0.2))
                        .foregroundColor(logColor(entry.direction))
                        .cornerRadius(4)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(entry.summary)
                            .font(.caption.monospaced())
                        Text(entry.timestamp, style: .time)
                            .font(.caption2)
                            .foregroundColor(.secondary)
                    }
                }
            }
            .navigationTitle("Bridge Log")
            .toolbar {
                Button("Clear") {
                    manager.clearLogs()
                }
            }
        }
    }

    // MARK: - Setup Tab

    private var setupTab: some View {
        NavigationStack {
            List {
                Section("1. Pair Watch in iOS Settings") {
                    Text("Open Settings -> Bluetooth and pair with 'PocketCloud' first. This enables native iOS ANCS notifications, incoming calls, time sync, and HID media controls 24/7.")
                        .font(.subheadline)
                }
                Section("2. Connect This App") {
                    Text("Tap Connect / Scan on the Watch tab. Once subscribed, the watch status pill shows 'NET' and relays Pocket Cloud HTTP/action requests over BLE without draining watch Wi-Fi.")
                        .font(.subheadline)
                }
                Section("3. SideStore / AltStore Updates") {
                    Text("GitHub Actions compiles PocketCloudWatch-unsigned.ipa on macOS. Install it once via SideStore/AltStore/Sideloadly to refresh automatically without a Mac.")
                        .font(.subheadline)
                }
                Section("BLE GATT UUIDs") {
                    LabeledContent("Service", value: "7A510001-...6574")
                    LabeledContent("RX (Phone->Watch)", value: "7A510002-...6574")
                    LabeledContent("TX (Watch->Phone)", value: "7A510003-...6574")
                    LabeledContent("Bluetooth State", value: manager.bluetoothState)
                }
            }
            .navigationTitle("Setup")
        }
    }

    private var connectionSubtitle: String {
        if manager.bridgeReady { return "BLE Bridge Ready (v1)" }
        if manager.isConnected { return "Connected, discovering bridge..." }
        return "Bluetooth: \(manager.bluetoothState)"
    }

    private func metricCard(title: String, value: String, accent: Color) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title.uppercased())
                .font(.caption2.bold())
                .foregroundColor(.secondary)
            Text(value)
                .font(.title3.bold())
                .foregroundColor(accent)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(Color(UIColor.secondarySystemGroupedBackground))
        .cornerRadius(12)
    }

    private func logColor(_ dir: BridgeLogEntry.Direction) -> Color {
        switch dir {
        case .tx: return .cyan
        case .rx: return .green
        case .http: return .orange
        case .sys: return .blue
        case .err: return .red
        }
    }
}
