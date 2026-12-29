import SwiftUI
import UIKit

struct AppsHubView: View {
    let profile: ClusterProfile
    @ObservedObject var config: AppConfig
    @ObservedObject var sessionStore: PortalSessionStore
    let relayClient: PocketCloudRelayClient
    @ObservedObject var appStore: ClusterAppStore
    let webBridge: WebBridge

    enum AppFilter: String, CaseIterable, Identifiable {
        case all = "All"
        case online = "Online"
        case native = "Native"
        case docker = "Docker"

        var id: String { rawValue }
    }

    @State private var searchText = ""
    @State private var selectedFilter: AppFilter = .all

    private let gridColumns = [
        GridItem(.adaptive(minimum: 155), spacing: 12),
    ]

    private var baseURL: String {
        config.activePortalBase
    }

    private var filteredApps: [ClusterAppItem] {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return appStore.apps.filter { app in
            if app.name == ClusterAppItem.dashboardApp.name {
                return false
            }
            switch selectedFilter {
            case .all:
                break
            case .online:
                if !app.isOnline { return false }
            case .native:
                if app.isDocker || app.isSystem { return false }
            case .docker:
                if !app.isDocker { return false }
            }
            if query.isEmpty {
                return true
            }
            return app.displayName.lowercased().contains(query)
                || app.name.lowercased().contains(query)
                || app.description.lowercased().contains(query)
        }
    }

    private var dashboardApp: ClusterAppItem {
        appStore.apps.first(where: { $0.name == ClusterAppItem.dashboardApp.name }) ?? .dashboardApp
    }

    var body: some View {
        ZStack {
            launcherView
                .opacity(appStore.activeApp == nil ? 1 : 0)
                .allowsHitTesting(appStore.activeApp == nil)
                .accessibilityHidden(appStore.activeApp != nil)

            if let active = appStore.activeApp {
                activeAppShell(active)
            }
        }
        .background(Color(red: 11.0 / 255.0, green: 18.0 / 255.0, blue: 32.0 / 255.0))
    }

    // MARK: - Active App WebView Mode

    private func activeAppShell(_ app: ClusterAppItem) -> some View {
        let fallbackURL = appStore.currentPageURL ?? appStore.activeAppURL ?? app.resolvedURL(baseURL: baseURL)

        return VStack(spacing: 0) {
            HStack(spacing: 8) {
                Button {
                    appStore.closeActiveApp()
                    Task {
                        await appStore.refresh(for: config.activeProfile, using: relayClient)
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "chevron.left")
                            .font(.subheadline.bold())
                        Text("Apps")
                            .font(.subheadline.weight(.semibold))
                    }
                    .foregroundColor(.accentColor)
                }
                .buttonStyle(.plain)

                Button {
                    appStore.goBack()
                } label: {
                    Image(systemName: "chevron.backward")
                        .font(.subheadline)
                        .foregroundColor(appStore.canGoBack ? .primary : .secondary.opacity(0.4))
                }
                .buttonStyle(.plain)
                .disabled(!appStore.canGoBack)
                .accessibilityLabel("Back")

                Button {
                    appStore.goForward()
                } label: {
                    Image(systemName: "chevron.forward")
                        .font(.subheadline)
                        .foregroundColor(appStore.canGoForward ? .primary : .secondary.opacity(0.4))
                }
                .buttonStyle(.plain)
                .disabled(!appStore.canGoForward)
                .accessibilityLabel("Forward")

                Spacer(minLength: 4)

                HStack(spacing: 6) {
                    Text(app.icon)
                        .font(.system(size: 10, weight: .bold))
                        .foregroundColor(.white)
                        .frame(width: 20, height: 20)
                        .background(app.accentColor)
                        .cornerRadius(5)

                    Text(app.displayName)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)

                    if sessionStore.appsLoading {
                        ProgressView()
                            .scaleEffect(0.7)
                    }
                }

                Spacer(minLength: 4)

                Button {
                    sessionStore.reload(.apps)
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.subheadline)
                        .foregroundColor(.secondary)
                        .frame(width: 26, height: 26)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Reload app")

                Menu {
                    if let url = fallbackURL {
                        Button {
                            BrowserLauncher.openInChrome(url)
                        } label: {
                            Label("Open in Google Chrome", systemImage: "globe")
                        }

                        Button {
                            BrowserLauncher.openInSafari(url)
                        } label: {
                            Label("Open in Safari", systemImage: "safari")
                        }

                        Button {
                            UIPasteboard.general.string = url.absoluteString
                        } label: {
                            Label("Copy URL", systemImage: "doc.on.doc")
                        }

                        Divider()
                    }

                    Button {
                        let next = !config.alwaysOpensInChrome(app.name)
                        config.setAlwaysOpensInChrome(next, for: app.name)
                    } label: {
                        Label(
                            config.alwaysOpensInChrome(app.name) ? "Open in App (Default)" : "Always Open in Chrome",
                            systemImage: config.alwaysOpensInChrome(app.name) ? "app.badge.checkmark" : "arrow.up.right.square"
                        )
                    }
                } label: {
                    Image(systemName: "arrow.up.right.square")
                        .font(.subheadline)
                        .foregroundColor(.accentColor)
                        .frame(width: 28, height: 26)
                }
                .accessibilityLabel("Browser fallback options")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Color(red: 15.0 / 255.0, green: 23.0 / 255.0, blue: 42.0 / 255.0))
            .overlay(alignment: .bottom) {
                Divider()
            }

            PortalWebView(
                profileID: profile.id,
                tab: .apps,
                url: appStore.activeAppURL,
                reloadNonce: sessionStore.appsReloadNonce,
                config: config,
                sessionStore: sessionStore,
                bridge: webBridge,
                backNonce: appStore.backNonce,
                forwardNonce: appStore.forwardNonce,
                onNavigationStateChanged: { url, title, canBack, canForward in
                    appStore.updateNavigationState(url: url, title: title, canGoBack: canBack, canGoForward: canForward)
                }
            )
            .id("apps-\(profile.id.uuidString)")
        }
    }

    // MARK: - Launcher Grid Mode

    private var launcherView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                headerControls

                if appStore.requiresSignIn {
                    signInBanner
                } else if let err = appStore.loadError, !err.isEmpty {
                    errorNotice(err)
                }

                dashboardCard

                filterBar

                if filteredApps.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "square.grid.2x2")
                            .font(.title)
                            .foregroundColor(.secondary)
                        Text(searchText.isEmpty ? "No apps match this filter." : "No apps matching \"\(searchText)\".")
                            .font(.subheadline)
                            .foregroundColor(.secondary)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 32)
                } else {
                    LazyVGrid(columns: gridColumns, spacing: 12) {
                        ForEach(filteredApps) { app in
                            appTileCard(app)
                        }
                    }
                }
            }
            .padding(14)
        }
        .refreshable {
            await appStore.refresh(for: config.activeProfile, using: relayClient)
        }
    }

    private var headerControls: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Pocket Cloud Apps")
                        .font(.title3.bold())
                    let countText = appStore.apps.isEmpty ? "Loading catalog..." : "\(appStore.apps.count) apps · Tap to open in-app"
                    Text(countText)
                        .font(.caption)
                        .foregroundColor(.secondary)
                }

                Spacer()

                Button {
                    Task {
                        await appStore.refresh(for: config.activeProfile, using: relayClient)
                    }
                } label: {
                    if appStore.isLoading {
                        ProgressView()
                            .scaleEffect(0.8)
                            .frame(width: 30, height: 30)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .font(.subheadline.bold())
                            .frame(width: 30, height: 30)
                            .background(Color.white.opacity(0.08))
                            .clipShape(Circle())
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Refresh apps list")
            }

            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .foregroundColor(.secondary)
                TextField("Search all Pocket Cloud apps...", text: $searchText)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                if !searchText.isEmpty {
                    Button {
                        searchText = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundColor(.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(Color.white.opacity(0.07))
            .cornerRadius(10)
        }
    }

    private var signInBanner: some View {
        HStack(spacing: 10) {
            Image(systemName: "lock.shield.fill")
                .foregroundColor(.orange)
            VStack(alignment: .leading, spacing: 2) {
                Text("Sign in once to sync all cluster apps")
                    .font(.caption.bold())
                Text("Showing core fallback list until authenticated.")
                    .font(.caption2)
                    .foregroundColor(.secondary)
            }
            Spacer()
            Button("Sign In") {
                appStore.openApp(dashboardApp, baseURL: baseURL, config: config, relayClient: relayClient, forceInApp: true)
            }
            .font(.caption.bold())
            .buttonStyle(.borderedProminent)
        }
        .padding(10)
        .background(Color.orange.opacity(0.14))
        .cornerRadius(10)
    }

    private func errorNotice(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundColor(.yellow)
            Text(message)
                .font(.caption)
                .lineLimit(2)
            Spacer()
            Button("Retry") {
                Task { await appStore.refresh(for: config.activeProfile, using: relayClient) }
            }
            .font(.caption.bold())
            if let url = dashboardApp.resolvedURL(baseURL: baseURL) {
                Button("Chrome") {
                    BrowserLauncher.openInChrome(url)
                }
                .font(.caption.bold())
            }
        }
        .padding(10)
        .background(Color.yellow.opacity(0.12))
        .cornerRadius(10)
    }

    private var dashboardCard: some View {
        let app = dashboardApp
        let dashURL = app.resolvedURL(baseURL: baseURL)

        return HStack(spacing: 12) {
            Button {
                appStore.openApp(app, baseURL: baseURL, config: config, relayClient: relayClient)
            } label: {
                HStack(spacing: 12) {
                    Text(app.icon)
                        .font(.system(size: 16, weight: .bold))
                        .foregroundColor(.white)
                        .frame(width: 44, height: 44)
                        .background(app.accentColor)
                        .cornerRadius(11)

                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(app.displayName)
                                .font(.subheadline.weight(.semibold))
                                .foregroundColor(.primary)
                            if config.alwaysOpensInChrome(app.name) {
                                Text("Chrome")
                                    .font(.caption2.bold())
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 2)
                                    .background(Color.blue.opacity(0.22))
                                    .foregroundColor(.blue)
                                    .clipShape(Capsule())
                            }
                        }
                        Text(app.description)
                            .font(.caption)
                            .foregroundColor(.secondary)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                    }
                    Spacer()
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if let url = dashURL {
                Button {
                    BrowserLauncher.openInChrome(url)
                } label: {
                    Image(systemName: "arrow.up.right.square")
                        .font(.body)
                        .foregroundColor(.accentColor)
                        .padding(8)
                        .background(Color.white.opacity(0.08))
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open Dashboard in Google Chrome")
            }
        }
        .padding(12)
        .background(Color(red: 20.0 / 255.0, green: 30.0 / 255.0, blue: 52.0 / 255.0))
        .cornerRadius(14)
        .overlay(
            RoundedRectangle(cornerRadius: 14)
                .stroke(Color.white.opacity(0.08), lineWidth: 1)
        )
    }

    private var filterBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(AppFilter.allCases) { filter in
                    let isSelected = (selectedFilter == filter)
                    Button {
                        selectedFilter = filter
                    } label: {
                        Text(filter.rawValue)
                            .font(.caption.weight(isSelected ? .semibold : .regular))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(isSelected ? Color.accentColor.opacity(0.25) : Color.white.opacity(0.07))
                            .foregroundColor(isSelected ? .accentColor : .secondary)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func appTileCard(_ app: ClusterAppItem) -> some View {
        let appURL = app.resolvedURL(baseURL: baseURL)
        let opensChromeByDefault = config.alwaysOpensInChrome(app.name)

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top) {
                ZStack(alignment: .bottomTrailing) {
                    Text(app.icon)
                        .font(.system(size: 14, weight: .bold))
                        .foregroundColor(.white)
                        .frame(width: 40, height: 40)
                        .background(app.accentColor)
                        .cornerRadius(10)

                    Circle()
                        .fill(app.isOnline ? Color.green : Color.orange.opacity(0.8))
                        .frame(width: 10, height: 10)
                        .overlay(
                            Circle()
                                .stroke(Color(red: 20.0 / 255.0, green: 30.0 / 255.0, blue: 52.0 / 255.0), lineWidth: 2)
                        )
                        .offset(x: 2, y: 2)
                }

                Spacer()

                if opensChromeByDefault {
                    Text("Chrome")
                        .font(.system(size: 10, weight: .bold))
                        .padding(.horizontal, 5)
                        .padding(.vertical, 2)
                        .background(Color.blue.opacity(0.22))
                        .foregroundColor(.blue)
                        .clipShape(Capsule())
                }

                Menu {
                    appMenuItems(for: app, url: appURL)
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.subheadline)
                        .foregroundColor(.secondary)
                        .padding(6)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Options for \(app.displayName)")
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(app.displayName)
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(.primary)
                    .lineLimit(1)

                if !app.version.isEmpty {
                    Text("v\(app.version)")
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundColor(.secondary)
                }

                Text(app.description.isEmpty ? app.normalizedPath : app.description)
                    .font(.caption2)
                    .foregroundColor(.secondary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
            }

            Spacer(minLength: 0)
        }
        .padding(12)
        .frame(maxWidth: .infinity, minHeight: 122, alignment: .topLeading)
        .background(Color(red: 20.0 / 255.0, green: 30.0 / 255.0, blue: 52.0 / 255.0))
        .cornerRadius(14)
        .overlay(
            RoundedRectangle(cornerRadius: 14)
                .stroke(Color.white.opacity(0.07), lineWidth: 1)
        )
        .contentShape(Rectangle())
        .onTapGesture {
            appStore.openApp(app, baseURL: baseURL, config: config, relayClient: relayClient)
        }
        .contextMenu {
            appMenuItems(for: app, url: appURL)
        }
    }

    @ViewBuilder
    private func appMenuItems(for app: ClusterAppItem, url: URL?) -> some View {
        Button {
            appStore.openApp(app, baseURL: baseURL, config: config, relayClient: relayClient, forceInApp: true)
        } label: {
            Label("Open in App (WebView)", systemImage: "macwindow")
        }

        if let url = url {
            Button {
                BrowserLauncher.openInChrome(url)
            } label: {
                Label("Open in Google Chrome", systemImage: "globe")
            }

            Button {
                BrowserLauncher.openInSafari(url)
            } label: {
                Label("Open in Safari", systemImage: "safari")
            }

            Button {
                UIPasteboard.general.string = url.absoluteString
            } label: {
                Label("Copy URL", systemImage: "doc.on.doc")
            }
        }

        Divider()

        Button {
            let next = !config.alwaysOpensInChrome(app.name)
            config.setAlwaysOpensInChrome(next, for: app.name)
        } label: {
            Label(
                config.alwaysOpensInChrome(app.name) ? "Use In-App WebView" : "Always Open in Chrome",
                systemImage: config.alwaysOpensInChrome(app.name) ? "app.badge.checkmark" : "arrow.up.right.square"
            )
        }
    }
}
