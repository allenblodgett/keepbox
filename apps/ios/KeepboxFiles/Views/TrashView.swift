import KeepboxCore
import SwiftUI

/// What you've deleted, per space: restore it or delete it for good. The
/// server keeps trashed items for 30 days.
struct TrashView: View {
    @Environment(Session.self) private var session
    @State private var groups: [Group] = []
    @State private var loaded = false
    @State private var error: String?
    @State private var selection = Set<UUID>()
    @State private var editMode: EditMode = .inactive
    @State private var deleting: [FileNode]?
    @State private var busy = false

    struct Group: Identifiable {
        let space: Space
        var items: [FileNode]
        var id: UUID { space.id }
        var title: String { space.isPersonal ? "My files" : space.name }
    }

    private var all: [FileNode] { groups.flatMap(\.items) }
    private var chosen: [FileNode] { all.filter { selection.contains($0.id) } }

    var body: some View {
        List(selection: $selection) {
            ForEach(groups) { group in
                Section(groups.count > 1 ? group.title : "") {
                    ForEach(group.items) { node in
                        row(node)
                            .tag(node.id)
                            .contextMenu {
                                Button("Restore", systemImage: "arrow.uturn.backward") { restore([node]) }
                                Button("Delete Forever", systemImage: "trash.slash", role: .destructive) { deleting = [node] }
                            }
                            .swipeActions(edge: .trailing) {
                                Button("Delete Forever", systemImage: "trash.slash", role: .destructive) { deleting = [node] }
                            }
                            .swipeActions(edge: .leading) {
                                Button("Restore", systemImage: "arrow.uturn.backward") { restore([node]) }.tint(.accentColor)
                            }
                    }
                }
            }
        }
        .environment(\.editMode, $editMode)
        .overlay {
            if !loaded { ProgressView() }
            else if let error, groups.isEmpty { ContentUnavailableView("Can’t load the trash", systemImage: "wifi.exclamationmark", description: Text(error)) }
            else if all.isEmpty { ContentUnavailableView("Trash is empty", systemImage: "trash", description: Text("Items you delete stay here for 30 days.")) }
        }
        .navigationTitle(editMode.isEditing ? (selection.isEmpty ? "Select Items" : "\(selection.count) Selected") : "Trash")
        .toolbar {
            if !all.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(editMode.isEditing ? "Done" : "Select") {
                        withAnimation { editMode = editMode.isEditing ? .inactive : .active }
                        selection = []
                    }
                }
            }
            if editMode.isEditing {
                ToolbarItemGroup(placement: .bottomBar) {
                    Button("Restore", systemImage: "arrow.uturn.backward") { restore(chosen) }
                        .disabled(selection.isEmpty || busy)
                    Spacer()
                    Button(selection.isEmpty ? "Delete All" : "Delete", systemImage: "trash.slash", role: .destructive) {
                        deleting = selection.isEmpty ? all : chosen
                    }
                    .disabled(busy)
                }
            }
        }
        .toolbar(editMode.isEditing ? .hidden : .automatic, for: .tabBar)
        .confirmationDialog(
            deleting?.count == 1 ? "Delete “\(deleting![0].name)” for good?" : "Delete \(deleting?.count ?? 0) items for good?",
            isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
            titleVisibility: .visible
        ) {
            Button("Delete Forever", role: .destructive) { if let items = deleting { deleteForever(items) } }
        } message: {
            Text("This can’t be undone.")
        }
        .alert("Something went wrong", isPresented: Binding(get: { error != nil && !groups.isEmpty }, set: { if !$0 { error = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(error ?? "") }
        .refreshable { await load() }
        .task { if !loaded { await load() } }
    }

    private func row(_ node: FileNode) -> some View {
        HStack(spacing: 12) {
            FileThumbnail(node: node, size: 36)
            VStack(alignment: .leading, spacing: 2) {
                Text(node.name).lineLimit(1)
                Text(subtitle(node)).font(.caption).foregroundStyle(.secondary)
            }
        }
        .accessibilityIdentifier(node.name)
    }

    /// "Deleted 2 days ago · gone in 28 days".
    private func subtitle(_ node: FileNode) -> String {
        guard let at = node.trashedAt else { return node.subtitle }
        let left = max(0, 30 - (Calendar.current.dateComponents([.day], from: at, to: .now).day ?? 0))
        let deleted = "Deleted \(at.formatted(.relative(presentation: .named)))"
        return left == 0 ? "\(deleted) · removed soon" : "\(deleted) · removed in \(left) day\(left == 1 ? "" : "s")"
    }

    private func load() async {
        do {
            let spaces = try await session.client.spaces()
            var found: [Group] = []
            for space in spaces where space.isPersonal || space.canEdit {
                let items = try await session.client.trashed(spaceId: space.id)
                found.append(Group(space: space, items: items.sorted { ($0.trashedAt ?? .distantPast) > ($1.trashedAt ?? .distantPast) }))
            }
            groups = found
            error = nil
        } catch {
            self.error = session.message(for: error)
        }
        selection = selection.filter { id in all.contains { $0.id == id } }
        loaded = true
    }

    private func restore(_ items: [FileNode]) {
        run(items) { try await session.client.restore($0.id) }
    }

    private func deleteForever(_ items: [FileNode]) {
        run(items) { try await session.client.deleteForever($0.id) }
    }

    /// One at a time; the rest still go if one fails (the first failure is shown).
    private func run(_ items: [FileNode], _ action: @escaping (FileNode) async throws -> Void) {
        busy = true
        Task {
            var failure: Error?
            for item in items {
                do { try await action(item) } catch { failure = failure ?? error }
            }
            if let failure { error = session.message(for: failure) }
            selection = []
            if editMode.isEditing && failure == nil { editMode = .inactive }
            await load()
            busy = false
        }
    }
}
