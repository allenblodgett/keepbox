import KeepboxCore
import SwiftUI

/// What this app keeps on the device, and clearing it: files kept offline, files
/// opened recently, copies made through Apple's Files app, and thumbnails.
/// Works with no connection, so kept files can still be opened.
struct StorageView: View {
    @Environment(Session.self) private var session
    @State private var actions = ItemActions()
    @State private var usage: Usage?
    @State private var clearing: Part?
    @State private var note: String?

    struct Usage {
        var kept: Int64
        var recent: (count: Int, size: Int64)
        /// Nil when the system won't say.
        var filesApp: Int64?
        var thumbnails: Int64
        /// Everything else in the app's own storage (temporary files, system caches).
        var other: Int64
        var total: Int64 { kept + recent.size + (filesApp ?? 0) + thumbnails + other }
    }

    enum Part: Identifiable {
        case kept, recent, filesApp, thumbnails, other
        var id: Self { self }
    }

    var body: some View {
        List {
            Section {
                LabeledContent("Used on this \(UIDevice.current.model)") {
                    if let usage { Text(Storage.format(usage.total)) } else { ProgressView() }
                }
                .accessibilityIdentifier("storageTotal")
            }

            Section {
                let kept = session.offline.sorted
                if kept.isEmpty {
                    Text("No files kept offline").foregroundStyle(.secondary)
                }
                ForEach(kept) { node in
                    Button { actions.open(node, session: session) } label: {
                        HStack(spacing: 12) {
                            FileThumbnail(node: node, size: 36)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(node.name).lineLimit(1)
                                Text(node.size.map { Storage.format($0) } ?? "")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if session.offline.fetching.contains(node.id) { ProgressView() }
                        }
                        .contentShape(.rect)
                    }
                    .tint(.primary)
                    .accessibilityIdentifier("kept-\(node.name)")
                    .swipeActions {
                        Button("Remove", systemImage: "arrow.down.circle.dotted", role: .destructive) {
                            session.offline.remove(node.id)
                            Task { await measure() }
                        }
                    }
                    .contextMenu {
                        Button("Remove Offline Copy", systemImage: "arrow.down.circle.dotted", role: .destructive) {
                            session.offline.remove(node.id)
                            Task { await measure() }
                        }
                    }
                }
                if !kept.isEmpty {
                    Button("Remove All", role: .destructive) { clearing = .kept }
                }
            } header: {
                Text("Kept Offline")
            } footer: {
                Text("These open without a connection and update when they change. To add one, choose Keep Offline in a file’s menu.")
            }

            part(.recent, "Recently Opened", count: usage?.recent.count, size: usage?.recent.size, button: "Clear",
                 footer: "Files you’ve opened, so they open quickly next time. Up to \(Storage.format(Downloads.limit)); the oldest go first.")
            part(.filesApp, "In the Files App", count: nil, size: usage.map { $0.filesApp ?? -1 }, button: "Remove Downloads",
                 footer: "Downloaded when opened from \(session.account.serverName) in Apple’s Files app. They stay listed there and download again when opened.")
            part(.thumbnails, "Thumbnails", count: nil, size: usage?.thumbnails, button: "Clear",
                 footer: "Small previews in lists. They load again as needed.")
            part(.other, "Other", count: nil, size: usage?.other, button: "Clear",
                 footer: "Temporary files, such as copies left by uploads that didn’t finish.")
        }
        .navigationTitle("Offline & Storage")
        .environment(actions)
        .itemActionSheets(actions: actions, location: nil, reload: {})
        .refreshable { await measure() }
        .task { await measure() }
        .confirmationDialog(title(clearing), isPresented: Binding(get: { clearing != nil }, set: { if !$0 { clearing = nil } }),
                            titleVisibility: .visible, presenting: clearing) { part in
            Button(part == .kept ? "Remove All" : part == .filesApp ? "Remove Downloads" : "Clear", role: .destructive) {
                Task { await clear(part) }
            }
        } message: { part in
            Text(part == .kept ? "They stay on the server; you’ll need a connection to open them." : "Nothing is deleted from the server.")
        }
        .alert("Some files stayed", isPresented: Binding(get: { note != nil }, set: { if !$0 { note = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(note ?? "") }
        .onAppear { actions.canEdit = false }
    }

    private func part(_ part: Part, _ title: String, count: Int?, size: Int64?, button: String, footer: String) -> some View {
        Section {
            LabeledContent(title) {
                if let size {
                    Text(size < 0 ? "Unknown" : size == 0 ? "None" : (count.map { "\($0) \($0 == 1 ? "file" : "files") · " } ?? "") + Storage.format(size))
                } else {
                    ProgressView()
                }
            }
            .accessibilityIdentifier("storage-\(part)")
            Button(button, role: .destructive) { clearing = part }
                // The Files app's copies can't always be measured: always offer it.
                .disabled(part != .filesApp && (size ?? 0) == 0)
        } footer: {
            Text(footer)
        }
    }

    private func title(_ part: Part?) -> String {
        switch part {
        case .kept: "Remove all offline copies?"
        case .recent: "Clear recently opened files?"
        case .filesApp: "Remove downloads made in the Files app?"
        case .thumbnails: "Clear thumbnails?"
        case .other: "Clear temporary files?"
        case nil: ""
        }
    }

    private func clear(_ part: Part) async {
        switch part {
        case .kept: session.offline.removeAll()
        case .recent: Downloads.clear(session.account)
        case .thumbnails: Thumbnails.shared.clear()
        case .other: AppTemporaryFiles.clear(keepingUploads: session.uploads.holdsFiles)
        case .filesApp:
            note = await FilesAppCopies.removeAll(session.account)
        }
        await measure()
    }

    private func measure() async {
        let account = session.account
        let kept = session.offline.size
        let filesApp = await FilesAppCopies.size(account)
        let (recent, thumbnails, everything) = await Task.detached(priority: .userInitiated) {
            (Downloads.usage(account), Storage.size(of: Thumbnails.directory), Storage.size(of: URL.homeDirectory))
        }.value
        usage = Usage(
            kept: kept, recent: recent, filesApp: filesApp, thumbnails: thumbnails,
            other: max(0, everything - kept - recent.size - thumbnails)
        )
    }
}

/// Temporary files: copies made for uploads, and what the system caches for the app.
enum AppTemporaryFiles {
    /// While uploads run, their copies in tmp stay.
    static func clear(keepingUploads: Bool) {
        if !keepingUploads { removeContents(of: .temporaryDirectory, except: []) }
        removeContents(of: .cachesDirectory, except: [Downloads.root.lastPathComponent, Thumbnails.directory.lastPathComponent])
    }

    /// Copies left by uploads that never finished (the app was closed): gone after a day.
    static func removeStale() {
        let old = Date.now.addingTimeInterval(-86_400)
        for entry in Storage.entries(in: .temporaryDirectory) where entry.modified < old {
            try? FileManager.default.removeItem(at: entry.url)
        }
    }

    private static func removeContents(of folder: URL, except kept: Set<String>) {
        for url in (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
        where !kept.contains(url.lastPathComponent) {
            try? FileManager.default.removeItem(at: url)
        }
    }
}
