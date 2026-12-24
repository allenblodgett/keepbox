import KeepboxCore
import SwiftUI

/// "Add to Photos" (CLOUD-26, as on the web): photos and videos from Files go
/// into a Photos library, folders with everything inside. Nothing is copied,
/// and pictures already there are skipped, so doing it again is harmless.
struct AddToPhotosSheet: View {
    let nodes: [FileNode]
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var libraries: [Space] = []
    @State private var libraryId: UUID?
    @State private var albums = true
    @State private var busy = false
    @State private var result: PhotosImport?
    @State private var error: String?
    @State private var noPhotosApp = false

    var body: some View {
        NavigationStack {
            Form {
                if let result {
                    done(result)
                } else {
                    Section {
                        if nodes.count == 1 {
                            LabeledContent(nodes[0].isFolder ? "Folder" : "File", value: nodes[0].name)
                        } else {
                            LabeledContent("Items", value: "\(nodes.count.formatted()) selected")
                        }
                        if libraries.count > 1 {
                            Picker("Library", selection: $libraryId) {
                                ForEach(libraries) { Text($0.isPersonal ? "My library" : $0.name).tag(Optional($0.id)) }
                            }
                        }
                        if hasFolder {
                            Toggle("Make an album for each folder", isOn: $albums)
                        }
                    } footer: {
                        Text("Photos and videos go into your library. Nothing is copied: they use no extra space, and stay in Files too.")
                    }
                    if let error {
                        Section { Text(error).foregroundStyle(.red) }
                    }
                }
            }
            .navigationTitle("Add to Photos")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if result == nil {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                    ToolbarItem(placement: .confirmationAction) {
                        if busy { ProgressView() } else {
                            Button("Add") { add() }
                                .disabled(libraryId == nil)
                                .accessibilityIdentifier("addToPhotos")
                        }
                    }
                } else {
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                }
            }
        }
        .task { await loadLibraries() }
    }

    private var hasFolder: Bool { nodes.contains(where: \.isFolder) }

    @ViewBuilder private func done(_ result: PhotosImport) -> some View {
        Section {
            Text(summary(result)).font(.headline)
                .accessibilityIdentifier("photosImportResult")
            if !result.albums.isEmpty {
                LabeledContent("Albums", value: result.albums.map { $0.created ? "\($0.title) (new)" : $0.title }.joined(separator: ", "))
            }
        } footer: {
            Text("Thumbnails and details appear in Photos over the next few moments.")
        }
        Section {
            Button("Open Keepbox Photos", systemImage: "photo.on.rectangle") {
                openURL(URL(string: "com.allenjblodgett.keepbox.photos://")!) { opened in
                    if opened { dismiss() } else { noPhotosApp = true }
                }
            }
        } footer: {
            if noPhotosApp { Text("Keepbox Photos isn't installed on this device. Your photos are in Photos on the web too.") }
        }
    }

    private func summary(_ r: PhotosImport) -> String {
        var parts = ["\(count(r.added, "item")) added"]
        if r.alreadyThere > 0 { parts.append("\(r.alreadyThere.formatted()) already in Photos") }
        if r.sidecars > 0 { parts.append("edits from \(count(r.sidecars, "sidecar")) applied") }
        if r.skipped > 0 { parts.append("\(count(r.skipped, "other file")) left out") }
        return parts.joined(separator: " · ")
    }

    private func count(_ n: Int, _ one: String) -> String { "\(n.formatted()) \(n == 1 ? one : one + "s")" }

    private func loadLibraries() async {
        do {
            libraries = try await session.client.spaces().filter(\.canEdit)
            libraryId = libraries.first(where: \.isPersonal)?.id ?? libraries.first?.id
            if libraries.isEmpty { error = "You can't add to any Photos library. Ask a team space's owner to make you an editor." }
        } catch {
            self.error = session.message(for: error)
        }
    }

    private func add() {
        guard let libraryId else { return }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                result = try await session.client.addToPhotos(nodes.map(\.id), library: libraryId, albumPerFolder: hasFolder && albums)
            } catch {
                self.error = session.message(for: error)
            }
        }
    }
}
