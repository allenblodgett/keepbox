import KeepboxCore
import SwiftUI

/// Choosing a folder to move things into (within their space).
struct MoveSheet: View {
    let nodes: [FileNode]
    let move: (UUID) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            FolderPicker(spaceId: nodes[0].spaceId, folderId: nil, title: "Choose a folder", excluding: Set(nodes.map(\.id))) { target in
                move(target)
                dismiss()
            }
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
    }
}

private struct FolderPicker: View {
    let spaceId: UUID
    let folderId: UUID?
    let title: String
    /// What's moving: a folder can't go inside itself.
    let excluding: Set<UUID>
    let choose: (UUID) -> Void
    @Environment(Session.self) private var session
    @State private var folders: [FileNode] = []

    var body: some View {
        List(folders) { folder in
            NavigationLink(folder.name) {
                FolderPicker(spaceId: spaceId, folderId: folder.id, title: folder.name, excluding: excluding, choose: choose)
            }
        }
        .overlay { if folders.isEmpty { ContentUnavailableView("No folders inside", systemImage: "folder") } }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                // The top of a space has no folder id to move into; pick a folder there.
                if let folderId { Button("Move Here") { choose(folderId) } }
            }
        }
        .task {
            let all = (try? await session.client.list(spaceId: spaceId, folderId: folderId)) ?? []
            folders = all.filter { $0.isFolder && !excluding.contains($0.id) }
        }
    }
}
