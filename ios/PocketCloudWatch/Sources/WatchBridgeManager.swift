import Foundation
import CoreBluetooth
import Network
import AudioToolbox
import UserNotifications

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

    let client: PocketCloudClient

    private var central: CBCentralManager!
    private var watchPeripheral: CBPeripheral?
    private var rxCharacteristic: CBCharacteristic?
    private var txCharacteristic: CBCharacteristic?
    private let lineBuffer = BridgeLineBuffer()
    private let pathMonitor = NWPathMonitor()
    private let monitorQueue = DispatchQueue(label: "dev.pocketcloud.watch.netmonitor")
    private var reconnectWorkItem: DispatchWorkItem?
    private let dateFormatter: DateFormatter = {
        let df = DateFormatter()
        df.dateFormat = "yyyy-MM-dd HH:mm:ss"
        df.locale = Locale(identifier: "en_US_POSIX")
        return df
    }()

    init(client: PocketCloudClient) {
        self.client = client
        super.init()
        startNetworkMonitor()
        self.central = CBCentralManager(
            delegate: self,
            queue: nil,
            options: [CBCentralManagerOptionRestoreIdentifierKey: "dev.pocketcloud.watch.central"]
        )
    }

    deinit {
        pathMonitor.cancel()
        reconnectWorkItem?.cancel()
    }

    // MARK: - Network Reachability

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

    // MARK: - Public Controls

    func connectOrScan() {
        guard central.state == .poweredOn else {
            log(.sys, "Bluetooth not ready (\(bluetoothState))")
            return
        }
        reconnectWorkItem?.cancel()

        // 1. Check already-connected peripherals (picks up existing ANCS/HID bonded watch immediately)
        let connected = central.retrieveConnectedPeripherals(withServices: [BridgeUUID.service, BridgeUUID.hid])
        if let match = connected.first(where: { ($0.name ?? "").localizedCaseInsensitiveContains("PocketCloud") }) ?? connected.first {
            log(.sys, "Found connected peripheral: \(match.name ?? match.identifier.uuidString)")
            attachAndConnect(match)
            return
        }

        // 2. Try saved peripheral identifier
        if let uuidStr = UserDefaults.standard.string(forKey: Keys.lastPeripheralUUID),
           let uuid = UUID(uuidString: uuidStr) {
            let known = central.retrievePeripherals(withIdentifiers: [uuid])
            if let match = known.first {
                log(.sys, "Reconnecting to saved watch: \(match.name ?? uuidStr)")
                attachAndConnect(match)
                return
            }
        }

        // 3. Scan for PocketCloud watch advertisement
        isScanning = true
        central.scanForPeripherals(withServices: nil, options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
        log(.sys, "Scanning for PocketCloud watch...")

        DispatchQueue.main.asyncAfter(deadline: .now() + 12) { [weak self] in
            guard let self = self, self.isScanning else { return }
            self.central.stopScan()
            self.isScanning = false
            self.log(.sys, "Scan stopped")
        }
    }

    func disconnect() {
        reconnectWorkItem?.cancel()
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

    func sendWatchCommand(_ cmd: String, value: Any? = nil) {
        var payload: [String: Any] = ["t": "cmd", "cmd": cmd]
        if let value = value {
            payload["value"] = value
        }
        sendJSON(payload, label: "cmd \(cmd)")
    }

    func pushClusterStatusToWatch() {
        Task {
            let res = await client.fetchClusterSummary()
            log(.http, "GET /api/status -> \(res.statusCode) \(res.summary)")
            DispatchQueue.main.async {
                self.lastClusterTest = res.ok ? "OK: \(res.summary)" : "Fail: \(res.summary)"
            }
            if res.ok {
                sendJSON(
                    ["t": "notify", "src": "PC", "title": "Cluster Status", "body": res.summary],
                    label: "cluster status"
                )
            }
        }
    }

    func testPocketCloudConnection() {
        Task {
            let res = await client.fetchClusterSummary()
            log(.http, "Test -> \(res.statusCode) \(res.summary) (\(res.usedBaseURL))")
            DispatchQueue.main.async {
                self.lastClusterTest = res.ok
                    ? "Connected (\(res.usedBaseURL)): \(res.summary)"
                    : "Failed: \(res.summary)"
            }
        }
    }

    func triggerQuickAction(_ action: String) {
        Task {
            let result = await client.handleWatchAction(action)
            log(.http, "Action \(action) -> \(result.body)")
            if bridgeReady {
                sendNotification(title: result.title, body: result.body, source: "Polly")
            }
        }
    }

    // MARK: - BLE Send Helpers

    private func sendHello() {
        sendJSON(["t": "hello", "ver": 1, "net": internetAvailable], label: "hello net=\(internetAvailable)")
    }

    private func sendJSON(_ dict: [String: Any], label: String? = nil) {
        guard let peripheral = watchPeripheral, let rx = rxCharacteristic else {
            log(.err, "Cannot send \(label ?? "frame"): bridge not ready")
            return
        }
        guard let data = BridgeFraming.encodeJSON(dict) else {
            log(.err, "Failed to encode JSON for \(label ?? "frame")")
            return
        }
        let maxWrite = max(20, min(180, peripheral.maximumWriteValueLength(for: .withoutResponse)))
        let chunks = BridgeFraming.chunk(data, maxSize: maxWrite)
        let writeType: CBCharacteristicWriteType = rx.properties.contains(.writeWithoutResponse) ? .withoutResponse : .withResponse

        for (idx, chunk) in chunks.enumerated() {
            let delay = DispatchTime.now() + .milliseconds(idx * 15)
            DispatchQueue.main.asyncAfter(deadline: delay) {
                peripheral.writeValue(chunk, for: rx, type: writeType)
            }
        }
        if let label = label {
            log(.tx, label)
        } else if let raw = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) {
            log(.tx, raw)
        }
    }

    private func attachAndConnect(_ peripheral: CBPeripheral) {
        central.stopScan()
        DispatchQueue.main.async {
            self.isScanning = false
            self.watchName = peripheral.name ?? "PocketCloud Watch"
        }
        watchPeripheral = peripheral
        peripheral.delegate = self
        UserDefaults.standard.set(peripheral.identifier.uuidString, forKey: Keys.lastPeripheralUUID)
        central.connect(peripheral, options: nil)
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
                if let steps = json["steps"] as? Int { self.telemetry.steps = steps }
                if let wifi = json["wifi"] as? Bool { self.telemetry.wifiConnected = wifi }
                if let fw = json["fw"] as? String { self.telemetry.firmware = fw }
                self.telemetry.lastUpdated = Date()
            }

        case "http":
            let reqId = json["id"] as? Int ?? 0
            let method = json["m"] as? String ?? "GET"
            let path = json["p"] as? String ?? "/api/status"
            let body = json["b"] as? String
            let label = json["lbl"] as? String ?? "Pocket"
            Task {
                let res = await client.performRequest(method: method, path: path, body: body)
                log(.http, "\(method) \(path) -> \(res.statusCode) \(res.summary)")
                sendJSON([
                    "t": "http_res",
                    "id": reqId,
                    "lbl": label,
                    "code": res.statusCode,
                    "msg": res.summary
                ], label: "http_res \(label) \(res.statusCode)")
            }

        case "action":
            let action = json["a"] as? String ?? ""
            Task {
                let result = await client.handleWatchAction(action)
                log(.http, "watch action \(action) -> \(result.body)")
                sendJSON([
                    "t": "notify",
                    "src": "Polly",
                    "title": result.title,
                    "body": result.body
                ], label: "notify \(result.title)")
            }

        case "find_phone":
            handleFindPhone()

        default:
            break
        }
    }

    private func handleFindPhone() {
        log(.sys, "Find iPhone triggered from watch!")
        AudioServicesPlaySystemSound(1005)
        AudioServicesPlaySystemSound(kSystemSoundID_Vibrate)

        let content = UNMutableNotificationContent()
        content.title = "PocketCloud Watch"
        content.body = "Find My iPhone triggered from your wrist."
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
            if self.logs.count > 120 {
                self.logs.removeLast(self.logs.count - 120)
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
        let localName = (advertisementData[CBAdvertisementDataLocalNameKey] as? String) ?? peripheral.name ?? ""
        if localName.localizedCaseInsensitiveContains("PocketCloud") && !localName.localizedCaseInsensitiveContains("OTA") {
            log(.sys, "Discovered \(localName) (RSSI \(RSSI))")
            attachAndConnect(peripheral)
        }
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        lineBuffer.reset()
        DispatchQueue.main.async {
            self.isConnected = true
            self.watchName = peripheral.name ?? "PocketCloud Watch"
        }
        log(.sys, "Connected to \(peripheral.name ?? peripheral.identifier.uuidString)")
        peripheral.discoverServices([BridgeUUID.service])
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        log(.err, "Connect failed: \(error?.localizedDescription ?? "unknown")")
        DispatchQueue.main.async {
            self.isConnected = false
            self.bridgeReady = false
        }
        scheduleReconnect()
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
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
            return
        }
        guard let services = peripheral.services else { return }
        for svc in services where svc.uuid == BridgeUUID.service {
            log(.sys, "Found PocketCloud Bridge service")
            peripheral.discoverCharacteristics([BridgeUUID.rx, BridgeUUID.tx], for: svc)
        }
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        if let error = error {
            log(.err, "Characteristic error: \(error.localizedDescription)")
            return
        }
        guard let chars = service.characteristics else { return }
        for ch in chars {
            if ch.uuid == BridgeUUID.rx {
                rxCharacteristic = ch
            } else if ch.uuid == BridgeUUID.tx {
                txCharacteristic = ch
                peripheral.setNotifyValue(true, for: ch)
            }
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
            log(.sys, "BLE Bridge ready! Syncing hello & time...")
            sendHello()
            syncTimeNow()
        }
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        guard characteristic.uuid == BridgeUUID.tx, let data = characteristic.value else { return }
        for line in lineBuffer.append(data) {
            handleInboundLine(line)
        }
    }
}
