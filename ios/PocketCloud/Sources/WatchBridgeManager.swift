import Foundation
import CoreBluetooth
import Network
import AudioToolbox
import UserNotifications

struct DiscoveredWatchCandidate: Identifiable, Equatable {
    let id: UUID
    let name: String
    let source: String
    let rssi: Int?
}

final class WatchBridgeManager: NSObject, ObservableObject, CBCentralManagerDelegate, CBPeripheralDelegate {
    private enum Keys {
        static let lastPeripheralUUID = "pc_last_watch_uuid"
    }

    @Published var bluetoothState: String = "Starting"
    @Published var isScanning: Bool = false
    @Published var isConnected: Bool = false
    @Published var bridgeReady: Bool = false
    @Published var internetAvailable: Bool = false
    @Published var watchName: String = "Not connected"
    @Published var telemetry = WatchTelemetry()
    @Published var logs: [BridgeLogEntry] = []
    @Published var lastClusterTest: String = ""
    @Published var candidates: [DiscoveredWatchCandidate] = []

    let relayClient: PocketCloudRelayClient
    var onInboundFrame: (([String: Any]) -> Void)?

    private var central: CBCentralManager!
    private var watchPeripheral: CBPeripheral?
    private var rxCharacteristic: CBCharacteristic?
    private var txCharacteristic: CBCharacteristic?
    private let lineBuffer = BridgeLineBuffer()
    private let pathMonitor = NWPathMonitor()
    private let monitorQueue = DispatchQueue(label: "com.swiftirons.pocketcloud.netmonitor")

    private var reconnectWorkItem: DispatchWorkItem?
    private var connectTimeoutWorkItem: DispatchWorkItem?
    private var autoMonitorTimer: Timer?
    private var periodicTimeSyncTimer: Timer?
    private var ignoredPeripheralIDs = Set<UUID>()
    private var candidatePeripherals: [UUID: CBPeripheral] = [:]
    private var loggedCandidateIDs = Set<UUID>()
    private var txQueue: [Data] = []
    private var isDrainingTx = false
    private var lastTelemetryUploadAt: Date = .distantPast
    private var lastScanAttemptAt: Date = .distantPast
    private var didCompleteCurrentConnection = false

    private let dateFormatter: DateFormatter = {
        let df = DateFormatter()
        df.dateFormat = "yyyy-MM-dd HH:mm:ss"
        df.locale = Locale(identifier: "en_US_POSIX")
        return df
    }()

    init(relayClient: PocketCloudRelayClient) {
        self.relayClient = relayClient
        super.init()
        startNetworkMonitor()
        self.central = CBCentralManager(
            delegate: self,
            queue: nil,
            options: [CBCentralManagerOptionRestoreIdentifierKey: "com.swiftirons.pocketcloud.ble.central"]
        )
        startAutoMonitor()
    }

    deinit {
        pathMonitor.cancel()
        reconnectWorkItem?.cancel()
        connectTimeoutWorkItem?.cancel()
        autoMonitorTimer?.invalidate()
        periodicTimeSyncTimer?.invalidate()
    }

    // MARK: - Network Reachability & Auto-Monitor

    private func startNetworkMonitor() {
        pathMonitor.pathUpdateHandler = { [weak self] path in
            let online = (path.status == .satisfied)
            DispatchQueue.main.async {
                guard let self = self else { return }
                let changed = (online != self.internetAvailable)
                self.internetAvailable = online
                if changed && self.bridgeReady {
                    self.sendHello()
                }
            }
        }
        pathMonitor.start(queue: monitorQueue)
    }

    private func startAutoMonitor() {
        DispatchQueue.main.async { [weak self] in
            self?.autoMonitorTimer?.invalidate()
            self?.autoMonitorTimer = Timer.scheduledTimer(withTimeInterval: 8.0, repeats: true) { [weak self] _ in
                self?.autoMonitorTick()
            }
        }
    }

    private func autoMonitorTick() {
        guard central.state == .poweredOn else { return }
        if bridgeReady || isConnected || isScanning { return }

        // First silently check OS-bonded/connected peripherals (zero battery cost)
        if let candidate = findConnectedWatchCandidate() {
            log(.sys, "Auto-recovered bonded watch: \(candidate.name ?? candidate.identifier.uuidString)")
            attachAndConnect(candidate)
            return
        }

        // Retry saved UUID or scan periodically every 24s while disconnected
        if Date().timeIntervalSince(lastScanAttemptAt) >= 24.0 {
            connectOrScan()
        }
    }

    private func startPeriodicTimeSync() {
        DispatchQueue.main.async { [weak self] in
            self?.periodicTimeSyncTimer?.invalidate()
            self?.periodicTimeSyncTimer = Timer.scheduledTimer(withTimeInterval: 900.0, repeats: true) { [weak self] _ in
                guard let self = self, self.bridgeReady else { return }
                self.syncTimeNow()
            }
        }
    }

    private func stopPeriodicTimeSync() {
        DispatchQueue.main.async { [weak self] in
            self?.periodicTimeSyncTimer?.invalidate()
            self?.periodicTimeSyncTimer = nil
        }
    }

    // MARK: - Strict Candidate Selection

    private func isPocketCloudWatchName(_ name: String?) -> Bool {
        let lower = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !lower.isEmpty else { return false }
        return lower.contains("pocketcloud") && !lower.contains("ota")
    }

    private func recordCandidate(_ peripheral: CBPeripheral, name: String?, source: String, rssi: Int? = nil) {
        let id = peripheral.identifier
        let rawName = (name ?? peripheral.name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let displayName = rawName.isEmpty ? "Unnamed BLE (\(id.uuidString.prefix(8)))" : rawName
        candidatePeripherals[id] = peripheral
        let item = DiscoveredWatchCandidate(id: id, name: displayName, source: source, rssi: rssi)
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if let idx = self.candidates.firstIndex(where: { $0.id == id }) {
                self.candidates[idx] = item
            } else {
                self.candidates.append(item)
                if self.candidates.count > 20 {
                    let removed = self.candidates.removeFirst()
                    self.candidatePeripherals.removeValue(forKey: removed.id)
                }
            }
        }
        if !loggedCandidateIDs.contains(id) {
            loggedCandidateIDs.insert(id)
            let rssiPart = rssi.map { " RSSI \($0)" } ?? ""
            log(.sys, "Candidate [\(source)]: \(displayName)\(rssiPart)")
        }
    }

    private func findConnectedWatchCandidate() -> CBPeripheral? {
        // 1. Exact GATT service match (strongest signal; populated after first discovery)
        let exact = central.retrieveConnectedPeripherals(withServices: [BridgeUUID.service])
        if let match = exact.first(where: { peripheral in
            !ignoredPeripheralIDs.contains(peripheral.identifier)
                && !(peripheral.name ?? "").localizedCaseInsensitiveContains("OTA")
        }) {
            recordCandidate(match, name: match.name, source: "Paired iOS")
            return match
        }

        // 2. Non-restricted OS-bonded services (Battery 0x180F, Device Info 0x180A) + HID fallback.
        //    Apple CoreBluetooth filters 0x1812 (HID) for third-party apps; NimBLEHIDDevice exposes 0x180F/0x180A.
        let savedUUID = UserDefaults.standard.string(forKey: Keys.lastPeripheralUUID).flatMap(UUID.init(uuidString:))
        let bonded = central.retrieveConnectedPeripherals(
            withServices: [BridgeUUID.batteryService, BridgeUUID.deviceInfo, BridgeUUID.hid]
        )
        var seen = Set<UUID>()
        var autoMatch: CBPeripheral?
        for peripheral in bonded {
            let id = peripheral.identifier
            guard seen.insert(id).inserted else { continue }
            guard !ignoredPeripheralIDs.contains(id) else { continue }
            recordCandidate(peripheral, name: peripheral.name, source: "Paired iOS")
            if autoMatch == nil {
                if isPocketCloudWatchName(peripheral.name) || (savedUUID != nil && id == savedUUID) {
                    autoMatch = peripheral
                }
            }
        }
        return autoMatch
    }

    // MARK: - Public Controls

    func connectToCandidate(id: UUID) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            guard let peripheral = self.candidatePeripherals[id] else {
                self.log(.err, "Selected BLE device is no longer cached — tap Fresh Rescan")
                return
            }
            self.ignoredPeripheralIDs.remove(id)
            self.log(.sys, "Connecting to selected device: \(peripheral.name ?? id.uuidString)")
            self.attachAndConnect(peripheral)
        }
    }

    func ensureConnectedIfNeeded() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            guard self.central.state == .poweredOn else { return }
            if self.bridgeReady { return }
            if let p = self.watchPeripheral, p.state == .connected {
                if self.rxCharacteristic == nil || self.txCharacteristic == nil {
                    p.delegate = self
                    p.discoverServices([BridgeUUID.service])
                }
                return
            }
            if !self.isScanning && !self.isConnected {
                self.connectOrScan()
            }
        }
    }

    func freshRescan() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.ignoredPeripheralIDs.removeAll()
            self.candidatePeripherals.removeAll()
            self.loggedCandidateIDs.removeAll()
            self.candidates.removeAll()
            UserDefaults.standard.removeObject(forKey: Keys.lastPeripheralUUID)
            self.reconnectWorkItem?.cancel()
            self.connectTimeoutWorkItem?.cancel()
            self.clearTxQueue()
            if let existing = self.watchPeripheral, !self.bridgeReady {
                self.central.cancelPeripheralConnection(existing)
                self.watchPeripheral = nil
            }
            self.rxCharacteristic = nil
            self.txCharacteristic = nil
            self.isConnected = false
            self.bridgeReady = false
            self.isScanning = false
            self.log(.sys, "Fresh rescan requested (cleared ignored/saved UUID)")
            self.connectOrScan()
        }
    }

    func connectOrScan() {
        guard central.state == .poweredOn else {
            log(.sys, "Bluetooth not ready (\(bluetoothState))")
            return
        }
        reconnectWorkItem?.cancel()

        // 1. Check already-connected PocketCloud peripherals (strict match — never hijack random HID devices)
        if let match = findConnectedWatchCandidate() {
            log(.sys, "Found connected watch: \(match.name ?? match.identifier.uuidString)")
            attachAndConnect(match)
            return
        }

        // 2. Try saved peripheral UUID (if not previously rejected for lacking Bridge service)
        if let uuidStr = UserDefaults.standard.string(forKey: Keys.lastPeripheralUUID),
           let uuid = UUID(uuidString: uuidStr),
           !ignoredPeripheralIDs.contains(uuid) {
            let known = central.retrievePeripherals(withIdentifiers: [uuid])
            if let match = known.first, !(match.name ?? "").localizedCaseInsensitiveContains("OTA") {
                log(.sys, "Reconnecting to saved watch: \(match.name ?? uuidStr)")
                attachAndConnect(match)
                return
            }
        }

        // 3. Scan for PocketCloud watch advertisement (name or BridgeUUID.service)
        lastScanAttemptAt = Date()
        DispatchQueue.main.async { self.isScanning = true }
        central.scanForPeripherals(withServices: nil, options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
        log(.sys, "Scanning for PocketCloud watch...")

        DispatchQueue.main.asyncAfter(deadline: .now() + 12) { [weak self] in
            guard let self = self, self.isScanning else { return }
            self.central.stopScan()
            self.isScanning = false
            self.log(.sys, "Scan window finished (auto-monitoring active)")
        }
    }

    func disconnect() {
        reconnectWorkItem?.cancel()
        connectTimeoutWorkItem?.cancel()
        stopPeriodicTimeSync()
        clearTxQueue()
        central.stopScan()
        DispatchQueue.main.async { self.isScanning = false }
        if let peripheral = watchPeripheral {
            central.cancelPeripheralConnection(peripheral)
        }
    }

    func clearLogs() {
        DispatchQueue.main.async { self.logs.removeAll() }
    }

    func syncTimeNow() {
        let ts = dateFormatter.string(from: Date())
        sendJSON(["t": "time", "ts": ts], label: "time \(ts)")
    }

    func sendNotification(title: String, body: String, source: String = "iOS") {
        sendJSON(["t": "notify", "src": source, "title": title, "body": body], label: "notify \(title)")
    }

    func sendRawFrame(_ frame: [String: Any]) {
        let frameType = frame["t"] as? String ?? "frame"
        let direction: BridgeLogEntry.Direction = (frameType == "zb_cmd") ? .zb : .tx
        sendJSON(frame, label: "send \(frameType)", direction: direction)
    }

    func pushClusterStatusToWatch() {
        Task {
            let res = await relayClient.fetchClusterSummary()
            log(.http, "GET /api/status -> \(res.statusCode) \(res.summary)")
            DispatchQueue.main.async {
                self.lastClusterTest = res.ok ? "OK: \(res.summary)" : "Fail: \(res.summary)"
            }
            if res.ok && bridgeReady {
                sendJSON(
                    ["t": "notify", "src": "PC", "title": "Cluster Status", "body": res.summary],
                    label: "cluster status"
                )
            }
        }
    }

    func triggerQuickAction(_ action: String) {
        Task {
            let result = await relayClient.handleWatchAction(action)
            log(.http, "Action \(action) -> \(result.body)")
            DispatchQueue.main.async {
                self.lastClusterTest = "\(result.title): \(result.body)"
            }
            if bridgeReady {
                sendNotification(title: result.title, body: result.body, source: "Polly")
            }
        }
    }

    func testPocketCloudConnection() {
        Task {
            await relayClient.config.syncWebCookiesToSharedStorage()
            let res = await relayClient.fetchClusterSummary()
            log(.http, "Test -> \(res.statusCode) \(res.summary) (\(res.usedBaseURL))")
            DispatchQueue.main.async {
                self.lastClusterTest = res.ok
                    ? "Connected (\(res.usedBaseURL)): \(res.summary)"
                    : "Failed: \(res.summary)"
            }
        }
    }

    func statusPayload() -> [String: Any] {
        [
            "bluetoothState": bluetoothState,
            "connected": isConnected,
            "bridgeReady": bridgeReady,
            "internetAvailable": internetAvailable,
            "watchName": watchName,
            "battery": telemetry.battery as Any,
            "charging": telemetry.charging,
            "firmware": telemetry.firmware,
            "zigbeeEventsRelayed": telemetry.zigbeeEventsRelayed,
        ]
    }

    // MARK: - Serialized FIFO BLE TX Queue (Prevents Frame Interleaving)

    private func sendHello() {
        sendJSON(
            [
                "t": "hello",
                "ver": 2,
                "net": internetAvailable,
                "caps": ["http", "zigbee_relay"],
            ],
            label: "hello v2 net=\(internetAvailable) caps=http,zigbee_relay"
        )
    }

    private func sendJSON(
        _ dict: [String: Any],
        label: String? = nil,
        direction: BridgeLogEntry.Direction = .tx
    ) {
        guard let peripheral = watchPeripheral, rxCharacteristic != nil else {
            log(.err, "Cannot send \(label ?? "frame"): bridge not ready")
            return
        }
        guard let data = BridgeFraming.encodeJSON(dict) else {
            log(.err, "Failed to encode JSON for \(label ?? "frame")")
            return
        }
        let maxWrite = max(20, min(BridgeFraming.defaultChunkSize, peripheral.maximumWriteValueLength(for: .withoutResponse)))
        let chunks = BridgeFraming.chunk(data, maxSize: maxWrite)

        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.txQueue.append(contentsOf: chunks)
            self.drainTxQueue()
        }

        if let label = label {
            log(direction, label)
        } else if let raw = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) {
            log(direction, raw)
        }
    }

    private func drainTxQueue() {
        guard !isDrainingTx else { return }
        guard !txQueue.isEmpty else { return }
        guard let peripheral = watchPeripheral, let rx = rxCharacteristic else {
            txQueue.removeAll()
            return
        }

        isDrainingTx = true
        let chunk = txQueue.removeFirst()
        let writeType: CBCharacteristicWriteType = rx.properties.contains(.writeWithoutResponse) ? .withoutResponse : .withResponse
        peripheral.writeValue(chunk, for: rx, type: writeType)

        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(20)) { [weak self] in
            guard let self = self else { return }
            self.isDrainingTx = false
            self.drainTxQueue()
        }
    }

    private func clearTxQueue() {
        txQueue.removeAll()
        isDrainingTx = false
    }

    private func attachAndConnect(_ peripheral: CBPeripheral) {
        central.stopScan()
        connectTimeoutWorkItem?.cancel()
        didCompleteCurrentConnection = false

        DispatchQueue.main.async {
            self.isScanning = false
            self.watchName = peripheral.name ?? "PocketCloud Watch"
        }
        watchPeripheral = peripheral
        peripheral.delegate = self
        central.connect(peripheral, options: nil)

        // CoreBluetooth connect() never times out on its own — enforce a 10s guard
        let timeout = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            if !self.bridgeReady && self.watchPeripheral?.identifier == peripheral.identifier {
                self.log(.err, "Connect timeout for \(peripheral.name ?? peripheral.identifier.uuidString) — retrying")
                if !self.didCompleteCurrentConnection {
                    if UserDefaults.standard.string(forKey: Keys.lastPeripheralUUID) == peripheral.identifier.uuidString {
                        UserDefaults.standard.removeObject(forKey: Keys.lastPeripheralUUID)
                    }
                }
                self.central.cancelPeripheralConnection(peripheral)
                self.isConnected = false
                self.bridgeReady = false
                self.scheduleReconnect()
            }
        }
        connectTimeoutWorkItem = timeout
        DispatchQueue.main.asyncAfter(deadline: .now() + 10.0, execute: timeout)
    }

    private func rejectNonBridgePeripheral(_ peripheral: CBPeripheral, reason: String) {
        log(.sys, "\(reason) — skipping \(peripheral.name ?? peripheral.identifier.uuidString)")
        ignoredPeripheralIDs.insert(peripheral.identifier)
        if UserDefaults.standard.string(forKey: Keys.lastPeripheralUUID) == peripheral.identifier.uuidString {
            UserDefaults.standard.removeObject(forKey: Keys.lastPeripheralUUID)
        }
        connectTimeoutWorkItem?.cancel()
        central.cancelPeripheralConnection(peripheral)
        DispatchQueue.main.async {
            self.isConnected = false
            self.bridgeReady = false
            if self.watchPeripheral?.identifier == peripheral.identifier {
                self.watchPeripheral = nil
            }
        }
        scheduleReconnect()
    }

    private func scheduleReconnect() {
        reconnectWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            self?.connectOrScan()
        }
        reconnectWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 3, execute: item)
    }

    // MARK: - Inbound Watch Message Handling

    private func handleInboundLine(_ line: String) {
        log(.rx, line)
        guard let data = line.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = json["t"] as? String else {
            return
        }

        switch type {
        case "telem":
            DispatchQueue.main.async {
                if let batt = json["batt"] as? Int { self.telemetry.battery = batt }
                if let chg = json["chg"] as? Bool { self.telemetry.charging = chg }
                if let mv = json["battMv"] as? Int { self.telemetry.battMv = mv }
                if let steps = json["steps"] as? Int { self.telemetry.steps = steps }
                if let wifi = json["wifi"] as? Bool { self.telemetry.wifiConnected = wifi }
                if let fw = json["fw"] as? String { self.telemetry.firmware = fw }
                self.telemetry.lastUpdated = Date()
                self.onInboundFrame?(json)

                // Relay watch telemetry to cluster (throttled to max once per 60s)
                if self.relayClient.config.hasConfiguredProfile,
                   Date().timeIntervalSince(self.lastTelemetryUploadAt) >= 60.0 {
                    self.lastTelemetryUploadAt = Date()
                    let snapshot = self.telemetry
                    let name = self.watchName
                    let ready = self.bridgeReady
                    Task {
                        let res = await self.relayClient.reportWatchTelemetry(
                            snapshot,
                            watchName: name,
                            bridgeReady: ready
                        )
                        if !res.ok && res.statusCode != 0 {
                            self.log(.http, "POST /api/watch/telemetry -> \(res.statusCode) \(res.summary)")
                        }
                    }
                }
            }

        case "http":
            let reqId = json["id"] as? Int ?? 0
            let method = json["m"] as? String ?? "GET"
            let path = json["p"] as? String ?? "/api/status"
            let body = json["b"] as? String
            let label = json["lbl"] as? String ?? "Pocket"
            let wantBody = json["wantBody"] as? Bool ?? false
            let maxBytes = json["maxBytes"] as? Int ?? 512
            Task {
                let res = await relayClient.performRequest(
                    method: method,
                    path: path,
                    body: body,
                    includeBody: wantBody,
                    maxBodyBytes: maxBytes
                )
                log(.http, "\(method) \(path) -> \(res.statusCode) \(res.summary)")
                var reply: [String: Any] = [
                    "t": "http_res",
                    "id": reqId,
                    "lbl": label,
                    "code": res.statusCode,
                    "msg": res.summary,
                ]
                // Only include compact response body when explicitly requested so v2.3.0's BRIDGE_LINE_MAX=768 is never overflowed
                if wantBody, let compact = res.compactBody, !compact.isEmpty {
                    reply["body"] = compact
                }
                sendJSON(reply, label: "http_res \(label) \(res.statusCode)")
            }

        case "zb_event":
            let seq = json["seq"] as? Int ?? 0
            let ieee = json["ieee"] as? String ?? "?"
            let cluster = json["cluster"] as? String ?? "?"
            log(.zb, "event seq=\(seq) ieee=\(ieee) cluster=\(cluster)")
            DispatchQueue.main.async {
                self.onInboundFrame?(json)
            }
            Task {
                let res = await relayClient.relayZigbeeEvent(json)
                if res.ok {
                    DispatchQueue.main.async {
                        self.telemetry.zigbeeEventsRelayed += 1
                    }
                }
                log(.zb, "ack seq=\(seq) -> \(res.statusCode) ok=\(res.ok)")
                sendJSON(
                    [
                        "t": "zb_ack",
                        "seq": seq,
                        "ok": res.ok,
                        "code": res.statusCode,
                    ],
                    label: "zb_ack seq=\(seq) \(res.statusCode)",
                    direction: .zb
                )
            }

        case "action":
            let action = json["a"] as? String ?? ""
            Task {
                let result = await relayClient.handleWatchAction(action)
                log(.http, "watch action \(action) -> \(result.body)")
                sendJSON(
                    [
                        "t": "notify",
                        "src": "Polly",
                        "title": result.title,
                        "body": result.body,
                    ],
                    label: "notify \(result.title)"
                )
            }

        case "find_phone":
            handleFindPhone()

        default:
            DispatchQueue.main.async {
                self.onInboundFrame?(json)
            }
        }
    }

    private func handleFindPhone() {
        log(.sys, "Find iPhone triggered from watch!")
        AudioServicesPlaySystemSound(1005)
        AudioServicesPlaySystemSound(kSystemSoundID_Vibrate)

        let content = UNMutableNotificationContent()
        content.title = "Pocket Cloud"
        content.body = "Find My iPhone triggered from your Waveshare watch."
        content.sound = .default
        let req = UNNotificationRequest(
            identifier: "pc-find-phone-\(Date().timeIntervalSince1970)",
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(req, withCompletionHandler: nil)
    }

    private func log(_ direction: BridgeLogEntry.Direction, _ summary: String) {
        DispatchQueue.main.async {
            self.logs.insert(BridgeLogEntry(direction: direction, summary: summary), at: 0)
            if self.logs.count > 160 {
                self.logs.removeLast(self.logs.count - 160)
            }
        }
    }

    // MARK: - CBCentralManagerDelegate

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        let stateText: String
        switch central.state {
        case .poweredOn: stateText = "Powered On"
        case .poweredOff: stateText = "Powered Off"
        case .unauthorized: stateText = "Unauthorized"
        case .unsupported: stateText = "Unsupported"
        case .resetting: stateText = "Resetting"
        default: stateText = "Unknown"
        }
        DispatchQueue.main.async { self.bluetoothState = stateText }
        log(.sys, "Bluetooth state: \(stateText)")

        if central.state == .poweredOn {
            if let peripheral = watchPeripheral, peripheral.state == .connected {
                peripheral.delegate = self
                peripheral.discoverServices([BridgeUUID.service])
            } else {
                connectOrScan()
            }
        }
    }

    func centralManager(_ central: CBCentralManager, willRestoreState dict: [String: Any]) {
        if let peripherals = dict[CBCentralManagerRestoredStatePeripheralsKey] as? [CBPeripheral],
           let first = peripherals.first {
            watchPeripheral = first
            first.delegate = self
            DispatchQueue.main.async {
                self.watchName = first.name ?? "PocketCloud Watch"
                self.isConnected = (first.state == .connected)
            }
            log(.sys, "Restored peripheral: \(first.name ?? first.identifier.uuidString)")
        }
    }

    func centralManager(
        _ central: CBCentralManager,
        didDiscover peripheral: CBPeripheral,
        advertisementData: [String: Any],
        rssi RSSI: NSNumber
    ) {
        guard !ignoredPeripheralIDs.contains(peripheral.identifier) else { return }

        let localName = (advertisementData[CBAdvertisementDataLocalNameKey] as? String) ?? peripheral.name ?? ""
        let advServices = (advertisementData[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID]) ?? []
        let hasBridgeService = advServices.contains(BridgeUUID.service)
        let hasBatteryService = advServices.contains(BridgeUUID.batteryService)
        let matchesName = isPocketCloudWatchName(localName)
        let isOta = localName.localizedCaseInsensitiveContains("OTA")

        if !localName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || hasBridgeService || hasBatteryService {
            recordCandidate(peripheral, name: localName, source: "BLE Scan", rssi: RSSI.intValue)
        }

        if (matchesName || hasBridgeService) && !isOta {
            log(.sys, "Discovered \(localName.isEmpty ? "PocketCloud Watch" : localName) (RSSI \(RSSI))")
            attachAndConnect(peripheral)
        }
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        lineBuffer.reset()
        clearTxQueue()
        DispatchQueue.main.async {
            self.isConnected = true
            self.watchName = peripheral.name ?? "PocketCloud Watch"
        }
        log(.sys, "Connected to \(peripheral.name ?? peripheral.identifier.uuidString)")
        peripheral.discoverServices([BridgeUUID.service])
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        connectTimeoutWorkItem?.cancel()
        log(.err, "Connect failed: \(error?.localizedDescription ?? "unknown")")
        DispatchQueue.main.async {
            self.isConnected = false
            self.bridgeReady = false
        }
        scheduleReconnect()
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        connectTimeoutWorkItem?.cancel()
        stopPeriodicTimeSync()
        clearTxQueue()
        log(.sys, "Disconnected: \(error?.localizedDescription ?? "clean")")
        rxCharacteristic = nil
        txCharacteristic = nil
        lineBuffer.reset()
        DispatchQueue.main.async {
            self.isConnected = false
            self.bridgeReady = false
        }
        scheduleReconnect()
    }

    // MARK: - CBPeripheralDelegate

    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        if let error = error {
            log(.err, "Service discovery error: \(error.localizedDescription)")
            rejectNonBridgePeripheral(peripheral, reason: "Service discovery failed")
            return
        }
        guard let services = peripheral.services,
              let bridgeSvc = services.first(where: { $0.uuid == BridgeUUID.service }) else {
            rejectNonBridgePeripheral(peripheral, reason: "Device lacks PocketCloud Bridge service")
            return
        }
        log(.sys, "Found PocketCloud Bridge service")
        peripheral.discoverCharacteristics([BridgeUUID.rx, BridgeUUID.tx], for: bridgeSvc)
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        if let error = error {
            log(.err, "Characteristic error: \(error.localizedDescription)")
            rejectNonBridgePeripheral(peripheral, reason: "Characteristic discovery failed")
            return
        }
        guard let chars = service.characteristics else {
            rejectNonBridgePeripheral(peripheral, reason: "No characteristics on Bridge service")
            return
        }
        for ch in chars {
            if ch.uuid == BridgeUUID.rx {
                rxCharacteristic = ch
            } else if ch.uuid == BridgeUUID.tx {
                txCharacteristic = ch
                peripheral.setNotifyValue(true, for: ch)
            }
        }
        if rxCharacteristic == nil || txCharacteristic == nil {
            rejectNonBridgePeripheral(peripheral, reason: "Bridge RX/TX characteristics incomplete")
        }
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
        guard characteristic.uuid == BridgeUUID.tx else { return }
        if let error = error {
            log(.err, "Notify subscribe error: \(error.localizedDescription)")
            return
        }
        let subscribed = characteristic.isNotifying
        DispatchQueue.main.async { self.bridgeReady = subscribed }
        if subscribed {
            connectTimeoutWorkItem?.cancel()
            didCompleteCurrentConnection = true
            UserDefaults.standard.set(peripheral.identifier.uuidString, forKey: Keys.lastPeripheralUUID)
            log(.sys, "BLE Bridge ready! Syncing hello v2, time & cluster status...")
            sendHello()
            syncTimeNow()
            startPeriodicTimeSync()
            if relayClient.config.hasConfiguredProfile {
                pushClusterStatusToWatch()
            }
        } else {
            stopPeriodicTimeSync()
        }
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        guard characteristic.uuid == BridgeUUID.tx, let data = characteristic.value else { return }
        for line in lineBuffer.append(data) {
            handleInboundLine(line)
        }
    }
}
