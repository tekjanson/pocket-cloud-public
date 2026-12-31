import SwiftUI

struct LiveCallTranscriptBar: View {
    @ObservedObject var audioManager: CallAudioManager
    let onExpand: () -> Void
    let onToggleMute: () -> Void

    private var latestLine: CallTranscriptLine? {
        audioManager.liveTranscriptLines.last
    }

    var body: some View {
        HStack(spacing: 10) {
            Circle()
                .fill(audioManager.isMuted ? Color.orange : Color.green)
                .frame(width: 8, height: 8)
                .accessibilityHidden(true)

            Button(action: onExpand) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(latestLine.map { $0.speaker.isEmpty ? ($0.role == "assistant" ? "Polly" : "You") : $0.speaker } ?? "Live Call Transcript")
                        .font(.caption2.weight(.semibold))
                        .foregroundColor(latestLine?.role == "assistant" ? .cyan : .green)
                        .lineLimit(1)

                    Text(audioManager.activeCallCaption.isEmpty ? "Listening for speech…" : audioManager.activeCallCaption)
                        .font(.caption)
                        .foregroundColor(.primary)
                        .lineLimit(1)
                        .truncationMode(.head)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Open live call transcript")

            Button(action: onToggleMute) {
                Image(systemName: audioManager.isMuted ? "mic.slash.fill" : "mic.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundColor(audioManager.isMuted ? .orange : .primary)
                    .frame(width: 28, height: 28)
                    .background(Color.white.opacity(0.08))
                    .clipShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(audioManager.isMuted ? "Unmute call" : "Mute call")

            Button(action: onExpand) {
                Image(systemName: "chevron.up")
                    .font(.caption2.weight(.bold))
                    .foregroundColor(.secondary)
                    .frame(width: 24, height: 28)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Expand live transcript sheet")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color(red: 19.0 / 255.0, green: 29.0 / 255.0, blue: 52.0 / 255.0))
        .overlay(alignment: .top) {
            Divider()
        }
    }
}

struct CallTranscriptSheet: View {
    @ObservedObject var audioManager: CallAudioManager
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationView {
            VStack(spacing: 0) {
                if audioManager.liveTranscriptLines.isEmpty {
                    VStack(spacing: 12) {
                        Spacer()
                        Image(systemName: "waveform")
                            .font(.largeTitle)
                            .foregroundColor(.cyan)
                        Text("Live Transcript Ready")
                            .font(.headline)
                        Text("Speech from you and Polly will appear here and on your CallKit screen during the call.")
                            .font(.subheadline)
                            .foregroundColor(.secondary)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 32)
                        Spacer()
                    }
                } else {
                    ScrollViewReader { proxy in
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 10) {
                                ForEach(audioManager.liveTranscriptLines) { line in
                                    VStack(alignment: .leading, spacing: 3) {
                                        HStack(spacing: 6) {
                                            Text(line.speaker.isEmpty ? (line.role == "assistant" ? "Polly" : "You") : line.speaker)
                                                .font(.caption2.weight(.bold))
                                                .foregroundColor(line.role == "assistant" ? .cyan : .green)
                                            if !line.isFinal {
                                                Text("LIVE")
                                                    .font(.system(size: 9, weight: .bold))
                                                    .padding(.horizontal, 5)
                                                    .padding(.vertical, 1)
                                                    .background(Color.cyan.opacity(0.2))
                                                    .foregroundColor(.cyan)
                                                    .clipShape(Capsule())
                                            }
                                            Spacer()
                                        }
                                        Text(line.text)
                                            .font(.subheadline)
                                            .foregroundColor(.primary)
                                            .textSelection(.enabled)
                                    }
                                    .padding(10)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(line.role == "assistant" ? Color.cyan.opacity(0.09) : Color.white.opacity(0.06))
                                    .cornerRadius(10)
                                    .id(line.id)
                                }
                            }
                            .padding(14)
                        }
                        .onChange(of: audioManager.liveTranscriptLines.last?.text) { _ in
                            if let lastID = audioManager.liveTranscriptLines.last?.id {
                                withAnimation(.easeOut(duration: 0.18)) {
                                    proxy.scrollTo(lastID, anchor: .bottom)
                                }
                            }
                        }
                    }
                }

                Divider()
                HStack(spacing: 12) {
                    Button {
                        audioManager.setCallMuted(!audioManager.isMuted)
                    } label: {
                        Label(audioManager.isMuted ? "Unmute" : "Mute", systemImage: audioManager.isMuted ? "mic.slash.fill" : "mic.fill")
                            .font(.subheadline.weight(.semibold))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 10)
                            .background(audioManager.isMuted ? Color.orange.opacity(0.25) : Color.white.opacity(0.1))
                            .foregroundColor(audioManager.isMuted ? .orange : .primary)
                            .cornerRadius(10)
                    }
                    .buttonStyle(.plain)

                    Button {
                        audioManager.setCallAudioActive(false)
                        dismiss()
                    } label: {
                        Label("End Call", systemImage: "phone.down.fill")
                            .font(.subheadline.weight(.semibold))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 10)
                            .background(Color.red.opacity(0.85))
                            .foregroundColor(.white)
                            .cornerRadius(10)
                    }
                    .buttonStyle(.plain)
                }
                .padding(12)
                .background(Color(red: 15.0 / 255.0, green: 23.0 / 255.0, blue: 42.0 / 255.0))
            }
            .background(Color(red: 11.0 / 255.0, green: 18.0 / 255.0, blue: 32.0 / 255.0))
            .navigationTitle("Live Transcript")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .preferredColorScheme(.dark)
    }
}
