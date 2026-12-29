import Foundation
import Security
import WebKit

enum KeychainStore {
    private static let service = "com.swiftirons.pocketcloud"

    static func readString(account: String) -> String {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess,
              let data = item as? Data,
              let value = String(data: data, encoding: .utf8) else {
            return ""
        }
        return value
    }

    static func writeString(_ value: String, account: String) {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            delete(account: account)
            return
        }
        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let data = Data(trimmed.utf8)
        let update: [String: Any] = [kSecValueData as String: data]
        let status = SecItemUpdate(baseQuery as CFDictionary, update as CFDictionary)
        if status == errSecItemNotFound {
            var addQuery = baseQuery
            addQuery[kSecValueData as String] = data
            addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            SecItemAdd(addQuery as CFDictionary, nil)
        }
    }

    static func delete(account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }
}

final class AppConfig: ObservableObject {
    private enum Keys {
        static let profilesKey = "pc_cluster_profiles_v1"
        static let activeProfileIDKey = "pc_active_profile_id_v1"
        static let preferChromeFallback = "pc_prefer_chrome_fallback_v1"
        static let chromePreferredApps = "pc_chrome_apps_v1"

        // Legacy V1 keys (used solely for one-time migration)
        static let legacyPrimaryBaseURL = "pc_primary_base_url"
        static let legacyFallbackBaseURL = "pc_fallback_base_url"
        static let legacyUseFallback = "pc_use_fallback_base"
        static let legacyBearerAccount = "pc_bearer_token"
    }

    static func bearerKeychainAccount(for profileID: UUID) -> String {
        "pc_bearer_token_\(profileID.uuidString)"
    }

    @Published var profiles: [ClusterProfile] {
        didSet { persistProfiles() }
    }

    @Published var activeProfileID: UUID? {
        didSet { persistActiveProfileID() }
    }

    @Published var preferChromeFallback: Bool {
        didSet {
            guard !isBootstrapping else { return }
            UserDefaults.standard.set(preferChromeFallback, forKey: Keys.preferChromeFallback)
        }
    }

    @Published var chromePreferredAppNames: Set<String> {
        didSet {
            guard !isBootstrapping else { return }
            UserDefaults.standard.set(Array(chromePreferredAppNames).sorted(), forKey: Keys.chromePreferredApps)
        }
    }

    @Published var pendingDeepLinkDraft: ClusterProfileDraft?
    @Published var pendingDeepLinkNavigation: DeepLinkNavigation?
    @Published var syncedCookieCount: Int = 0
    @Published var lastCookieSync: Date?

    private var isBootstrapping = true

    init() {
        let defaults = UserDefaults.standard
        let decoder = JSONDecoder()

        if defaults.object(forKey: Keys.preferChromeFallback) != nil {
            self.preferChromeFallback = defaults.bool(forKey: Keys.preferChromeFallback)
        } else {
            self.preferChromeFallback = true
        }
        let savedChromeApps = defaults.stringArray(forKey: Keys.chromePreferredApps) ?? []
        self.chromePreferredAppNames = Set(savedChromeApps)

        if let data = defaults.data(forKey: Keys.profilesKey),
           let decoded = try? decoder.decode([ClusterProfile].self, from: data) {
            self.profiles = decoded
            let storedID = defaults.string(forKey: Keys.activeProfileIDKey).flatMap(UUID.init(uuidString:))
            if let storedID = storedID, decoded.contains(where: { $0.id == storedID }) {
                self.activeProfileID = storedID
            } else {
                self.activeProfileID = decoded.first?.id
            }
            self.isBootstrapping = false
            return
        }

        // One-time migration from legacy V1 single-URL settings (only if explicitly saved)
        let savedPrimary = defaults.string(forKey: Keys.legacyPrimaryBaseURL)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !savedPrimary.isEmpty, let parsed = ClusterAddressParser.parseSmartInput(savedPrimary) {
            let legacyFallback = ClusterAddressParser.normalizeBaseURL(
                defaults.string(forKey: Keys.legacyFallbackBaseURL) ?? ""
            )
            let legacyUseFallback = defaults.bool(forKey: Keys.legacyUseFallback) && !legacyFallback.isEmpty
            let migratedProfile = ClusterProfile(
                name: "",
                accountLabel: "",
                connectionMode: parsed.mode,
                subdomain: parsed.subdomain,
                baseDomain: parsed.domain,
                customBaseURL: parsed.customURL,
                fallbackBaseURL: legacyFallback,
                useFallbackForPortal: legacyUseFallback,
                accent: .sky
            )
            let legacyToken = KeychainStore.readString(account: Keys.legacyBearerAccount)
            if !legacyToken.isEmpty {
                KeychainStore.writeString(legacyToken, account: Self.bearerKeychainAccount(for: migratedProfile.id))
            }
            self.profiles = [migratedProfile]
            self.activeProfileID = migratedProfile.id
            self.isBootstrapping = false
            persistProfiles()
            persistActiveProfileID()
            return
        }

        // Fresh install: no hardcoded subdomain default — prompt user in onboarding
        self.profiles = []
        self.activeProfileID = nil
        self.isBootstrapping = false
    }

    var activeProfile: ClusterProfile? {
        if let activeID = activeProfileID,
           let match = profiles.first(where: { $0.id == activeID }) {
            return match
        }
        return profiles.first
    }

    var hasConfiguredProfile: Bool {
        activeProfile != nil
    }

    var cleanPrimaryBase: String {
        activeProfile?.primaryBaseURL ?? ""
    }

    var cleanFallbackBase: String {
        activeProfile?.cleanFallbackBaseURL ?? ""
    }

    var useFallbackForPortal: Bool {
        get { activeProfile?.useFallbackForPortal ?? false }
        set {
            guard let id = activeProfile?.id,
                  let idx = profiles.firstIndex(where: { $0.id == id }) else {
                return
            }
            let allowFallback = !profiles[idx].cleanFallbackBaseURL.isEmpty
            profiles[idx].useFallbackForPortal = newValue && allowFallback
        }
    }

    var activePortalBase: String {
        activeProfile?.activePortalBaseURL ?? ""
    }

    var candidateBaseURLs: [String] {
        activeProfile?.candidateBaseURLs ?? []
    }

    var activeBearerToken: String {
        guard let id = activeProfile?.id else { return "" }
        return bearerToken(for: id)
    }

    var callURL: URL? {
        let base = activePortalBase
        guard !base.isEmpty else { return nil }
        return URL(string: "\(base)/pocket-call/")
    }

    var agyURL: URL? {
        let base = activePortalBase
        guard !base.isEmpty else { return nil }
        return URL(string: "\(base)/#agy")
    }

    // MARK: - Profile & Keychain Management

    func bearerToken(for profileID: UUID) -> String {
        KeychainStore.readString(account: Self.bearerKeychainAccount(for: profileID))
    }

    func setBearerToken(_ token: String, for profileID: UUID) {
        KeychainStore.writeString(token, account: Self.bearerKeychainAccount(for: profileID))
    }

    func saveProfile(_ profile: ClusterProfile, bearerToken: String, activate: Bool = true) {
        var updated = profile
        updated.lastUsedAt = Date()
        if let idx = profiles.firstIndex(where: { $0.id == updated.id }) {
            updated.createdAt = profiles[idx].createdAt
            profiles[idx] = updated
        } else {
            profiles.append(updated)
        }
        setBearerToken(bearerToken, for: updated.id)
        if activate || activeProfileID == nil {
            activeProfileID = updated.id
            syncedCookieCount = 0
            lastCookieSync = nil
        }
    }

    func selectProfile(_ id: UUID) {
        guard let idx = profiles.firstIndex(where: { $0.id == id }) else { return }
        profiles[idx].lastUsedAt = Date()
        activeProfileID = id
        syncedCookieCount = 0
        lastCookieSync = nil
    }

    func deleteProfile(_ id: UUID) {
        profiles.removeAll { $0.id == id }
        KeychainStore.delete(account: Self.bearerKeychainAccount(for: id))
        Task { @MainActor in
            if #available(iOS 17.0, *) {
                try? await WKWebsiteDataStore.remove(forIdentifier: id)
            }
        }
        if activeProfileID == id {
            activeProfileID = profiles.first?.id
            syncedCookieCount = 0
            lastCookieSync = nil
        }
    }

    func makeDuplicateAccountDraft(from profile: ClusterProfile) -> ClusterProfileDraft {
        let nextAccentIndex = (ProfileAccent.allCases.firstIndex(of: profile.accent).map { ($0 + 1) % ProfileAccent.allCases.count }) ?? 0
        return ClusterProfileDraft(
            id: UUID(),
            existingProfileID: nil,
            name: profile.name,
            accountLabel: "",
            connectionMode: profile.connectionMode,
            subdomain: profile.subdomain,
            baseDomain: profile.baseDomain,
            customBaseURL: profile.customBaseURL,
            fallbackBaseURL: profile.fallbackBaseURL,
            useFallbackForPortal: false,
            accent: ProfileAccent.allCases[nextAccentIndex],
            bearerToken: ""
        )
    }

    func alwaysOpensInChrome(_ appName: String) -> Bool {
        chromePreferredAppNames.contains(appName)
    }

    func setAlwaysOpensInChrome(_ enabled: Bool, for appName: String) {
        if enabled {
            chromePreferredAppNames.insert(appName)
        } else {
            chromePreferredAppNames.remove(appName)
        }
    }

    func clearChromePreferredApps() {
        chromePreferredAppNames.removeAll()
    }

    func matchingProfile(forBaseURL rawBase: String) -> ClusterProfile? {
        let normalized = ClusterAddressParser.normalizeBaseURL(rawBase)
        guard let targetHost = URL(string: normalized)?.host?.lowercased(), !targetHost.isEmpty else {
            return nil
        }
        return profiles.first { profile in
            let primaryHost = URL(string: profile.primaryBaseURL)?.host?.lowercased()
            let fallbackHost = URL(string: profile.cleanFallbackBaseURL)?.host?.lowercased()
            return primaryHost == targetHost || fallbackHost == targetHost
        }
    }

    func isTrustedPortalHost(_ host: String?) -> Bool {
        guard let candidate = host?.lowercased(), !candidate.isEmpty else {
            return false
        }
        for base in candidateBaseURLs {
            if let baseHost = URL(string: base)?.host?.lowercased(), baseHost == candidate {
                return true
            }
        }
        return false
    }

    func isSameOrigin(url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http" else {
            return false
        }
        return isTrustedPortalHost(url.host)
    }

    // MARK: - Per-Profile Isolated WebKit Storage & Cookies

    @MainActor
    func websiteDataStore(for profileID: UUID) -> WKWebsiteDataStore {
        if #available(iOS 17.0, *) {
            return WKWebsiteDataStore(forIdentifier: profileID)
        } else {
            return .default()
        }
    }

    @MainActor
    func clearSessionData(for profileID: UUID) async {
        let isActive = (activeProfileID == profileID)
        let store = websiteDataStore(for: profileID)
        let types = WKWebsiteDataStore.allWebsiteDataTypes()
        await store.removeData(ofTypes: types, modifiedSince: .distantPast)
        if isActive {
            syncedCookieCount = 0
            lastCookieSync = Date()
        }
    }

    @MainActor
    func cookies(for profileID: UUID, matching url: URL) async -> [HTTPCookie] {
        let store = websiteDataStore(for: profileID)
        let allCookies = await store.httpCookieStore.allCookies()
        guard let host = url.host?.lowercased(), !host.isEmpty else {
            return []
        }
        let isHTTPS = (url.scheme?.lowercased() == "https")
        let reqPath = url.path.isEmpty ? "/" : url.path
        let now = Date()

        return allCookies.filter { cookie in
            if let expires = cookie.expiresDate, expires <= now {
                return false
            }
            if cookie.isSecure && !isHTTPS {
                return false
            }
            let rawDomain = cookie.domain.lowercased()
            let cleanDomain = rawDomain.trimmingCharacters(in: CharacterSet(charactersIn: "."))
            let hostMatches = rawDomain.hasPrefix(".")
                ? (host == cleanDomain || host.hasSuffix(".\(cleanDomain)"))
                : (host == cleanDomain)
            guard hostMatches else { return false }

            let cookiePath = cookie.path.isEmpty ? "/" : cookie.path
            return reqPath == cookiePath || reqPath.hasPrefix(cookiePath.hasSuffix("/") ? cookiePath : "\(cookiePath)/") || cookiePath == "/"
        }
    }

    func cookiesForActiveProfile(matching url: URL) async -> [HTTPCookie] {
        guard let profileID = activeProfile?.id else { return [] }
        return await cookies(for: profileID, matching: url)
    }

    @MainActor
    func syncWebCookiesToSharedStorage() async {
        guard let profile = activeProfile else {
            syncedCookieCount = 0
            lastCookieSync = Date()
            return
        }

        let trustedHosts = Set(profile.candidateBaseURLs.compactMap { URL(string: $0)?.host?.lowercased() })
        let store = websiteDataStore(for: profile.id)
        let allCookies = await store.httpCookieStore.allCookies()

        let matchingCount = allCookies.filter { cookie in
            let domain = cookie.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
            return trustedHosts.contains { host in
                host == domain || host.hasSuffix(".\(domain)")
            }
        }.count

        syncedCookieCount = matchingCount
        lastCookieSync = Date()
    }

    // MARK: - Persistence Helpers

    private func persistProfiles() {
        guard !isBootstrapping else { return }
        if let encoded = try? JSONEncoder().encode(profiles) {
            UserDefaults.standard.set(encoded, forKey: Keys.profilesKey)
        }
    }

    private func persistActiveProfileID() {
        guard !isBootstrapping else { return }
        if let id = activeProfileID {
            UserDefaults.standard.set(id.uuidString, forKey: Keys.activeProfileIDKey)
        } else {
            UserDefaults.standard.removeObject(forKey: Keys.activeProfileIDKey)
        }
    }
}

enum PortalTab: Int, CaseIterable, Identifiable {
    case call = 0
    case agy = 1
    case apps = 2
    case watch = 3

    var id: Int { rawValue }

    var title: String {
        switch self {
        case .call: return "Call"
        case .agy: return "AGY"
        case .apps: return "Apps"
        case .watch: return "Watch"
        }
    }

    var systemImage: String {
        switch self {
        case .call: return "phone.fill"
        case .agy: return "bubble.left.and.text.bubble.right.fill"
        case .apps: return "square.grid.2x2.fill"
        case .watch: return "applewatch.radiowaves.left.and.right"
        }
    }
}

final class PortalSessionStore: ObservableObject {
    @Published var selectedTab: PortalTab = .call
    @Published var callReloadNonce: Int = 0
    @Published var agyReloadNonce: Int = 0
    @Published var appsReloadNonce: Int = 0
    @Published var callError: String?
    @Published var agyError: String?
    @Published var appsError: String?
    @Published var callLoading: Bool = false
    @Published var agyLoading: Bool = false
    @Published var appsLoading: Bool = false
    @Published var callDeepLinkURL: URL?
    @Published var agyDeepLinkURL: URL?

    func clearDeepLinkOverrides() {
        callDeepLinkURL = nil
        agyDeepLinkURL = nil
    }

    func reloadAll() {
        callError = nil
        agyError = nil
        appsError = nil
        callReloadNonce += 1
        agyReloadNonce += 1
        appsReloadNonce += 1
    }

    func reload(_ tab: PortalTab) {
        switch tab {
        case .call:
            callError = nil
            callReloadNonce += 1
        case .agy:
            agyError = nil
            agyReloadNonce += 1
        case .apps:
            appsError = nil
            appsReloadNonce += 1
        case .watch:
            break
        }
    }

    func setLoading(_ loading: Bool, for tab: PortalTab) {
        switch tab {
        case .call: callLoading = loading
        case .agy: agyLoading = loading
        case .apps: appsLoading = loading
        case .watch: break
        }
    }

    func setError(_ message: String?, for tab: PortalTab) {
        switch tab {
        case .call: callError = message
        case .agy: agyError = message
        case .apps: appsError = message
        case .watch: break
        }
    }
}
