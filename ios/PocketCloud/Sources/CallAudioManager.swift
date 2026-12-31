import Foundation
import AVFoundation
import CallKit
import MediaPlayer

struct CallTranscriptLine: Identifiable, Equatable {
    let id: String
    let role: String
    let speaker: String
    var text: String
    var isFinal: Bool
    let updatedAt: Date
}

final class CallAudioManager: NSObject, ObservableObject, CXProviderDelegate {
    @Published var isCallActive: Bool = false
    @Published var isMuted: Bool = false
    @Published var callMode: String = "idle"
    @Published var currentRouteName: String = "Speaker"
    @Published var currentRoutePortType: String = "unknown"
    @Published var isBluetoothRoute: Bool = false
    @Published var isInterrupted: Bool = false
    @Published var isCallKitActive: Bool = false
    @Published var lastCallKitStatus: String = "Ready"
    @Published var liveTranscriptLines: [CallTranscriptLine] = []
    @Published var activeCallCaption: String = ""

    var onAudioRouteChanged: (([String: Any]) -> Void)?
    var onRemoteCommand: ((String) -> Void)?
    var onNativeDiag: (([String: Any]) -> Void)?
    var onCapturedAudioFrame: ((Float, Data) -> Void)?
    var onPlaybackStateChanged: ((Bool, Int, Int) -> Void)?

    private let audioEngine = NativeCallAudioEngine()
    private let callProvider: CXProvider
    private let callController = CXCallController(queue: .main)
    private var activeCallUUID: UUID?
    private var callKitAudioActivated: Bool = false
    private var lastCallKitMuted: Bool = false
    private var pendingCallKitMuteActionIDs: Set<UUID> = []
    private var desiredCallKitMuted: Bool?
    private var lastSystemMuteSyncAt: Date = .distantPast
    private var lastSystemMuteSyncTarget: Bool?
    private var lastCallKitMuteActionAt: Date = .distantPast
    private var lastCallKitMuteActionTarget: Bool?
    private var endingCallUUIDFromJS: UUID?
    private var reportedCallConnected: Bool = false
    private var callActivationGraceUntil: Date = .distantPast
    private var lastCallKitCaption: String = ""
    private var lastCallKitCaptionUpdateAt: Date = .distantPast
    private var pendingCallKitCaption: String?
    private var callKitCaptionTimer: Timer?

    private var remoteTargets: [(command: MPRemoteCommand, target: Any)] = []
    private var lastRouteWasBluetooth: Bool = false
    private var isSyncingSystemMute: Bool = false

    override init() {
        let providerConfig = CXProviderConfiguration()
        providerConfig.supportsVideo = false
        providerConfig.maximumCallsPerCallGroup = 1
        providerConfig.maximumCallGroups = 1
        providerConfig.supportedHandleTypes = [.generic]
        providerConfig.includesCallsInRecents = false
        self.callProvider = CXProvider(configuration: providerConfig)
        super.init()
        audioEngine.onCapturedFrame = { [weak self] rms, data in
            self?.onCapturedAudioFrame?(rms, data)
        }
        audioEngine.onPlaybackStateChanged = { [weak self] playing, bufferedMs, underruns in
            self?.onPlaybackStateChanged?(playing, bufferedMs, underruns)
        }
        audioEngine.onDiag = { [weak self] event, level, extra in
            self?.emitDiag(event, level: level, extra: extra)
        }
        callProvider.setDelegate(self, queue: nil)
        configureIdleSession()
        refreshCurrentRoute(emitEvent: false, reason: "init")
        observeAudioNotifications()
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        removeRemoteCommandTargets()
        callProvider.invalidate()
    }

    func configureIdleSession() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.ambient, mode: .default, options: [.mixWithOthers])
        } catch {
            // Keep running cleanly on simulator or restricted audio states
        }
    }

    private func configureCallAudioSession(_ session: AVAudioSession = AVAudioSession.sharedInstance()) {
        do {
            if session.category != .playAndRecord || session.mode != .voiceChat {
                try session.setCategory(
                    .playAndRecord,
                    mode: .voiceChat,
                    options: [.allowBluetooth, .allowBluetoothA2DP, .defaultToSpeaker]
                )
            }
        } catch {
            // Continue updating state so WebView UI stays consistent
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

    private func emitDiag(_ event: String, level: String = "info", extra: [String: Any] = [:]) {
        DispatchQueue.main.async {
            var payload: [String: Any] = [
                "event": event,
                "level": level,
                "callActive": self.isCallActive,
                "callKitActive": self.isCallKitActive,
                "muted": self.isMuted,
            ]
            for (k, v) in extra {
                payload[k] = v
            }
            self.onNativeDiag?(payload)
        }
    }

    private func syncCallKitMuted(_ muted: Bool) {
        guard let uuid = self.activeCallUUID else { return }
        let effectiveCallKitMuted = self.desiredCallKitMuted ?? self.lastCallKitMuted
        if effectiveCallKitMuted == muted { return }
        self.desiredCallKitMuted = muted
        let muteAction = CXSetMutedCallAction(call: uuid, muted: muted)
        let actionID = muteAction.uuid
        self.pendingCallKitMuteActionIDs.insert(actionID)
        let transaction = CXTransaction(action: muteAction)
        self.callController.request(transaction) { [weak self] error in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if let error = error as NSError? {
                    self.pendingCallKitMuteActionIDs.remove(actionID)
                    if self.pendingCallKitMuteActionIDs.isEmpty {
                        self.desiredCallKitMuted = self.lastCallKitMuted
                    }
                    self.emitDiag(
                        "callkit_set_muted_error",
                        level: "error",
                        extra: [
                            "errorDomain": error.domain,
                            "errorCode": error.code,
                            "errorMessage": error.localizedDescription,
                        ]
                    )
                }
            }
        }
    }

    func setCallMuted(_ muted: Bool) {
        DispatchQueue.main.async {
            let changed = (self.isMuted != muted)
            self.isMuted = muted
            if self.isCallActive {
                if #available(iOS 17.0, *) {
                    // Only force-clear OS hardware mute on unmute so standby/idle pause keeps wake-word alive.
                    if !muted && AVAudioApplication.shared.isInputMuted {
                        self.setSystemInputMuted(false)
                    }
                }
                self.syncCallKitMuted(muted)
                if changed {
                    self.updateNowPlayingInfo()
                }
            }
        }
    }

    func enqueuePlaybackPcm(_ data: Data) {
        audioEngine.enqueuePcm24k(data)
    }

    func flushPlayback() {
        audioEngine.flush()
    }

    func endOfTurnPlayback() {
        audioEngine.markEndOfTurn()
    }

    func updateCallTranscript(_ payload: [String: Any]) {
        DispatchQueue.main.async {
            let rawText = (payload["text"] as? String ?? "").replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !rawText.isEmpty else { return }
            let role = (payload["role"] as? String ?? "assistant").lowercased()
            let rawSpeaker = (payload["speaker"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let speaker = rawSpeaker.isEmpty ? (role == "assistant" ? "Polly" : "You") : rawSpeaker
            let isFinal = payload["isFinal"] as? Bool ?? true
            let turnIdRaw = (payload["turnId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let lineId = turnIdRaw.isEmpty ? "\(role)_\(Int(Date().timeIntervalSince1970 * 1000))" : turnIdRaw

            if let idx = self.liveTranscriptLines.firstIndex(where: { $0.id == lineId }) {
                self.liveTranscriptLines[idx].text = rawText
                self.liveTranscriptLines[idx].isFinal = isFinal
            } else {
                self.liveTranscriptLines.append(
                    CallTranscriptLine(id: lineId, role: role, speaker: speaker, text: rawText, isFinal: isFinal, updatedAt: Date())
                )
                if self.liveTranscriptLines.count > 50 {
                    self.liveTranscriptLines.removeFirst(self.liveTranscriptLines.count - 50)
                }
            }

            self.activeCallCaption = rawText
            let compactSnippet = rawText.count > 52 ? String(rawText.suffix(52)) : rawText
            let prefix = speaker.isEmpty ? "" : "\(speaker): "
            let fullLabel = "\(prefix)\(compactSnippet)"
            let clippedLabel = fullLabel.count > 64 ? String(fullLabel.prefix(64)) : fullLabel
            self.syncCallKitTranscriptLabel(clippedLabel, isFinal: isFinal)
        }
    }

    private func syncCallKitTranscriptLabel(_ label: String, isFinal: Bool) {
        guard isCallKitActive, let uuid = activeCallUUID else { return }
        if label == lastCallKitCaption { return }
        let now = Date()
        let elapsed = now.timeIntervalSince(lastCallKitCaptionUpdateAt)
        if elapsed >= 0.45 {
            applyCallKitCaption(label, uuid: uuid)
        } else {
            pendingCallKitCaption = label
            if isFinal || callKitCaptionTimer == nil {
                callKitCaptionTimer?.invalidate()
                let wait = max(0.08, 0.45 - elapsed)
                callKitCaptionTimer = Timer.scheduledTimer(withTimeInterval: wait, repeats: false) { [weak self] _ in
                    DispatchQueue.main.async {
                        guard let self = self,
                              let pending = self.pendingCallKitCaption,
                              self.isCallKitActive,
                              let activeUUID = self.activeCallUUID else { return }
                        self.callKitCaptionTimer = nil
                        self.pendingCallKitCaption = nil
                        if pending != self.lastCallKitCaption {
                            self.applyCallKitCaption(pending, uuid: activeUUID)
                        }
                    }
                }
            }
        }
    }

    private func applyCallKitCaption(_ label: String, uuid: UUID) {
        lastCallKitCaption = label
        lastCallKitCaptionUpdateAt = Date()
        let update = CXCallUpdate()
        update.localizedCallerName = label
        update.remoteHandle = CXHandle(type: .generic, value: "Polly · Pocket Call")
        update.hasVideo = false
        update.supportsHolding = true
        update.supportsDTMF = false
        update.supportsGrouping = false
        update.supportsUngrouping = false
        callProvider.reportCall(with: uuid, updated: update)
    }

    private func clearTranscriptState() {
        callKitCaptionTimer?.invalidate()
        callKitCaptionTimer = nil
        pendingCallKitCaption = nil
        lastCallKitCaption = ""
        lastCallKitCaptionUpdateAt = .distantPast
        activeCallCaption = ""
        liveTranscriptLines.removeAll()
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
            "callKitActive": isCallKitActive,
            "callKitAudioActivated": callKitAudioActivated,
            "callKitStatus": lastCallKitStatus,
            "nativeAudioEngine": true,
            "audioEngineRunning": audioEngine.isRunning,
        ]
    }

    // MARK: - Private Session Control

    private func activateCallSession(mode: String) {
        if isCallActive && activeCallUUID != nil {
            callMode = mode.isEmpty ? "voice" : mode
            updateNowPlayingInfo()
            refreshCurrentRoute(emitEvent: false, reason: "callAlreadyActive")
            return
        }

        isCallActive = true
        isInterrupted = false
        callMode = mode.isEmpty ? "voice" : mode
        lastCallKitMuted = isMuted
        pendingCallKitMuteActionIDs.removeAll()
        desiredCallKitMuted = isMuted
        lastSystemMuteSyncAt = .distantPast
        lastSystemMuteSyncTarget = nil
        lastCallKitMuteActionAt = .distantPast
        lastCallKitMuteActionTarget = nil
        endingCallUUIDFromJS = nil
        reportedCallConnected = false
        callActivationGraceUntil = Date().addingTimeInterval(3.5)

        // Isolate CallKit from media Now Playing controls so AirPods route stem presses as call controls.
        removeRemoteCommandTargets()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        if #available(iOS 17.0, *) {
            if AVAudioApplication.shared.isInputMuted {
                setSystemInputMuted(false)
            }
        }

        let uuid = UUID()
        activeCallUUID = uuid
        isCallKitActive = true

        let handle = CXHandle(type: .generic, value: "Polly · Pocket Call")
        let startAction = CXStartCallAction(call: uuid, handle: handle)
        startAction.isVideo = false
        startAction.contactIdentifier = "Polly · Pocket Call"
        let transaction = CXTransaction(action: startAction)

        callController.request(transaction) { [weak self] error in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if let error = error as NSError? {
                    self.lastCallKitStatus = "Error \(error.code)"
                    if self.activeCallUUID == uuid {
                        self.activeCallUUID = nil
                        self.isCallKitActive = false
                    }
                    self.emitDiag(
                        "callkit_start_error",
                        level: "error",
                        extra: [
                            "errorDomain": error.domain,
                            "errorCode": error.code,
                            "errorMessage": error.localizedDescription,
                        ]
                    )
                    self.configureCallAudioSession()
                    try? AVAudioSession.sharedInstance().setActive(true)
                    self.installRemoteCommandTargets()
                    self.audioEngine.start()
                    self.updateNowPlayingInfo()
                    self.refreshCurrentRoute(emitEvent: true, reason: "callActivatedFallback")
                    self.emitRemoteCommand("callKitAudioActivated")
                } else {
                    self.lastCallKitStatus = "Active"
                    self.emitDiag("callkit_start_ok")
                }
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
        pendingCallKitMuteActionIDs.removeAll()
        desiredCallKitMuted = nil
        lastSystemMuteSyncAt = .distantPast
        lastSystemMuteSyncTarget = nil
        lastCallKitMuteActionAt = .distantPast
        lastCallKitMuteActionTarget = nil
        lastCallKitMuted = false
        reportedCallConnected = false
        lastCallKitStatus = "Idle"
        clearTranscriptState()
        audioEngine.stop(clearPlaybackBuffer: true)
        removeRemoteCommandTargets()
        if #available(iOS 17.0, *) {
            if AVAudioApplication.shared.isInputMuted {
                setSystemInputMuted(false)
            }
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil

        if let uuid = activeCallUUID {
            endingCallUUIDFromJS = uuid
            activeCallUUID = nil
            isCallKitActive = false
            let endAction = CXEndCallAction(call: uuid)
            let transaction = CXTransaction(action: endAction)
            callController.request(transaction) { [weak self] error in
                DispatchQueue.main.async {
                    guard let self = self else { return }
                    if let error = error as NSError? {
                        self.emitDiag(
                            "callkit_end_error",
                            level: "error",
                            extra: [
                                "errorDomain": error.domain,
                                "errorCode": error.code,
                                "errorMessage": error.localizedDescription,
                            ]
                        )
                        self.callProvider.reportCall(with: uuid, endedAt: Date(), reason: .remoteEnded)
                        if self.endingCallUUIDFromJS == uuid {
                            self.endingCallUUIDFromJS = nil
                        }
                    }
                }
            }
        }

        let session = AVAudioSession.sharedInstance()
        do {
            try session.setActive(false, options: [.notifyOthersOnDeactivation])
        } catch {
            // Ignore benign deactivation errors
        }
        configureIdleSession()
        refreshCurrentRoute(emitEvent: true, reason: "callDeactivated")
    }

    // MARK: - CXProviderDelegate

    func providerDidReset(_ provider: CXProvider) {
        DispatchQueue.main.async {
            let wasCallActive = self.isCallActive
            self.activeCallUUID = nil
            self.isCallKitActive = false
            self.callKitAudioActivated = false
            self.pendingCallKitMuteActionIDs.removeAll()
            self.desiredCallKitMuted = nil
            self.lastSystemMuteSyncAt = .distantPast
            self.lastSystemMuteSyncTarget = nil
            self.lastCallKitMuteActionAt = .distantPast
            self.lastCallKitMuteActionTarget = nil
            self.endingCallUUIDFromJS = nil
            self.reportedCallConnected = false
            self.lastCallKitMuted = false
            self.lastCallKitStatus = "Reset"
            self.clearTranscriptState()
            self.audioEngine.stop(clearPlaybackBuffer: true)
            self.emitDiag("callkit_reset", level: "warn")
            if wasCallActive {
                self.emitRemoteCommand("hangup")
            }
        }
    }

    func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
        configureCallAudioSession()

        let update = CXCallUpdate()
        update.remoteHandle = action.handle
        update.localizedCallerName = "Polly · Pocket Call"
        update.hasVideo = false
        update.supportsHolding = true
        update.supportsDTMF = false
        update.supportsGrouping = false
        update.supportsUngrouping = false
        provider.reportCall(with: action.callUUID, updated: update)

        action.fulfill()
        provider.reportOutgoingCall(with: action.callUUID, startedConnectingAt: Date())
        lastCallKitStatus = "Active"
        emitDiag("callkit_perform_start")
    }

    func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        DispatchQueue.main.async {
            let wasSync = (self.pendingCallKitMuteActionIDs.remove(action.uuid) != nil)
            let previousMuted = self.isMuted
            self.lastCallKitMuted = action.isMuted
            if self.pendingCallKitMuteActionIDs.isEmpty {
                self.desiredCallKitMuted = action.isMuted
            }
            self.lastCallKitMuteActionAt = Date()
            self.lastCallKitMuteActionTarget = action.isMuted
            self.emitDiag(
                "callkit_set_muted",
                extra: [
                    "muted": action.isMuted,
                    "source": wasSync ? "js_sync" : "callkit",
                ]
            )
            if wasSync {
                self.isMuted = action.isMuted
                self.updateNowPlayingInfo()
                action.fulfill()
                return
            }

            self.isMuted = action.isMuted
            if #available(iOS 17.0, *) {
                if !action.isMuted && AVAudioApplication.shared.isInputMuted {
                    self.setSystemInputMuted(false)
                }
            }
            self.updateNowPlayingInfo()
            action.fulfill()
            if self.isCallActive && previousMuted != action.isMuted {
                self.emitRemoteCommand(action.isMuted ? "pause" : "play")
            }
        }
    }

    func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        DispatchQueue.main.async {
            let fromJS = (self.endingCallUUIDFromJS == action.callUUID)
            self.endingCallUUIDFromJS = nil
            self.activeCallUUID = nil
            self.isCallKitActive = false
            self.callKitAudioActivated = false
            self.pendingCallKitMuteActionIDs.removeAll()
            self.desiredCallKitMuted = nil
            self.lastSystemMuteSyncAt = .distantPast
            self.lastSystemMuteSyncTarget = nil
            self.lastCallKitMuteActionAt = .distantPast
            self.lastCallKitMuteActionTarget = nil
            self.lastCallKitMuted = false
            self.reportedCallConnected = false
            self.lastCallKitStatus = "Idle"
            self.audioEngine.stop(clearPlaybackBuffer: true)
            self.emitDiag("callkit_end_call", extra: ["source": fromJS ? "js_sync" : "callkit"])
            action.fulfill()
            if !fromJS && self.isCallActive {
                self.emitRemoteCommand("hangup")
            }
        }
    }

    func provider(_ provider: CXProvider, perform action: CXSetHeldCallAction) {
        DispatchQueue.main.async {
            self.isMuted = action.isOnHold
            self.updateNowPlayingInfo()
            self.emitDiag("callkit_set_held", extra: ["onHold": action.isOnHold])
            action.fulfill()
            if self.isCallActive {
                self.emitRemoteCommand(action.isOnHold ? "pause" : "play")
            }
        }
    }

    func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        DispatchQueue.main.async {
            self.callKitAudioActivated = true
            self.lastCallKitStatus = "Active"
            self.configureCallAudioSession(audioSession)
            if #available(iOS 17.0, *) {
                if !self.isMuted && AVAudioApplication.shared.isInputMuted {
                    self.setSystemInputMuted(false)
                }
            }
            self.updateNowPlayingInfo()
            self.refreshCurrentRoute(emitEvent: true, reason: "callKitActivated")
            self.audioEngine.start()
            if let uuid = self.activeCallUUID, !self.reportedCallConnected {
                self.reportedCallConnected = true
                provider.reportOutgoingCall(with: uuid, connectedAt: Date())
            }
            self.emitDiag("callkit_did_activate")
            self.emitRemoteCommand("callKitAudioActivated")
        }
    }

    func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        DispatchQueue.main.async {
            self.callKitAudioActivated = false
            self.audioEngine.stop(clearPlaybackBuffer: !self.isCallActive)
            if !self.isCallActive {
                self.lastCallKitStatus = "Idle"
                self.configureIdleSession()
                self.refreshCurrentRoute(emitEvent: true, reason: "callKitDeactivated")
            }
            self.emitDiag("callkit_did_deactivate")
        }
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
        if isCallKitActive {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            return
        }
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
        lastSystemMuteSyncAt = Date()
        lastSystemMuteSyncTarget = muted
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
                let now = Date()
                let recentSystemEcho = (self.lastSystemMuteSyncTarget == muted && now.timeIntervalSince(self.lastSystemMuteSyncAt) < 0.4)
                let recentCallKitEcho = (self.lastCallKitMuteActionTarget == muted && now.timeIntervalSince(self.lastCallKitMuteActionAt) < 0.4)
                if recentSystemEcho || recentCallKitEcho {
                    self.emitDiag("ios_input_mute_changed", extra: ["muted": muted, "applied": false, "suppressed": "echo"])
                    return
                }
                let applied = (self.isMuted != muted)
                self.emitDiag("ios_input_mute_changed", extra: ["muted": muted, "applied": applied])
                if applied {
                    self.isMuted = muted
                    self.syncCallKitMuted(muted)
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
                if self.isCallActive && Date() < self.callActivationGraceUntil {
                    return
                }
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
                    self.audioEngine.start(preservePlaybackBuffer: true)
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
