import KeepboxCore
import Foundation
import Observation

/// Files you chose to keep on this device ("Keep Offline"). They live in
/// Application Support, which the system never clears, so they open with no
/// connection. When the server has a newer version it's fetched again: when the
/// file shows up in a list, and for all of them when the app starts.
@MainActor
@Observable
final class OfflineFiles {
    /// Kept files, as they were when downloaded.
    private(set) var files: [UUID: FileNode] = [:]
    /// Being downloaded (first time or a newer version).
    private(set) var fetching: Set<UUID> = []
    private let folder: URL
    private let transfers: Transfers
    private var index: URL { folder.appending(path: "index.json") }
    /// Every account's kept files, one folder per account (left out of device backups).
    nonisolated static let root = URL.applicationSupportDirectory.appending(path: "Offline", directoryHint: .isDirectory)

    init(account: Account, transfers: Transfers) {
        self.transfers = transfers
        folder = Self.root.appending(path: account.domainIdentifier, directoryHint: .isDirectory)
        if let data = try? Data(contentsOf: index),
           let saved = try? JSONDecoder().decode([FileNode].self, from: data) {
            files = Dictionary(saved.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        }
    }

    var sorted: [FileNode] { files.values.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending } }

    func isKept(_ id: UUID) -> Bool { files[id] != nil }

    /// The kept copy, if this file is kept and it's on disk.
    func copy(of id: UUID) -> URL? {
        guard let node = files[id] else { return nil }
        let url = location(of: node)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    func keep(_ node: FileNode, client: KeepboxClient) async throws {
        guard !node.isFolder else { return }
        try await fetch(node, client: client)
    }

    func remove(_ id: UUID) {
        try? FileManager.default.removeItem(at: folder.appending(path: id.lower, directoryHint: .isDirectory))
        files[id] = nil
        save()
    }

    func removeAll() {
        for id in files.keys { remove(id) }
    }

    var size: Int64 {
        files.keys.reduce(0) { $0 + Storage.size(of: folder.appending(path: $1.lower, directoryHint: .isDirectory)) }
    }

    /// Fetches kept files that changed on the server, from a list just loaded.
    func refresh(_ listed: [FileNode], client: KeepboxClient) {
        for node in listed where isStale(node) {
            Task { try? await fetch(node, client: client) }
        }
    }

    /// Asks the server about every kept file (quietly: offline, nothing happens).
    func refreshAll(client: KeepboxClient) async {
        for id in files.keys {
            guard let info = try? await client.info(id) else { continue }
            if info.node.trashedAt == nil, isStale(info.node) { try? await fetch(info.node, client: client) }
        }
    }

    func isStale(_ node: FileNode) -> Bool {
        guard let kept = files[node.id] else { return false }
        return Self.version(kept) != Self.version(node) || copy(of: node.id) == nil
    }

    private static func version(_ node: FileNode) -> String {
        node.currentVersionId?.lower ?? String(Int(node.updatedAt.timeIntervalSince1970 * 1000))
    }

    private func location(of node: FileNode) -> URL {
        folder.appending(path: node.id.lower, directoryHint: .isDirectory)
            .appending(path: SafeFileName.make(node.name, fallback: node.id.lower))
    }

    private func fetch(_ node: FileNode, client: KeepboxClient) async throws {
        guard !fetching.contains(node.id) else { return }
        fetching.insert(node.id)
        defer { fetching.remove(node.id) }
        let kind: Transfers.Kind = files[node.id] == nil ? .keepingOffline : .updatingOffline
        let temporary = try await transfers.track(node, kind) { try await client.download(node.id, progress: $0) }
        let entry = folder.appending(path: node.id.lower, directoryHint: .isDirectory)
        // A rename leaves the old name behind: start the entry afresh.
        try? FileManager.default.removeItem(at: entry)
        try FileManager.default.createDirectory(at: entry, withIntermediateDirectories: true)
        let target = location(of: node)
        guard SafeFileName.isInside(target, entry) else { throw KeepboxError.network("Unsafe file name") }
        try FileManager.default.moveItem(at: temporary, to: target)
        LocalProtection.protect(target)
        files[node.id] = node
        save()
    }

    private func save() {
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        LocalProtection.excludeFromBackup(Self.root)
        try? JSONEncoder().encode(Array(files.values)).write(to: index, options: .atomic)
    }
}
