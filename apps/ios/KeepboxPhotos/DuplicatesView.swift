import KeepboxCore
import SwiftUI

/// Near-duplicates in a library (as on the web): keep the best, trash the rest,
/// or say they're different pictures.
struct DuplicatesView: View {
    @Environment(PhotosSession.self) private var session
    @State private var spaces: [Space] = []
    @State private var spaceId: UUID?
    @State private var report: DuplicateReport?
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        List {
            if spaces.count > 1 {
                Picker("Library", selection: $spaceId) {
                    ForEach(spaces) { space in Text(space.isPersonal ? "My library" : space.name).tag(UUID?.some(space.id)) }
                }
            }
            if let report {
                Section {
                    if report.pending > 0 {
                        Label("Still checking \(report.pending) photos…", systemImage: "hourglass")
                    }
                    if report.canEdit {
                        Button("Look Again", systemImage: "arrow.clockwise") { scan() }.disabled(busy)
                    }
                } footer: {
                    Text("The same picture saved more than once, or very nearly (resized, re-saved). The best version comes first.")
                }
                if report.groups.isEmpty {
                    Text("No duplicates found.").foregroundStyle(.secondary)
                }
                ForEach(Array(report.groups.enumerated()), id: \.offset) { _, group in
                    Section {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(Array(group.enumerated()), id: \.element.id) { index, asset in
                                    VStack(alignment: .leading, spacing: 2) {
                                        AssetTile(asset: asset).frame(width: 110, height: 110)
                                        Text(index == 0 ? "Best" : "Copy").font(.caption.bold()).foregroundStyle(index == 0 ? Color.accentColor : .secondary)
                                        if let w = asset.width, let h = asset.height { Text("\(w)×\(h)").font(.caption2).foregroundStyle(.secondary) }
                                    }
                                }
                            }
                        }
                        if report.canEdit {
                            HStack {
                                Button("Keep Best") { keepBest(group) }.buttonStyle(.borderedProminent)
                                Button("Not Duplicates") { notDuplicates(group) }.buttonStyle(.bordered)
                            }
                        }
                    }
                }
            }
            if let error { Text(error).foregroundStyle(.red) }
        }
        .overlay { if report == nil { ProgressView() } }
        .navigationTitle("Duplicates")
        .task {
            spaces = (try? await session.client.spaces()) ?? []
            if spaceId == nil { spaceId = spaces.first(where: \.isPersonal)?.id ?? spaces.first?.id }
        }
        .task(id: spaceId) { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        guard let spaceId else { return }
        do {
            report = try await session.client.duplicates(in: spaceId)
        } catch {
            self.error = session.message(for: error)
        }
    }

    private func act(_ work: @escaping () async throws -> Void) {
        busy = true
        Task {
            defer { busy = false }
            do {
                try await work()
                await load()
            } catch {
                self.error = session.message(for: error)
            }
        }
    }

    private func scan() { act { if let spaceId { try await session.client.scanDuplicates(in: spaceId) } } }
    /// The first is the best version; the others go to the trash (restorable).
    private func keepBest(_ group: [MediaAsset]) { act { try await session.client.trashMedia(group.dropFirst().map(\.id)) } }
    private func notDuplicates(_ group: [MediaAsset]) { act { try await session.client.notDuplicates(group.map(\.id)) } }
}
