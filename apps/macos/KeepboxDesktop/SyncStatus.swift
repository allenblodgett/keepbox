import Foundation

/// One full-offline folder's state for Finder's badges (ADR-0042): which items
/// are waiting to sync and which failed. Everything else in the folder is synced.
/// Written by the app, read by the Finder Sync extension (shared container).
struct FolderStatus: Codable, Equatable, Sendable {
    /// The folder on this Mac.
    var root: String
    /// Relative paths still to sync.
    var pending: [String] = []
    /// Relative path → why it failed.
    var failed: [String: String] = [:]
    var paused = false

    static let folder = Storage.container.appending(path: "Status", directoryHint: .isDirectory)

    static func file(for id: UUID) -> URL { folder.appending(path: "\(id.uuidString).json") }

    static func readAll() -> [FolderStatus] {
        let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
        return files.compactMap { (try? Data(contentsOf: $0)).flatMap { try? JSONDecoder().decode(FolderStatus.self, from: $0) } }
    }

    enum Badge: String { case synced, syncing, error, paused }

    /// An item's badge: a folder takes the worst of what's inside it.
    func badge(for relative: String) -> Badge {
        let key = relative.lowercased()
        let inside = key.isEmpty ? "" : key + "/"
        func covers(_ path: String) -> Bool {
            let p = path.lowercased()
            return key.isEmpty || p == key || p.hasPrefix(inside)
        }
        if failed.keys.contains(where: covers) { return .error }
        if pending.contains(where: covers) { return paused ? .paused : .syncing }
        return .synced
    }
}

/// Saves a folder's status at most about once a second (a first sync changes it per file).
final class StatusWriter: @unchecked Sendable {
    private let file: URL
    private let lock = NSLock()
    private var latest: FolderStatus
    private var scheduled = false

    init(id: UUID, root: String) {
        try? FileManager.default.createDirectory(at: FolderStatus.folder, withIntermediateDirectories: true)
        file = FolderStatus.file(for: id)
        latest = FolderStatus(root: root)
        write()
    }

    func update(_ change: (inout FolderStatus) -> Void) {
        let schedule: Bool = lock.withLock {
            change(&latest)
            if scheduled { return false }
            scheduled = true
            return true
        }
        guard schedule else { return }
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.8) { [self] in
            lock.withLock { scheduled = false }
            write()
        }
    }

    private func write() {
        let snapshot = lock.withLock { latest }
        guard let data = try? JSONEncoder().encode(snapshot) else { return }
        try? data.write(to: file, options: .atomic)
    }

    func remove() { try? FileManager.default.removeItem(at: file) }
}
