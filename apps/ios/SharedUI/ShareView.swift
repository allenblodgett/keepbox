import KeepboxCore
import SwiftUI
import UniformTypeIdentifiers

/// Sharing a file, folder or album: people and groups, and public links (both apps).
struct ShareView: View {
    let target: ShareTarget
    let title: String
    /// What links may allow (albums: viewing only).
    var linkScopes: [PublicLink.Scope] = [.view]
    let client: KeepboxClient
    var describe: (Error) -> String? = { $0.localizedDescription }
    @Environment(\.dismiss) private var dismiss
    @State private var access: [AccessEntry] = []
    @State private var links: [PublicLink] = []
    @State private var policy: SharingPolicy?
    @State private var query = ""
    @State private var results: [Principal] = []
    @State private var newRole: AccessEntry.Role = .viewer
    @State private var creatingLink = false
    @State private var fresh: URL?
    @State private var error: String?
    @FocusState private var searching: Bool

    var body: some View {
        NavigationStack {
            List {
                Section {
                    TextField("Add people or groups", text: $query)
                        .focused($searching)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("sharePeople")
                    if !results.isEmpty {
                        Picker("They can", selection: $newRole) {
                            Text("View").tag(AccessEntry.Role.viewer)
                            Text("Comment").tag(AccessEntry.Role.commenter)
                            Text("Edit").tag(AccessEntry.Role.editor)
                        }
                        ForEach(results) { principal in
                            Button { add(principal) } label: {
                                PrincipalRow(name: principal.name, detail: principal.detail, isGroup: principal.kind == .group)
                            }
                            .tint(.primary)
                        }
                    }
                }

                Section("Who has access") {
                    // Links are listed under Links.
                    ForEach(access.filter { $0.principalType != "link" }) { entry in
                        HStack {
                            PrincipalRow(
                                name: entry.name,
                                detail: entry.isDirectShare ? nil : "Through the space",
                                isGroup: entry.principalType == "group"
                            )
                            Spacer()
                            if entry.isDirectShare {
                                Menu(label(entry.role)) {
                                    ForEach([AccessEntry.Role.viewer, .commenter, .editor], id: \.self) { role in
                                        Button(label(role)) { change(entry, to: role) }
                                    }
                                    Divider()
                                    Button("Remove Access", role: .destructive) { remove(entry) }
                                }
                                .accessibilityIdentifier("role-\(entry.name)")
                            } else {
                                Text(label(entry.role)).foregroundStyle(.secondary)
                            }
                        }
                    }
                }

                if policy?.linksEnabled == true {
                    Section {
                        if let fresh {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(fresh.absoluteString).font(.callout.monospaced()).textSelection(.enabled)
                                    .accessibilityIdentifier("newLink")
                                HStack {
                                    Button("Copy", systemImage: "doc.on.doc") { copyLink(fresh) }
                                    Spacer()
                                    ShareLink(item: fresh) { Label("Send", systemImage: "square.and.arrow.up") }
                                }
                                .buttonStyle(.borderless)
                                Text("Copy it now: the address isn’t shown again.").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        ForEach(links) { link in
                            VStack(alignment: .leading, spacing: 2) {
                                Label(scopeLabel(link.scope), systemImage: link.hasPassword ? "lock" : "link")
                                Text(linkDetail(link)).font(.caption).foregroundStyle(.secondary)
                            }
                            .swipeActions {
                                Button("Turn Off", role: .destructive) { revoke(link) }
                            }
                            .contextMenu { Button("Turn Off Link", systemImage: "link.badge.minus", role: .destructive) { revoke(link) } }
                        }
                        Button("Create a Link", systemImage: "link.badge.plus") { creatingLink = true }
                    } header: {
                        Text("Links")
                    } footer: {
                        Text("Anyone with a link can open it, without an account. Swipe a link to turn it off.")
                    }
                }

                if let error {
                    Section { Label(error, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red) }
                }
            }
            .navigationTitle("Share “\(title)”")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .sheet(isPresented: $creatingLink) {
                NewLinkView(target: target, scopes: linkScopes, policy: policy, client: client, describe: describe) { url in
                    fresh = url
                    Task { await load() }
                }
                .presentationDetents([.medium, .large])
            }
            .task { await load() }
            .task(id: query) {
                let q = query.trimmingCharacters(in: .whitespaces)
                guard q.count >= 2 else { results = []; return }
                try? await Task.sleep(for: .milliseconds(250))
                guard !Task.isCancelled else { return }
                let have = Set(access.map(\.principalId))
                results = ((try? await client.findPrincipals(q)) ?? []).filter { !have.contains($0.id.lower) }
            }
        }
    }

    private func label(_ role: AccessEntry.Role) -> String {
        switch role {
        case .viewer: "Can view"
        case .commenter: "Can comment"
        case .editor: "Can edit"
        case .owner: "Owner"
        }
    }

    private func scopeLabel(_ scope: PublicLink.Scope) -> String {
        switch scope {
        case .view: "Can view"
        case .upload: "Can upload"
        case .edit: "Can edit"
        }
    }

    private func linkDetail(_ link: PublicLink) -> String {
        var parts = ["Opened \(link.accessCount) \(link.accessCount == 1 ? "time" : "times")"]
        if let expires = link.expiresAt { parts.append("until \(expires.formatted(date: .abbreviated, time: .omitted))") }
        if link.hasPassword { parts.append("password") }
        return parts.joined(separator: " · ")
    }

    private func load() async {
        do {
            async let a = client.access(to: target)
            async let l = client.links(for: target)
            async let p = client.sharingPolicy()
            access = try await a
            links = (try? await l) ?? []
            policy = try? await p
        } catch {
            self.error = describe(error)
        }
    }

    private func act(_ work: @escaping () async throws -> Void) {
        Task {
            do {
                try await work()
                error = nil
                await load()
            } catch {
                self.error = describe(error)
            }
        }
    }

    private func add(_ principal: Principal) {
        let role = newRole
        searching = false
        act {
            try await client.share(target, with: principal, role: role)
            query = ""
            results = []
        }
    }

    private func change(_ entry: AccessEntry, to role: AccessEntry.Role) {
        guard let id = UUID(uuidString: entry.principalId) else { return }
        let principal = Principal(kind: entry.principalType == "group" ? .group : .user, id: id, name: entry.name, detail: "")
        act { try await client.share(target, with: principal, role: role) }
    }

    private func remove(_ entry: AccessEntry) {
        guard let grant = entry.grantId else { return }
        act { try await client.removeAccess(grant: grant) }
    }

    private func revoke(_ link: PublicLink) {
        act { try await client.revokeLink(link.id) }
    }
}

private struct PrincipalRow: View {
    let name: String
    let detail: String?
    let isGroup: Bool

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: isGroup ? "person.3.fill" : "person.crop.circle.fill")
                .font(.title2)
                .foregroundStyle(.tint)
                .frame(width: 32)
            VStack(alignment: .leading) {
                Text(name)
                if let detail { Text(detail).font(.caption).foregroundStyle(.secondary) }
            }
        }
    }
}

/// A new public link: what it allows, until when, and an optional password.
private struct NewLinkView: View {
    let target: ShareTarget
    let scopes: [PublicLink.Scope]
    let policy: SharingPolicy?
    let client: KeepboxClient
    let describe: (Error) -> String?
    let created: (URL) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var scope: PublicLink.Scope = .view
    @State private var expires = true
    @State private var until = Date.now.addingTimeInterval(7 * 86_400)
    @State private var password = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                if scopes.count > 1 {
                    Picker("Anyone with the link can", selection: $scope) {
                        ForEach(scopes, id: \.self) { scope in
                            Text(scope == .view ? "View" : scope == .upload ? "Upload" : "Edit").tag(scope)
                        }
                    }
                }
                Section {
                    Toggle("Expires", isOn: $expires)
                        .disabled(policy?.maxDays != nil)
                    if expires || policy?.maxDays != nil {
                        DatePicker("On", selection: $until, in: Date.now...maxDate, displayedComponents: .date)
                    }
                }
                Section {
                    SecureField("Password (optional)", text: $password)
                }
                if let error { Text(error).foregroundStyle(.red) }
            }
            .navigationTitle("New Link")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Create") { create() }.disabled(busy)
                }
            }
            .onAppear {
                if let days = policy?.defaultDays { until = .now.addingTimeInterval(Double(days) * 86_400) }
            }
        }
    }

    private var maxDate: Date {
        policy?.maxDays.map { .now.addingTimeInterval(Double($0) * 86_400) } ?? .now.addingTimeInterval(10 * 365 * 86_400)
    }

    private func create() {
        busy = true
        Task {
            defer { busy = false }
            do {
                let end = Calendar.current.date(bySettingHour: 23, minute: 59, second: 59, of: until)
                let result = try await client.createLink(
                    for: target, scope: scope, expiresAt: expires || policy?.maxDays != nil ? end : nil, password: password
                )
                copyLink(result.url)
                created(result.url)
                dismiss()
            } catch {
                self.error = describe(error)
            }
        }
    }
}

/// A share link opens the shared files for anyone who has it: copied for this
/// device only (not to the person's other devices through Universal Clipboard),
/// and gone from the clipboard after two minutes.
@MainActor
func copyLink(_ url: URL) {
    UIPasteboard.general.setItems(
        [[UTType.url.identifier: url]],
        options: [.localOnly: true, .expirationDate: Date.now.addingTimeInterval(120)]
    )
}
