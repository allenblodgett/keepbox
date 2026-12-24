import KeepboxCore
import CoreTransferable
import PhotosUI
import SwiftUI

/// What a timeline shows.
enum TimelineFilter: Hashable {
    case library, favorites, search, person(Person), place(String), tag(UUID), archive, trash
}

/// Photos by month, newest first (or oldest first): the library, favorites, search results or one person.
struct TimelineView: View {
    let title: String
    var filter: TimelineFilter = .library
    @Environment(PhotosSession.self) private var session
    @State private var assets: [MediaAsset] = []
    @State private var cursor: String?
    @State private var loadingMore = false
    @State private var loaded = false
    @State private var query = ""
    @State private var viewing: ViewerSelection?
    @State private var error: String?
    @State private var selecting = false
    @State private var selection = Set<UUID>()
    @State private var actions = MediaActions()
    // The library's own filters, as on the web.
    @State private var spaces: [Space] = []
    @State private var spaceFilter: UUID?
    @State private var kindFilter: MediaAsset.Kind?
    @State private var picking = false
    @State private var picked: [PhotosPickerItem] = []
    @State private var uploading: (done: Int, total: Int)?
    @State private var showingFavorites = false
    /// Photos chosen on a person's page, to say who their face really is.
    @State private var regrouping: ChosenPhotos?
    @AppStorage("photos.grid") private var style: GridStyle = .square
    @AppStorage("photos.oldestFirst") private var oldestFirst = false

    private var searchable: Bool { filter == .search }
    private var gridPlace: GridPlace {
        switch filter {
        case .archive: .archive
        case .trash: .trash
        default: .normal
        }
    }

    private var months: [(title: String, assets: [MediaAsset])] {
        let grouped = Dictionary(grouping: assets) { Calendar.current.dateInterval(of: .month, for: $0.sortAt)?.start ?? $0.sortAt }
        return grouped.keys.sorted(by: oldestFirst ? (<) : (>)).map { start in (start.formatted(.dateTime.month(.wide).year()), grouped[start] ?? []) }
    }

    var body: some View {
        ScrollView {
            PhotoGrid(
                sections: months.map { (title: $0.title, assets: $0.assets) },
                selecting: selecting,
                selection: selection,
                actions: actions,
                tap: tapped,
                select: { asset in
                    selecting = true
                    selection = [asset.id]
                },
                place: gridPlace,
                reachedEnd: { Task { await loadMore() } }
            )
            if loadingMore { ProgressView().padding() }
        }
        .overlay { emptyState }
        .navigationTitle(selecting ? (selection.isEmpty ? "Select Items" : "\(selection.count) Selected") : title)
        .navigationBarTitleDisplayMode(filter == .library ? .large : .inline)
        .toolbar { toolbar }
        .toolbar(selecting ? .hidden : .automatic, for: .tabBar)
        .modifier(SearchableIf(enabled: searchable, query: $query))
        .refreshable { await reload() }
        .task(id: "\(searchable ? query : "")|\(spaceFilter?.uuidString ?? "")|\(kindFilter?.rawValue ?? "")|\(oldestFirst)") {
            if searchable {
                try? await Task.sleep(for: .milliseconds(300))
                guard !Task.isCancelled else { return }
            }
            await reload()
        }
        .fullScreenCover(item: $viewing) { selection in
            ViewerView(assets: selection.assets, start: selection.start) { changed in
                update(changed)
            } removed: { id in
                assets.removeAll { $0.id == id }
            }
        }
        .mediaActionSheets(actions)
        .sheet(item: $regrouping) { chosen in
            if case .person(let person) = filter, let space = chosen.assets.first?.spaceId {
                WhoIsThisSheet(source: .photos(chosen.assets, of: person), spaceId: space) {
                    selecting = false
                    selection = []
                    Task { await reload() }
                }
                .presentationDetents([.medium, .large])
            }
        }
        .navigationDestination(isPresented: $showingFavorites) { TimelineView(title: "Favorites", filter: .favorites) }
        .photosPicker(isPresented: $picking, selection: $picked, matching: .any(of: [.images, .videos]), preferredItemEncoding: .current)
        .onChange(of: picked) { _, items in upload(items) }
        .safeAreaInset(edge: .bottom) {
            if let uploading {
                Label("Uploading \(uploading.done) of \(uploading.total)…", systemImage: "arrow.up.circle")
                    .padding(12)
                    .glassEffect(in: .capsule)
                    .padding(.bottom, 60)
            }
        }
        .task { if filter == .library { spaces = (try? await session.client.spaces()) ?? [] } }
        .onAppear {
            actions.changed = { update($0) }
            actions.removed = { ids in
                assets.removeAll { ids.contains($0.id) }
                selection.subtract(ids)
            }
        }
    }

    @ViewBuilder private var emptyState: some View {
        if searchable && query.isEmpty {
            ContentUnavailableView("Search your photos", systemImage: "magnifyingglass", description: Text("Titles, places, tags and people."))
        } else if !loaded {
            ProgressView()
        } else if assets.isEmpty {
            if let error { ContentUnavailableView("Can’t load photos", systemImage: "wifi.exclamationmark", description: Text(error)) }
            else if searchable { ContentUnavailableView.search(text: query) }
            else if filter == .trash {
                ContentUnavailableView("Trash is empty", systemImage: "trash", description: Text("Deleted photos stay here for a while, then go for good."))
            } else if filter == .archive {
                ContentUnavailableView("Nothing archived", systemImage: "archivebox", description: Text("Archive photos to keep them out of the timeline."))
            } else if filter == .favorites {
                ContentUnavailableView("No favorites yet", systemImage: "heart", description: Text("Tap ♡ on a photo, or touch and hold it."))
            } else {
                ContentUnavailableView("No photos yet", systemImage: "photo.on.rectangle", description: Text("Turn on Backup to add this iPhone’s photos."))
            }
        }
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        if filter == .library && !selecting {
            ToolbarItem(placement: .topBarLeading) { PhotosAccountMenu() }
        }
        if !assets.isEmpty || filter == .library {
            ToolbarItem(placement: .topBarTrailing) {
                Button(selecting ? "Done" : "Select") {
                    selecting.toggle()
                    selection = []
                }
                .disabled(assets.isEmpty)
            }
        }
        if !selecting {
            ToolbarItem(placement: .topBarTrailing) {
                // Everything else in one menu, so the bar stays calm.
                Menu {
                    if filter == .library {
                        Button("Favorites", systemImage: "heart") { showingFavorites = true }
                        Picker("Show", systemImage: "photo.on.rectangle", selection: $kindFilter) {
                            Text("Photos and videos").tag(MediaAsset.Kind?.none)
                            Text("Photos only").tag(MediaAsset.Kind?.some(.photo))
                            Text("Videos only").tag(MediaAsset.Kind?.some(.video))
                        }
                        .pickerStyle(.menu)
                        if spaces.count > 1 {
                            Picker("Library", systemImage: "books.vertical", selection: $spaceFilter) {
                                Text("All libraries").tag(UUID?.none)
                                ForEach(spaces) { space in
                                    Text(space.isPersonal ? "My library" : space.name).tag(UUID?.some(space.id))
                                }
                            }
                            .pickerStyle(.menu)
                        }
                    }
                    Picker("Sort", systemImage: "arrow.up.arrow.down", selection: $oldestFirst) {
                        Text("Newest First").tag(false)
                        Text("Oldest First").tag(true)
                    }
                    .pickerStyle(.menu)
                    Picker("Layout", systemImage: "square.grid.3x3", selection: $style) {
                        Label("Square", systemImage: "square.grid.3x3").tag(GridStyle.square)
                        Label("Mosaic", systemImage: "rectangle.3.group").tag(GridStyle.mosaic)
                    }
                    .pickerStyle(.menu)
                    TileSizeButtons()
                    if filter == .library {
                        Divider()
                        Button("Upload Photos…", systemImage: "square.and.arrow.up") { picking = true }
                    }
                } label: {
                    Image(systemName: spaceFilter != nil || kindFilter != nil ? "line.3.horizontal.decrease.circle.fill" : "ellipsis.circle")
                        .accessibilityLabel("More")
                }
                .accessibilityIdentifier("libraryMenu")
            }
        }
        if selecting {
            ToolbarItemGroup(placement: .bottomBar) {
                let chosen = assets.filter { selection.contains($0.id) }
                if filter == .trash {
                    Button("Restore", systemImage: "arrow.uturn.backward") { actions.restore(chosen, session: session) }
                        .disabled(chosen.isEmpty)
                    Spacer()
                    Button("Delete Forever", systemImage: "trash.slash", role: .destructive) { actions.deletingForever = chosen }
                        .disabled(chosen.isEmpty)
                } else {
                    if case .person = filter {
                        Button("Who Is This?", systemImage: "person.crop.circle.badge.questionmark") { regrouping = ChosenPhotos(assets: chosen) }
                            .disabled(chosen.isEmpty)
                            .accessibilityIdentifier("whoIsThis")
                        Spacer()
                    }
                    Button("Favorite", systemImage: chosen.allSatisfy(\.favorite) && !chosen.isEmpty ? "heart.slash" : "heart") {
                        actions.favorite(chosen, !chosen.allSatisfy(\.favorite), session: session)
                    }
                    .disabled(chosen.isEmpty)
                    Spacer()
                    Button("Add to Album", systemImage: "rectangle.stack.badge.plus") { actions.addingToAlbum = chosen }
                        .disabled(chosen.isEmpty)
                    Spacer()
                    Button(filter == .archive ? "Unarchive" : "Archive", systemImage: "archivebox") {
                        actions.archive(chosen, filter != .archive, session: session)
                    }
                    .disabled(chosen.isEmpty)
                    Spacer()
                    Button("Delete", systemImage: "trash", role: .destructive) { actions.deleting = chosen }
                        .disabled(chosen.isEmpty)
                }
            }
        }
    }

    private func tapped(_ asset: MediaAsset) {
        if selecting {
            if selection.contains(asset.id) { selection.remove(asset.id) } else { selection.insert(asset.id) }
        } else {
            viewing = ViewerSelection(assets: assets, start: asset.id)
        }
    }

    private func update(_ changed: MediaAsset) {
        if filter == .favorites && !changed.favorite {
            assets.removeAll { $0.id == changed.id }
        } else if let index = assets.firstIndex(where: { $0.id == changed.id }) {
            assets[index] = changed
        }
    }

    private func page(after cursor: String?) async throws -> TimelinePage {
        var query: TimelineQuery = switch filter {
        case .library: TimelineQuery(spaceId: spaceFilter, kind: kindFilter)
        case .favorites: TimelineQuery(favorites: true)
        case .search: TimelineQuery(query: self.query)
        case .person(let person): TimelineQuery(personId: person.id)
        case .place(let place): TimelineQuery(place: place)
        case .tag(let tag): TimelineQuery(tagId: tag)
        case .archive: TimelineQuery(archived: true)
        case .trash: TimelineQuery(trashed: true)
        }
        query.oldestFirst = oldestFirst
        return try await session.client.timeline(query, cursor: cursor)
    }

    /// Chosen photos into the library being shown (or your own), like dropping files on the web.
    private func upload(_ items: [PhotosPickerItem]) {
        guard !items.isEmpty else { return }
        picked = []
        let target = spaceFilter ?? spaces.first(where: \.isPersonal)?.id
        guard let target else { return }
        uploading = (0, items.count)
        Task {
            let uploader = Uploader(client: session.client)
            for item in items {
                if let file = try? await item.loadTransferable(type: PickedMedia.self) {
                    _ = try? await uploader.addToLibrary(file: file.url, name: file.url.lastPathComponent, spaceId: target, contentType: nil)
                    try? FileManager.default.removeItem(at: file.url.deletingLastPathComponent())
                }
                uploading = ((uploading?.done ?? 0) + 1, items.count)
            }
            uploading = nil
            await reload()
        }
    }

    private func reload() async {
        if searchable && query.trimmingCharacters(in: .whitespaces).isEmpty {
            assets = []
            return
        }
        do {
            let page = try await page(after: nil)
            assets = page.items
            cursor = page.nextCursor
            error = nil
        } catch {
            self.error = session.message(for: error)
        }
        loaded = true
    }

    private func loadMore() async {
        guard let cursor, !loadingMore else { return }
        loadingMore = true
        defer { loadingMore = false }
        if let page = try? await page(after: cursor) {
            let known = Set(assets.map(\.id))
            assets += page.items.filter { !known.contains($0.id) }
            self.cursor = page.nextCursor
        }
    }
}

struct ViewerSelection: Identifiable {
    let id = UUID()
    let assets: [MediaAsset]
    let start: UUID
}

private struct SearchableIf: ViewModifier {
    let enabled: Bool
    @Binding var query: String
    func body(content: Content) -> some View {
        if enabled { content.searchable(text: $query, prompt: "Photos, places, people") } else { content }
    }
}

struct PhotosAccountMenu: View {
    @Environment(PhotosSession.self) private var session
    @Environment(AccountStore.self) private var accounts
    @State private var adding = false
    @State private var confirm = false

    var body: some View {
        Menu {
            Section("\(session.account.displayName) · \(session.account.serverName)") { Text(session.account.email) }
            ForEach(accounts.accounts.filter { $0.id != session.account.id }) { account in
                Button("\(account.displayName) · \(account.serverName)") { accounts.currentID = account.id }
            }
            Button("Add an account…", systemImage: "plus") { adding = true }
            Button("Sign out", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) { confirm = true }
        } label: {
            Image(systemName: "person.crop.circle").accessibilityLabel("Account")
        }
        .sheet(isPresented: $adding) { NavigationStack { AddServerView(isSheet: true) } }
        .confirmationDialog("Sign out of \(session.account.serverName)?", isPresented: $confirm, titleVisibility: .visible) {
            Button("Sign out", role: .destructive) {
                Backup.shared.stop()
                let account = session.account
                Task { await accounts.remove(account) }
            }
        } message: {
            Text("This also signs Keepbox Files out on this iPhone (they share one sign-in), and removes photos and files downloaded to it. Your photos stay on the server.")
        }
    }
}

/// A picked photo or video, copied where the upload can read it.
struct PickedMedia: Transferable {
    let url: URL
    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .item) { received in
            let folder = URL.temporaryDirectory.appending(path: "Pick-\(UUID().uuidString)", directoryHint: .isDirectory)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let target = folder.appending(path: received.file.lastPathComponent)
            try FileManager.default.copyItem(at: received.file, to: target)
            return PickedMedia(url: target)
        }
    }
}

struct ChosenPhotos: Identifiable {
    let assets: [MediaAsset]
    var id: [UUID] { assets.map(\.id) }
}
