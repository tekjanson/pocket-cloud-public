import Foundation
import UIKit
import UserNotifications

enum PushNotificationCategory {
    static let pocketCallCallback = "POCKET_CALL_CALLBACK"
    static let agySession = "AGY_SESSION"
}

enum PushNotificationAction {
    static let callBack = "CALL_BACK"
    static let readSummary = "READ_SUMMARY"
    static let dismiss = "DISMISS"
    static let openSession = "OPEN_SESSION"
    static let ackSession = "ACK_SESSION"
}

final class PocketCloudAppDelegate: NSObject, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        PushNotificationManager.shared.configureNotificationCenter()
        return true
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        PushNotificationManager.shared.handleDeviceTokenHex(hex)
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        PushNotificationManager.shared.handleRegistrationError(error)
    }
}

final class PushNotificationManager: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
    static let shared = PushNotificationManager()

    private static let deviceIdKeychainAccount = "pc_apns_device_id"
    private static let autoPromptedKey = "pc_apns_auto_prompted_v1"

    @Published var authorizationStatus: UNAuthorizationStatus = .notDetermined
    @Published var deviceTokenHex: String = ""
    @Published var isRegistered: Bool = false
    @Published var lastRegisteredHost: String = ""
    @Published var lastRegistrationError: String = ""
    @Published var lastRegisteredAt: Date?
    @Published var lastTestResult: String = ""
    @Published var isBusy: Bool = false

    private weak var config: AppConfig?
    private weak var sessionStore: PortalSessionStore?
    private weak var audioManager: CallAudioManager?
    private weak var watchManager: WatchBridgeManager?
    private var relayClient: PocketCloudRelayClient?

    private var lastRegistrationKey: String = ""
    private var pendingNavigation: DeepLinkNavigation?
    private var isSyncInFlight = false
    private var categoriesConfigured = false

    var environment: String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }

    var tokenSuffix: String {
        guard !deviceTokenHex.isEmpty else { return "" }
        return String(deviceTokenHex.suffix(8))
    }

    var deviceId: String {
        let existing = KeychainStore.readString(account: Self.deviceIdKeychainAccount)
        if !existing.isEmpty {
            return existing
        }
        let fresh = UUID().uuidString.lowercased()
        KeychainStore.writeString(fresh, account: Self.deviceIdKeychainAccount)
        return fresh
    }

    var permissionLabel: String {
        switch authorizationStatus {
        case .authorized: return "Allowed"
        case .provisional: return "Provisional"
        case .ephemeral: return "Ephemeral"
        case .denied: return "Denied"
        case .notDetermined: return "Not Set"
        @unknown default: return "Unknown"
        }
    }

    func configureNotificationCenter() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        guard !categoriesConfigured else { return }
        categoriesConfigured = true

        let callBackAction = UNNotificationAction(
            identifier: PushNotificationAction.callBack,
            title: "Call Me Back",
            options: [.foreground]
        )
        let readSummaryAction = UNNotificationAction(
            identifier: PushNotificationAction.readSummary,
            title: "Read Summary",
            options: [.foreground]
        )
        let dismissAction = UNNotificationAction(
            identifier: PushNotificationAction.dismiss,
            title: "Dismiss",
            options: [.destructive]
        )
        let callCategory = UNNotificationCategory(
            identifier: PushNotificationCategory.pocketCallCallback,
            actions: [callBackAction, readSummaryAction, dismissAction],
            intentIdentifiers: [],
            options: []
        )

        let openSessionAction = UNNotificationAction(
            identifier: PushNotificationAction.openSession,
            title: "Open Session",
            options: [.foreground]
        )
        let ackSessionAction = UNNotificationAction(
            identifier: PushNotificationAction.ackSession,
            title: "Mark Read",
            options: []
        )
        let agyCategory = UNNotificationCategory(
            identifier: PushNotificationCategory.agySession,
            actions: [openSessionAction, ackSessionAction],
            intentIdentifiers: [],
            options: []
        )

        center.setNotificationCategories([callCategory, agyCategory])
    }

    func attach(
        config: AppConfig,
        relayClient: PocketCloudRelayClient,
        sessionStore: PortalSessionStore,
        audioManager: CallAudioManager,
        watchManager: WatchBridgeManager
    ) {
        self.config = config
        self.relayClient = relayClient
        self.sessionStore = sessionStore
        self.audioManager = audioManager
        self.watchManager = watchManager
        configureNotificationCenter()
        refreshAuthorizationStatus()

        if let pending = pendingNavigation {
            pendingNavigation = nil
            DispatchQueue.main.async {
                config.pendingDeepLinkNavigation = pending
            }
        }
    }

    func statusPayload() -> [String: Any] {
        [
            "permission": permissionLabel,
            "hasToken": !deviceTokenHex.isEmpty,
            "tokenSuffix": tokenSuffix,
            "environment": environment,
            "registered": isRegistered,
            "lastHost": lastRegisteredHost,
            "lastError": lastRegistrationError,
        ]
    }

    func refreshAuthorizationStatus(completion: ((UNAuthorizationStatus) -> Void)? = nil) {
        UNUserNotificationCenter.current().getNotificationSettings { [weak self] settings in
            let status = settings.authorizationStatus
            DispatchQueue.main.async {
                self?.authorizationStatus = status
                if status == .authorized || status == .provisional || status == .ephemeral {
                    UIApplication.shared.registerForRemoteNotifications()
                }
                completion?(status)
            }
        }
    }

    func refreshAuthorizationAndAutoRequestIfConfigured() {
        guard config?.hasConfiguredProfile == true else {
            refreshAuthorizationStatus()
            return
        }
        refreshAuthorizationStatus { [weak self] status in
            guard let self = self else { return }
            if status == .notDetermined && !UserDefaults.standard.bool(forKey: Self.autoPromptedKey) {
                UserDefaults.standard.set(true, forKey: Self.autoPromptedKey)
                self.requestAuthorizationAndRegister()
            } else if status == .authorized || status == .provisional || status == .ephemeral {
                self.syncRegistrationIfNeeded(force: false)
            }
        }
    }

    func requestAuthorizationAndRegister() {
        DispatchQueue.main.async {
            self.isBusy = true
            self.lastRegistrationError = ""
        }
        let options: UNAuthorizationOptions = [.alert, .badge, .sound]
        UNUserNotificationCenter.current().requestAuthorization(options: options) { [weak self] granted, error in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.isBusy = false
                if let error = error {
                    self.lastRegistrationError = error.localizedDescription
                }
                self.refreshAuthorizationStatus { _ in
                    if granted {
                        UIApplication.shared.registerForRemoteNotifications()
                        self.syncRegistrationIfNeeded(force: true)
                    } else if self.lastRegistrationError.isEmpty {
                        self.lastRegistrationError = "Notifications denied in iOS Settings."
                    }
                }
            }
        }
    }

    func handleDeviceTokenHex(_ hex: String) {
        let clean = hex.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !clean.isEmpty else { return }
        DispatchQueue.main.async {
            self.deviceTokenHex = clean
            self.lastRegistrationError = ""
            self.syncRegistrationIfNeeded(force: true)
        }
    }

    func handleRegistrationError(_ error: Error) {
        DispatchQueue.main.async {
            self.lastRegistrationError = error.localizedDescription
        }
    }

    func syncRegistrationIfNeeded(force: Bool = false) {
        guard !deviceTokenHex.isEmpty,
              let config = config,
              let profile = config.activeProfile,
              let relayClient = relayClient else {
            return
        }
        let base = config.activePortalBase
        guard !base.isEmpty else { return }

        let key = "\(profile.id.uuidString)|\(base)|\(deviceTokenHex)"
        if !force && key == lastRegistrationKey && isRegistered {
            return
        }
        guard !isSyncInFlight else { return }
        isSyncInFlight = true

        let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.6.2"
        let bundleId = Bundle.main.bundleIdentifier ?? "com.swiftirons.pocketcloud"
        let payload: [String: Any] = [
            "deviceId": deviceId,
            "token": deviceTokenHex,
            "environment": environment,
            "bundleId": bundleId,
            "label": UIDevice.current.name,
            "appVersion": appVersion,
            "osVersion": "iOS \(UIDevice.current.systemVersion)",
            "profileId": profile.id.uuidString,
        ]

        guard JSONSerialization.isValidJSONObject(payload),
              let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let body = String(data: data, encoding: .utf8) else {
            isSyncInFlight = false
            return
        }

        Task {
            let res = await relayClient.performRequest(
                method: "POST",
                path: "/api/agy/push/apns/register",
                body: body
            )
            await MainActor.run {
                self.isSyncInFlight = false
                if res.ok {
                    self.isRegistered = true
                    self.lastRegistrationKey = key
                    self.lastRegisteredHost = profile.shortHost
                    self.lastRegisteredAt = Date()
                    self.lastRegistrationError = ""
                } else {
                    self.isRegistered = false
                    if res.statusCode == 401 || res.statusCode == 403 {
                        self.lastRegistrationError = "Sign in to \(profile.shortHost) to finish push registration."
                    } else {
                        self.lastRegistrationError = "HTTP \(res.statusCode): \(res.summary)"
                    }
                }
            }
        }
    }

    func unregisterCurrentDevice() {
        guard let relayClient = relayClient else { return }
        let payload: [String: Any] = [
            "deviceId": deviceId,
            "token": deviceTokenHex,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let body = String(data: data, encoding: .utf8) else {
            return
        }
        Task {
            _ = await relayClient.performRequest(
                method: "POST",
                path: "/api/agy/push/apns/unregister",
                body: body
            )
            await MainActor.run {
                self.isRegistered = false
                self.lastRegistrationKey = ""
            }
        }
    }

    func sendTestPush() {
        guard let relayClient = relayClient else { return }
        DispatchQueue.main.async {
            self.isBusy = true
            self.lastTestResult = ""
        }
        let payload: [String: Any] = [
            "deviceId": deviceId,
            "category": PushNotificationCategory.agySession,
        ]
        let body = (try? JSONSerialization.data(withJSONObject: payload, options: []))
            .flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
        Task {
            let res = await relayClient.performRequest(
                method: "POST",
                path: "/api/agy/push/apns/test",
                body: body
            )
            await MainActor.run {
                self.isBusy = false
                if res.ok {
                    self.lastTestResult = "Test push sent via APNs!"
                } else {
                    self.lastTestResult = "HTTP \(res.statusCode): \(res.summary)"
                }
            }
        }
    }

    func openIOSSettings() {
        guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
    }

    // MARK: - UNUserNotificationCenterDelegate

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let userInfo = notification.request.content.userInfo
        let pc = userInfo["pc"] as? [String: Any] ?? [:]
        let app = (pc["app"] as? String ?? "").lowercased()
        let isTest = (pc["test"] as? Bool) == true

        if !isTest,
           app == "pocket-call",
           sessionStore?.selectedTab == .call,
           audioManager?.isCallActive == true {
            completionHandler([])
            return
        }

        if watchManager?.bridgeReady == true {
            let title = notification.request.content.title
            let body = notification.request.content.body
            watchManager?.sendNotification(title: title, body: body, source: app == "pocket-call" ? "Call" : "AGY")
        }

        completionHandler([.banner, .sound, .list])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let userInfo = response.notification.request.content.userInfo
        let pc = userInfo["pc"] as? [String: Any] ?? [:]
        let actionId = response.actionIdentifier

        if actionId == PushNotificationAction.dismiss {
            if let callbackId = pc["callbackId"] as? String, !callbackId.isEmpty, let relayClient = relayClient {
                let encoded = callbackId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? callbackId
                Task {
                    _ = await relayClient.performRequest(
                        method: "POST",
                        path: "/pocket-call/api/callbacks/\(encoded)/dismiss",
                        body: "{}"
                    )
                    completionHandler()
                }
                return
            }
            completionHandler()
            return
        }

        if actionId == PushNotificationAction.ackSession {
            if let sessionId = pc["sessionId"] as? String, !sessionId.isEmpty, let relayClient = relayClient {
                let encoded = sessionId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? sessionId
                Task {
                    _ = await relayClient.performRequest(
                        method: "POST",
                        path: "/api/agy/sessions/\(encoded)/ack",
                        body: "{}"
                    )
                    completionHandler()
                }
                return
            }
            completionHandler()
            return
        }

        let nav = Self.buildNavigation(from: pc, actionId: actionId)
        DispatchQueue.main.async {
            if let config = self.config {
                config.pendingDeepLinkNavigation = nav
            } else {
                self.pendingNavigation = nav
            }
        }
        completionHandler()
    }

    private static func buildNavigation(from pc: [String: Any], actionId: String) -> DeepLinkNavigation {
        let rawTab = (pc["tab"] as? String ?? "").lowercased()
        let rawApp = (pc["app"] as? String ?? "").lowercased()
        let baseURL = (pc["base"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let sessionId = (pc["sessionId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        let tab: PortalTab = {
            switch rawTab {
            case "call", "pocket-call": return .call
            case "agy", "chat": return .agy
            case "apps", "dashboard": return .apps
            case "watch", "settings": return .watch
            default: return rawApp == "pocket-call" ? .call : .agy
            }
        }()

        let preferredURLStr: String = {
            if actionId == PushNotificationAction.readSummary,
               let summary = pc["summaryUrl"] as? String, !summary.isEmpty {
                return summary
            }
            if actionId == PushNotificationAction.callBack,
               let callback = pc["callbackUrl"] as? String, !callback.isEmpty {
                return callback
            }
            if let direct = pc["url"] as? String, !direct.isEmpty {
                return direct
            }
            if let callback = pc["callbackUrl"] as? String, !callback.isEmpty {
                return callback
            }
            return ""
        }()

        let targetURL: URL? = {
            guard !preferredURLStr.isEmpty,
                  let parsed = URL(string: preferredURLStr),
                  let scheme = parsed.scheme?.lowercased(),
                  (scheme == "https" || scheme == "http") else {
                return nil
            }
            return parsed
        }()

        return DeepLinkNavigation(
            tab: tab,
            baseURL: baseURL,
            targetURL: targetURL,
            sessionId: sessionId,
            path: ""
        )
    }
}
