import Foundation
import SwiftUI
import UIKit

enum BrowserLauncher {
    static func chromeURL(for url: URL) -> URL? {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased() else {
            return nil
        }
        switch scheme {
        case "https":
            components.scheme = "googlechromes"
        case "http":
            components.scheme = "googlechrome"
        default:
            return nil
        }
        return components.url
    }

    @MainActor
    static var isChromeInstalled: Bool {
        guard let probe = URL(string: "googlechromes://") else { return false }
        return UIApplication.shared.canOpenURL(probe)
    }

    @MainActor
    static func openInChrome(_ url: URL) {
        if let target = chromeURL(for: url), UIApplication.shared.canOpenURL(target) {
            UIApplication.shared.open(target, options: [:], completionHandler: nil)
        } else {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
    }

    @MainActor
    static func openInSafari(_ url: URL) {
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
    }

    @MainActor
    static func openExternal(_ url: URL, preferChrome: Bool) {
        if preferChrome {
            openInChrome(url)
        } else {
            openInSafari(url)
        }
    }
}

struct ClusterAppItem: Identifiable, Codable, Equatable {
    let id: String
    let name: String
    let displayName: String
    let description: String
    let routePrefix: String
    let icon: String
    let colorHex: String
    let version: String
    let runtime: String
    let healthyInstances: Int
    let totalInstances: Int
    let isSystem: Bool

    var isOnline: Bool {
        healthyInstances > 0 || runtime == "core" || isSystem
    }

    var isDocker: Bool {
        runtime.lowercased().contains("docker")
    }

    var normalizedPath: String {
        let trimmed = routePrefix.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed == "/" {
            return "/"
        }
        let withLeading = trimmed.hasPrefix("/") ? trimmed : "/\(trimmed)"
        return withLeading.hasSuffix("/") ? withLeading : "\(withLeading)/"
    }

    func resolvedURL(baseURL: String) -> URL? {
        let cleanBase = ClusterAddressParser.normalizeBaseURL(baseURL)
        guard !cleanBase.isEmpty else { return nil }
        return URL(string: cleanBase + normalizedPath)
    }

    var accentColor: Color {
        Color(hexString: colorHex) ?? Color(red: 56.0 / 255.0, green: 189.0 / 255.0, blue: 248.0 / 255.0)
    }

    static let dashboardApp = ClusterAppItem(
        id: "pocket-cloud",
        name: "pocket-cloud",
        displayName: "Pocket Cloud Dashboard",
        description: "Cluster control plane, live fleet status, apps drawer, energy telemetry & settings",
        routePrefix: "/",
        icon: "PC",
        colorHex: "#6366f1",
        version: "",
        runtime: "core",
        healthyInstances: 1,
        totalInstances: 1,
        isSystem: true
    )

    static let fallbackApps: [ClusterAppItem] = [
        dashboardApp,
        ClusterAppItem(id: "home-hub", name: "home-hub", displayName: "Home Hub", description: "Unified smart home overlay — rooms, Zigbee2MQTT, locks & cameras", routePrefix: "/home-hub", icon: "HH", colorHex: "#0ea5e9", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
        ClusterAppItem(id: "waymark", name: "waymark", displayName: "Waymark", description: "Turn Google Sheets into checklists, kanban boards, budgets & trackers", routePrefix: "/waymark", icon: "WM", colorHex: "#10b981", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
        ClusterAppItem(id: "media-caster", name: "media-caster", displayName: "Media Caster", description: "Unified TV remote and streaming account caster", routePrefix: "/media-caster", icon: "MC", colorHex: "#e11d48", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
        ClusterAppItem(id: "sound-caster", name: "sound-caster", displayName: "Sound Caster", description: "Whole-house Google Cast speakers, music & intercom", routePrefix: "/sound-caster", icon: "SC", colorHex: "#14b8a6", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
        ClusterAppItem(id: "knowledge-graph", name: "knowledge-graph", displayName: "Knowledge Graph", description: "Interactive systems knowledge graph & action verifier", routePrefix: "/knowledge-graph", icon: "KG", colorHex: "#06b6d4", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
        ClusterAppItem(id: "cad-studio", name: "cad-studio", displayName: "CAD Studio", description: "Agentic 3D parametric CAD studio (build123d & Three.js)", routePrefix: "/cad-studio", icon: "3D", colorHex: "#f97316", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
        ClusterAppItem(id: "video-studio", name: "video-studio", displayName: "Video Studio", description: "YouTube video studio with local voice cloning & rendering", routePrefix: "/video-studio", icon: "VS", colorHex: "#ef4444", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
        ClusterAppItem(id: "disc-caster", name: "disc-caster", displayName: "Disc Caster", description: "Cast DVDs/CDs from optical drives to any screen or speaker", routePrefix: "/disc-caster", icon: "DC", colorHex: "#f59e0b", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
        ClusterAppItem(id: "game-caster", name: "game-caster", displayName: "Game Caster", description: "Cluster game library, Moonlight streams & Stadia router", routePrefix: "/game-caster", icon: "GC", colorHex: "#6366f1", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
        ClusterAppItem(id: "riddles-diary", name: "riddles-diary", displayName: "Riddle's Diary", description: "Living e-ink notebook & Paper AI pipeline", routePrefix: "/riddles-diary", icon: "RD", colorHex: "#38bdf8", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
        ClusterAppItem(id: "blink-breaker", name: "blink-breaker", displayName: "Blink the End", description: "2D action roguelite & wetware deck duel", routePrefix: "/blink-breaker", icon: "BE", colorHex: "#d97706", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
        ClusterAppItem(id: "even-caster", name: "even-caster", displayName: "Even Caster", description: "Even Realities G2 generative AGY HUD studio", routePrefix: "/even-caster", icon: "G2", colorHex: "#00e676", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
        ClusterAppItem(id: "mqtt-profiler", name: "mqtt-profiler", displayName: "MQTT Profiler", description: "Continuous MQTT recorder & usage behavior profiler", routePrefix: "/mqtt-profiler", icon: "MP", colorHex: "#8b5cf6", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
        ClusterAppItem(id: "esp-flasher", name: "esp-flasher", displayName: "ESP Flasher", description: "USB & Wi-Fi OTA ESP8266/ESP32 firmware flasher", routePrefix: "/esp-flasher", icon: "EF", colorHex: "#f59e0b", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
        ClusterAppItem(id: "paper-caster", name: "paper-caster", displayName: "Paper Caster", description: "Interactive e-paper screen studio & playlists", routePrefix: "/paper-caster", icon: "PC", colorHex: "#10b981", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
        ClusterAppItem(id: "site-pulse", name: "site-pulse", displayName: "Site Pulse", description: "Traffic analytics, visitor origins & syndication dashboard", routePrefix: "/site-pulse", icon: "SP", colorHex: "#38bdf8", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
        ClusterAppItem(id: "agent-studio", name: "agent-studio", displayName: "Agent Studio", description: "Event-driven agent builder & autonomous workflows", routePrefix: "/agent-studio", icon: "AS", colorHex: "#a855f7", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
        ClusterAppItem(id: "work-timeline", name: "work-timeline", displayName: "Work Timeline", description: "Cross-repo git & release timeline", routePrefix: "/work-timeline", icon: "WT", colorHex: "#8b5cf6", version: "", runtime: "native", healthyInstances: 0, totalInstances: 0, isSystem: false),
    ]
}

final class ClusterAppStore: ObservableObject {
    @Published var apps: [ClusterAppItem] = []
    @Published var isLoading: Bool = false
    @Published var loadError: String?
    @Published var requiresSignIn: Bool = false
    @Published var lastRefreshed: Date?
    @Published var pinnedAppNames: [String] = []
    @Published var drawerScores: [String: Double] = [:]

    @Published var activeApp: ClusterAppItem?
    @Published var activeAppURL: URL?
    @Published var currentPageURL: URL?
    @Published var currentPageTitle: String = ""
    @Published var canGoBack: Bool = false
    @Published var canGoForward: Bool = false
    @Published var backNonce: Int = 0
    @Published var forwardNonce: Int = 0

    @MainActor
    func refresh(for profile: ClusterProfile?, using relayClient: PocketCloudRelayClient) async {
        guard profile != nil else {
            resetForProfileSwitch()
            return
        }

        isLoading = true
        loadError = nil

        var res = await relayClient.fetchRawData(path: "/api/cluster/apps")
        if res.statusCode == 404 {
            res = await relayClient.fetchRawData(path: "/api/apps")
        }

        if res.statusCode == 401 || res.statusCode == 403 || res.statusCode == 302 {
            requiresSignIn = true
            isLoading = false
            if apps.isEmpty {
                apps = ClusterAppItem.fallbackApps
            }
            return
        }

        guard (200..<300).contains(res.statusCode), let data = res.data else {
            isLoading = false
            if apps.isEmpty {
                apps = ClusterAppItem.fallbackApps
            }
            loadError = res.error ?? "HTTP \(res.statusCode) loading cluster apps"
            return
        }

        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rawApps = obj["apps"] as? [[String: Any]] else {
            // Remote gateway login HTML instead of JSON means sign-in is required
            requiresSignIn = true
            isLoading = false
            if apps.isEmpty {
                apps = ClusterAppItem.fallbackApps
            }
            return
        }

        var parsed = Self.parseApps(rawApps)
        if !parsed.contains(where: { $0.name == ClusterAppItem.dashboardApp.name }) {
            parsed.insert(ClusterAppItem.dashboardApp, at: 0)
        }

        // Best-effort drawer pinned apps & usage scores
        let drawerRes = await relayClient.fetchRawData(path: "/api/apps/drawer")
        var pinned: [String] = []
        var scores: [String: Double] = [:]
        if (200..<300).contains(drawerRes.statusCode),
           let drawerData = drawerRes.data,
           let drawerObj = try? JSONSerialization.jsonObject(with: drawerData) as? [String: Any] {
            if let layout = drawerObj["layout"] as? [String: Any],
               let rawPinned = layout["pinnedApps"] as? [String] {
                pinned = rawPinned
            }
            if let rawScores = drawerObj["scores"] as? [String: Any] {
                for (key, value) in rawScores {
                    if let num = value as? Double {
                        scores[key] = num
                    } else if let num = value as? Int {
                        scores[key] = Double(num)
                    }
                }
            }
        }

        let pinnedSet = Set(pinned)
        parsed.sort { lhs, rhs in
            let lPinned = pinnedSet.contains(lhs.name)
            let rPinned = pinnedSet.contains(rhs.name)
            if lPinned != rPinned { return lPinned }

            let lScore = scores[lhs.name] ?? 0
            let rScore = scores[rhs.name] ?? 0
            if lScore != rScore { return lScore > rScore }

            if lhs.isOnline != rhs.isOnline { return lhs.isOnline }
            return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
        }

        self.pinnedAppNames = pinned
        self.drawerScores = scores
        self.apps = parsed
        self.requiresSignIn = false
        self.loadError = nil
        self.lastRefreshed = Date()
        self.isLoading = false
    }

    @MainActor
    func openApp(
        _ app: ClusterAppItem,
        baseURL: String,
        config: AppConfig,
        relayClient: PocketCloudRelayClient,
        forceInApp: Bool = false
    ) {
        guard let targetURL = app.resolvedURL(baseURL: baseURL) else { return }

        if !forceInApp && config.alwaysOpensInChrome(app.name) {
            BrowserLauncher.openInChrome(targetURL)
            return
        }

        activeApp = app
        activeAppURL = targetURL
        currentPageURL = targetURL
        currentPageTitle = app.displayName
        canGoBack = false
        canGoForward = false

        let appName = app.name
        Task.detached {
            let safeName = appName.replacingOccurrences(of: "\"", with: "")
            _ = await relayClient.performRequest(
                method: "POST",
                path: "/api/apps/drawer/launch",
                body: "{\"appName\":\"\(safeName)\",\"source\":\"drawer\"}"
            )
        }
    }

    @MainActor
    func openURLInApp(_ url: URL) {
        let reqPath = url.path.isEmpty ? "/" : url.path
        let bestMatch = apps
            .filter { app in
                let prefix = app.normalizedPath
                if prefix == "/" { return reqPath == "/" }
                let trimmed = prefix.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                return reqPath == "/\(trimmed)" || reqPath.hasPrefix("/\(trimmed)/")
            }
            .sorted { $0.normalizedPath.count > $1.normalizedPath.count }
            .first

        let resolvedApp: ClusterAppItem
        if let match = bestMatch {
            resolvedApp = match
        } else {
            let firstSegment = reqPath.split(separator: "/").first.map(String.init) ?? ""
            if firstSegment.isEmpty {
                resolvedApp = .dashboardApp
            } else {
                let pretty = firstSegment
                    .split(separator: "-")
                    .map { $0.prefix(1).uppercased() + $0.dropFirst() }
                    .joined(separator: " ")
                let initials = firstSegment
                    .split(separator: "-")
                    .prefix(2)
                    .compactMap { $0.first }
                    .map { String($0).uppercased() }
                    .joined()
                resolvedApp = ClusterAppItem(
                    id: firstSegment,
                    name: firstSegment,
                    displayName: pretty,
                    description: "Pocket Cloud App",
                    routePrefix: "/\(firstSegment)",
                    icon: initials.isEmpty ? "PC" : initials,
                    colorHex: "#38bdf8",
                    version: "",
                    runtime: "native",
                    healthyInstances: 1,
                    totalInstances: 1,
                    isSystem: false
                )
            }
        }

        activeApp = resolvedApp
        activeAppURL = url
        currentPageURL = url
        currentPageTitle = resolvedApp.displayName
        canGoBack = false
        canGoForward = false
    }

    @MainActor
    func closeActiveApp() {
        activeApp = nil
        activeAppURL = nil
        currentPageURL = nil
        currentPageTitle = ""
        canGoBack = false
        canGoForward = false
    }

    @MainActor
    func updateNavigationState(url: URL?, title: String?, canGoBack: Bool, canGoForward: Bool) {
        if let url = url {
            currentPageURL = url
        }
        if let title = title, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            currentPageTitle = title
        }
        self.canGoBack = canGoBack
        self.canGoForward = canGoForward
    }

    @MainActor
    func goBack() {
        backNonce += 1
    }

    @MainActor
    func goForward() {
        forwardNonce += 1
    }

    @MainActor
    func resetForProfileSwitch() {
        apps = []
        pinnedAppNames = []
        drawerScores = [:]
        requiresSignIn = false
        loadError = nil
        lastRefreshed = nil
        closeActiveApp()
    }

    private static func parseApps(_ rawApps: [[String: Any]]) -> [ClusterAppItem] {
        var seen = Set<String>()
        var result: [ClusterAppItem] = []

        for dict in rawApps {
            let name = (dict["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !name.isEmpty, !seen.contains(name) else { continue }
            seen.insert(name)

            let displayName = (dict["displayName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let description = (dict["description"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let routePrefix = (dict["routePrefix"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "/\(name)"
            let rawIcon = (dict["icon"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let icon = rawIcon.isEmpty ? String(name.prefix(2)).uppercased() : String(rawIcon.prefix(3))
            let colorHex = (dict["color"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "#38bdf8"
            let version = (dict["version"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let runtime = (dict["runtime"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "native"
            let healthy = (dict["healthyInstances"] as? Int) ?? ((dict["online"] as? Bool) == true ? 1 : 0)
            let total = (dict["totalInstances"] as? Int) ?? max(healthy, 1)
            let isSystem = (dict["system"] as? Bool) ?? false

            result.append(
                ClusterAppItem(
                    id: name,
                    name: name,
                    displayName: (displayName?.isEmpty == false) ? displayName! : name,
                    description: description,
                    routePrefix: routePrefix,
                    icon: icon,
                    colorHex: colorHex,
                    version: version,
                    runtime: runtime,
                    healthyInstances: healthy,
                    totalInstances: total,
                    isSystem: isSystem
                )
            )
        }

        return result
    }
}

private extension Color {
    init?(hexString: String) {
        var cleaned = hexString.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.hasPrefix("#") {
            cleaned.removeFirst()
        }
        guard cleaned.count == 6, let value = UInt64(cleaned, radix: 16) else {
            return nil
        }
        let r = Double((value & 0xFF0000) >> 16) / 255.0
        let g = Double((value & 0x00FF00) >> 8) / 255.0
        let b = Double(value & 0x0000FF) / 255.0
        self.init(red: r, green: g, blue: b)
    }
}
