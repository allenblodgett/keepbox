import AppKit
import KeepboxCore
import KeepboxSync
import SwiftUI

/// Adding something to sync: pick a space (or a folder in it, or one shared
/// with you), then how: on demand or fully offline.
struct AddTargetSheet: View {
    let account: Account
    @Environment(DesktopModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    /// A place on the server: a space, maybe a folder in it.
    struct Place: Hashable {
        var spaceId: UUID
        var spaceName: String
        /// From the space's role; nil for folders shared with you.
        var editable: Bool?
        /// Folders from the top of the space down to the chosen one.
        var trail: [FileNode] = []
        var folderId: UUID? { trail.last?.id }
        var path: String? { trail.isEmpty ? nil : trail.map(\.name).joined(separator: "/") }
        var name: String { trail.last?.name ?? spaceName }
    }

    @State private var place: Place?
    @State private var chosen = false
    @State private var mode = SyncTarget.Mode.onDemand
    /// Full offline: the folder it syncs into (any drive). Empty: ~/Keepbox/<name>.
    @State private var folder: URL?
    @State private var error: String?

    var body: some View {
        VStack(spacing: 0) {
            Group {
                if let place, chosen {
                    howStep(place)
                } else {
                    PlacePicker(account: account, place: $place)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            Divider()
            HStack {
                if let error {
                    Label(error, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red)
                }
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                if chosen {
                    Button("Back") { chosen = false; error = nil }
                    Button("Start Syncing", action: add)
                        .buttonStyle(.borderedProminent)
                        .keyboardShortcut(.defaultAction)
                } else {
                    Button("Next: Where on This Mac…") {
                        guard let place else { return }
                        if let taken = model.targets.overlapping(accountID: account.id, spaceId: place.spaceId, rootId: place.folderId) {
                            error = "\(taken.title) already syncs this."
                            return
                        }
                        error = nil
                        chosen = true
                    }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
                    .disabled(place == nil)
                }
            }
            .padding(16)
        }
        .frame(width: 620, height: 520)
    }

    private func howStep(_ place: Place) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            VStack(alignment: .leading, spacing: 4) {
                Text("How should “\(place.name)” sync?").font(.title2.bold())
                Text(place.path.map { "\(place.spaceName) › \($0)" } ?? place.spaceName)
                    .foregroundStyle(.secondary)
            }
            HStack(spacing: 14) {
                ForEach(SyncTarget.Mode.allCases) { m in
                    ModeCard(mode: m, selected: mode == m) { mode = m }
                }
            }
            VStack(alignment: .leading, spacing: 8) {
                Text("Where on this Mac").font(.headline)
                HStack {
                    if mode == .offline {
                        Image(systemName: "folder.fill").foregroundStyle(.tint)
                        Text(((folder ?? Self.defaultFolder(for: place)).path as NSString).abbreviatingWithTildeInPath)
                            .truncationMode(.middle)
                            .lineLimit(1)
                    } else {
                        Image(systemName: "sidebar.left").foregroundStyle(.secondary)
                        Text("Finder’s sidebar, under Locations").foregroundStyle(.secondary)
                    }
                    Spacer()
                    // Choosing a folder means keeping every file in it: full offline.
                    Button("Choose Folder…", action: chooseFolder)
                }
                .padding(10)
                .background(.quaternary.opacity(0.5), in: .rect(cornerRadius: 8))
                Label(mode == .offline
                      ? "Every file is kept in this folder, on this Mac or an external drive, with Finder’s status badges and the Keepbox icon in Favorites. Anything already in it is uploaded; if a file differs on both sides, both copies are kept."
                      : "Files download when you open them; right-click anything and choose Keep Downloaded to have it offline. To keep everything in a folder of your own (on any drive), choose a folder.",
                      systemImage: mode == .offline ? "checkmark.circle" : "info.circle")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer()
        }
        .padding(24)
    }

    /// ~/Keepbox/<name>: the name is whatever the space's or folder's owner called it, made safe
    /// (a space called ".." must not make the default your home folder).
    static func defaultFolder(for place: Place) -> URL {
        SyncFolders.defaultFolder(named: place.name)
    }

    /// The folder to keep in sync (it's created if needed).
    private func chooseFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.prompt = "Choose"
        panel.message = "Choose the folder to keep \(place?.name ?? "this") in, on any drive"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        error = SyncFolders.unsuitable(url)
        folder = url
        mode = .offline
    }

    private func add() {
        guard let place else { return }
        var target = SyncTarget(
            accountID: account.id,
            spaceId: place.spaceId,
            spaceName: place.spaceName,
            rootId: place.folderId,
            rootPath: place.path,
            mode: mode,
            editable: place.editable
        )
        if mode == .offline {
            let chosen = (folder ?? Self.defaultFolder(for: place)).standardizedFileURL
            // Whatever was picked: never home, a folder holding it, or one macOS or apps use.
            if let why = SyncFolders.unsuitable(chosen) {
                error = why
                return
            }
            // Inside another synced folder would sync the same files twice.
            let path = chosen.path
            if let clash = model.targets.targets.first(where: {
                guard let other = $0.localPath else { return false }
                return path == other || path.hasPrefix(other + "/") || other.hasPrefix(path + "/")
            }) {
                error = "That folder overlaps \(clash.title)."
                return
            }
            do {
                try FileManager.default.createDirectory(at: chosen, withIntermediateDirectories: true)
            } catch {
                self.error = error.localizedDescription
                return
            }
            guard FileManager.default.isWritableFile(atPath: path) else {
                error = SyncError.notWritableMessage(path)
                return
            }
            target.engine = .folder
            target.localPath = path
        }
        model.targets.add(target)
        dismiss()
    }
}

/// One of the two ways to sync, as a big choosable card.
private struct ModeCard: View {
    let mode: SyncTarget.Mode
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Image(systemName: mode.symbol).font(.title).foregroundStyle(.tint)
                    Spacer()
                    Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                        .font(.title3)
                        .foregroundStyle(selected ? AnyShapeStyle(.tint) : AnyShapeStyle(.tertiary))
                }
                Text(mode.title).font(.headline)
                Text(mode.summary)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .padding(16)
            .frame(maxWidth: .infinity, minHeight: 150, alignment: .topLeading)
            .background(.background.secondary, in: .rect(cornerRadius: 12))
            .overlay {
                RoundedRectangle(cornerRadius: 12)
                    .strokeBorder(selected ? AnyShapeStyle(.tint) : AnyShapeStyle(.separator), lineWidth: selected ? 2 : 1)
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }
}

/// Spaces and folders to choose from, like a column of Finder.
private struct PlacePicker: View {
    let account: Account
    @Binding var place: AddTargetSheet.Place?
    @Environment(DesktopModel.self) private var model

    @State private var spaces: [Space] = []
    @State private var shared: [FileNode] = []
    @State private var folders: [FileNode] = []
    @State private var loading = false
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 6) {
                Text("What should sync to this Mac?").font(.title2.bold())
                Text("Pick a space or a folder here; next, choose where it goes on this Mac (any folder, on any drive).")
                    .foregroundStyle(.secondary)
                breadcrumb
            }
            .padding(24)
            .padding(.bottom, -8)
            List {
                if let place {
                    if folders.isEmpty && !loading {
                        Text("No folders in here. You can sync “\(place.name)” itself.")
                            .foregroundStyle(.secondary)
                    }
                    ForEach(folders) { folder in
                        row(FileIcon(name: folder.name, folder: true), folder.name, chevron: true) {
                            self.place?.trail.append(folder)
                        }
                    }
                } else {
                    Section("Spaces") {
                        ForEach(spaces) { space in
                            row(Image(systemName: space.isPersonal ? "person.crop.square.fill" : "person.2.crop.square.stack.fill")
                                    .font(.title2).foregroundStyle(.tint),
                                space.isPersonal ? "\(space.name) (personal)" : space.name, chevron: true) {
                                place = .init(spaceId: space.id, spaceName: space.name, editable: space.canEdit)
                            }
                        }
                    }
                    let sharedFolders = shared.filter(\.isFolder)
                    if !sharedFolders.isEmpty {
                        Section("Shared with you") {
                            ForEach(sharedFolders) { folder in
                                row(FileIcon(name: folder.name, folder: true), folder.name, chevron: true) {
                                    place = .init(spaceId: folder.spaceId, spaceName: "Shared with you", trail: [folder])
                                }
                            }
                        }
                    }
                }
                if let error { Text(error).foregroundStyle(.red) }
            }
            .listStyle(.inset)
            .overlay { if loading { ProgressView() } }
        }
        .task(id: place) { await load() }
    }

    private var breadcrumb: some View {
        HStack(spacing: 4) {
            Button("All spaces") { place = nil }
                .buttonStyle(.link)
                .disabled(place == nil)
            if let place {
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                Button(place.spaceName) { self.place?.trail = [] }
                    .buttonStyle(.link)
                    .disabled(place.trail.isEmpty || place.spaceName == "Shared with you")
                ForEach(Array(place.trail.enumerated()), id: \.element.id) { i, folder in
                    Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                    Button(folder.name) { self.place?.trail = Array(place.trail.prefix(i + 1)) }
                        .buttonStyle(.link)
                        .disabled(i == place.trail.count - 1)
                }
            }
        }
        .lineLimit(1)
    }

    private func row(_ icon: some View, _ title: String, chevron: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                icon.frame(width: 24, height: 24)
                Text(title)
                Spacer()
                if chevron { Image(systemName: "chevron.right").foregroundStyle(.tertiary) }
            }
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .padding(.vertical, 3)
    }

    private func load() async {
        guard let client = model.accounts.client(for: account) else { return }
        loading = true
        defer { loading = false }
        do {
            if let place {
                folders = try await client.list(spaceId: place.spaceId, folderId: place.folderId).filter(\.isFolder)
            } else {
                async let s = client.spaces()
                async let w = client.sharedWithMe()
                (spaces, shared) = try await (s, w)
            }
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }
}
