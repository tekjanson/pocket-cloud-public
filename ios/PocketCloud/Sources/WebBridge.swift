import Foundation
import WebKit

final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var delegate: WKScriptMessageHandler?

    init(delegate: WKScriptMessageHandler) {
        self.delegate = delegate
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        delegate?.userContentController(userContentController, didReceive: message)
    }
}

final class WebBridge: NSObject, WKScriptMessageHandler {
    static let handlerName = "pocketCloudNative"

    weak var callWebView: WKWebView?
    weak var agyWebView: WKWebView?
    weak var appsWebView: WKWebView?

    var onSetCallAudioActive: ((Bool, String) -> Void)?
    var onSetCallMuted: ((Bool) -> Void)?
    var onSendWatchFrame: (([String: Any]) -> Void)?
    var onOpenInChrome: ((URL) -> Void)?
    var statusProvider: (() -> [String: Any])?

    static func makeUserScript() -> WKUserScript {
        let source = """
        (function () {
          if (window.__POCKET_CLOUD_IOS_APP__ && window.PocketCloudNative) return;
          window.__POCKET_CLOUD_IOS_APP__ = true;
          var pending = Object.create(null);
          var seq = 0;

          function post(action, payload) {
            var mh = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.\(handlerName);
            if (!mh) return false;
            mh.postMessage(Object.assign({ action: action }, payload || {}));
            return true;
          }

          window.__pcNativeResolve = function (reqId, result) {
            var fn = pending[reqId];
            if (!fn) return;
            delete pending[reqId];
            fn(result);
          };

          window.PocketCloudNative = {
            setCallAudioActive: function (active, mode) {
              return post("setCallAudioActive", { active: !!active, mode: mode || "voice" });
            },
            setCallMuted: function (muted) {
              return post("setCallMuted", { muted: !!muted });
            },
            sendWatchFrame: function (frame) {
              if (!frame || typeof frame !== "object") return false;
              return post("sendWatchFrame", { frame: frame });
            },
            openInChrome: function (url) {
              return post("openInChrome", { url: String(url || window.location.href) });
            },
            getStatus: function () {
              return new Promise(function (resolve) {
                var id = ++seq;
                pending[id] = resolve;
                if (!post("getStatus", { reqId: id })) {
                  delete pending[id];
                  resolve({ ok: false, native: false });
                }
              });
            }
          };
        })();
        """
        return WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true)
    }

    func register(webView: WKWebView, for tab: PortalTab) {
        switch tab {
        case .call:
            callWebView = webView
        case .agy:
            agyWebView = webView
        case .apps:
            appsWebView = webView
        case .watch:
            break
        }
    }

    // MARK: - Inbound JS -> Native

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.handlerName,
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else {
            return
        }

        switch action {
        case "setCallAudioActive":
            let active = body["active"] as? Bool ?? false
            let mode = body["mode"] as? String ?? "voice"
            onSetCallAudioActive?(active, mode)

        case "setCallMuted":
            let muted = body["muted"] as? Bool ?? false
            onSetCallMuted?(muted)

        case "sendWatchFrame":
            if let frame = body["frame"] as? [String: Any] {
                onSendWatchFrame?(frame)
            }

        case "openInChrome":
            if let raw = body["url"] as? String,
               let target = URL(string: raw),
               let scheme = target.scheme?.lowercased(),
               (scheme == "https" || scheme == "http") {
                onOpenInChrome?(target)
            }

        case "getStatus":
            guard let reqId = body["reqId"] as? Int else { return }
            let payload = statusProvider?() ?? ["ok": true, "native": true]
            resolveStatus(reqId: reqId, payload: payload, on: message.webView)

        default:
            break
        }
    }

    // MARK: - Outbound Native -> JS

    func dispatchAudioRoute(_ payload: [String: Any]) {
        dispatchCustomEvent(name: "pc-native-audio-route", detail: payload, targets: [callWebView])
    }

    func dispatchRemoteCommand(_ command: String) {
        dispatchCustomEvent(name: "pc-native-remote-command", detail: ["command": command], targets: [callWebView])
    }

    func dispatchWatchFrame(_ frame: [String: Any]) {
        dispatchCustomEvent(name: "pc-native-watch-frame", detail: frame, targets: [callWebView, agyWebView, appsWebView])
    }

    func dispatchDeepLink(tab: PortalTab, sessionId: String, url: String) {
        let payload: [String: Any] = [
            "tab": tab == .call ? "call" : (tab == .agy ? "agy" : (tab == .apps ? "apps" : "watch")),
            "sessionId": sessionId,
            "url": url,
        ]
        dispatchCustomEvent(name: "pc-native-deep-link", detail: payload, targets: [agyWebView, callWebView, appsWebView])
    }

    private func resolveStatus(reqId: Int, payload: [String: Any], on webView: WKWebView?) {
        guard let target = webView,
              let jsonString = Self.jsonString(from: payload) else {
            return
        }
        let js = "window.__pcNativeResolve && window.__pcNativeResolve(\(reqId), \(jsonString));"
        DispatchQueue.main.async {
            target.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func dispatchCustomEvent(name: String, detail: [String: Any], targets: [WKWebView?]) {
        guard let detailJSON = Self.jsonString(from: detail) else { return }
        let js = "window.dispatchEvent(new CustomEvent(\"\(name)\", { detail: \(detailJSON) }));"
        DispatchQueue.main.async {
            for target in targets {
                target?.evaluateJavaScript(js, completionHandler: nil)
            }
        }
    }

    private static func jsonString(from dict: [String: Any]) -> String? {
        guard JSONSerialization.isValidJSONObject(dict),
              let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
              let str = String(data: data, encoding: .utf8) else {
            return nil
        }
        return str
    }
}
