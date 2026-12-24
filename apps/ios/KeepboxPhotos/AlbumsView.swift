import KeepboxCore
import SwiftUI

/// Albums, and the library's other sections (as on the web).
struct AlbumsView: View {
    @Environment(PhotosSession.self) private var session
    @State private var albums: [Album] = []
    @State private var loaded = false
    @State private var naming = false
    @State private var newTitle = ""
    @State private var error: String?

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                section("Favorites", "heart.fill") { TimelineView(title: "Favorites", filter: .favorites) }
                section("Places", "mappin.and.ellipse") { PlacesView() }
                section("Archive", "archivebox") { TimelineView(title: "Archive", filter: .archive) }
                section("Duplicates", "square.on.square") { DuplicatesView() }
                section("Trash", "trash") { TimelineView(title: "Trash", filter: .trash) }
            }
            .background(.fill.tertiary, in: .rect(cornerRadius: 14))
            .padding(.horizontal)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: 14)], spacing: 18) {
                ForEach(albums) { album in
                    NavigationLink(value: album) { AlbumCard(album: album) }
                        .buttonStyle(.plain)
                }
            }
            .padding()
            if loaded && albums.isEmpty {
                ContentUnavailableView("No albums yet", systemImage: "rectangle.stack", description: Text("Tap + to make one, or add photos from the Library."))
            }
        }
        .overlay { if !loaded { ProgressView() } }
        .navigationTitle("Albums")
        // The list reloads when you come back (.task below).
        .navigationDestination(for: Album.self) { album in AlbumView(album: album) }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("New Album", systemImage: "plus") {
                    newTitle = ""
                    naming = true
                }
            }
        }
        .alert("New Album", isPresented: $naming) {
            TextField("Title", text: $newTitle)
            Button("Cancel", role: .cancel) {}
            Button("Create") { create() }.disabled(newTitle.trimmingCharacters(in: .whitespaces).isEmpty)
        }
        .alert("Something went wrong", isPresented: Binding(get: { error != nil }, set: { if !$0 { error = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(error ?? "") }
        .refreshable { await load() }
        .task { await load() }
    }

    private func section<Destination: View>(_ title: String, _ icon: String, @ViewBuilder destination: @escaping () -> Destination) -> some View {
        NavigationLink(destination: destination) {
            HStack {
                Label(title, systemImage: icon)
                Spacer()
                Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(.tertiary)
            }
            .padding()
            .contentShape(.rect)
        }
        .tint(.primary)
    }

    private func load() async {
        albums = (try? await session.client.albums()) ?? []
        loaded = true
    }

    private func create() {
        let title = newTitle.trimmingCharacters(in: .whitespaces)
        Task {
            do {
                guard let mine = try await session.client.spaces().first(where: \.isPersonal) else { return }
                try await session.client.createAlbum(title: title, spaceId: mine.id)
                await load()
            } catch {
                self.error = session.message(for: error)
            }
        }
    }
}

private struct AlbumCard: View {
    let album: Album
    @Environment(PhotosSession.self) private var session
    @State private var cover: UIImage?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Color(.secondarySystemFill)
                .aspectRatio(1, contentMode: .fit)
                .overlay { if let cover { Image(uiImage: cover).resizable().scaledToFill() } }
                .clipShape(.rect(cornerRadius: 12))
            Text(album.title).font(.subheadline.bold()).lineLimit(1)
            Text("\(album.count) \(album.count == 1 ? "item" : "items")" + (album.sharedWithMe == true ? " · shared with you" : "")).font(.caption).foregroundStyle(.secondary)
        }
        .task {
            guard let id = album.coverAssetId, let asset = try? await session.client.mediaAsset(id).asset else { return }
            cover = await MediaImages.shared.image(asset, .thumb, client: session.client)
        }
    }
}

private struct AlbumView: View {
    let album: Album
    /// The album changed or went away (the list reloads).
    var changed: () -> Void = {}
    @Environment(PhotosSession.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var title: String?
    @State private var description: String?
    @State private var renaming = false
    @State private var editingDescription = false
    @State private var draft = ""
    @State private var sharing = false
    @State private var confirmDelete = false
    @AppStorage("photos.grid") private var style: GridStyle = .square
    @State private var assets: [MediaAsset] = []
    @State private var viewing: ViewerSelection?
    @State private var selecting = false
    @State private var selection = Set<UUID>()
    @State private var actions = MediaActions()
    @State private var commenting = false

    var body: some View {
        ScrollView {
            // Scrolls away with the photos (an inset stayed put over them).
            if let text = description ?? album.description, !text.isEmpty, !selecting {
                Text(text).font(.subheadline).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal).padding(.bottom, 8)
            }
            PhotoGrid(
                sections: [(title: nil, assets: assets)],
                selecting: selecting,
                selection: selection,
                actions: actions,
                tap: { asset in
                    if selecting {
                        if selection.contains(asset.id) { selection.remove(asset.id) } else { selection.insert(asset.id) }
                    } else {
                        viewing = ViewerSelection(assets: assets, start: asset.id)
                    }
                },
                select: { asset in
                    selecting = true
                    selection = [asset.id]
                },
                removeFromAlbum: { remove([$0]) },
                makeCover: { asset in
                    run { try await session.client.updateAlbum(album.id, coverAssetId: asset.id) }
                },
                place: .album
            )
        }
        .overlay {
            if assets.isEmpty { ContentUnavailableView("This album is empty", systemImage: "rectangle.stack", description: Text("Add photos from the Library: touch and hold, or Select.")) }
        }
        .navigationTitle(selecting ? (selection.isEmpty ? "Select Items" : "\(selection.count) Selected") : (title ?? album.title))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("Comments", systemImage: "bubble.left") { commenting = true }
                    Button("Share…", systemImage: "person.crop.circle.badge.plus") { sharing = true }
                    Picker("Layout", systemImage: "square.grid.3x3", selection: $style) {
                        Label("Square", systemImage: "square.grid.3x3").tag(GridStyle.square)
                        Label("Mosaic", systemImage: "rectangle.3.group").tag(GridStyle.mosaic)
                    }
                    .pickerStyle(.menu)
                    TileSizeButtons()
                    Divider()
                    Button("Rename…", systemImage: "pencil") {
                        draft = title ?? album.title
                        renaming = true
                    }
                    Button("Edit Description…", systemImage: "text.alignleft") {
                        draft = description ?? album.description ?? ""
                        editingDescription = true
                    }
                    Divider()
                    Button("Delete Album", systemImage: "trash", role: .destructive) { confirmDelete = true }
                } label: {
                    Image(systemName: "ellipsis.circle").accessibilityLabel("Album options")
                }
                .accessibilityIdentifier("albumMenu")
            }
            if !assets.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(selecting ? "Done" : "Select") {
                        selecting.toggle()
                        selection = []
                    }
                }
            }
            if selecting {
                ToolbarItemGroup(placement: .bottomBar) {
                    let chosen = assets.filter { selection.contains($0.id) }
                    Button("Favorite", systemImage: "heart") { actions.favorite(chosen, !chosen.allSatisfy(\.favorite), session: session) }
                        .disabled(chosen.isEmpty)
                    Spacer()
                    Button("Remove from Album", systemImage: "rectangle.stack.badge.minus") { remove(chosen) }
                        .disabled(chosen.isEmpty)
                    Spacer()
                    Button("Delete", systemImage: "trash", role: .destructive) { actions.deleting = chosen }
                        .disabled(chosen.isEmpty)
                }
            }
        }
        .toolbar(selecting ? .hidden : .automatic, for: .tabBar)
        .task { await load() }
        .refreshable { await load() }
        .alert("Rename Album", isPresented: $renaming) {
            TextField("Title", text: $draft)
            Button("Cancel", role: .cancel) {}
            Button("Save") {
                let new = draft.trimmingCharacters(in: .whitespaces)
                run { try await session.client.updateAlbum(album.id, title: new); title = new }
            }
        }
        .alert("Description", isPresented: $editingDescription) {
            TextField("What it’s about", text: $draft, axis: .vertical)
            Button("Cancel", role: .cancel) {}
            Button("Save") {
                let new = draft.trimmingCharacters(in: .whitespacesAndNewlines)
                run { try await session.client.updateAlbum(album.id, description: .some(new.isEmpty ? nil : new)); description = new }
            }
        }
        .confirmationDialog("Delete “\(title ?? album.title)”?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete Album", role: .destructive) {
                run {
                    try await session.client.deleteAlbum(album.id)
                    changed()
                    dismiss()
                }
            }
        } message: {
            Text("Only the album goes; its photos stay in your library.")
        }
        .sheet(isPresented: $sharing) {
            ShareView(target: .album(album.id), title: title ?? album.title, client: session.client, describe: { session.message(for: $0) })
        }
        .sheet(isPresented: $commenting) {
            CommentsView(target: .album(album.id), title: album.title, client: session.client, describe: { session.message(for: $0) })
                .presentationDetents([.medium, .large])
        }
        .fullScreenCover(item: $viewing) { selection in
            ViewerView(assets: selection.assets, start: selection.start) { changed in
                if let index = assets.firstIndex(where: { $0.id == changed.id }) { assets[index] = changed }
            } removed: { id in assets.removeAll { $0.id == id } }
        }
        .mediaActionSheets(actions)
        .onAppear {
            actions.changed = { changed in
                if let index = assets.firstIndex(where: { $0.id == changed.id }) { assets[index] = changed }
            }
            actions.removed = { ids in
                assets.removeAll { ids.contains($0.id) }
                selection.subtract(ids)
            }
        }
    }

    private func load() async {
        assets = (try? await session.client.album(album.id).items) ?? []
    }

    private func run(_ work: @escaping () async throws -> Void) {
        Task {
            do {
                try await work()
                changed()
            } catch {
                actions.error = session.message(for: error)
            }
        }
    }

    /// Out of this album; they stay in the library.
    private func remove(_ chosen: [MediaAsset]) {
        Task {
            do {
                try await session.client.removeFromAlbum(album.id, chosen.map(\.id))
                let ids = Set(chosen.map(\.id))
                assets.removeAll { ids.contains($0.id) }
                selection.subtract(ids)
                if assets.isEmpty { selecting = false }
            } catch {
                actions.error = session.message(for: error)
            }
        }
    }
}

