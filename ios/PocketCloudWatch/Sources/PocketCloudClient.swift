import Foundation

final class PocketCloudClient: ObservableObject {
    private enum Keys {
        static let primaryURL = "pc_primary_base_url"
        static let fallbackURL = "pc_fallback_base_url"
        static let bearerToken = "pc_bearer_token"
    }

    @Published var primaryBaseURL: String {
        didSet { UserDefaults.standard.set(primaryBaseURL, forKey: Keys.primaryURL) }
    }
    @Published var fallbackBaseURL: String {
        didSet { UserDefaults.standard.set(fallbackBaseURL, forKey: Keys.fallbackURL) }
    }
    @Published var bearerToken: String {
        didSet { UserDefaults.standard.set(bearerToken, forKey: Keys.bearerToken) }
    }

    private let session: URLSession

    init() {
        let defaults = UserDefaults.standard
        self.primaryBaseURL = defaults.string(forKey: Keys.primaryURL) ?? "https://home.pocket-cloud.dev"
        self.fallbackBaseURL = defaults.string(forKey: Keys.fallbackURL) ?? "http://pocket-cloud.local:8080"
        self.bearerToken = defaults.string(forKey: Keys.bearerToken) ?? ""

        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 15
        self.session = URLSession(configuration: config)
    }

    struct RequestResult {
        let statusCode: Int
        let summary: String
        let usedBaseURL: String
        let ok: Bool
    }

    private func candidateBases() -> [String] {
        var bases: [String] = []
        let primary = primaryBaseURL.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let fallback = fallbackBaseURL.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if !primary.isEmpty { bases.append(primary) }
        if !fallback.isEmpty && fallback.lowercased() != primary.lowercased() {
            bases.append(fallback)
        }
        return bases
    }

    func performRequest(method: String, path: String, body: String?) async -> RequestResult {
        let cleanPath = path.hasPrefix("/") ? path : "/\(path)"
        let bases = candidateBases()
        guard !bases.isEmpty else {
            return RequestResult(statusCode: 0, summary: "No URL set", usedBaseURL: "", ok: false)
        }

        let token = bearerToken.trimmingCharacters(in: .whitespacesAndNewlines)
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
            if req.httpMethod != "GET" && req.httpMethod != "HEAD" {
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
                if let body = body, !body.isEmpty {
                    req.httpBody = body.data(using: .utf8)
                } else {
                    req.httpBody = "{}".data(using: .utf8)
                }
            }

            do {
                let (data, response) = try await session.data(for: req)
                let code = (response as? HTTPURLResponse)?.statusCode ?? 0
                let summary = summarizeResponse(code: code, data: data)
                return RequestResult(
                    statusCode: code,
                    summary: summary,
                    usedBaseURL: base,
                    ok: (200..<300).contains(code)
                )
            } catch {
                lastError = error.localizedDescription
            }
        }

        return RequestResult(statusCode: 0, summary: lastError, usedBaseURL: "", ok: false)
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
                title: safeAction,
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
}
