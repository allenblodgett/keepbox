import AVKit
import KeepboxCore
import PhotosUI
import QuickLook
import SwiftUI

/// What the item views share: which dialog is open, what's downloading.
@MainActor
@Observable
final class ItemActions {
    var canEdit: Bool?
    var error: String?
    var downloading: UUID?
    var previewURL: URL?
    /// A video playing, streamed from the server.
    var streaming: FileNode?
    var shareURLs: [URL] = []
    var renaming: FileNode?
    var moving: NodeBatch?
    var sharing: FileNode?
    var commenting: FileNode?
    /// Search results: the menu offers "Show in Folder", which opens this.
    var canReveal = false
    var revealing: Location?
    /// "Add to Photos" open for these folders, photos and videos.
    var addingToPhotos: NodeBatch?
    /// Choosing several items: taps tick them, and the bottom bar acts on them all.
    var canSelect = false
    var selecting = false
    var selection: Set<UUID> = []
    /// Comments per item in the list shown (unread ones stand out).
    var commentCounts: [UUID: CommentCount] = [:]
    var creatingFolder = false
    var newName = ""
    var pickingPhotos = false
    var importingFiles = false
    var photoSelection: [PhotosPickerItem] = []

    /// Folders open; videos stream; other files download (once) and show in Quick Look.
    func open(_ node: FileNode, session: Session) {
        if let copy = session.offline.copy(of: node.id) {
            previewURL = copy // kept offline: no waiting, and no connection needed
            return
        }
        if node.isStreamableVideo {
            streaming = node
            return
        }
        Task { if let url = await local(node, session: session) { previewURL = url } }
    }

    /// Opens the folder an item is in, scrolled to it.
    func reveal(_ node: FileNode, session: Session) {
        Task {
            do {
                async let info = session.client.info(node.id)
                let spaces = (try? await session.client.spaces()) ?? []
                let ancestors = try await info.ancestors
                let space = spaces.first { $0.id == node.spaceId }
                let title: String
                if let parent = node.parentId {
                    // Shared with you on its own: the folder around it isn't yours to open.
                    guard let folder = ancestors.last, folder.id == parent else {
                        error = "The folder “\(node.name)” is in isn’t shared with you. Find it under Shared."
                        return
                    }
                    title = folder.name
                } else if let space {
                    title = space.isPersonal ? "My files" : space.name
                } else {
                    error = "The folder “\(node.name)” is in isn’t shared with you. Find it under Shared."
                    return
                }
                revealing = Location(spaceId: node.spaceId, folderId: node.parentId, title: title,
                                     canEdit: space?.canEdit, reveal: node.id)
            } catch {
                self.error = session.message(for: error)
            }
        }
    }

    func share(_ nodes: [FileNode], session: Session) {
        Task {
            var urls: [URL] = []
            for node in nodes {
                guard let url = await local(node, session: session) else { return }
                urls.append(url)
            }
            shareURLs = urls
        }
    }

    func startSelecting(_ first: FileNode? = nil) {
        selection = first.map { [$0.id] } ?? []
        selecting = true
    }

    func stopSelecting() {
        selecting = false
        selection = []
    }

    func toggle(_ node: FileNode) {
        if selection.contains(node.id) { selection.remove(node.id) } else { selection.insert(node.id) }
    }

    private func local(_ node: FileNode, session: Session) async -> URL? {
        if let copy = session.offline.copy(of: node.id) { return copy }
        downloading = node.id
        defer { downloading = nil }
        do {
            return try await Downloads.fetch(node, account: session.account, client: session.client, transfers: session.transfers)
        } catch {
            self.error = session.message(for: error)
            return nil
        }
    }
}

struct ItemRow: View {
    let node: FileNode
    var showsPath = false
    @Environment(Session.self) private var session
    @Environment(ItemActions.self) private var actions: ItemActions?

    var body: some View {
        if actions?.selecting == true {
            // The list ticks rows itself while selecting.
            label.accessibilityIdentifier(node.name)
        } else {
            row
        }
    }

    private var row: some View {
        Group {
            if node.isFolder {
                NavigationLink(value: Location(spaceId: node.spaceId, folderId: node.id, title: node.name, canEdit: actions?.canEdit)) {
                    label
                }
            } else {
                Button { actions?.open(node, session: session) } label: { label }
                    .tint(.primary)
            }
        }
        .contextMenu { ItemMenu(node: node) }
        .swipeActions(edge: .trailing) {
            if actions?.canEdit != false {
                Button("Trash", systemImage: "trash", role: .destructive) { trash() }
            }
        }
        .accessibilityIdentifier(node.name)
    }

    private var label: some View {
        HStack(spacing: 12) {
            FileThumbnail(node: node, size: 36)
            VStack(alignment: .leading, spacing: 2) {
                Text(node.name).lineLimit(1)
                Text(node.subtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            if let count = actions?.commentCounts[node.id], count.total > 0 {
                Button { actions?.commenting = node } label: {
                    Label("\(count.total)", systemImage: count.unread > 0 ? "bubble.left.fill" : "bubble.left")
                        .font(.caption)
                        .foregroundStyle(count.unread > 0 ? Color.accentColor : .secondary)
                }
                .buttonStyle(.borderless)
                .accessibilityLabel(count.unread > 0 ? "\(count.unread) unread \(count.unread == 1 ? "comment" : "comments")" : "\(count.total) \(count.total == 1 ? "comment" : "comments")")
            }
            if actions?.downloading == node.id || session.offline.fetching.contains(node.id) {
                ProgressView()
            } else if session.offline.isKept(node.id) {
                Image(systemName: "arrow.down.circle.fill")
                    .foregroundStyle(.secondary)
                    .accessibilityLabel("Kept offline")
            }
        }
        .contentShape(.rect)
    }

    private func trash() {
        Task {
            do {
                try await session.client.trash(node.id)
                NotificationCenter.default.post(name: .cloudFilesChanged, object: nil)
            } catch {
                actions?.error = session.message(for: error)
            }
        }
    }
}

struct ItemTile: View {
    let node: FileNode
    @Environment(Session.self) private var session
    @Environment(ItemActions.self) private var actions: ItemActions?

    var body: some View {
        if let actions, actions.selecting {
            let selected = actions.selection.contains(node.id)
            Button { actions.toggle(node) } label: { tile }
                .buttonStyle(.plain)
                .overlay(alignment: .topTrailing) {
                    Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                        .font(.title3)
                        .symbolRenderingMode(.palette)
                        .foregroundStyle(Color.white, selected ? Color.accentColor : Color.black.opacity(0.25))
                        .shadow(radius: 1)
                        .padding(6)
                }
                .accessibilityIdentifier(node.name)
                .accessibilityAddTraits(selected ? .isSelected : [])
        } else {
            Group {
                if node.isFolder {
                    NavigationLink(value: Location(spaceId: node.spaceId, folderId: node.id, title: node.name, canEdit: actions?.canEdit)) { tile }
                } else {
                    Button { actions?.open(node, session: session) } label: { tile }
                }
            }
            .buttonStyle(.plain)
            .contextMenu { ItemMenu(node: node) }
            .accessibilityIdentifier(node.name)
        }
    }

    private var tile: some View {
        VStack(spacing: 6) {
            ZStack {
                RoundedRectangle(cornerRadius: 14).fill(.fill.tertiary)
                GeometryReader { geometry in
                    // Photos and document pages fill the tile; icons sit in the middle.
                    ThumbnailOrIcon(node: node, side: geometry.size.width)
                }
                if actions?.downloading == node.id { ProgressView() }
            }
            .aspectRatio(1, contentMode: .fit)
            .clipShape(.rect(cornerRadius: 14))
            Text(node.name)
                .font(.caption)
                .lineLimit(2)
                .multilineTextAlignment(.center)
        }
    }
}

/// The long-press menu.
struct ItemMenu: View {
    let node: FileNode
    @Environment(Session.self) private var session
    @Environment(ItemActions.self) private var actions: ItemActions?

    var body: some View {
        if let actions {
            if actions.canReveal {
                Button("Show in Folder", systemImage: "folder") { actions.reveal(node, session: session) }
            }
            if !node.isFolder {
                Button("Open", systemImage: "eye") { actions.open(node, session: session) }
            }
            if actions.canReveal { Divider() }
            if actions.canEdit != false {
                Button("Share…", systemImage: "person.crop.circle.badge.plus") { actions.sharing = node }
            }
            Button("Comments", systemImage: "bubble.left") { actions.commenting = node }
            if !node.isFolder {
                Button("Send a Copy…", systemImage: "square.and.arrow.up") { actions.share([node], session: session) }
            }
            if !node.isFolder {
                if session.offline.isKept(node.id) {
                    Button("Remove Offline Copy", systemImage: "arrow.down.circle.dotted") { session.offline.remove(node.id) }
                } else {
                    Button("Keep Offline", systemImage: "arrow.down.circle") {
                        Task {
                            do { try await session.offline.keep(node, client: session.client) }
                            catch { actions.error = session.message(for: error) }
                        }
                    }
                }
            }
            if node.canAddToPhotos {
                Button("Add to Photos…", systemImage: "photo.on.rectangle.angled") { actions.addingToPhotos = NodeBatch([node]) }
            }
            if actions.canSelect {
                Button("Select", systemImage: "checkmark.circle") { actions.startSelecting(node) }
            }
            if actions.canEdit != false {
                if node.isZip {
                    Button("Extract Here", systemImage: "doc.zipper") {
                        Task {
                            do {
                                try await session.extractions.start(node, client: session.client) {
                                    NotificationCenter.default.post(name: .cloudFilesChanged, object: nil)
                                    ProviderDomains.refresh(session.account)
                                }
                            } catch {
                                actions.error = session.message(for: error)
                            }
                        }
                    }
                }
                Divider()
                Button("Rename…", systemImage: "pencil") {
                    actions.newName = node.name
                    actions.renaming = node
                }
                Button("Move…", systemImage: "folder") { actions.moving = NodeBatch([node]) }
                Divider()
                Button("Move to Trash", systemImage: "trash", role: .destructive) {
                    Task {
                        do {
                            try await session.client.trash(node.id)
                            NotificationCenter.default.post(name: .cloudFilesChanged, object: nil)
                        } catch {
                            actions.error = session.message(for: error)
                        }
                    }
                }
            }
        }
    }
}

extension Notification.Name {
    /// Something changed: lists reload.
    static let cloudFilesChanged = Notification.Name("cloudFilesChanged")
}

extension View {
    /// The dialogs behind item actions: new folder, rename, move, preview, share, uploads, errors.
    func itemActionSheets(actions: ItemActions, location: Location?, reload: @escaping () async -> Void) -> some View {
        modifier(ItemActionSheets(actions: actions, location: location, reload: reload))
    }
}

private struct ItemActionSheets: ViewModifier {
    @Bindable var actions: ItemActions
    let location: Location?
    let reload: () async -> Void
    @Environment(Session.self) private var session

    func body(content: Content) -> some View {
        content
            .alert("New Folder", isPresented: $actions.creatingFolder) {
                TextField("Name", text: $actions.newName)
                Button("Cancel", role: .cancel) {}
                Button("Create") { run { client in
                    guard let location else { return }
                    _ = try await client.createFolder(name: actions.newName.trimmed, spaceId: location.spaceId, parentId: location.folderId)
                } }
                .disabled(actions.newName.trimmed.isEmpty)
            }
            .alert("Rename", isPresented: Binding(get: { actions.renaming != nil }, set: { if !$0 { actions.renaming = nil } })) {
                TextField("Name", text: $actions.newName)
                Button("Cancel", role: .cancel) {}
                Button("Rename") {
                    guard let node = actions.renaming else { return }
                    run { client in _ = try await client.rename(node.id, to: actions.newName.trimmed) }
                }
                .disabled(actions.newName.trimmed.isEmpty)
            }
            .alert("Something went wrong", isPresented: Binding(get: { actions.error != nil }, set: { if !$0 { actions.error = nil } })) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(actions.error ?? "")
            }
            .quickLookPreview($actions.previewURL)
            .fullScreenCover(item: $actions.streaming) { node in
                StreamingVideo(node: node)
            }
            .sheet(item: Binding(get: { actions.shareURLs.isEmpty ? nil : SharedURLs(urls: actions.shareURLs) },
                                 set: { actions.shareURLs = $0?.urls ?? [] })) { item in
                ShareSheet(urls: item.urls).presentationDetents([.medium, .large])
            }
            .sheet(item: $actions.sharing) { node in
                ShareView(target: .file(node.id), title: node.name, linkScopes: node.isFolder ? [.view, .upload] : [.view, .edit],
                          client: session.client, describe: { session.message(for: $0) })
            }
            .sheet(item: $actions.commenting, onDismiss: { NotificationCenter.default.post(name: .cloudFilesChanged, object: nil) }) { node in
                CommentsView(target: .file(node.id), title: node.name, client: session.client, describe: { session.message(for: $0) })
                    .presentationDetents([.medium, .large])
            }
            .sheet(item: $actions.addingToPhotos) { batch in
                AddToPhotosSheet(nodes: batch.nodes).presentationDetents([.medium, .large])
            }
            .sheet(item: $actions.moving) { batch in
                MoveSheet(nodes: batch.nodes) { target in
                    run { client in
                        for node in batch.nodes { _ = try await client.move(node.id, to: target) }
                    }
                }
            }
            .photosPicker(isPresented: $actions.pickingPhotos, selection: $actions.photoSelection, matching: .any(of: [.images, .videos]), preferredItemEncoding: .current)
            .onChange(of: actions.photoSelection) { _, picked in
                guard !picked.isEmpty, let location else { return }
                actions.photoSelection = []
                for item in picked {
                    Task {
                        do {
                            guard let file = try await item.loadTransferable(type: PickedFile.self) else { return }
                            enqueue(file.url, in: location)
                        } catch {
                            actions.error = error.localizedDescription
                        }
                    }
                }
            }
            .fileImporter(isPresented: $actions.importingFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
                guard let location, case .success(let urls) = result else { return }
                for url in urls {
                    let scoped = url.startAccessingSecurityScopedResource()
                    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                    do { enqueue(try PickedFile.copyToTemporary(url), in: location) } catch { actions.error = error.localizedDescription }
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: .cloudFilesChanged)) { _ in
                Task { await reload() }
            }
    }

    private func enqueue(_ file: URL, in location: Location) {
        session.uploads.add(
            file: file,
            name: file.lastPathComponent,
            folder: location.title,
            to: .init(spaceId: location.spaceId, parentId: location.folderId),
            client: session.client
        ) {
            NotificationCenter.default.post(name: .cloudFilesChanged, object: nil)
        }
    }

    private func run(_ work: @escaping (KeepboxClient) async throws -> Void) {
        Task {
            do {
                try await work(session.client)
                NotificationCenter.default.post(name: .cloudFilesChanged, object: nil)
            } catch {
                actions.error = session.message(for: error)
            }
        }
    }
}

/// Items an action works on: one from a long press, or several selected.
struct NodeBatch: Identifiable {
    let nodes: [FileNode]
    init(_ nodes: [FileNode]) { self.nodes = nodes }
    var id: [UUID] { nodes.map(\.id) }
}

struct SharedURLs: Identifiable {
    let urls: [URL]
    var id: [URL] { urls }
}

struct ShareSheet: UIViewControllerRepresentable {
    let urls: [URL]
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: urls, applicationActivities: nil)
    }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}

private struct ThumbnailOrIcon: View {
    let node: FileNode
    let side: CGFloat
    @Environment(Session.self) private var session
    @State private var image: UIImage?

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).resizable().scaledToFill().frame(width: side, height: side).clipped()
            } else {
                FileIcon(node: node, size: 44).frame(width: side, height: side)
            }
        }
        .task(id: node.currentVersionId) {
            image = Thumbnails.shared.cached(node)
            if image == nil { image = await Thumbnails.shared.image(for: node, client: session.client) }
        }
    }
}

/// A video played straight from the server: it starts once the first seconds
/// arrive and seeks with range requests, rather than downloading it all first.
/// Done and AirPlay stay in the bar; a tap shows or hides them with the controls.
struct StreamingVideo: View {
    let node: FileNode
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var stream = StreamPlayer()
    @State private var chrome = true

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()
                if stream.external { PlayingOnTV() } else { PlayerSurface(player: stream.player).ignoresSafeArea() }
                if chrome { StreamControls(model: stream).transition(.opacity) }
            }
            .contentShape(.rect)
            .onTapGesture { withAnimation { chrome.toggle() } }
            .accessibilityElement(children: .contain)
                .accessibilityIdentifier("videoPlayer")
            .navigationTitle(node.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(chrome ? .visible : .hidden, for: .navigationBar)
            .toolbarBackground(.hidden, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    AirPlayButton().frame(width: 32, height: 32)
                }
            }
        }
        .preferredColorScheme(.dark)
        .task {
            let client = session.client
            let id = node.id
            await stream.start(link: { try await client.playbackLink(file: id) },
                               fallback: client.contentURL(id), headers: client.authorizationHeader)
        }
        .onDisappear { stream.stop() }
    }
}
