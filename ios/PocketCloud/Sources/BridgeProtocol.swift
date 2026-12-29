import Foundation
import CoreBluetooth

enum BridgeUUID {
    static let service        = CBUUID(string: "7A510001-5043-4C44-8A42-506F636B6574")
    static let rx             = CBUUID(string: "7A510002-5043-4C44-8A42-506F636B6574")
    static let tx             = CBUUID(string: "7A510003-5043-4C44-8A42-506F636B6574")
    static let hid            = CBUUID(string: "1812")
    static let batteryService = CBUUID(string: "180F")
    static let deviceInfo     = CBUUID(string: "180A")
}

struct BridgeLogEntry: Identifiable {
    enum Direction: String {
        case tx = "TX"
        case rx = "RX"
        case http = "HTTP"
        case zb = "ZB"
        case sys = "SYS"
        case err = "ERR"
    }

    let id = UUID()
    let timestamp = Date()
    let direction: Direction
    let summary: String
}

struct WatchTelemetry {
    var battery: Int?
    var charging: Bool = false
    var battMv: Int?
    var steps: Int = 0
    var wifiConnected: Bool = false
    var firmware: String = "—"
    var zigbeeEventsRelayed: Int = 0
    var lastUpdated: Date?
}

enum BridgeRelayPolicy {
    static let allowedPrefixes: [String] = [
        "/api/",
        "/home-hub/api/",
        "/pocket-call/api/",
        "/health",
    ]

    static func isAllowedPath(_ rawPath: String) -> Bool {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/") else { return false }
        guard !trimmed.contains(".."), !trimmed.contains("\\") else { return false }
        let pathOnly = trimmed.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? trimmed
        if pathOnly == "/health" { return true }
        return allowedPrefixes.contains { prefix in
            prefix != "/health" && pathOnly.hasPrefix(prefix)
        }
    }
}

enum BridgeFraming {
    static let defaultChunkSize = 180
    static let maxCompactBodyBytes = 1536

    static func encodeJSON(_ dict: [String: Any]) -> Data? {
        guard JSONSerialization.isValidJSONObject(dict),
              var data = try? JSONSerialization.data(withJSONObject: dict, options: []) else {
            return nil
        }
        data.append(0x0A) // newline terminator
        return data
    }

    static func chunk(_ data: Data, maxSize: Int = defaultChunkSize) -> [Data] {
        let size = max(20, maxSize)
        var chunks: [Data] = []
        var offset = 0
        while offset < data.count {
            let end = min(offset + size, data.count)
            chunks.append(data.subdata(in: offset..<end))
            offset = end
        }
        return chunks
    }
}

final class BridgeLineBuffer {
    private var buffer = Data()
    private let maxLineBytes = 4096

    func append(_ data: Data) -> [String] {
        var lines: [String] = []
        for byte in data {
            if byte == 0x0D { continue } // ignore CR
            if byte == 0x0A {
                if !buffer.isEmpty {
                    if let line = String(data: buffer, encoding: .utf8) {
                        lines.append(line)
                    }
                    buffer.removeAll(keepingCapacity: true)
                }
            } else if buffer.count < maxLineBytes {
                buffer.append(byte)
            } else {
                buffer.removeAll(keepingCapacity: false)
            }
        }
        return lines
    }

    func reset() {
        buffer.removeAll(keepingCapacity: false)
    }
}
