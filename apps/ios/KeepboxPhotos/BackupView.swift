import KeepboxCore
import Photos
import SwiftUI

/// Backup: on/off, what's happening, and the rules it follows.
struct BackupView: View {
    @Environment(PhotosSession.self) private var session
    @State private var backup = Backup.shared

    var body: some View {
        Form {
            Section {
                Toggle("Back up this iPhone", isOn: Binding(get: { backup.enabled }, set: { turn($0) }))
                    .accessibilityIdentifier("backupToggle")
            } footer: {
                Text("Photos and videos go into your library on \(session.account.serverName), as originals. Ones already there are skipped, so nothing is uploaded twice.")
            }

            if backup.authorization == .denied || backup.authorization == .restricted {
                Section {
                    Label("Keepbox Photos can’t see your photos. Allow access in Settings → Apps → Keepbox Photos → Photos.", systemImage: "exclamationmark.triangle")
                    Button("Open Settings") { UIApplication.shared.open(URL(string: UIApplication.openSettingsURLString)!) }
                }
            } else if backup.authorization == .limited {
                Section {
                    Label("Only the photos you selected are backed up. Allow Full Access in Settings to back up everything.", systemImage: "info.circle")
                }
            }

            if backup.enabled {
                Section("Status") {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(status).accessibilityIdentifier("backupStatus")
                        if backup.total > 0 {
                            ProgressView(value: Double(backup.done), total: Double(max(backup.total, 1)))
                            Text("\(backup.done.formatted()) of \(backup.total.formatted()) backed up")
                                .font(.caption).foregroundStyle(.secondary)
                                .accessibilityIdentifier("backupCount")
                        }
                        ForEach(backup.transfers) { transfer in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(transfer.name).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                                ProgressView(value: transfer.fraction).tint(.secondary)
                            }
                            .accessibilityElement(children: .combine)
                        }
                        if backup.skippedErrors > 0 {
                            Text("\(backup.skippedErrors) couldn’t be uploaded this time; they’ll be tried again.")
                                .font(.caption).foregroundStyle(.orange)
                        }
                    }
                    if !backup.isRunning {
                        Button("Back Up Now") { backup.start(account: session.account, client: session.client) }
                    }
                }
                Section {
                    Toggle("Use cellular data", isOn: $backup.allowCellular)
                    Toggle("Include videos", isOn: $backup.includeVideos)
                } footer: {
                    Text("Backup pauses in Low Power Mode and continues in the background when it can.")
                }
            }
            StorageSection()
        }
        .navigationTitle("Backup")
    }

    private var status: String {
        switch backup.phase {
        case .idle: backup.lastFinished.map { "Last backed up \($0.formatted(.relative(presentation: .named)))" } ?? "Ready"
        case .preparing: "Looking for new photos…"
        case .uploading:
            switch backup.transfers.count {
            case 0: "Uploading…"
            case 1: "Uploading \(backup.transfers[0].name)"
            case let count: "Uploading \(count) at a time"
            }
        case .waiting(let why): why
        case .finished: "Up to date"
        case .failed(let message): message
        }
    }

    private func turn(_ on: Bool) {
        backup.enabled = on
        guard on else {
            backup.stop()
            return
        }
        Task {
            if backup.authorization == .notDetermined { await backup.requestAccess() }
            backup.start(account: session.account, client: session.client)
        }
    }
}

/// What the app keeps on this device to show your library quickly, and clearing it.
/// Nothing here is your only copy: it all loads again from the server.
private struct StorageSection: View {
    @State private var originals: Int64?
    @State private var renditions: Int64?
    @State private var clearing: Part?

    enum Part: Identifiable {
        case originals, renditions
        var id: Self { self }
    }

    var body: some View {
        Section {
            row("Full-resolution photos", originals, .originals)
            row("Thumbnails and previews", renditions, .renditions)
        } header: {
            Text("On this \(UIDevice.current.model)")
        } footer: {
            Text("Kept so your library shows quickly. Full-resolution photos keep the \(format(OriginalImages.limit)) you viewed most recently; thumbnails and previews up to \(format(MediaImages.limit)). Clearing doesn’t remove anything from the server.")
        }
        .task { await measure() }
        .confirmationDialog(clearing == .originals ? "Clear full-resolution photos?" : "Clear thumbnails and previews?",
                            isPresented: Binding(get: { clearing != nil }, set: { if !$0 { clearing = nil } }),
                            titleVisibility: .visible, presenting: clearing) { part in
            Button("Clear", role: .destructive) {
                if part == .originals { OriginalImages.shared.clear() } else { MediaImages.shared.clear() }
                Task { await measure() }
            }
        }
    }

    private func row(_ title: String, _ size: Int64?, _ part: Part) -> some View {
        HStack {
            LabeledContent(title) {
                if let size { Text(size == 0 ? "None" : format(size)) } else { ProgressView() }
            }
            Button("Clear") { clearing = part }
                .buttonStyle(.borderless)
                .disabled((size ?? 0) == 0)
        }
        .accessibilityIdentifier("storage-\(part)")
    }

    private func format(_ bytes: Int64) -> String { ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file) }

    private func measure() async {
        let (o, r) = await Task.detached(priority: .utility) {
            (CacheFolder.size(OriginalImages.directory), CacheFolder.size(MediaImages.directory))
        }.value
        originals = o
        renditions = r
    }
}
