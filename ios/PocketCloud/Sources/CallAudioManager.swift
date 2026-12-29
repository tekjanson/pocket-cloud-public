import Foundation
import AVFoundation
import MediaPlayer

final class CallAudioManager: NSObject, ObservableObject {
    @Published var isCallActive: Bool = false
    @Published var isMuted: Bool = false
    @Published var callMode: String = "idle"
    @Published var currentRouteName: String = "Speaker"
    @Published var currentRoutePortType: String = "unknown"
    @Published var isBluetoothRoute: Bool = false
    @Published var isInterrupted: Bool = false

    var onAudioRouteChanged: (([String: Any]) -> Void)?
    var onRemoteCommand: ((String) -> Void)?

    private var remoteTargets: [(command: MPRemoteCommand, target: Any)] = []
    private var lastRouteWasBluetooth: Bool = false
    private var isSyncingSystemMute: Bool = false

    override init() {
        super.init()
        configureIdleSession()
        refreshCurrentRoute(emitEvent: false, reason: "init")
        observeAudioNotifications()
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        removeRemoteCommandTargets()
    }

    func configureIdleSession() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.ambient, mode: .default, options: [.mixWithOthers])
        } catch {
            // Keep running cleanly on simulator or restricted audio states
        }
    }

    func setCallAudioActive(_ active: Bool, mode: String = "voice") {
        DispatchQueue.main.async {
            if active {
                self.activateCallSession(mode: mode)
            } else {
                self.deactivateCallSession()
            }
        }
    }

    func setCallMuted(_ muted: Bool) {
        DispatchQueue.main.async {
            self.isMuted = muted
            if self.isCallActive {
                if #available(iOS 17.0, *) {
                    // Only force-clear OS hardware mute on unmute so standby/idle pause keeps wake-word alive.
                    if !muted && AVAudioApplication.shared.isInputMuted {
                        self.setSystemInputMuted(false)
                    }
                }
                self.updateNowPlayingInfo()
            }
        }
    }

    func statusPayload() -> [String: Any] {
        [
            "callActive": isCallActive,
            "muted": isMuted,
            "mode": callMode,
            "routeName": currentRouteName,
            "portType": currentRoutePortType,
            "isBluetooth": isBluetoothRoute,
            "interrupted": isInterrupted,
        ]
    }

    // MARK: - Private Session Control

    private func activateCallSession(mode: String) {
        let session = AVAudioSession.sharedInstance()
        do {
            if !isCallActive || session.category != .playAndRecord || session.mode != .voiceChat {
                try session.setCategory(
                    .playAndRecord,
                    mode: .voiceChat,
                    options: [.allowBluetooth, .allowBluetoothA2DP, .defaultToSpeaker]
                )
            }
            try session.setActive(true)
        } catch {
            // Continue updating state so WebView UI stays consistent
        }

        isCallActive = true
        isInterrupted = false
        callMode = mode.isEmpty ? "voice" : mode
        installRemoteCommandTargets()
        if #available(iOS 17.0, *) {
            if AVAudioApplication.shared.isInputMuted {
                setSystemInputMuted(false)
            }
        }
        updateNowPlayingInfo()
        refreshCurrentRoute(emitEvent: true, reason: "callActivated")
    }

    private func deactivateCallSession() {
        isCallActive = false
        isMuted = false
        isInterrupted = false
        callMode = "idle"
        removeRemoteCommandTargets()
        if #available(iOS 17.0, *) {
            if AVAudioApplication.shared.isInputMuted {
                setSystemInputMuted(false)
            }
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil

        let session = AVAudioSession.sharedInstance()
        do {
            try session.setActive(false, options: [.notifyOthersOnDeactivation])
        } catch {
            // Ignore benign deactivation errors
        }
        configureIdleSession()
        refreshCurrentRoute(emitEvent: true, reason: "callDeactivated")
    }

    private func installRemoteCommandTargets() {
        removeRemoteCommandTargets()
        let center = MPRemoteCommandCenter.shared()

        center.togglePlayPauseCommand.isEnabled = true
        let toggleTarget = center.togglePlayPauseCommand.addTarget { [weak self] _ in
            self?.emitRemoteCommand("toggleMute")
            return .success
        }
        remoteTargets.append((center.togglePlayPauseCommand, toggleTarget))

        center.playCommand.isEnabled = true
        let playTarget = center.playCommand.addTarget { [weak self] _ in
            self?.emitRemoteCommand("play")
            return .success
        }
        remoteTargets.append((center.playCommand, playTarget))

        center.pauseCommand.isEnabled = true
        let pauseTarget = center.pauseCommand.addTarget { [weak self] _ in
            self?.emitRemoteCommand("pause")
            return .success
        }
        remoteTargets.append((center.pauseCommand, pauseTarget))

        center.stopCommand.isEnabled = true
        let stopTarget = center.stopCommand.addTarget { [weak self] _ in
            self?.emitRemoteCommand("hangup")
            return .success
        }
        remoteTargets.append((center.stopCommand, stopTarget))
    }

    private func removeRemoteCommandTargets() {
        for entry in remoteTargets {
            entry.command.removeTarget(entry.target)
            entry.command.isEnabled = false
        }
        remoteTargets.removeAll()
    }

    private func emitRemoteCommand(_ command: String) {
        DispatchQueue.main.async {
            self.onRemoteCommand?(command)
        }
    }

    private func updateNowPlayingInfo() {
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: "Polly · Pocket Call",
            MPMediaItemPropertyArtist: isMuted ? "Muted" : "Listening",
            MPNowPlayingInfoPropertyPlaybackRate: isMuted ? 0.0 : 1.0,
        ]
        if let portName = AVAudioSession.sharedInstance().currentRoute.outputs.first?.portName, !portName.isEmpty {
            info[MPMediaItemPropertyAlbumTitle] = portName
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    // MARK: - Notifications

    private func observeAudioNotifications() {
        let nc = NotificationCenter.default
        nc.addObserver(
            self,
            selector: #selector(handleRouteChange(_:)),
            name: AVAudioSession.routeChangeNotification,
            object: nil
        )
        nc.addObserver(
            self,
            selector: #selector(handleInterruption(_:)),
            name: AVAudioSession.interruptionNotification,
            object: nil
        )
        if #available(iOS 17.0, *) {
            nc.addObserver(
                self,
                selector: #selector(handleInputMuteStateChange(_:)),
                name: AVAudioApplication.inputMuteStateChangeNotification,
                object: nil
            )
        }
    }

    @available(iOS 17.0, *)
    private func setSystemInputMuted(_ muted: Bool) {
        isSyncingSystemMute = true
        defer { isSyncingSystemMute = false }
        try? AVAudioApplication.shared.setInputMuted(muted)
    }

    @objc private func handleInputMuteStateChange(_ notification: Notification) {
        if #available(iOS 17.0, *) {
            let muted = (notification.userInfo?[AVAudioApplication.muteStateKey] as? Bool)
                ?? AVAudioApplication.shared.isInputMuted
            DispatchQueue.main.async {
                guard self.isCallActive, !self.isSyncingSystemMute else { return }
                if self.isMuted != muted {
                    self.isMuted = muted
                    self.updateNowPlayingInfo()
                    self.emitRemoteCommand(muted ? "pause" : "play")
                }
            }
        }
    }

    @objc private func handleRouteChange(_ notification: Notification) {
        let rawReason = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
        let reason = rawReason.flatMap(AVAudioSession.RouteChangeReason.init(rawValue:))
        let reasonName: String
        switch reason {
        case .newDeviceAvailable: reasonName = "newDeviceAvailable"
        case .oldDeviceUnavailable: reasonName = "oldDeviceUnavailable"
        case .categoryChange: reasonName = "categoryChange"
        case .override: reasonName = "override"
        case .wakeFromSleep: reasonName = "wakeFromSleep"
        case .noSuitableRouteForCategory: reasonName = "noSuitableRouteForCategory"
        case .routeConfigurationChange: reasonName = "routeConfigurationChange"
        default: reasonName = "unknown"
        }

        DispatchQueue.main.async {
            self.refreshCurrentRoute(emitEvent: true, reason: reasonName)
            if self.isCallActive {
                self.updateNowPlayingInfo()
            }
        }
    }

    @objc private func handleInterruption(_ notification: Notification) {
        guard let userInfo = notification.userInfo,
              let typeValue = userInfo[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeValue) else {
            return
        }

        DispatchQueue.main.async {
            switch type {
            case .began:
                self.isInterrupted = true
                if self.isCallActive {
                    self.emitRemoteCommand("interruptionBegan")
                }
            case .ended:
                self.isInterrupted = false
                let optValue = userInfo[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
                let options = AVAudioSession.InterruptionOptions(rawValue: optValue)
                if self.isCallActive && options.contains(.shouldResume) {
                    try? AVAudioSession.sharedInstance().setActive(true)
                    self.updateNowPlayingInfo()
                    self.emitRemoteCommand("interruptionEnded")
                }
            @unknown default:
                break
            }
        }
    }

    private func refreshCurrentRoute(emitEvent: Bool, reason: String) {
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        let inputs = AVAudioSession.sharedInstance().currentRoute.inputs
        let primaryOutput = outputs.first
        let portName = primaryOutput?.portName ?? "Device Audio"
        let portType = primaryOutput?.portType ?? .builtInSpeaker
        let portTypeString = portType.rawValue
        let isBT = Self.isBluetoothPort(portType) || inputs.contains { Self.isBluetoothPort($0.portType) }
        let wasBT = lastRouteWasBluetooth

        currentRouteName = portName
        currentRoutePortType = portTypeString
        isBluetoothRoute = isBT
        lastRouteWasBluetooth = isBT

        if emitEvent {
            onAudioRouteChanged?([
                "reason": reason,
                "routeName": portName,
                "portType": portTypeString,
                "isBluetooth": isBT,
                "wasBluetooth": wasBT,
                "connected": isBT,
            ])
        }
    }

    private static func isBluetoothPort(_ portType: AVAudioSession.Port) -> Bool {
        if portType == .bluetoothHFP || portType == .bluetoothA2DP || portType == .bluetoothLE {
            return true
        }
        return false
    }
}
