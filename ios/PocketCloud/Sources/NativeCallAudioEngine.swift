import Foundation
import AVFoundation
import os

final class NativeCallAudioEngine: NSObject {
    var onCapturedFrame: ((Float, Data) -> Void)?
    var onPlaybackStateChanged: ((Bool, Int, Int) -> Void)?
    var onDiag: ((String, String, [String: Any]) -> Void)?

    private(set) var isRunning: Bool = false

    private let stateQueue = DispatchQueue(label: "com.swiftirons.pocketcloud.audio-engine")
    private var engine: AVAudioEngine?
    private var sourceNode: AVAudioSourceNode?
    private var configChangeObserver: NSObjectProtocol?
    private var restartWorkItem: DispatchWorkItem?
    private var wantRunning: Bool = false
    private var inputTapInstalled: Bool = false
    private var vpioActive: Bool = false
    private var ignoreConfigChangesUntil: Date = .distantPast
    private var recentRestartTimestamps: [Date] = []
    private var capturedFrameCount: Int = 0
    private var receivedPlaybackChunkCount: Int = 0

    // Playback ring buffer (exact Swift port of PocketCallPlaybackProcessor: 24 kHz mono Int16 -> Float32)
    private let playbackLock: UnsafeMutablePointer<os_unfair_lock>
    private let srcRate: Double = 24000.0
    private let primeSamples: Int = 1920 // 80ms jitter buffer at 24kHz
    private let capacity: Int = 24000 * 60 // 60 seconds headroom
    private let fadeOutTotal: Int = 32
    private var ring: [Float]
    private var readPos: Int = 0
    private var writePos: Int = 0
    private var available: Int = 0
    private var phase: Double = 0.0
    private var currentSample: Float = 0.0
    private var nextSample: Float = 0.0
    private var hasPrimed: Bool = false
    private var isPlaying: Bool = false
    private var underrunCount: Int = 0
    private var droppedSamples: Int = 0
    private var turnEnding: Bool = false
    private var fadeOutRemaining: Int = 0
    private var lastOutputSample: Float = 0.0

    // Capture resampler (exact Swift port of PocketCallCaptureProcessor: hw rate -> 16 kHz mono Int16, 480 samples / 30ms)
    private let captureLock: UnsafeMutablePointer<os_unfair_lock>
    private let captureTargetRate: Double = 16000.0
    private let captureFrameSamples: Int = 480
    private var capturePhase: Double = 0.0
    private var captureOutSamples: [Int16] = []

    override init() {
        self.playbackLock = UnsafeMutablePointer<os_unfair_lock>.allocate(capacity: 1)
        self.playbackLock.initialize(to: os_unfair_lock())
        self.captureLock = UnsafeMutablePointer<os_unfair_lock>.allocate(capacity: 1)
        self.captureLock.initialize(to: os_unfair_lock())
        self.ring = [Float](repeating: 0.0, count: 24000 * 60)
        self.captureOutSamples.reserveCapacity(1024)
        super.init()
    }

    deinit {
        stop(clearPlaybackBuffer: true)
        playbackLock.deinitialize(count: 1)
        playbackLock.deallocate()
        captureLock.deinitialize(count: 1)
        captureLock.deallocate()
    }

    func start(preservePlaybackBuffer: Bool = false) {
        stateQueue.async { [weak self] in
            guard let self = self else { return }
            self.wantRunning = true
            self.ensureMicPermissionAndStart(preservePlaybackBuffer: preservePlaybackBuffer)
        }
    }

    func stop(clearPlaybackBuffer: Bool = true) {
        DispatchQueue.main.async { [weak self] in
            self?.restartWorkItem?.cancel()
            self?.restartWorkItem = nil
        }
        stateQueue.sync {
            wantRunning = false
            teardownEngineLocked()
            resetCaptureLocked()
            if clearPlaybackBuffer {
                flush()
            }
        }
    }

    func enqueuePcm24k(_ data: Data) {
        guard data.count >= 2 else { return }
        let sampleCount = data.count / 2
        var isFirstChunk = false
        data.withUnsafeBytes { rawBuf in
            guard let bytes = rawBuf.bindMemory(to: UInt8.self).baseAddress else { return }
            os_unfair_lock_lock(playbackLock)
            turnEnding = false
            receivedPlaybackChunkCount += 1
            if receivedPlaybackChunkCount == 1 {
                isFirstChunk = true
            }
            var i = 0
            while i < sampleCount {
                let lo = UInt16(bytes[i * 2])
                let hi = UInt16(bytes[i * 2 + 1])
                let sample = Int16(bitPattern: lo | (hi << 8))
                if available >= capacity {
                    readPos = (readPos + 1) % capacity
                    available -= 1
                    droppedSamples += 1
                }
                ring[writePos] = Float(sample) / 32768.0
                writePos = (writePos + 1) % capacity
                available += 1
                i += 1
            }
            os_unfair_lock_unlock(playbackLock)
        }
        if isFirstChunk {
            emitDiag("audio_engine_first_playback_chunk", extra: ["byteCount": data.count])
        }
    }

    func flush() {
        var notifyPlaying = false
        var notifyUnderruns = 0
        os_unfair_lock_lock(playbackLock)
        readPos = 0
        writePos = 0
        available = 0
        phase = 0.0
        currentSample = 0.0
        nextSample = 0.0
        hasPrimed = false
        droppedSamples = 0
        turnEnding = false
        fadeOutRemaining = 0
        lastOutputSample = 0.0
        if isPlaying {
            isPlaying = false
            notifyPlaying = true
            notifyUnderruns = underrunCount
        }
        os_unfair_lock_unlock(playbackLock)

        if notifyPlaying {
            DispatchQueue.main.async { [weak self] in
                self?.onPlaybackStateChanged?(false, 0, notifyUnderruns)
            }
        }
    }

    func markEndOfTurn() {
        os_unfair_lock_lock(playbackLock)
        turnEnding = true
        os_unfair_lock_unlock(playbackLock)
    }

    // MARK: - Private Engine Management

    private func emitDiag(_ event: String, level: String = "info", extra: [String: Any] = [:]) {
        DispatchQueue.main.async { [weak self] in
            self?.onDiag?(event, level, extra)
        }
    }

    private func resetCaptureLocked() {
        os_unfair_lock_lock(captureLock)
        capturePhase = 0.0
        captureOutSamples.removeAll(keepingCapacity: true)
        os_unfair_lock_unlock(captureLock)
    }

    private func ensureMicPermissionAndStart(preservePlaybackBuffer: Bool) {
        if #available(iOS 17.0, *) {
            switch AVAudioApplication.shared.recordPermission {
            case .granted:
                buildAndStartLocked(preservePlaybackBuffer: preservePlaybackBuffer, allowVpio: true)
            case .denied:
                emitDiag("audio_engine_mic_denied", level: "error")
            case .undetermined:
                AVAudioApplication.requestRecordPermission { [weak self] granted in
                    self?.stateQueue.async {
                        guard let self = self, self.wantRunning else { return }
                        if granted {
                            self.buildAndStartLocked(preservePlaybackBuffer: preservePlaybackBuffer, allowVpio: true)
                        } else {
                            self.emitDiag("audio_engine_mic_denied", level: "error")
                        }
                    }
                }
            @unknown default:
                buildAndStartLocked(preservePlaybackBuffer: preservePlaybackBuffer, allowVpio: true)
            }
        } else {
            let session = AVAudioSession.sharedInstance()
            switch session.recordPermission {
            case .granted:
                buildAndStartLocked(preservePlaybackBuffer: preservePlaybackBuffer, allowVpio: true)
            case .denied:
                emitDiag("audio_engine_mic_denied", level: "error")
            case .undetermined:
                session.requestRecordPermission { [weak self] granted in
                    self?.stateQueue.async {
                        guard let self = self, self.wantRunning else { return }
                        if granted {
                            self.buildAndStartLocked(preservePlaybackBuffer: preservePlaybackBuffer, allowVpio: true)
                        } else {
                            self.emitDiag("audio_engine_mic_denied", level: "error")
                        }
                    }
                }
            @unknown default:
                buildAndStartLocked(preservePlaybackBuffer: preservePlaybackBuffer, allowVpio: true)
            }
        }
    }

    private func teardownEngineLocked() {
        if let observer = configChangeObserver {
            NotificationCenter.default.removeObserver(observer)
            configChangeObserver = nil
        }
        if let eng = engine {
            if inputTapInstalled {
                eng.inputNode.removeTap(onBus: 0)
                inputTapInstalled = false
            }
            eng.stop()
            if let src = sourceNode {
                eng.detach(src)
            }
        }
        sourceNode = nil
        engine = nil
        vpioActive = false
        isRunning = false
    }

    private func buildAndStartLocked(preservePlaybackBuffer: Bool, allowVpio: Bool) {
        guard wantRunning else { return }
        teardownEngineLocked()
        resetCaptureLocked()
        if !preservePlaybackBuffer {
            flush()
            os_unfair_lock_lock(playbackLock)
            receivedPlaybackChunkCount = 0
            os_unfair_lock_unlock(playbackLock)
        }
        os_unfair_lock_lock(captureLock)
        capturedFrameCount = 0
        os_unfair_lock_unlock(captureLock)

        let eng = AVAudioEngine()
        var vpioEnabled = false
        if allowVpio {
            do {
                try eng.inputNode.setVoiceProcessingEnabled(true)
                vpioEnabled = true
            } catch {
                emitDiag(
                    "audio_engine_vpio_error",
                    level: "warn",
                    extra: ["error": error.localizedDescription]
                )
            }
        }

        let hwOutFormat = eng.outputNode.outputFormat(forBus: 0)
        let renderRate = hwOutFormat.sampleRate > 0 ? hwOutFormat.sampleRate : 48000.0
        guard let renderFormat = AVAudioFormat(standardFormatWithSampleRate: renderRate, channels: 1) else {
            emitDiag("audio_engine_format_error", level: "error", extra: ["renderRate": renderRate])
            return
        }

        let step = srcRate / renderRate
        let srcNode = AVAudioSourceNode(format: renderFormat) { [weak self] _, _, frameCount, audioBufferList -> OSStatus in
            guard let self = self else { return noErr }
            let abl = UnsafeMutableAudioBufferListPointer(audioBufferList)
            guard !abl.isEmpty else { return noErr }
            let nFrames = Int(frameCount)

            var stateTransition: (Bool, Int, Int)? = nil

            os_unfair_lock_lock(self.playbackLock)
            for i in 0..<nFrames {
                var sample: Float = 0.0
                if !self.hasPrimed {
                    if self.available >= self.primeSamples || (self.turnEnding && self.available > 0) {
                        self.currentSample = self.popSampleLocked() ?? 0.0
                        self.nextSample = self.popSampleLocked() ?? self.currentSample
                        self.phase = 0.0
                        self.fadeOutRemaining = 0
                        self.hasPrimed = true
                        if !self.isPlaying {
                            self.isPlaying = true
                            let bufferedMs = Int((Double(self.available) / self.srcRate) * 1000.0)
                            stateTransition = (true, bufferedMs, self.underrunCount)
                        }
                        sample = self.currentSample
                        self.lastOutputSample = sample
                        self.phase += step
                    } else {
                        sample = self.nextFadeSampleLocked()
                    }
                } else {
                    if self.available <= 0 && self.phase >= 1.0 {
                        if !self.turnEnding {
                            self.underrunCount += 1
                        }
                        self.turnEnding = false
                        self.hasPrimed = false
                        self.fadeOutRemaining = self.fadeOutTotal
                        if self.isPlaying {
                            self.isPlaying = false
                            let bufferedMs = Int((Double(self.available) / self.srcRate) * 1000.0)
                            stateTransition = (false, bufferedMs, self.underrunCount)
                        }
                        sample = self.nextFadeSampleLocked()
                    } else {
                        while self.phase >= 1.0 && self.available > 0 {
                            self.currentSample = self.nextSample
                            if let nxt = self.popSampleLocked() {
                                self.nextSample = nxt
                            } else {
                                self.nextSample = self.currentSample
                            }
                            self.phase -= 1.0
                        }
                        let frac = Float(min(1.0, max(0.0, self.phase)))
                        sample = self.currentSample + (self.nextSample - self.currentSample) * frac
                        self.lastOutputSample = sample
                        self.phase += step
                    }
                }

                for buf in abl {
                    if let outPtr = buf.mData?.assumingMemoryBound(to: Float.self) {
                        outPtr[i] = sample
                    }
                }
            }
            os_unfair_lock_unlock(self.playbackLock)

            if let transition = stateTransition {
                DispatchQueue.main.async { [weak self] in
                    self?.onPlaybackStateChanged?(transition.0, transition.1, transition.2)
                }
            }
            return noErr
        }

        eng.attach(srcNode)
        eng.connect(srcNode, to: eng.mainMixerNode, format: renderFormat)

        let inFormat = eng.inputNode.outputFormat(forBus: 0)
        var tapInstalled = false
        if inFormat.sampleRate > 0 && inFormat.channelCount > 0 {
            eng.inputNode.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in
                self?.processCapturedBuffer(buffer)
            }
            tapInstalled = true
        } else {
            emitDiag(
                "audio_engine_no_input_format",
                level: "warn",
                extra: [
                    "inputSampleRate": inFormat.sampleRate,
                    "inputChannels": Int(inFormat.channelCount),
                ]
            )
        }

        guard wantRunning else {
            teardownEngineLocked()
            return
        }
        ignoreConfigChangesUntil = Date().addingTimeInterval(1.5)
        eng.prepare()
        do {
            try eng.start()
        } catch {
            if tapInstalled {
                eng.inputNode.removeTap(onBus: 0)
            }
            eng.stop()
            eng.detach(srcNode)
            if vpioEnabled {
                emitDiag(
                    "audio_engine_vpio_fallback",
                    level: "warn",
                    extra: ["error": error.localizedDescription]
                )
                buildAndStartLocked(preservePlaybackBuffer: preservePlaybackBuffer, allowVpio: false)
                return
            }
            emitDiag(
                "audio_engine_start_error",
                level: "error",
                extra: ["error": error.localizedDescription]
            )
            return
        }

        self.engine = eng
        self.sourceNode = srcNode
        self.inputTapInstalled = tapInstalled
        self.vpioActive = vpioEnabled
        self.isRunning = true

        configChangeObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: eng,
            queue: nil
        ) { [weak self] _ in
            self?.scheduleRestartAfterConfigChange()
        }

        emitDiag(
            "audio_engine_started",
            extra: [
                "inputSampleRate": inFormat.sampleRate,
                "outputSampleRate": renderRate,
                "vpioEnabled": vpioEnabled,
                "tapInstalled": tapInstalled,
            ]
        )
    }

    private func scheduleRestartAfterConfigChange() {
        stateQueue.async { [weak self] in
            guard let self = self, self.wantRunning else { return }
            // Ignore self-triggered VPIO config-change notifications when the engine is already running cleanly.
            if let eng = self.engine, eng.isRunning {
                return
            }
            if Date() < self.ignoreConfigChangesUntil, self.engine?.isRunning == true {
                return
            }

            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                self.restartWorkItem?.cancel()
                let work = DispatchWorkItem { [weak self] in
                    guard let self = self else { return }
                    self.stateQueue.async {
                        guard self.wantRunning else { return }
                        if let eng = self.engine, eng.isRunning {
                            return
                        }
                        let now = Date()
                        self.recentRestartTimestamps = self.recentRestartTimestamps.filter { now.timeIntervalSince($0) < 10.0 }
                        if self.recentRestartTimestamps.count >= 3 {
                            self.emitDiag("audio_engine_restart_throttled", level: "warn")
                            return
                        }
                        self.recentRestartTimestamps.append(now)

                        if let eng = self.engine {
                            do {
                                self.ignoreConfigChangesUntil = Date().addingTimeInterval(1.5)
                                try eng.start()
                                self.isRunning = true
                                self.emitDiag("audio_engine_resumed")
                                return
                            } catch {
                                // Fall through to full rebuild below
                            }
                        }
                        self.emitDiag("audio_engine_restarted")
                        self.buildAndStartLocked(preservePlaybackBuffer: true, allowVpio: self.vpioActive)
                    }
                }
                self.restartWorkItem = work
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: work)
            }
        }
    }

    private func popSampleLocked() -> Float? {
        guard available > 0 else { return nil }
        let s = ring[readPos]
        readPos = (readPos + 1) % capacity
        available -= 1
        return s
    }

    private func nextFadeSampleLocked() -> Float {
        guard fadeOutRemaining > 0 else { return 0.0 }
        let ratio = Float(fadeOutRemaining - 1) / Float(fadeOutTotal)
        fadeOutRemaining -= 1
        let s = lastOutputSample * ratio
        if fadeOutRemaining <= 0 {
            lastOutputSample = 0.0
        }
        return s
    }

    private func processCapturedBuffer(_ buffer: AVAudioPCMBuffer) {
        let frameLength = Int(buffer.frameLength)
        guard frameLength > 0, let channelData = buffer.floatChannelData?[0] else { return }
        let srcRateIn = buffer.format.sampleRate
        guard srcRateIn > 0 else { return }
        let step = srcRateIn / captureTargetRate

        var sumSq: Float = 0.0
        var i = 0
        while i < frameLength {
            let s = channelData[i]
            sumSq += s * s
            i += 1
        }
        let rms = sqrt(sumSq / Float(frameLength))

        var emittedFrames: [Data] = []
        var firstCaptureFrameBytes = 0
        os_unfair_lock_lock(captureLock)
        while capturePhase < Double(frameLength) {
            let idx = Int(capturePhase)
            let frac = Float(capturePhase - Double(idx))
            let s0 = channelData[idx]
            let s1 = (idx + 1 < frameLength) ? channelData[idx + 1] : s0
            let sample = s0 + (s1 - s0) * frac
            let clamped = max(-1.0, min(1.0, sample))
            let pcmVal = clamped < 0.0 ? Int16(clamping: Int(round(clamped * 32768.0))) : Int16(clamping: Int(round(clamped * 32767.0)))
            captureOutSamples.append(pcmVal)
            capturePhase += step
        }
        capturePhase -= Double(frameLength)

        while captureOutSamples.count >= captureFrameSamples {
            var data = Data(capacity: captureFrameSamples * 2)
            for j in 0..<captureFrameSamples {
                var le = captureOutSamples[j].littleEndian
                withUnsafeBytes(of: &le) { bytes in
                    data.append(contentsOf: bytes)
                }
            }
            captureOutSamples.removeFirst(captureFrameSamples)
            capturedFrameCount += 1
            if capturedFrameCount == 1 {
                firstCaptureFrameBytes = data.count
            }
            emittedFrames.append(data)
        }
        os_unfair_lock_unlock(captureLock)

        if firstCaptureFrameBytes > 0 {
            emitDiag(
                "audio_engine_first_capture_frame",
                extra: [
                    "rms": rms,
                    "srcRate": srcRateIn,
                    "frameBytes": firstCaptureFrameBytes,
                ]
            )
        }

        if !emittedFrames.isEmpty {
            DispatchQueue.main.async { [weak self] in
                guard let self = self, self.wantRunning else { return }
                for frameData in emittedFrames {
                    self.onCapturedFrame?(rms, frameData)
                }
            }
        }
    }
}
