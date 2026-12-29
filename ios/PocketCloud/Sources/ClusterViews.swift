import SwiftUI

struct ClusterOnboardingView: View {
    @ObservedObject var config: AppConfig
    let relayClient: PocketCloudRelayClient

    @State private var draft: ClusterProfileDraft = ClusterProfileDraft()
    @State private var isTesting = false
    @State private var probeResult: PocketCloudRelayClient.ConnectionProbeResult?

    var body: some View {
        NavigationView {
            Form {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 10) {
                            Image(systemName: "cloud.fill")
                                .font(.title2)
                                .foregroundColor(.accentColor)
                            Text("Connect to Pocket Cloud")
                                .font(.title3.bold())
                        }
                        Text("Enter your cluster subdomain (like work, home, or gobble-group-chip), choose a custom domain, or paste any self-hosted server URL. You can add as many clusters and accounts as you want later.")
                            .font(.subheadline)
                            .foregroundColor(.secondary)
                    }
                    .padding(.vertical, 4)
                }

                ClusterProfileFormContent(draft: $draft)

                Section("Verify & Connect") {
                    ClusterProbeRow(
                        draft: draft,
                        relayClient: relayClient,
                        isTesting: $isTesting,
                        probeResult: $probeResult
                    )

                    Button {
                        let profile = draft.toProfile(existing: nil)
                        config.saveProfile(profile, bearerToken: draft.bearerToken, activate: true)
                    } label: {
                        HStack {
                            Spacer()
                            Label("Connect to Cluster", systemImage: "arrow.right.circle.fill")
                                .font(.headline)
                            Spacer()
                        }
                        .padding(.vertical, 4)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!draft.isValid)
                }
            }
            .navigationTitle("Setup")
            .navigationBarTitleDisplayMode(.inline)
            .onAppear {
                if let pending = config.pendingDeepLinkDraft {
                    draft = pending
                    config.pendingDeepLinkDraft = nil
                }
            }
            .onChange(of: config.pendingDeepLinkDraft) { pending in
                if let pending = pending {
                    draft = pending
                    probeResult = nil
                    config.pendingDeepLinkDraft = nil
                }
            }
            .onChange(of: draft.primaryBaseURL) { _ in
                probeResult = nil
            }
        }
        .navigationViewStyle(.stack)
    }
}

struct ClusterSwitcherSheet: View {
    @ObservedObject var config: AppConfig
    let relayClient: PocketCloudRelayClient
    let onSelectProfile: (ClusterProfile) -> Void
    let onActiveProfileUpdated: (ClusterProfile) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var editorDraft: ClusterProfileDraft?
    @State private var profilePendingDelete: ClusterProfile?

    var body: some View {
        NavigationView {
            List {
                if config.profiles.isEmpty {
                    Section {
                        Text("No clusters saved yet. Add a subdomain, custom domain, or server URL to get started.")
                            .font(.subheadline)
                            .foregroundColor(.secondary)
                    }
                } else {
                    Section("Saved Clusters & Accounts") {
                        ForEach(config.profiles) { profile in
                            let isActive = (config.activeProfile?.id == profile.id)
                            HStack(spacing: 12) {
                                Button {
                                    onSelectProfile(profile)
                                    dismiss()
                                } label: {
                                    HStack(spacing: 12) {
                                        Circle()
                                            .fill(profile.accent.color)
                                            .frame(width: 11, height: 11)

                                        VStack(alignment: .leading, spacing: 3) {
                                            HStack(spacing: 6) {
                                                Text(profile.displayName)
                                                    .font(.body.weight(isActive ? .semibold : .regular))
                                                    .foregroundColor(.primary)
                                                    .lineLimit(1)

                                                if !profile.accountLabel.isEmpty {
                                                    Text(profile.accountLabel)
                                                        .font(.caption2.bold())
                                                        .padding(.horizontal, 6)
                                                        .padding(.vertical, 2)
                                                        .background(profile.accent.color.opacity(0.18))
                                                        .foregroundColor(profile.accent.color)
                                                        .clipShape(Capsule())
                                                        .lineLimit(1)
                                                }

                                                if profile.useFallbackForPortal && !profile.cleanFallbackBaseURL.isEmpty {
                                                    Text("LAN")
                                                        .font(.caption2.bold())
                                                        .padding(.horizontal, 5)
                                                        .padding(.vertical, 2)
                                                        .background(Color.orange.opacity(0.2))
                                                        .foregroundColor(.orange)
                                                        .clipShape(Capsule())
                                                }
                                            }

                                            Text(profile.shortHost)
                                                .font(.system(.caption, design: .monospaced))
                                                .foregroundColor(.secondary)
                                                .lineLimit(1)
                                        }

                                        Spacer()

                                        if isActive {
                                            Image(systemName: "checkmark.circle.fill")
                                                .foregroundColor(.accentColor)
                                        }
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                Menu {
                                    Button {
                                        let token = config.bearerToken(for: profile.id)
                                        editorDraft = ClusterProfileDraft.from(profile: profile, bearerToken: token)
                                    } label: {
                                        Label("Edit", systemImage: "pencil")
                                    }

                                    Button {
                                        editorDraft = config.makeDuplicateAccountDraft(from: profile)
                                    } label: {
                                        Label("Add Another Account Here", systemImage: "person.badge.plus")
                                    }

                                    Divider()

                                    Button(role: .destructive) {
                                        profilePendingDelete = profile
                                    } label: {
                                        Label("Delete", systemImage: "trash")
                                    }
                                } label: {
                                    Image(systemName: "ellipsis.circle")
                                        .font(.title3)
                                        .foregroundColor(.secondary)
                                        .padding(.leading, 4)
                                }
                                .accessibilityLabel("Options for \(profile.displayName)")
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }

                Section {
                    Button {
                        editorDraft = ClusterProfileDraft(accent: nextSuggestedAccent())
                    } label: {
                        Label("Add Cluster or Account", systemImage: "plus.circle.fill")
                            .font(.body.weight(.semibold))
                    }
                } footer: {
                    if #available(iOS 17.0, *) {
                        Text("Each profile uses its own isolated cookies, web storage, and Keychain bearer token so multiple accounts and subdomains stay completely separate.")
                    } else {
                        Text("Each profile stores its own Keychain bearer token and URL settings.")
                    }
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("Clusters & Accounts")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") {
                        dismiss()
                    }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        editorDraft = ClusterProfileDraft(accent: nextSuggestedAccent())
                    } label: {
                        Image(systemName: "plus")
                    }
                    .accessibilityLabel("Add Cluster or Account")
                }
            }
            .sheet(item: $editorDraft) { draft in
                ClusterProfileEditorSheet(
                    initialDraft: draft,
                    config: config,
                    relayClient: relayClient,
                    onSaved: { savedProfile, wasNew in
                        if wasNew {
                            onSelectProfile(savedProfile)
                        } else if config.activeProfile?.id == savedProfile.id {
                            onActiveProfileUpdated(savedProfile)
                        }
                    },
                    onDeleted: { deletedID in
                        if deletedID == config.activeProfile?.id || !config.hasConfiguredProfile {
                            dismiss()
                        }
                    }
                )
            }
            .confirmationDialog(
                "Delete \(profilePendingDelete?.displayName ?? "Cluster")?",
                isPresented: Binding(
                    get: { profilePendingDelete != nil },
                    set: { if !$0 { profilePendingDelete = nil } }
                ),
                titleVisibility: .visible
            ) {
                Button("Delete Cluster", role: .destructive) {
                    if let target = profilePendingDelete {
                        config.deleteProfile(target.id)
                        profilePendingDelete = nil
                        if !config.hasConfiguredProfile {
                            dismiss()
                        }
                    }
                }
                Button("Cancel", role: .cancel) {
                    profilePendingDelete = nil
                }
            } message: {
                Text("This removes the saved profile, its Keychain token, and its isolated session data from this iPhone.")
            }
        }
        .navigationViewStyle(.stack)
    }

    private func nextSuggestedAccent() -> ProfileAccent {
        let all = ProfileAccent.allCases
        return all[config.profiles.count % all.count]
    }
}

struct ClusterProfileEditorSheet: View {
    let initialDraft: ClusterProfileDraft
    @ObservedObject var config: AppConfig
    let relayClient: PocketCloudRelayClient
    var onSaved: ((ClusterProfile, Bool) -> Void)?
    var onDeleted: ((UUID) -> Void)?

    @Environment(\.dismiss) private var dismiss
    @State private var draft: ClusterProfileDraft
    @State private var isTesting = false
    @State private var probeResult: PocketCloudRelayClient.ConnectionProbeResult?
    @State private var sessionClearedMessage: String?
    @State private var showDeleteConfirm = false

    init(
        initialDraft: ClusterProfileDraft,
        config: AppConfig,
        relayClient: PocketCloudRelayClient,
        onSaved: ((ClusterProfile, Bool) -> Void)? = nil,
        onDeleted: ((UUID) -> Void)? = nil
    ) {
        self.initialDraft = initialDraft
        self.config = config
        self.relayClient = relayClient
        self.onSaved = onSaved
        self.onDeleted = onDeleted
        _draft = State(initialValue: initialDraft)
    }

    var body: some View {
        NavigationView {
            Form {
                ClusterProfileFormContent(draft: $draft)

                Section("Connection Check") {
                    ClusterProbeRow(
                        draft: draft,
                        relayClient: relayClient,
                        isTesting: $isTesting,
                        probeResult: $probeResult
                    )
                }

                if let existingID = draft.existingProfileID {
                    Section("Session & Danger Zone") {
                        Button {
                            Task {
                                await config.clearSessionData(for: existingID)
                                await MainActor.run {
                                    sessionClearedMessage = "Session cookies and storage cleared."
                                }
                            }
                        } label: {
                            Label("Clear Session & Sign Out", systemImage: "rectangle.portrait.and.arrow.right")
                        }

                        if let msg = sessionClearedMessage {
                            Text(msg)
                                .font(.caption)
                                .foregroundColor(.secondary)
                        }

                        Button(role: .destructive) {
                            showDeleteConfirm = true
                        } label: {
                            Label("Delete Cluster", systemImage: "trash")
                        }
                    }
                }
            }
            .navigationTitle(draft.isEditing ? "Edit Cluster" : "Add Cluster")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(draft.isEditing ? "Save" : "Add") {
                        let existing = draft.existingProfileID.flatMap { id in
                            config.profiles.first(where: { $0.id == id })
                        }
                        let isNew = (existing == nil)
                        let saved = draft.toProfile(existing: existing)
                        config.saveProfile(saved, bearerToken: draft.bearerToken, activate: isNew || config.activeProfile?.id == saved.id)
                        onSaved?(saved, isNew)
                        dismiss()
                    }
                    .font(.body.bold())
                    .disabled(!draft.isValid)
                }
            }
            .confirmationDialog(
                "Delete \(draft.previewProfile.displayName)?",
                isPresented: $showDeleteConfirm,
                titleVisibility: .visible
            ) {
                Button("Delete Cluster", role: .destructive) {
                    if let existingID = draft.existingProfileID {
                        config.deleteProfile(existingID)
                        onDeleted?(existingID)
                    }
                    dismiss()
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("This removes the saved profile, its Keychain token, and its isolated session data from this iPhone.")
            }
            .onChange(of: draft.primaryBaseURL) { _ in
                probeResult = nil
            }
        }
        .navigationViewStyle(.stack)
    }
}

private struct ClusterProfileFormContent: View {
    @Binding var draft: ClusterProfileDraft
    @State private var showAdvanced = false

    private var previewURL: String {
        draft.primaryBaseURL
    }

    var body: some View {
        Group {
            Section("Server Address") {
                Picker("Connection Mode", selection: $draft.connectionMode) {
                    ForEach(ClusterConnectionMode.allCases) { mode in
                        Text(mode.title).tag(mode)
                    }
                }
                .pickerStyle(.segmented)

                if draft.connectionMode == .subdomain {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Subdomain")
                            .font(.caption)
                            .foregroundColor(.secondary)
                        TextField("e.g. work, home, gobble-group-chip", text: $draft.subdomain)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                            .onChange(of: draft.subdomain) { newValue in
                                handleSmartPaste(newValue)
                            }
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        Text("Base Domain")
                            .font(.caption)
                            .foregroundColor(.secondary)
                        TextField(ClusterProfile.defaultBaseDomain, text: $draft.baseDomain)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                    }
                } else {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Full Server URL")
                            .font(.caption)
                            .foregroundColor(.secondary)
                        TextField("https://cluster.example.com or http://192.0.2.50:8080", text: $draft.customBaseURL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                    }
                }

                VStack(alignment: .leading, spacing: 2) {
                    Text("Resolved URL")
                        .font(.caption2)
                        .foregroundColor(.secondary)
                    Text(previewURL.isEmpty ? "Enter a subdomain or server URL above" : previewURL)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundColor(draft.isValid ? .green : .secondary)
                        .textSelection(.enabled)
                }
                .padding(.vertical, 2)
            }

            Section("Label & Account") {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Profile Name (Optional)")
                        .font(.caption)
                        .foregroundColor(.secondary)
                    TextField("e.g. Home, Work, Gobble Group Chip", text: $draft.name)
                }

                VStack(alignment: .leading, spacing: 4) {
                    Text("Account / User Label (Optional)")
                        .font(.caption)
                        .foregroundColor(.secondary)
                    TextField("e.g. Owner, Alex, Admin", text: $draft.accountLabel)
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text("Color Badge")
                        .font(.caption)
                        .foregroundColor(.secondary)
                    HStack(spacing: 12) {
                        ForEach(ProfileAccent.allCases) { accent in
                            Button {
                                draft.accent = accent
                            } label: {
                                ZStack {
                                    Circle()
                                        .fill(accent.color)
                                        .frame(width: 26, height: 26)
                                    if draft.accent == accent {
                                        Image(systemName: "checkmark")
                                            .font(.caption2.bold())
                                            .foregroundColor(.black.opacity(0.8))
                                    }
                                }
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(accent.displayName)
                        }
                    }
                    .padding(.vertical, 2)
                }
            }

            Section {
                DisclosureGroup("Advanced (LAN Fallback & Token)", isExpanded: $showAdvanced) {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text("Optional LAN Fallback URL")
                                .font(.caption)
                                .foregroundColor(.secondary)
                            Spacer()
                            Button("Fill .local") {
                                draft.fallbackBaseURL = ClusterProfile.suggestedLANFallbackURL
                            }
                            .font(.caption2.bold())
                        }
                        TextField("https://pocket-cloud.local:8443", text: $draft.fallbackBaseURL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                    }
                    .padding(.top, 4)

                    if !draft.cleanFallbackBaseURL.isEmpty {
                        Toggle("Use LAN Fallback for WebViews", isOn: $draft.useFallbackForPortal)
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        Text("Optional Bearer Token (Keychain)")
                            .font(.caption)
                            .foregroundColor(.secondary)
                        SecureField("Leave blank to use signed-in session", text: $draft.bearerToken)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                    .padding(.vertical, 4)
                }
            }
        }
        .onAppear {
            if !draft.fallbackBaseURL.isEmpty || !draft.bearerToken.isEmpty {
                showAdvanced = true
            }
        }
    }

    private func handleSmartPaste(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        let currentDomain = ClusterAddressParser.sanitizeDomain(draft.baseDomain)
        let domainSuffix = currentDomain.isEmpty ? "" : ".\(currentDomain)"
        let lower = trimmed.lowercased()
        let shouldParse = lower.contains("://")
            || lower.contains("/")
            || lower.contains(":")
            || (!domainSuffix.isEmpty && lower.hasSuffix(domainSuffix))

        guard shouldParse,
              let parsed = ClusterAddressParser.parseSmartInput(
                trimmed,
                preferredDomain: currentDomain.isEmpty ? ClusterProfile.defaultBaseDomain : currentDomain
              ) else {
            return
        }

        if parsed.mode == .customURL {
            draft.connectionMode = .customURL
            draft.customBaseURL = parsed.customURL
        } else {
            draft.subdomain = parsed.subdomain
            draft.baseDomain = parsed.domain
        }
    }
}

private struct ClusterProbeRow: View {
    let draft: ClusterProfileDraft
    let relayClient: PocketCloudRelayClient
    @Binding var isTesting: Bool
    @Binding var probeResult: PocketCloudRelayClient.ConnectionProbeResult?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                let targetURL = draft.primaryBaseURL
                let token = draft.bearerToken
                isTesting = true
                probeResult = nil
                Task {
                    let result = await relayClient.probeConnection(baseURL: targetURL, bearerToken: token)
                    await MainActor.run {
                        self.probeResult = result
                        self.isTesting = false
                    }
                }
            } label: {
                HStack(spacing: 8) {
                    if isTesting {
                        ProgressView()
                            .scaleEffect(0.85)
                    } else {
                        Image(systemName: "network")
                    }
                    Text(isTesting ? "Testing..." : "Test Connection")
                }
            }
            .disabled(!draft.isValid || isTesting)

            if let res = probeResult {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: res.reachable ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                        .foregroundColor(res.reachable ? .green : .orange)
                    Text(res.message)
                        .font(.caption)
                        .foregroundColor(res.reachable ? .green : .orange)
                }
            }
        }
    }
}
