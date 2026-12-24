import KeepboxCore
import SwiftUI

/// What you can do to photos from grids and the viewer: favorite, albums,
/// comments, delete. Screens hand it callbacks to keep their lists current.
@MainActor
@Observable
final class MediaActions {
    var error: String?
    var addingToAlbum: [MediaAsset]?
    var deleting: [MediaAsset]?
    var deletingForever: [MediaAsset]?
    var commenting: MediaAsset?
    var changed: (MediaAsset) -> Void = { _ in }
    var removed: ([UUID]) -> Void = { _ in }

    func favorite(_ assets: [MediaAsset], _ on: Bool, session: PhotosSession) {
        Task {
            do {
                for var asset in assets where asset.favorite != on {
                    try await session.client.setFavorite(asset.id, on)
                    asset.favorite = on
                    changed(asset)
                }
            } catch {
                self.error = session.message(for: error)
            }
        }
    }

    /// Archived photos leave the timeline but stay in the library (and its albums).
    func archive(_ assets: [MediaAsset], _ on: Bool, session: PhotosSession) {
        Task {
            do {
                for asset in assets { try await session.client.updateAsset(asset.id, archived: on) }
                removed(assets.map(\.id))
            } catch {
                self.error = session.message(for: error)
            }
        }
    }

    func restore(_ assets: [MediaAsset], session: PhotosSession) {
        Task {
            do {
                try await session.client.restoreMedia(assets.map(\.id))
                removed(assets.map(\.id))
            } catch {
                self.error = session.message(for: error)
            }
        }
    }

    func deleteForever(_ assets: [MediaAsset], session: PhotosSession) {
        Task {
            do {
                try await session.client.deleteMediaForever(assets.map(\.id))
                removed(assets.map(\.id))
            } catch {
                self.error = session.message(for: error)
            }
        }
    }

    func delete(_ assets: [MediaAsset], session: PhotosSession) {
        Task {
            do {
                try await session.client.trashMedia(assets.map(\.id))
                removed(assets.map(\.id))
            } catch {
                self.error = session.message(for: error)
            }
        }
    }
}

/// Where a grid is: changes what its menus offer.
enum GridPlace: Equatable {
    case normal, archive, trash, album
}

/// The long-press menu on a photo.
struct AssetMenu: View {
    let asset: MediaAsset
    let actions: MediaActions
    var place: GridPlace = .normal
    /// Open it in the viewer.
    var open: (() -> Void)?
    /// Start selecting, with this one chosen.
    var select: (() -> Void)?
    /// In an album: offer taking it out.
    var removeFromAlbum: (() -> Void)?
    /// In an album: make this its cover.
    var makeCover: (() -> Void)?
    @Environment(PhotosSession.self) private var session

    var body: some View {
        if let open {
            Button("Open", systemImage: "eye", action: open)
            Divider()
        }
        if let select { Button("Select", systemImage: "checkmark.circle", action: select) }
        if place == .trash {
            Button("Restore", systemImage: "arrow.uturn.backward") { actions.restore([asset], session: session) }
            Button("Delete Forever", systemImage: "trash.slash", role: .destructive) { actions.deletingForever = [asset] }
        } else {
            Button(asset.favorite ? "Unfavorite" : "Favorite", systemImage: asset.favorite ? "heart.slash" : "heart") {
                actions.favorite([asset], !asset.favorite, session: session)
            }
            Button("Add to Album…", systemImage: "rectangle.stack.badge.plus") { actions.addingToAlbum = [asset] }
            Button("Comments", systemImage: "bubble.left") { actions.commenting = asset }
            if let removeFromAlbum {
                Button("Remove from Album", systemImage: "rectangle.stack.badge.minus", action: removeFromAlbum)
            }
            if let makeCover {
                Button("Make Album Cover", systemImage: "photo.badge.checkmark", action: makeCover)
            }
            if place == .archive {
                Button("Unarchive", systemImage: "archivebox") { actions.archive([asset], false, session: session) }
            } else {
                Button("Archive", systemImage: "archivebox") { actions.archive([asset], true, session: session) }
            }
            Divider()
            Button("Delete", systemImage: "trash", role: .destructive) { actions.deleting = [asset] }
        }
    }
}

extension View {
    /// The sheets and dialogs behind MediaActions.
    func mediaActionSheets(_ actions: MediaActions) -> some View { modifier(MediaActionSheets(actions: actions)) }
}

private struct MediaActionSheets: ViewModifier {
    @Bindable var actions: MediaActions
    @Environment(PhotosSession.self) private var session

    func body(content: Content) -> some View {
        content
            .sheet(item: Binding(get: { actions.addingToAlbum.map(AssetBatch.init) }, set: { if $0 == nil { actions.addingToAlbum = nil } })) { batch in
                AddToAlbumSheet(assets: batch.assets).presentationDetents([.medium, .large])
            }
            .sheet(item: $actions.commenting) { asset in
                CommentsView(target: .photo(asset.id), title: asset.title ?? asset.originalName ?? "Photo", client: session.client,
                             describe: { session.message(for: $0) })
                    .presentationDetents([.medium, .large])
            }
            .confirmationDialog(
                deleteTitle, isPresented: Binding(get: { actions.deleting != nil }, set: { if !$0 { actions.deleting = nil } }),
                titleVisibility: .visible
            ) {
                Button("Delete", role: .destructive) {
                    if let assets = actions.deleting { actions.delete(assets, session: session) }
                }
            } message: {
                Text("They move to the library’s trash on your server, where they can be restored.")
            }
            .confirmationDialog(
                "Delete \(actions.deletingForever?.count ?? 0) for good?",
                isPresented: Binding(get: { actions.deletingForever != nil }, set: { if !$0 { actions.deletingForever = nil } }),
                titleVisibility: .visible
            ) {
                Button("Delete Forever", role: .destructive) {
                    if let assets = actions.deletingForever { actions.deleteForever(assets, session: session) }
                }
            } message: {
                Text("This can’t be undone.")
            }
            .alert("Something went wrong", isPresented: Binding(get: { actions.error != nil }, set: { if !$0 { actions.error = nil } })) {
                Button("OK", role: .cancel) {}
            } message: { Text(actions.error ?? "") }
    }

    private var deleteTitle: String {
        let count = actions.deleting?.count ?? 0
        return count == 1 ? "Delete this \(actions.deleting?.first?.kind == .video ? "video" : "photo")?" : "Delete \(count) items?"
    }
}

private struct AssetBatch: Identifiable {
    let assets: [MediaAsset]
    var id: String { assets.map(\.id.lower).joined() }
}

/// Choosing an album (or making one) for some photos.
struct AddToAlbumSheet: View {
    let assets: [MediaAsset]
    @Environment(PhotosSession.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var albums: [Album] = []
    @State private var naming = false
    @State private var newTitle = ""
    @State private var error: String?

    /// Albums live in a library: the photos' own.
    private var spaceId: UUID? { assets.first?.spaceId }

    var body: some View {
        NavigationStack {
            List {
                Button("New Album…", systemImage: "plus") { naming = true }
                ForEach(albums.filter { $0.spaceId == spaceId }) { album in
                    Button {
                        add(to: album)
                    } label: {
                        LabeledContent(album.title, value: "\(album.count)")
                    }
                    .tint(.primary)
                }
                if let error { Text(error).foregroundStyle(.red) }
            }
            .navigationTitle(assets.count == 1 ? "Add to Album" : "Add \(assets.count) to Album")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            .alert("New Album", isPresented: $naming) {
                TextField("Title", text: $newTitle)
                Button("Cancel", role: .cancel) {}
                Button("Create") { create() }.disabled(newTitle.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            .task { albums = (try? await session.client.albums()) ?? [] }
        }
    }

    private func add(to album: Album) {
        Task {
            do {
                try await session.client.addToAlbum(album.id, assets.map(\.id))
                dismiss()
            } catch {
                self.error = session.message(for: error)
            }
        }
    }

    private func create() {
        guard let spaceId else { return }
        let title = newTitle.trimmingCharacters(in: .whitespaces)
        Task {
            do {
                try await session.client.createAlbum(title: title, spaceId: spaceId, assetIds: assets.map(\.id))
                dismiss()
            } catch {
                self.error = session.message(for: error)
            }
        }
    }
}
