import KeepboxCore
import PhotosUI
import SwiftUI

/// One folder (or a space's top level).
struct FolderView: View {
    let location: Location

    var body: some View {
        ItemsView(title: location.title, location: location, canEdit: location.canEdit, reveal: location.reveal) { client in
            try await client.list(spaceId: location.spaceId, folderId: location.folderId)
        }
    }
}

enum SortOrder: String, CaseIterable {
    case name = "Name", date = "Date", size = "Size"
}

/// A list of items with everything you can do to them: shared by folders
/// and "Shared with me".
struct ItemsView: View {
    let title: String
    /// Where new things go; nil for lists that aren't a folder.
    let location: Location?
    let canEdit: Bool?
    /// Scroll to this one and point it out briefly.
    var reveal: UUID?
    let load: @Sendable (KeepboxClient) async throws -> [FileNode]

    @Environment(Session.self) private var session
    @AppStorage("layout.grid") private var grid = false
    @AppStorage("layout.sort") private var sort: SortOrder = .name
    @State private var items: [FileNode] = []
    @State private var loaded = false
    @State private var filter = ""
    @State private var actions = ItemActions()
    @State private var highlighted: UUID?

    private var shown: [FileNode] {
        let filtered = filter.isEmpty ? items : items.filter { $0.name.localizedCaseInsensitiveContains(filter) }
        return filtered.sorted { a, b in
            if a.isFolder != b.isFolder { return a.isFolder }
            switch sort {
            case .name: return a.name.localizedStandardCompare(b.name) == .orderedAscending
            case .date: return a.updatedAt > b.updatedAt
            case .size: return (a.size ?? 0) > (b.size ?? 0)
            }
        }
    }

    var body: some View {
        content
            .overlay {
                if !loaded { ProgressView() }
                else if items.isEmpty {
                    ContentUnavailableView(
                        location == nil ? "Nothing shared with you yet" : "This folder is empty",
                        systemImage: location == nil ? "person.2" : "folder",
                        description: Text(location == nil || canEdit == false ? "" : "Tap + to upload files or make a folder.")
                    )
                }
            }
            .navigationTitle(actions.selecting ? selectedTitle : title)
            .searchable(text: $filter, placement: .navigationBarDrawer, prompt: "Filter this folder")
            .toolbar { toolbar }
            .toolbar { if actions.selecting { selectionBar } }
            .toolbar(actions.selecting ? .hidden : .automatic, for: .tabBar)
            .navigationBarBackButtonHidden(actions.selecting)
            .refreshable { await reload() }
            .task {
                actions.canEdit = canEdit
                actions.canSelect = true
                if !loaded { await reload() }
            }
            .onDisappear { actions.stopSelecting() }
            .environment(actions)
            .itemActionSheets(actions: actions, location: location, reload: reload)
    }

    @ViewBuilder private var content: some View {
        ScrollViewReader { proxy in
            Group {
                if grid {
                    ScrollView {
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 104), spacing: 12)], spacing: 16) {
                            ForEach(shown) { node in
                                ItemTile(node: node)
                                    .background { RoundedRectangle(cornerRadius: 18).fill(highlight(node)).padding(-6) }
                                    .id(node.id)
                            }
                        }
                        .padding()
                    }
                } else {
                    List(shown, selection: $actions.selection) { node in
                        ItemRow(node: node)
                            .listRowBackground(highlighted == node.id ? highlight(node) : nil)
                            .id(node.id)
                    }
                    .listStyle(.plain)
                    .environment(\.editMode, .constant(actions.selecting ? .active : .inactive))
                }
            }
            .task(id: loaded) {
                guard loaded, let reveal, items.contains(where: { $0.id == reveal }) else { return }
                try? await Task.sleep(for: .milliseconds(150))
                withAnimation { proxy.scrollTo(reveal, anchor: .center) }
                highlighted = reveal
                try? await Task.sleep(for: .seconds(2))
                withAnimation(.easeOut(duration: 0.6)) { highlighted = nil }
            }
        }
    }

    private func highlight(_ node: FileNode) -> Color {
        highlighted == node.id ? Color.accentColor.opacity(0.2) : .clear
    }

    private var selected: [FileNode] { shown.filter { actions.selection.contains($0.id) } }

    private var selectedTitle: String {
        let n = actions.selection.count
        return n == 0 ? "Select Items" : "\(n.formatted()) Selected"
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        if actions.selecting {
            ToolbarItem(placement: .topBarLeading) {
                let all = !shown.isEmpty && actions.selection.count == shown.count
                Button(all ? "Deselect All" : "Select All") {
                    actions.selection = all ? [] : Set(shown.map(\.id))
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button("Done") { actions.stopSelecting() }
                    .accessibilityIdentifier("doneSelecting")
            }
        } else {
            normalToolbar
        }
    }

    /// What can be done to everything selected.
    @ToolbarContentBuilder private var selectionBar: some ToolbarContent {
        let nodes = selected
        let editable = canEdit != false
        ToolbarItemGroup(placement: .bottomBar) {
            Button("Send a Copy", systemImage: "square.and.arrow.up") {
                actions.share(nodes, session: session)
                actions.stopSelecting()
            }
            .disabled(nodes.isEmpty || nodes.contains(where: \.isFolder))
            Spacer()
            Button("Add to Photos", systemImage: "photo.on.rectangle.angled") {
                actions.addingToPhotos = NodeBatch(nodes)
                actions.stopSelecting()
            }
            .disabled(nodes.isEmpty || !nodes.allSatisfy(\.canAddToPhotos))
            .accessibilityIdentifier("selectionAddToPhotos")
            if editable {
                Spacer()
                Button("Move", systemImage: "folder") {
                    actions.moving = NodeBatch(nodes)
                    actions.stopSelecting()
                }
                .disabled(nodes.isEmpty || Set(nodes.map(\.spaceId)).count > 1)
                Spacer()
                Button("Move to Trash", systemImage: "trash", role: .destructive) { trash(nodes) }
                    .disabled(nodes.isEmpty)
            }
        }
    }

    private func trash(_ nodes: [FileNode]) {
        actions.stopSelecting()
        Task {
            do {
                for node in nodes { try await session.client.trash(node.id) }
            } catch {
                actions.error = session.message(for: error)
            }
            NotificationCenter.default.post(name: .cloudFilesChanged, object: nil)
        }
    }

    @ToolbarContentBuilder private var normalToolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            Menu {
                Button("Select", systemImage: "checkmark.circle") { actions.startSelecting() }
                    .disabled(items.isEmpty)
                Divider()
                Picker("Layout", selection: $grid) {
                    Label("List", systemImage: "list.bullet").tag(false)
                    Label("Icons", systemImage: "square.grid.2x2").tag(true)
                }
                Picker("Sort by", selection: $sort) {
                    ForEach(SortOrder.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .accessibilityLabel("View options")
            }
        }
        if let location, canEdit != false {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("Photos or Videos", systemImage: "photo.on.rectangle") { actions.pickingPhotos = true }
                    Button("Choose Files", systemImage: "folder") { actions.importingFiles = true }
                    Divider()
                    Button("New Folder", systemImage: "folder.badge.plus") {
                        actions.newName = ""
                        actions.creatingFolder = true
                    }
                } label: {
                    Image(systemName: "plus")
                        .accessibilityLabel("Add")
                }
                .accessibilityIdentifier("add")
            }
        }
    }

    private func reload() async {
        do {
            items = try await load(session.client)
            session.offline.refresh(items, client: session.client)
            actions.selection.formIntersection(items.map(\.id))
            actions.commentCounts = (try? await session.client.commentCounts(items.map(\.id))) ?? [:]
        } catch {
            actions.error = session.message(for: error)
        }
        loaded = true
    }
}
