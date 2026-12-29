import Foundation

final class PocketCloudRelayClient {
    let config: AppConfig
    private let session: URLSession

    struct RequestResult {
        let statusCode: Int
        let summary: String
        let compactBody: String?
        let usedBaseURL: String
        let ok: Bool
    }

    struct ConnectionProbeResult {
        let reachable: Bool
        let statusCode: Int
        let message: String
        let resolvedURL: String
    }

    init(config: AppConfig) {
        self.config = config
        let urlConfig = URLSessionConfiguration.ephemeral
        urlConfig.timeoutIntervalForRequest = 10
        urlConfig.timeoutIntervalForResource = 15
        urlConfig.httpShouldSetCookies = false
        urlConfig.httpCookieAcceptPolicy = .never
        urlConfig.httpCookieStorage = nil
        self.session = URLSession(configuration: urlConfig)
    }

    func probeConnection(baseURL: String, bearerToken: String = "") async -> ConnectionProbeResult {
        let normalized = ClusterAddressParser.normalizeBaseURL(baseURL)
        guard !normalized.isEmpty, URL(string: normalized) != nil else {
            return ConnectionProbeResult(
                reachable: false,
                statusCode: 0,
                message: "Enter a valid subdomain or server URL.",
                resolvedURL: ""
            )
        }

        let probeConfig = URLSessionConfiguration.ephemeral
        probeConfig.timeoutIntervalForRequest = 8
        probeConfig.timeoutIntervalForResource = 10
        probeConfig.httpShouldSetCookies = false
        probeConfig.httpCookieStorage = nil
        let probeSession = URLSession(configuration: probeConfig)
        let trimmedToken = bearerToken.trimmingCharacters(in: .whitespacesAndNewlines)

        let endpoints = [
            "/_remote/health",
            "/health",
        ]

        var lastStatus = 0
        var lastError = "Could not reach \(normalized)"

        for endpoint in endpoints {
            guard let url = URL(string: normalized + endpoint) else { continue }
            var req = URLRequest(url: url)
            req.httpMethod = "GET"
            if !trimmedToken.isEmpty {
                req.setValue("Bearer \(trimmedToken)", forHTTPHeaderField: "Authorization")
            }

            do {
                let (_, response) = try await probeSession.data(for: req)
                let code = (response as? HTTPURLResponse)?.statusCode ?? 0
                lastStatus = code

                if (200..<300).contains(code) {
                    let msg = endpoint == "/_remote/health"
                        ? "Pocket Cloud Remote reachable (HTTP \(code))"
                        : "Cluster reachable (HTTP \(code))"
                    return ConnectionProbeResult(
                        reachable: true,
                        statusCode: code,
                        message: msg,
                        resolvedURL: normalized
                    )
                }

                if code == 302 || code == 401 || code == 403 {
                    return ConnectionProbeResult(
                        reachable: true,
                        statusCode: code,
                        message: "Server reachable — sign in inside app (HTTP \(code))",
                        resolvedURL: normalized
                    )
                }

                lastError = "Unexpected HTTP \(code) from \(endpoint)"
            } catch {
                lastError = error.localizedDescription
            }
        }

        return ConnectionProbeResult(
            reachable: false,
            statusCode: lastStatus,
            message: lastError,
            resolvedURL: normalized
        )
    }

    func fetchRawData(path: String) async -> (statusCode: Int, data: Data?, usedBaseURL: String, error: String?) {
        let cleanPath = path.hasPrefix("/") ? path : "/\(path)"
        let bases = config.candidateBaseURLs
        guard !bases.isEmpty else {
            return (0, nil, "", "No cluster configured")
        }

        let token = config.activeBearerToken.trimmingCharacters(in: .whitespacesAndNewlines)
        var lastError = "Unreachable"

        for base in bases {
            guard let url = URL(string: base + cleanPath) else {
                lastError = "Bad URL"
                continue
            }
            var req = URLRequest(url: url)
            req.httpMethod = "GET"
            if !token.isEmpty {
                req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            }

            let cookies = await config.cookiesForActiveProfile(matching: url)
            if !cookies.isEmpty {
                let headers = HTTPCookie.requestHeaderFields(with: cookies)
                for (field, value) in headers {
                    req.setValue(value, forHTTPHeaderField: field)
                }
            }

            do {
                let (data, response) = try await session.data(for: req)
                let code = (response as? HTTPURLResponse)?.statusCode ?? 0
                return (code, data, base, nil)
            } catch {
                lastError = error.localizedDescription
            }
        }

        return (0, nil, "", lastError)
    }

    func performRequest(
        method: String,
        path: String,
        body: String?,
        includeBody: Bool = false,
        maxBodyBytes: Int = 512
    ) async -> RequestResult {
        let cleanPath = path.hasPrefix("/") ? path : "/\(path)"
        guard BridgeRelayPolicy.isAllowedPath(cleanPath) else {
            return RequestResult(
                statusCode: 403,
                summary: "Path blocked",
                compactBody: nil,
                usedBaseURL: "",
                ok: false
            )
        }

        let bases = config.candidateBaseURLs
        guard !bases.isEmpty else {
            return RequestResult(
                statusCode: 0,
                summary: "No cluster configured",
                compactBody: nil,
                usedBaseURL: "",
                ok: false
            )
        }

        let token = config.activeBearerToken.trimmingCharacters(in: .whitespacesAndNewlines)
        var lastError = "Unreachable"

        for base in bases {
            guard let url = URL(string: base + cleanPath) else {
                lastError = "Bad URL"
                continue
            }
            var req = URLRequest(url: url)
            req.httpMethod = method.uppercased()
            if !token.isEmpty {
                req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            }

            let cookies = await config.cookiesForActiveProfile(matching: url)
            if !cookies.isEmpty {
                let headers = HTTPCookie.requestHeaderFields(with: cookies)
                for (field, value) in headers {
                    req.setValue(value, forHTTPHeaderField: field)
                }
            }

            if req.httpMethod != "GET" && req.httpMethod != "HEAD" {
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
                if let body = body, !body.isEmpty {
                    req.httpBody = Data(body.utf8)
                } else {
                    req.httpBody = Data("{}".utf8)
                }
            }

            do {
                let (data, response) = try await session.data(for: req)
                let code = (response as? HTTPURLResponse)?.statusCode ?? 0
                let summary = summarizeResponse(code: code, data: data)
                let bodyLimit = max(64, min(maxBodyBytes, BridgeFraming.maxCompactBodyBytes))
                let compactBody = includeBody ? Self.truncateUTF8(data: data, maxBytes: bodyLimit) : nil
                return RequestResult(
                    statusCode: code,
                    summary: summary,
                    compactBody: compactBody,
                    usedBaseURL: base,
                    ok: (200..<300).contains(code)
                )
            } catch {
                lastError = error.localizedDescription
            }
        }

        return RequestResult(
            statusCode: 0,
            summary: lastError,
            compactBody: nil,
            usedBaseURL: "",
            ok: false
        )
    }

    func reportWatchTelemetry(_ telemetry: WatchTelemetry, watchName: String, bridgeReady: Bool) async -> RequestResult {
        var payload: [String: Any] = [
            "watchName": watchName,
            "charging": telemetry.charging,
            "steps": telemetry.steps,
            "wifi": telemetry.wifiConnected,
            "firmware": telemetry.firmware,
            "zigbeeEventsRelayed": telemetry.zigbeeEventsRelayed,
            "bridgeReady": bridgeReady,
            "via": "ios-ble",
        ]
        if let batt = telemetry.battery { payload["battery"] = batt }
        if let mv = telemetry.battMv { payload["battMv"] = mv }
        guard JSONSerialization.isValidJSONObject(payload),
              let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let body = String(data: data, encoding: .utf8) else {
            return RequestResult(statusCode: 400, summary: "Invalid telemetry JSON", compactBody: nil, usedBaseURL: "", ok: false)
        }
        return await performRequest(method: "POST", path: "/api/watch/telemetry", body: body)
    }

    func relayZigbeeEvent(_ event: [String: Any]) async -> RequestResult {
        guard JSONSerialization.isValidJSONObject(event),
              let data = try? JSONSerialization.data(withJSONObject: event, options: []),
              let body = String(data: data, encoding: .utf8) else {
            return RequestResult(
                statusCode: 400,
                summary: "Invalid zb_event JSON",
                compactBody: nil,
                usedBaseURL: "",
                ok: false
            )
        }
        return await performRequest(method: "POST", path: "/api/watch/zigbee/event", body: body)
    }

    func fetchClusterSummary() async -> RequestResult {
        let statusRes = await performRequest(method: "GET", path: "/api/status", body: nil)
        if statusRes.ok {
            return statusRes
        }
        let healthRes = await performRequest(method: "GET", path: "/health", body: nil)
        if healthRes.ok {
            return RequestResult(
                statusCode: healthRes.statusCode,
                summary: "Cluster OK",
                compactBody: nil,
                usedBaseURL: healthRes.usedBaseURL,
                ok: true
            )
        }
        return statusRes
    }

    func handleWatchAction(_ action: String) async -> (title: String, body: String, ok: Bool) {
        switch action {
        case "ping-polly":
            let res = await fetchClusterSummary()
            return (
                title: "Polly Status",
                body: res.ok ? res.summary : "Error: \(res.summary)",
                ok: res.ok
            )
        case "lock-all":
            let res = await performRequest(method: "POST", path: "/home-hub/api/z2m/lock-all", body: "{}")
            return (
                title: "Lock All",
                body: res.ok ? "All locks engaged" : "HTTP \(res.statusCode): \(res.summary)",
                ok: res.ok
            )
        case "media-toggle":
            let res = await performRequest(
                method: "POST",
                path: "/home-hub/api/media/control",
                body: "{\"action\":\"play_pause\"}"
            )
            return (
                title: "Media",
                body: res.ok ? "Play/Pause toggled" : "HTTP \(res.statusCode): \(res.summary)",
                ok: res.ok
            )
        default:
            let safeAction = action.replacingOccurrences(of: "\"", with: "")
            let res = await performRequest(
                method: "POST",
                path: "/api/watch/action",
                body: "{\"action\":\"\(safeAction)\"}"
            )
            return (
                title: safeAction.isEmpty ? "Watch Action" : safeAction,
                body: res.ok ? res.summary : "HTTP \(res.statusCode): \(res.summary)",
                ok: res.ok
            )
        }
    }

    private func summarizeResponse(code: Int, data: Data) -> String {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return (200..<300).contains(code) ? "OK" : "HTTP \(code)"
        }
        if let online = obj["online"] as? Int, let total = obj["total"] as? Int {
            return "\(online)/\(total) online"
        }
        if let summary = obj["summary"] as? [String: Any],
           let online = summary["online"] as? Int,
           let total = summary["total"] as? Int {
            return "\(online)/\(total) online"
        }
        if let msg = obj["message"] as? String, !msg.isEmpty {
            return String(msg.prefix(40))
        }
        if let err = obj["error"] as? String, !err.isEmpty {
            return String(err.prefix(40))
        }
        if let nodes = obj["nodes"] as? [[String: Any]] {
            let onlineCount = nodes.filter { ($0["online"] as? Bool) == true }.count
            return "\(onlineCount)/\(nodes.count) online"
        }
        if let ok = obj["ok"] as? Bool {
            return ok ? "OK" : "Failed"
        }
        return (200..<300).contains(code) ? "OK" : "HTTP \(code)"
    }

    private static func truncateUTF8(data: Data, maxBytes: Int) -> String {
        guard !data.isEmpty else { return "" }
        let slice = data.prefix(maxBytes)
        if let str = String(data: slice, encoding: .utf8) {
            return str
        }
        // Back off up to 3 bytes if we split a multi-byte UTF-8 character
        for trim in 1...min(3, slice.count) {
            if let str = String(data: slice.dropLast(trim), encoding: .utf8) {
                return str
            }
        }
        return ""
    }
}
