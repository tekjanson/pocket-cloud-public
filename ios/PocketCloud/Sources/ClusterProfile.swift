import Foundation
import SwiftUI

enum ClusterConnectionMode: String, Codable, CaseIterable, Identifiable {
    case subdomain
    case customURL

    var id: String { rawValue }

    var title: String {
        switch self {
        case .subdomain: return "Subdomain"
        case .customURL: return "Custom URL"
        }
    }
}

enum ProfileAccent: String, Codable, CaseIterable, Identifiable {
    case sky
    case emerald
    case violet
    case amber
    case rose
    case cyan

    var id: String { rawValue }

    var displayName: String {
        rawValue.capitalized
    }

    var color: Color {
        switch self {
        case .sky: return Color(red: 56.0 / 255.0, green: 189.0 / 255.0, blue: 248.0 / 255.0)
        case .emerald: return Color(red: 52.0 / 255.0, green: 211.0 / 255.0, blue: 153.0 / 255.0)
        case .violet: return Color(red: 167.0 / 255.0, green: 139.0 / 255.0, blue: 250.0 / 255.0)
        case .amber: return Color(red: 251.0 / 255.0, green: 191.0 / 255.0, blue: 36.0 / 255.0)
        case .rose: return Color(red: 251.0 / 255.0, green: 113.0 / 255.0, blue: 133.0 / 255.0)
        case .cyan: return Color(red: 34.0 / 255.0, green: 211.0 / 255.0, blue: 238.0 / 255.0)
        }
    }
}

struct ClusterProfile: Identifiable, Codable, Equatable {
    static let defaultBaseDomain = "pocket-cloud.dev"
    static let suggestedLANFallbackURL = "https://pocket-cloud.local:8443"

    let id: UUID
    var name: String
    var accountLabel: String
    var connectionMode: ClusterConnectionMode
    var subdomain: String
    var baseDomain: String
    var customBaseURL: String
    var fallbackBaseURL: String
    var useFallbackForPortal: Bool
    var accent: ProfileAccent
    var createdAt: Date
    var lastUsedAt: Date

    init(
        id: UUID = UUID(),
        name: String = "",
        accountLabel: String = "",
        connectionMode: ClusterConnectionMode = .subdomain,
        subdomain: String = "",
        baseDomain: String = ClusterProfile.defaultBaseDomain,
        customBaseURL: String = "",
        fallbackBaseURL: String = "",
        useFallbackForPortal: Bool = false,
        accent: ProfileAccent = .sky,
        createdAt: Date = Date(),
        lastUsedAt: Date = Date()
    ) {
        self.id = id
        self.name = name
        self.accountLabel = accountLabel
        self.connectionMode = connectionMode
        self.subdomain = subdomain
        self.baseDomain = baseDomain
        self.customBaseURL = customBaseURL
        self.fallbackBaseURL = fallbackBaseURL
        self.useFallbackForPortal = useFallbackForPortal
        self.accent = accent
        self.createdAt = createdAt
        self.lastUsedAt = lastUsedAt
    }

    var cleanSubdomain: String {
        ClusterAddressParser.sanitizeSubdomain(subdomain)
    }

    var cleanBaseDomain: String {
        ClusterAddressParser.sanitizeDomain(baseDomain)
    }

    var primaryBaseURL: String {
        switch connectionMode {
        case .subdomain:
            let sub = cleanSubdomain
            let domain = cleanBaseDomain
            guard !sub.isEmpty, !domain.isEmpty else { return "" }
            return ClusterAddressParser.normalizeBaseURL("https://\(sub).\(domain)")
        case .customURL:
            return ClusterAddressParser.normalizeBaseURL(customBaseURL)
        }
    }

    var cleanFallbackBaseURL: String {
        ClusterAddressParser.normalizeBaseURL(fallbackBaseURL)
    }

    var activePortalBaseURL: String {
        if useFallbackForPortal && !cleanFallbackBaseURL.isEmpty {
            return cleanFallbackBaseURL
        }
        return primaryBaseURL
    }

    var candidateBaseURLs: [String] {
        var bases: [String] = []
        let active = activePortalBaseURL
        let primary = primaryBaseURL
        let fallback = cleanFallbackBaseURL

        if !active.isEmpty {
            bases.append(active)
        }
        if !primary.isEmpty && !bases.contains(where: { $0.caseInsensitiveCompare(primary) == .orderedSame }) {
            bases.append(primary)
        }
        if !fallback.isEmpty && !bases.contains(where: { $0.caseInsensitiveCompare(fallback) == .orderedSame }) {
            bases.append(fallback)
        }
        return bases
    }

    var isValid: Bool {
        guard let url = URL(string: primaryBaseURL),
              let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              let host = url.host,
              ClusterAddressParser.isValidHost(host) else {
            return false
        }
        return true
    }

    var displayName: String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            return trimmed
        }
        if connectionMode == .subdomain {
            let sub = cleanSubdomain
            if let firstLabel = sub.split(separator: ".").first, !firstLabel.isEmpty {
                return firstLabel
                    .split(separator: "-")
                    .map { part in
                        part.prefix(1).uppercased() + part.dropFirst()
                    }
                    .joined(separator: " ")
            }
        }
        if let host = URL(string: primaryBaseURL)?.host, !host.isEmpty {
            return host
        }
        return "Pocket Cloud"
    }

    var shortHost: String {
        let raw = activePortalBaseURL
        guard let components = URLComponents(string: raw), let host = components.host, !host.isEmpty else {
            return raw
        }
        if let port = components.port {
            return "\(host):\(port)"
        }
        return host
    }

    var subtitle: String {
        let trimmedAccount = accountLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedAccount.isEmpty {
            return "\(trimmedAccount) · \(shortHost)"
        }
        return shortHost
    }
}

struct ClusterProfileDraft: Identifiable, Equatable {
    let id: UUID
    let existingProfileID: UUID?
    var name: String
    var accountLabel: String
    var connectionMode: ClusterConnectionMode
    var subdomain: String
    var baseDomain: String
    var customBaseURL: String
    var fallbackBaseURL: String
    var useFallbackForPortal: Bool
    var accent: ProfileAccent
    var bearerToken: String

    init(
        id: UUID = UUID(),
        existingProfileID: UUID? = nil,
        name: String = "",
        accountLabel: String = "",
        connectionMode: ClusterConnectionMode = .subdomain,
        subdomain: String = "",
        baseDomain: String = ClusterProfile.defaultBaseDomain,
        customBaseURL: String = "",
        fallbackBaseURL: String = "",
        useFallbackForPortal: Bool = false,
        accent: ProfileAccent = .sky,
        bearerToken: String = ""
    ) {
        self.id = id
        self.existingProfileID = existingProfileID
        self.name = name
        self.accountLabel = accountLabel
        self.connectionMode = connectionMode
        self.subdomain = subdomain
        self.baseDomain = baseDomain
        self.customBaseURL = customBaseURL
        self.fallbackBaseURL = fallbackBaseURL
        self.useFallbackForPortal = useFallbackForPortal
        self.accent = accent
        self.bearerToken = bearerToken
    }

    var isEditing: Bool {
        existingProfileID != nil
    }

    var previewProfile: ClusterProfile {
        toProfile(existing: nil)
    }

    var primaryBaseURL: String {
        previewProfile.primaryBaseURL
    }

    var cleanFallbackBaseURL: String {
        previewProfile.cleanFallbackBaseURL
    }

    var isValid: Bool {
        previewProfile.isValid
    }

    func toProfile(existing: ClusterProfile?) -> ClusterProfile {
        let cleanDomain = ClusterAddressParser.sanitizeDomain(baseDomain)
        let resolvedDomain = cleanDomain.isEmpty ? ClusterProfile.defaultBaseDomain : cleanDomain
        let now = Date()
        return ClusterProfile(
            id: existing?.id ?? id,
            name: name.trimmingCharacters(in: .whitespacesAndNewlines),
            accountLabel: accountLabel.trimmingCharacters(in: .whitespacesAndNewlines),
            connectionMode: connectionMode,
            subdomain: ClusterAddressParser.sanitizeSubdomain(subdomain),
            baseDomain: resolvedDomain,
            customBaseURL: ClusterAddressParser.normalizeBaseURL(customBaseURL),
            fallbackBaseURL: ClusterAddressParser.normalizeBaseURL(fallbackBaseURL),
            useFallbackForPortal: useFallbackForPortal && !ClusterAddressParser.normalizeBaseURL(fallbackBaseURL).isEmpty,
            accent: accent,
            createdAt: existing?.createdAt ?? now,
            lastUsedAt: now
        )
    }

    static func from(profile: ClusterProfile, bearerToken: String) -> ClusterProfileDraft {
        ClusterProfileDraft(
            id: profile.id,
            existingProfileID: profile.id,
            name: profile.name,
            accountLabel: profile.accountLabel,
            connectionMode: profile.connectionMode,
            subdomain: profile.subdomain,
            baseDomain: profile.baseDomain,
            customBaseURL: profile.customBaseURL,
            fallbackBaseURL: profile.fallbackBaseURL,
            useFallbackForPortal: profile.useFallbackForPortal,
            accent: profile.accent,
            bearerToken: bearerToken
        )
    }
}

struct DeepLinkNavigation: Equatable {
    let id: UUID
    let tab: PortalTab
    let baseURL: String
    let targetURL: URL?
    let sessionId: String
    let path: String

    init(
        id: UUID = UUID(),
        tab: PortalTab,
        baseURL: String = "",
        targetURL: URL? = nil,
        sessionId: String = "",
        path: String = ""
    ) {
        self.id = id
        self.tab = tab
        self.baseURL = baseURL
        self.targetURL = targetURL
        self.sessionId = sessionId
        self.path = path
    }
}

enum ClusterAddressParser {
    static func sanitizeSubdomain(_ raw: String) -> String {
        var value = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if value.isEmpty { return "" }

        if let schemeRange = value.range(of: "://") {
            value = String(value[schemeRange.upperBound...])
        }
        if let slashIndex = value.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) {
            value = String(value[..<slashIndex])
        }
        if let colonIndex = value.firstIndex(of: ":") {
            value = String(value[..<colonIndex])
        }

        value = value.replacingOccurrences(of: "_", with: "-")
        value = value.replacingOccurrences(of: "\\s+", with: "-", options: .regularExpression)
        value = value.replacingOccurrences(of: "[^a-z0-9.-]", with: "", options: .regularExpression)
        value = value.replacingOccurrences(of: "\\.{2,}", with: ".", options: .regularExpression)
        value = value.replacingOccurrences(of: "-{2,}", with: "-", options: .regularExpression)

        let labels = value
            .split(separator: ".")
            .map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "-")) }
            .filter { !$0.isEmpty }
        return labels.joined(separator: ".")
    }

    static func sanitizeDomain(_ raw: String) -> String {
        var value = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if value.isEmpty { return "" }

        if let schemeRange = value.range(of: "://") {
            value = String(value[schemeRange.upperBound...])
        }
        if let slashIndex = value.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) {
            value = String(value[..<slashIndex])
        }
        if let colonIndex = value.firstIndex(of: ":") {
            value = String(value[..<colonIndex])
        }

        value = value.replacingOccurrences(of: "\\s+", with: "", options: .regularExpression)
        value = value.replacingOccurrences(of: "[^a-z0-9.-]", with: "", options: .regularExpression)
        value = value.replacingOccurrences(of: "\\.{2,}", with: ".", options: .regularExpression)
        value = value.trimmingCharacters(in: CharacterSet(charactersIn: ".-"))
        return value
    }

    static func normalizeBaseURL(_ raw: String) -> String {
        let trimmed = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !trimmed.isEmpty else { return "" }

        let candidate: String
        let lower = trimmed.lowercased()
        if lower.hasPrefix("https://") || lower.hasPrefix("http://") {
            candidate = trimmed
        } else if lower.contains("://") {
            return ""
        } else {
            candidate = "https://\(trimmed)"
        }

        guard var components = URLComponents(string: candidate),
              let scheme = components.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              let host = components.host?.lowercased(),
              isValidHost(host) else {
            return ""
        }

        components.scheme = scheme
        components.host = host
        components.query = nil
        components.fragment = nil
        let cleanPath = components.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        components.path = cleanPath.isEmpty ? "" : "/\(cleanPath)"

        guard let normalized = components.url?.absoluteString else { return "" }
        return normalized.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    static func isValidHost(_ host: String) -> Bool {
        let trimmed = host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty, trimmed.count <= 253 else { return false }
        if trimmed.contains(" ") || trimmed.contains("..") || trimmed.hasPrefix(".") || trimmed.hasSuffix(".") {
            return false
        }
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyz0123456789.-")
        guard trimmed.unicodeScalars.allSatisfy({ allowed.contains($0) }) else {
            return false
        }
        let labels = trimmed.split(separator: ".")
        guard !labels.isEmpty else { return false }
        for label in labels {
            guard !label.isEmpty, label.count <= 63 else { return false }
            if label.hasPrefix("-") || label.hasSuffix("-") { return false }
        }
        return true
    }

    static func parseSmartInput(
        _ raw: String,
        preferredDomain: String = ClusterProfile.defaultBaseDomain
    ) -> (mode: ClusterConnectionMode, subdomain: String, domain: String, customURL: String)? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        let cleanPreferred = sanitizeDomain(preferredDomain)
        let domainFallback = cleanPreferred.isEmpty ? ClusterProfile.defaultBaseDomain : cleanPreferred
        let lower = trimmed.lowercased()
        let hasExplicitScheme = lower.hasPrefix("http://") || lower.hasPrefix("https://")
        let looksLikeURLOrHost = hasExplicitScheme || lower.contains("/") || lower.contains(":") || lower.contains(".")

        if !looksLikeURLOrHost {
            let sub = sanitizeSubdomain(trimmed)
            guard !sub.isEmpty else { return nil }
            return (.subdomain, sub, domainFallback, "")
        }

        let candidate = hasExplicitScheme ? trimmed : "https://\(trimmed)"
        guard let components = URLComponents(string: candidate),
              let scheme = components.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              let host = components.host?.lowercased(),
              isValidHost(host) else {
            return nil
        }

        let hasCustomPort = components.port != nil
        let isLocalOrIP = host.hasSuffix(".local") || isIPv4(host) || host == "localhost"
        var baseComponents = URLComponents()
        baseComponents.scheme = scheme
        baseComponents.host = host
        baseComponents.port = components.port
        let origin = baseComponents.url?.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) ?? ""

        if scheme == "http" || hasCustomPort || isLocalOrIP {
            return (.customURL, "", domainFallback, origin)
        }

        let suffix = ".\(domainFallback)"
        if host.hasSuffix(suffix) {
            let sub = String(host.dropLast(suffix.count))
            let cleanSub = sanitizeSubdomain(sub)
            if !cleanSub.isEmpty {
                return (.subdomain, cleanSub, domainFallback, "")
            }
        }

        let labels = host.split(separator: ".").map(String.init)
        if labels.count >= 3 {
            let sub = labels.dropLast(2).joined(separator: ".")
            let domain = labels.suffix(2).joined(separator: ".")
            if !sub.isEmpty && !domain.isEmpty {
                return (.subdomain, sub, domain, "")
            }
        }

        return (.customURL, "", domainFallback, origin)
    }

    static func navigationFromDeepLink(_ url: URL) -> DeepLinkNavigation? {
        guard let scheme = url.scheme?.lowercased(), scheme == "pocketcloud" else {
            return nil
        }
        let host = url.host?.lowercased() ?? ""
        let shorthandTab: PortalTab? = {
            switch host {
            case "agy": return .agy
            case "call": return .call
            case "apps": return .apps
            case "watch": return .watch
            default: return nil
            }
        }()
        guard host == "open" || shorthandTab != nil else {
            return nil
        }

        let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let items = components?.queryItems ?? []
        func value(_ key: String) -> String {
            items.first(where: { $0.name.caseInsensitiveCompare(key) == .orderedSame })?.value?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        }

        let rawTab = value("tab").lowercased()
        let rawBase = value("base")
        let rawTarget = value("url")
        var sessionId = value("session")
        let rawPath = value("path")

        let parsedTarget: URL? = {
            guard !rawTarget.isEmpty,
                  let candidate = URL(string: rawTarget),
                  let s = candidate.scheme?.lowercased(),
                  (s == "https" || s == "http") else {
                return nil
            }
            return candidate
        }()

        var resolvedBase = normalizeBaseURL(rawBase)
        if resolvedBase.isEmpty, let target = parsedTarget, let targetHost = target.host, let targetScheme = target.scheme {
            var origin = URLComponents()
            origin.scheme = targetScheme.lowercased()
            origin.host = targetHost.lowercased()
            origin.port = target.port
            if let originStr = origin.url?.absoluteString {
                resolvedBase = normalizeBaseURL(originStr)
            }
        }

        var resolvedTab: PortalTab = shorthandTab ?? .agy
        if !rawTab.isEmpty {
            switch rawTab {
            case "call", "pocket-call": resolvedTab = .call
            case "agy", "chat": resolvedTab = .agy
            case "apps", "dashboard", "app": resolvedTab = .apps
            case "watch", "settings": resolvedTab = .watch
            default: break
            }
        } else if let target = parsedTarget {
            let p = target.path.lowercased()
            let frag = (target.fragment ?? "").lowercased()
            if p.hasPrefix("/pocket-call") {
                resolvedTab = .call
            } else if frag == "agy" || frag.hasPrefix("agy?") {
                resolvedTab = .agy
            } else {
                resolvedTab = .apps
            }
        }

        if sessionId.isEmpty, let target = parsedTarget, let frag = target.fragment, let qIdx = frag.firstIndex(of: "?") {
            let queryPart = String(frag[frag.index(after: qIdx)...])
            var fragComp = URLComponents()
            fragComp.query = queryPart
            if let found = fragComp.queryItems?.first(where: { $0.name.caseInsensitiveCompare("session") == .orderedSame })?.value {
                sessionId = found.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }

        let cleanPath: String = {
            if !rawPath.isEmpty {
                return rawPath.hasPrefix("/") ? rawPath : "/\(rawPath)"
            }
            return ""
        }()

        return DeepLinkNavigation(
            tab: resolvedTab,
            baseURL: resolvedBase,
            targetURL: parsedTarget,
            sessionId: sessionId,
            path: cleanPath
        )
    }

    static func draftFromDeepLink(_ url: URL) -> ClusterProfileDraft? {
        guard let scheme = url.scheme?.lowercased(),
              scheme == "pocketcloud",
              let host = url.host?.lowercased(),
              host == "connect" else {
            return nil
        }

        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let items = components.queryItems ?? []
        func value(_ key: String) -> String {
            items.first(where: { $0.name.caseInsensitiveCompare(key) == .orderedSame })?.value?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        }

        let rawURL = value("url")
        let rawSubdomain = value("subdomain")
        let rawDomain = value("domain")
        let rawName = value("name")
        let rawAccount = value("account")
        let rawFallback = value("fallback")

        var draft = ClusterProfileDraft(
            name: rawName,
            accountLabel: rawAccount,
            fallbackBaseURL: normalizeBaseURL(rawFallback)
        )

        if !rawURL.isEmpty, let parsed = parseSmartInput(rawURL, preferredDomain: rawDomain.isEmpty ? ClusterProfile.defaultBaseDomain : rawDomain) {
            draft.connectionMode = parsed.mode
            draft.subdomain = parsed.subdomain
            draft.baseDomain = parsed.domain
            draft.customBaseURL = parsed.customURL
            return draft
        }

        if !rawSubdomain.isEmpty {
            let domain = sanitizeDomain(rawDomain)
            draft.connectionMode = .subdomain
            draft.subdomain = sanitizeSubdomain(rawSubdomain)
            draft.baseDomain = domain.isEmpty ? ClusterProfile.defaultBaseDomain : domain
            return draft
        }

        return nil
    }

    private static func isIPv4(_ host: String) -> Bool {
        let parts = host.split(separator: ".")
        guard parts.count == 4 else { return false }
        return parts.allSatisfy { part in
            guard let num = Int(part), (0...255).contains(num) else { return false }
            return String(num) == String(part)
        }
    }
}
