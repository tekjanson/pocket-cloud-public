import SwiftUI

final class AppContainer: ObservableObject {
    let config: AppConfig
    let sessionStore: PortalSessionStore
    let audioManager: CallAudioManager
    let relayClient: PocketCloudRelayClient
    let appStore: ClusterAppStore
    let watchManager: WatchBridgeManager
    let pushManager: PushNotificationManager
    let webBridge: WebBridge

    init() {
        let config = AppConfig()
        let sessionStore = PortalSessionStore()
        let audioManager = CallAudioManager()
        let relayClient = PocketCloudRelayClient(config: config)
        let appStore = ClusterAppStore()
        let watchManager = WatchBridgeManager(relayClient: relayClient)
        let pushManager = PushNotificationManager.shared
        let webBridge = WebBridge()

        self.config = config
        self.sessionStore = sessionStore
        self.audioManager = audioManager
        self.relayClient = relayClient
        self.appStore = appStore
        self.watchManager = watchManager
        self.pushManager = pushManager
        self.webBridge = webBridge

        pushManager.attach(
            config: config,
            relayClient: relayClient,
            sessionStore: sessionStore,
            audioManager: audioManager,
            watchManager: watchManager
        )

        // Wire JS -> Native callbacks
        webBridge.onSetCallAudioActive = { [weak audioManager] active, mode in
            audioManager?.setCallAudioActive(active, mode: mode)
        }
        webBridge.onSetCallMuted = { [weak audioManager] muted in
            audioManager?.setCallMuted(muted)
        }
        webBridge.onPlayPcm = { [weak audioManager] data in
            audioManager?.enqueuePlaybackPcm(data)
        }
        webBridge.onFlushPlayback = { [weak audioManager] in
            audioManager?.flushPlayback()
        }
        webBridge.onEndOfTurnPlayback = { [weak audioManager] in
            audioManager?.endOfTurnPlayback()
        }
        webBridge.onUpdateCallTranscript = { [weak audioManager] payload in
            audioManager?.updateCallTranscript(payload)
        }
        webBridge.onSendWatchFrame = { [weak watchManager] frame in
            watchManager?.sendRawFrame(frame)
        }
        webBridge.onOpenInChrome = { url in
            DispatchQueue.main.async {
                BrowserLauncher.openInChrome(url)
            }
        }
        webBridge.statusProvider = { [weak audioManager, weak watchManager, weak pushManager, weak config] in
            let audio: [String: Any] = audioManager?.statusPayload() ?? [:]
            let watch: [String: Any] = watchManager?.statusPayload() ?? [:]
            let push: [String: Any] = pushManager?.statusPayload() ?? [:]
            let result: [String: Any] = [
                "ok": true,
                "native": true,
                "portalBase": config?.activePortalBase ?? "",
                "profileId": config?.activeProfile?.id.uuidString ?? "",
                "profileName": config?.activeProfile?.displayName ?? "",
                "accountLabel": config?.activeProfile?.accountLabel ?? "",
                "profileCount": config?.profiles.count ?? 0,
                "audio": audio,
                "watch": watch,
                "push": push,
            ]
            return result
        }

        // Wire Native -> JS callbacks
        audioManager.onAudioRouteChanged = { [weak webBridge] payload in
            webBridge?.dispatchAudioRoute(payload)
        }
        audioManager.onRemoteCommand = { [weak webBridge] command in
            webBridge?.dispatchRemoteCommand(command)
        }
        audioManager.onNativeDiag = { [weak webBridge] payload in
            webBridge?.dispatchNativeDiag(payload)
        }
        audioManager.onCapturedAudioFrame = { [weak webBridge] rms, data in
            webBridge?.dispatchAudioFrame(rms: rms, pcmData: data)
        }
        audioManager.onPlaybackStateChanged = { [weak webBridge] playing, bufferedMs, underruns in
            webBridge?.dispatchPlaybackState(playing: playing, bufferedMs: bufferedMs, underruns: underruns)
        }
        watchManager.onInboundFrame = { [weak webBridge] frame in
            webBridge?.dispatchWatchFrame(frame)
        }
    }
}

@main
struct PocketCloudApp: App {
    @UIApplicationDelegateAdaptor(PocketCloudAppDelegate.self) private var appDelegate
    @StateObject private var container = AppContainer()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootPortalView(
                config: container.config,
                sessionStore: container.sessionStore,
                audioManager: container.audioManager,
                relayClient: container.relayClient,
                appStore: container.appStore,
                watchManager: container.watchManager,
                pushManager: container.pushManager,
                webBridge: container.webBridge
            )
            .preferredColorScheme(.dark)
            .onOpenURL { url in
                if let nav = ClusterAddressParser.navigationFromDeepLink(url) {
                    container.config.pendingDeepLinkNavigation = nav
                } else if let draft = ClusterAddressParser.draftFromDeepLink(url) {
                    container.config.pendingDeepLinkDraft = draft
                }
            }
            .onChange(of: scenePhase) { phase in
                if phase == .active {
                    container.watchManager.ensureConnectedIfNeeded()
                    container.pushManager.refreshAuthorizationStatus()
                    container.pushManager.syncRegistrationIfNeeded(force: false)
                }
            }
        }
    }
}

struct RootPortalView: View {
    @ObservedObject var config: AppConfig
    @ObservedObject var sessionStore: PortalSessionStore
    @ObservedObject var audioManager: CallAudioManager
    let relayClient: PocketCloudRelayClient
    @ObservedObject var appStore: ClusterAppStore
    @ObservedObject var watchManager: WatchBridgeManager
    @ObservedObject var pushManager: PushNotificationManager
    let webBridge: WebBridge

    @State private var showSwitcher = false
    @State private var showTranscriptSheet = false
    @State private var deepLinkDraft: ClusterProfileDraft?

    var body: some View {
        Group {
            if let profile = config.activeProfile {
                configuredShell(for: profile)
            } else {
                ClusterOnboardingView(config: config, relayClient: relayClient)
            }
        }
        .background(Color(red: 11.0 / 255.0, green: 18.0 / 255.0, blue: 32.0 / 255.0))
        .onAppear {
            if let pendingNav = config.pendingDeepLinkNavigation {
                handlePendingDeepLinkNavigation(pendingNav)
            }
            pushManager.refreshAuthorizationAndAutoRequestIfConfigured()
        }
        .onChange(of: config.pendingDeepLinkDraft) { pending in
            guard config.hasConfiguredProfile, let pending = pending else { return }
            deepLinkDraft = pending
            config.pendingDeepLinkDraft = nil
        }
        .onChange(of: config.pendingDeepLinkNavigation) { pending in
            guard let pending = pending else { return }
            handlePendingDeepLinkNavigation(pending)
        }
        .onChange(of: config.lastCookieSync) { _ in
            pushManager.syncRegistrationIfNeeded(force: false)
            guard appStore.requiresSignIn, let profile = config.activeProfile else { return }
            Task {
                await appStore.refresh(for: profile, using: relayClient)
            }
        }
        .sheet(isPresented: $showSwitcher) {
            ClusterSwitcherSheet(
                config: config,
                relayClient: relayClient,
                onSelectProfile: { target in
                    switchToProfile(target)
                },
                onActiveProfileUpdated: { updated in
                    sessionStore.reloadAll()
                    Task {
                        await appStore.refresh(for: updated, using: relayClient)
                    }
                }
            )
        }
        .sheet(isPresented: $showTranscriptSheet) {
            CallTranscriptSheet(audioManager: audioManager)
        }
        .sheet(item: $deepLinkDraft) { draft in
            ClusterProfileEditorSheet(
                initialDraft: draft,
                config: config,
                relayClient: relayClient,
                onSaved: { saved, wasNew in
                    if wasNew {
                        switchToProfile(saved)
                    } else if config.activeProfile?.id == saved.id {
                        sessionStore.reloadAll()
                        Task {
                            await appStore.refresh(for: saved, using: relayClient)
                        }
                    }
                }
            )
        }
    }

    private func configuredShell(for profile: ClusterProfile) -> some View {
        VStack(spacing: 0) {
            if sessionStore.selectedTab != .watch {
                clusterTopBar(for: profile)
            }

            ZStack {
                // Kept-alive Pocket Call WebView (never destroyed when switching tabs)
                PortalWebView(
                    profileID: profile.id,
                    tab: .call,
                    url: sessionStore.callDeepLinkURL ?? config.callURL,
                    reloadNonce: sessionStore.callReloadNonce,
                    config: config,
                    sessionStore: sessionStore,
                    bridge: webBridge,
                    onOpenInAppURL: { url in
                        appStore.openURLInApp(url)
                        sessionStore.selectedTab = .apps
                    }
                )
                .id("call-\(profile.id.uuidString)")
                .opacity(sessionStore.selectedTab == .call ? 1 : 0)
                .allowsHitTesting(sessionStore.selectedTab == .call)
                .accessibilityHidden(sessionStore.selectedTab != .call)

                // Kept-alive AGY Chat WebView
                PortalWebView(
                    profileID: profile.id,
                    tab: .agy,
                    url: sessionStore.agyDeepLinkURL ?? config.agyURL,
                    reloadNonce: sessionStore.agyReloadNonce,
                    config: config,
                    sessionStore: sessionStore,
                    bridge: webBridge,
                    onOpenInAppURL: { url in
                        appStore.openURLInApp(url)
                        sessionStore.selectedTab = .apps
                    }
                )
                .id("agy-\(profile.id.uuidString)")
                .opacity(sessionStore.selectedTab == .agy ? 1 : 0)
                .allowsHitTesting(sessionStore.selectedTab == .agy)
                .accessibilityHidden(sessionStore.selectedTab != .agy)

                // Kept-alive All Pocket Cloud Apps launcher + in-app WebView
                AppsHubView(
                    profile: profile,
                    config: config,
                    sessionStore: sessionStore,
                    relayClient: relayClient,
                    appStore: appStore,
                    webBridge: webBridge
                )
                .opacity(sessionStore.selectedTab == .apps ? 1 : 0)
                .allowsHitTesting(sessionStore.selectedTab == .apps)
                .accessibilityHidden(sessionStore.selectedTab != .apps)

                // Native Watch & Settings tab
                WatchSettingsView(
                    config: config,
                    sessionStore: sessionStore,
                    audioManager: audioManager,
                    relayClient: relayClient,
                    watchManager: watchManager,
                    pushManager: pushManager,
                    onSelectProfile: { target in
                        switchToProfile(target)
                    }
                )
                .opacity(sessionStore.selectedTab == .watch ? 1 : 0)
                .allowsHitTesting(sessionStore.selectedTab == .watch)
                .accessibilityHidden(sessionStore.selectedTab != .watch)
            }
            .overlay(alignment: .top) {
                errorBanner(for: profile)
            }

            if audioManager.isCallActive {
                LiveCallTranscriptBar(
                    audioManager: audioManager,
                    onExpand: { showTranscriptSheet = true },
                    onToggleMute: { audioManager.setCallMuted(!audioManager.isMuted) }
                )
            }

            compactTabBar
        }
        .task(id: profile.id) {
            await appStore.refresh(for: profile, using: relayClient)
        }
    }

    private func activeFallbackURL(for tab: PortalTab) -> URL? {
        switch tab {
        case .call:
            return config.callURL
        case .agy:
            return config.agyURL
        case .apps:
            return appStore.currentPageURL ?? appStore.activeAppURL ?? URL(string: config.activePortalBase)
        case .watch:
            return URL(string: config.activePortalBase)
        }
    }

    private func clusterTopBar(for profile: ClusterProfile) -> some View {
        let isLoading = (sessionStore.selectedTab == .call && sessionStore.callLoading)
            || (sessionStore.selectedTab == .agy && sessionStore.agyLoading)

        return HStack(spacing: 8) {
            Button {
                showSwitcher = true
            } label: {
                HStack(spacing: 7) {
                    Circle()
                        .fill(profile.accent.color)
                        .frame(width: 9, height: 9)

                    Text(profile.displayName)
                        .font(.subheadline.weight(.semibold))
                        .foregroundColor(.primary)
                        .lineLimit(1)

                    if !profile.accountLabel.isEmpty {
                        Text(profile.accountLabel)
                            .font(.caption2.bold())
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(profile.accent.color.opacity(0.2))
                            .foregroundColor(profile.accent.color)
                            .clipShape(Capsule())
                            .lineLimit(1)
                    }

                    Text(profile.shortHost)
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundColor(.secondary)
                        .lineLimit(1)

                    Image(systemName: "chevron.down")
                        .font(.caption2.bold())
                        .foregroundColor(.secondary)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Color.white.opacity(0.06))
                .clipShape(Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Switch cluster or account, currently \(profile.displayName)")

            Spacer(minLength: 4)

            if !profile.cleanFallbackBaseURL.isEmpty {
                Button {
                    config.useFallbackForPortal.toggle()
                } label: {
                    Text(profile.useFallbackForPortal ? "LAN" : "Web")
                        .font(.caption2.bold())
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(profile.useFallbackForPortal ? Color.orange.opacity(0.22) : Color.white.opacity(0.08))
                        .foregroundColor(profile.useFallbackForPortal ? .orange : .secondary)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(profile.useFallbackForPortal ? "Switch to primary URL" : "Switch to LAN fallback")
            }

            if (sessionStore.selectedTab == .call || sessionStore.selectedTab == .agy),
               let chromeTarget = activeFallbackURL(for: sessionStore.selectedTab) {
                Button {
                    BrowserLauncher.openInChrome(chromeTarget)
                } label: {
                    Image(systemName: "arrow.up.right.square")
                        .font(.subheadline)
                        .foregroundColor(.secondary)
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open current tab in Google Chrome")
            }

            if sessionStore.selectedTab == .call || sessionStore.selectedTab == .agy {
                Button {
                    sessionStore.reload(sessionStore.selectedTab)
                } label: {
                    if isLoading {
                        ProgressView()
                            .scaleEffect(0.75)
                            .frame(width: 24, height: 24)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .font(.subheadline)
                            .foregroundColor(.secondary)
                            .frame(width: 24, height: 24)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Reload current tab")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(Color(red: 15.0 / 255.0, green: 23.0 / 255.0, blue: 42.0 / 255.0))
        .overlay(alignment: .bottom) {
            Divider()
        }
    }

    @ViewBuilder
    private func errorBanner(for profile: ClusterProfile) -> some View {
        let activeError: String? = {
            switch sessionStore.selectedTab {
            case .call: return sessionStore.callError
            case .agy: return sessionStore.agyError
            case .apps: return appStore.activeApp != nil ? sessionStore.appsError : nil
            case .watch: return nil
            }
        }()

        if let err = activeError, !err.isEmpty {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundColor(.yellow)
                Text(err)
                    .font(.caption)
                    .lineLimit(2)
                Spacer()
                Button("Retry") {
                    sessionStore.reload(sessionStore.selectedTab)
                }
                .font(.caption.bold())
                if let chromeTarget = activeFallbackURL(for: sessionStore.selectedTab) {
                    Button("Chrome") {
                        BrowserLauncher.openInChrome(chromeTarget)
                    }
                    .font(.caption.bold())
                }
                Button("Switch") {
                    showSwitcher = true
                }
                .font(.caption.bold())
                if !profile.useFallbackForPortal && !profile.cleanFallbackBaseURL.isEmpty {
                    Button("LAN") {
                        config.useFallbackForPortal = true
                    }
                    .font(.caption.bold())
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(.ultraThinMaterial)
        }
    }

    private var compactTabBar: some View {
        HStack(spacing: 0) {
            ForEach(PortalTab.allCases) { tab in
                let isSelected = (sessionStore.selectedTab == tab)
                Button {
                    sessionStore.selectedTab = tab
                } label: {
                    VStack(spacing: 4) {
                        ZStack(alignment: .topTrailing) {
                            Image(systemName: tab.systemImage)
                                .font(.system(size: 18, weight: isSelected ? .semibold : .regular))
                            statusDot(for: tab)
                                .offset(x: 6, y: -3)
                        }
                        Text(tab.title)
                            .font(.caption2.weight(isSelected ? .semibold : .regular))
                    }
                    .foregroundColor(isSelected ? .accentColor : .secondary)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(tab.title)
            }
        }
        .background(Color(red: 15.0 / 255.0, green: 23.0 / 255.0, blue: 42.0 / 255.0))
        .overlay(alignment: .top) {
            Divider()
        }
    }

    @ViewBuilder
    private func statusDot(for tab: PortalTab) -> some View {
        switch tab {
        case .call:
            if audioManager.isCallActive {
                Circle()
                    .fill(audioManager.isMuted ? Color.orange : Color.green)
                    .frame(width: 7, height: 7)
            }
        case .agy:
            EmptyView()
        case .apps:
            if appStore.activeApp != nil {
                Circle()
                    .fill(Color.accentColor)
                    .frame(width: 7, height: 7)
            }
        case .watch:
            if watchManager.bridgeReady {
                Circle()
                    .fill(Color.green)
                    .frame(width: 7, height: 7)
            } else if watchManager.isConnected {
                Circle()
                    .fill(Color.orange)
                    .frame(width: 7, height: 7)
            }
        }
    }

    private func handlePendingDeepLinkNavigation(_ nav: DeepLinkNavigation) {
        guard config.hasConfiguredProfile else {
            if !nav.baseURL.isEmpty,
               let parsed = ClusterAddressParser.parseSmartInput(nav.baseURL) {
                config.pendingDeepLinkDraft = ClusterProfileDraft(
                    connectionMode: parsed.mode,
                    subdomain: parsed.subdomain,
                    baseDomain: parsed.domain,
                    customBaseURL: parsed.customURL
                )
            }
            config.pendingDeepLinkNavigation = nil
            return
        }

        var didSwitchProfile = false
        if !nav.baseURL.isEmpty {
            if let match = config.matchingProfile(forBaseURL: nav.baseURL) {
                if match.id != config.activeProfile?.id {
                    switchToProfile(match)
                    didSwitchProfile = true
                }
            } else if let parsed = ClusterAddressParser.parseSmartInput(nav.baseURL) {
                deepLinkDraft = ClusterProfileDraft(
                    connectionMode: parsed.mode,
                    subdomain: parsed.subdomain,
                    baseDomain: parsed.domain,
                    customBaseURL: parsed.customURL
                )
                config.pendingDeepLinkNavigation = nil
                return
            }
        }

        switch nav.tab {
        case .agy:
            sessionStore.selectedTab = .agy
            let suffix = nav.sessionId.isEmpty
                ? ""
                : "?session=\(nav.sessionId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? nav.sessionId)"
            let targetStr = "\(config.activePortalBase)/#agy\(suffix)"
            let targetURL = URL(string: targetStr)
            if !didSwitchProfile && webBridge.agyWebView != nil {
                webBridge.dispatchDeepLink(tab: .agy, sessionId: nav.sessionId, url: targetStr)
            } else {
                sessionStore.agyDeepLinkURL = targetURL
            }
        case .call:
            sessionStore.selectedTab = .call
            if let target = nav.targetURL, config.isSameOrigin(url: target) {
                if !didSwitchProfile && webBridge.callWebView != nil {
                    webBridge.dispatchDeepLink(tab: .call, sessionId: "", url: target.absoluteString)
                } else {
                    sessionStore.callDeepLinkURL = target
                    sessionStore.reload(.call)
                }
            }
        case .apps:
            let resolvedURL: URL? = {
                if let target = nav.targetURL, config.isSameOrigin(url: target) {
                    return target
                }
                let path = nav.path.isEmpty ? "/" : nav.path
                return URL(string: "\(config.activePortalBase)\(path)")
            }()
            if let url = resolvedURL {
                appStore.openURLInApp(url)
            }
            sessionStore.selectedTab = .apps
        case .watch:
            sessionStore.selectedTab = .watch
        }

        config.pendingDeepLinkNavigation = nil
    }

    private func switchToProfile(_ target: ClusterProfile) {
        if config.activeProfile?.id == target.id {
            return
        }
        if audioManager.isCallActive {
            audioManager.setCallAudioActive(false)
        }
        appStore.resetForProfileSwitch()
        sessionStore.clearDeepLinkOverrides()
        config.selectProfile(target.id)
        sessionStore.reloadAll()
        pushManager.syncRegistrationIfNeeded(force: true)
    }
}
