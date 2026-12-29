import SwiftUI
import UIKit
import WebKit

struct PortalWebView: UIViewRepresentable {
    let profileID: UUID
    let tab: PortalTab
    let url: URL?
    let reloadNonce: Int
    let config: AppConfig
    let sessionStore: PortalSessionStore
    let bridge: WebBridge
    var backNonce: Int = 0
    var forwardNonce: Int = 0
    var onOpenInAppURL: ((URL) -> Void)? = nil
    var onNavigationStateChanged: ((URL?, String?, Bool, Bool) -> Void)? = nil

    func makeCoordinator() -> Coordinator {
        Coordinator(
            tab: tab,
            config: config,
            sessionStore: sessionStore,
            onOpenInAppURL: onOpenInAppURL,
            onNavigationStateChanged: onNavigationStateChanged
        )
    }

    func makeUIView(context: Context) -> WKWebView {
        let controller = WKUserContentController()
        controller.addUserScript(WebBridge.makeUserScript())
        controller.add(WeakScriptMessageHandler(delegate: bridge), name: WebBridge.handlerName)

        let wkConfig = WKWebViewConfiguration()
        wkConfig.websiteDataStore = config.websiteDataStore(for: profileID)
        wkConfig.userContentController = controller
        wkConfig.allowsInlineMediaPlayback = true
        wkConfig.mediaTypesRequiringUserActionForPlayback = []
        wkConfig.allowsAirPlayForMediaPlayback = (tab == .apps)

        let webView = WKWebView(frame: .zero, configuration: wkConfig)
        webView.uiDelegate = context.coordinator
        webView.navigationDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = true
        webView.scrollView.contentInsetAdjustmentBehavior = .automatic
        webView.isOpaque = false
        webView.backgroundColor = UIColor(red: 11.0 / 255.0, green: 18.0 / 255.0, blue: 32.0 / 255.0, alpha: 1.0)
        webView.scrollView.backgroundColor = webView.backgroundColor

        bridge.register(webView: webView, for: tab)
        context.coordinator.lastURLString = url?.absoluteString
        context.coordinator.lastReloadNonce = reloadNonce
        context.coordinator.lastBackNonce = backNonce
        context.coordinator.lastForwardNonce = forwardNonce

        if let initialURL = url {
            webView.load(URLRequest(url: initialURL))
        }
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        bridge.register(webView: webView, for: tab)
        context.coordinator.onOpenInAppURL = onOpenInAppURL
        context.coordinator.onNavigationStateChanged = onNavigationStateChanged

        if backNonce != context.coordinator.lastBackNonce {
            context.coordinator.lastBackNonce = backNonce
            if webView.canGoBack {
                webView.goBack()
            }
        }
        if forwardNonce != context.coordinator.lastForwardNonce {
            context.coordinator.lastForwardNonce = forwardNonce
            if webView.canGoForward {
                webView.goForward()
            }
        }

        let urlString = url?.absoluteString
        let urlChanged = (urlString != context.coordinator.lastURLString)
        let reloadRequested = (reloadNonce != context.coordinator.lastReloadNonce)

        if (urlChanged || reloadRequested), let targetURL = url {
            context.coordinator.lastURLString = urlString
            context.coordinator.lastReloadNonce = reloadNonce
            webView.load(URLRequest(url: targetURL))
        }
    }

    final class Coordinator: NSObject, WKUIDelegate, WKNavigationDelegate {
        let tab: PortalTab
        let config: AppConfig
        let sessionStore: PortalSessionStore
        var onOpenInAppURL: ((URL) -> Void)?
        var onNavigationStateChanged: ((URL?, String?, Bool, Bool) -> Void)?

        var lastURLString: String?
        var lastReloadNonce: Int = 0
        var lastBackNonce: Int = 0
        var lastForwardNonce: Int = 0

        init(
            tab: PortalTab,
            config: AppConfig,
            sessionStore: PortalSessionStore,
            onOpenInAppURL: ((URL) -> Void)?,
            onNavigationStateChanged: ((URL?, String?, Bool, Bool) -> Void)?
        ) {
            self.tab = tab
            self.config = config
            self.sessionStore = sessionStore
            self.onOpenInAppURL = onOpenInAppURL
            self.onNavigationStateChanged = onNavigationStateChanged
        }

        // MARK: - Media Permissions (Auto-grant for trusted Pocket Cloud hosts)

        func webView(
            _ webView: WKWebView,
            requestMediaCapturePermissionFor origin: WKSecurityOrigin,
            initiatedByFrame frame: WKFrameInfo,
            type: WKMediaCaptureType,
            decisionHandler: @escaping (WKPermissionDecision) -> Void
        ) {
            if config.isTrustedPortalHost(origin.host) {
                decisionHandler(.grant)
            } else {
                decisionHandler(.prompt)
            }
        }

        // MARK: - New Window / target="_blank" Routing

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            guard let targetURL = navigationAction.request.url else {
                return nil
            }

            if config.isSameOrigin(url: targetURL) {
                if let handler = onOpenInAppURL {
                    DispatchQueue.main.async {
                        handler(targetURL)
                    }
                } else {
                    webView.load(navigationAction.request)
                }
            } else if let scheme = targetURL.scheme?.lowercased(),
                      scheme == "http" || scheme == "https" {
                let preferChrome = config.preferChromeFallback
                DispatchQueue.main.async {
                    BrowserLauncher.openExternal(targetURL, preferChrome: preferChrome)
                }
            }
            return nil
        }

        // MARK: - Navigation Policy

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard let targetURL = navigationAction.request.url else {
                decisionHandler(.allow)
                return
            }

            let scheme = targetURL.scheme?.lowercased() ?? ""
            let isWebScheme = (scheme == "http" || scheme == "https")
            let isExternalRequest = (navigationAction.navigationType == .linkActivated || navigationAction.targetFrame == nil)

            if isExternalRequest && isWebScheme && !config.isSameOrigin(url: targetURL) {
                let preferChrome = config.preferChromeFallback
                DispatchQueue.main.async {
                    BrowserLauncher.openExternal(targetURL, preferChrome: preferChrome)
                }
                decisionHandler(.cancel)
                return
            }

            if let handler = onOpenInAppURL,
               navigationAction.targetFrame == nil,
               isWebScheme,
               config.isSameOrigin(url: targetURL) {
                DispatchQueue.main.async {
                    handler(targetURL)
                }
                decisionHandler(.cancel)
                return
            }

            decisionHandler(.allow)
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            let currentURL = webView.url
            let currentTitle = webView.title
            let canGoBack = webView.canGoBack
            let canGoForward = webView.canGoForward
            DispatchQueue.main.async {
                self.sessionStore.setLoading(true, for: self.tab)
                self.sessionStore.setError(nil, for: self.tab)
                self.onNavigationStateChanged?(currentURL, currentTitle, canGoBack, canGoForward)
            }
        }

        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            reportNavigationState(from: webView)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            let currentURL = webView.url
            let currentTitle = webView.title
            let canGoBack = webView.canGoBack
            let canGoForward = webView.canGoForward
            DispatchQueue.main.async {
                self.sessionStore.setLoading(false, for: self.tab)
                self.sessionStore.setError(nil, for: self.tab)
                self.onNavigationStateChanged?(currentURL, currentTitle, canGoBack, canGoForward)
            }
            Task {
                await self.config.syncWebCookiesToSharedStorage()
            }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            recordNavigationError(error, from: webView)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            recordNavigationError(error, from: webView)
        }

        private func reportNavigationState(from webView: WKWebView) {
            let currentURL = webView.url
            let currentTitle = webView.title
            let canGoBack = webView.canGoBack
            let canGoForward = webView.canGoForward
            DispatchQueue.main.async {
                self.onNavigationStateChanged?(currentURL, currentTitle, canGoBack, canGoForward)
            }
        }

        private func recordNavigationError(_ error: Error, from webView: WKWebView) {
            let nsErr = error as NSError
            let currentURL = webView.url
            let currentTitle = webView.title
            let canGoBack = webView.canGoBack
            let canGoForward = webView.canGoForward
            if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
                DispatchQueue.main.async {
                    self.sessionStore.setLoading(false, for: self.tab)
                    self.onNavigationStateChanged?(currentURL, currentTitle, canGoBack, canGoForward)
                }
                return
            }
            DispatchQueue.main.async {
                self.sessionStore.setLoading(false, for: self.tab)
                self.sessionStore.setError(error.localizedDescription, for: self.tab)
                self.onNavigationStateChanged?(currentURL, currentTitle, canGoBack, canGoForward)
            }
        }

        // MARK: - JS Alert & Confirm Panels

        func webView(
            _ webView: WKWebView,
            runJavaScriptAlertPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping () -> Void
        ) {
            let alert = UIAlertController(title: "Pocket Cloud", message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
            presentAlert(alert, from: webView, fallback: completionHandler)
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptConfirmPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping (Bool) -> Void
        ) {
            let alert = UIAlertController(title: "Pocket Cloud", message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
            alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
            presentAlert(alert, from: webView) { completionHandler(false) }
        }

        private func presentAlert(_ alert: UIAlertController, from webView: WKWebView, fallback: () -> Void) {
            guard let presenter = Self.topViewController(from: webView.window?.rootViewController) else {
                fallback()
                return
            }
            presenter.present(alert, animated: true, completion: nil)
        }

        private static func topViewController(from root: UIViewController?) -> UIViewController? {
            var current = root
            while let presented = current?.presentedViewController {
                current = presented
            }
            return current
        }
    }
}
