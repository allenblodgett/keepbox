import Foundation

/// Files moving right now, and those that just finished, as the sync engines
/// report them (ADR-0042). Each writer (one File Provider location, or the
/// offline engine for one target) keeps its own small file in the shared
/// container; the app reads them all for the menu bar.
struct Transfer: Codable, Identifiable, Hashable, Sendable {
    enum Direction: String, Codable, Sendable { case upload, download }

    var id: String
    var name: String
    var direction: Direction
    /// Bytes, when known.
    var total: Int64?
    var done: Int64 = 0
    var started = Date.now
    var finished: Date?
    var failed: String?

    var fraction: Double? {
        guard let total, total > 0 else { return nil }
        return min(1, Double(done) / Double(total))
    }
}

/// One writer's transfers. Thread-safe; writes are throttled so a fast upload
/// doesn't rewrite the file hundreds of times a second.
final class TransferLog: @unchecked Sendable {
    static let folder = Storage.container.appending(path: "Transfers", directoryHint: .isDirectory)
    /// Finished transfers kept for "just synced".
    static let keepFinished = 20

    private let file: URL
    private let lock = NSLock()
    private var active: [String: Transfer] = [:]
    private var finished: [Transfer] = []
    private var lastWrite = Date.distantPast

    init(writer: String) {
        try? FileManager.default.createDirectory(at: Self.folder, withIntermediateDirectories: true)
        file = Self.folder.appending(path: "\(writer).json")
        try? FileManager.default.removeItem(at: file) // a fresh process starts with nothing in flight
    }

    func start(_ id: String, name: String, direction: Transfer.Direction, total: Int64?) {
        lock.withLock { active[id] = Transfer(id: id, name: name, direction: direction, total: total) }
        write(force: true)
    }

    func progress(_ id: String, done: Int64) {
        lock.withLock { active[id]?.done = done }
        write(force: false)
    }

    func finish(_ id: String, error: Error? = nil) {
        lock.withLock {
            guard var t = active.removeValue(forKey: id) else { return }
            t.finished = .now
            if let error { t.failed = error.localizedDescription } else if let total = t.total { t.done = total }
            finished.insert(t, at: 0)
            if finished.count > Self.keepFinished { finished.removeLast(finished.count - Self.keepFinished) }
        }
        write(force: true)
    }

    private func write(force: Bool) {
        let snapshot: [Transfer]? = lock.withLock {
            guard force || Date.now.timeIntervalSince(lastWrite) > 0.4 else { return nil }
            lastWrite = .now
            return Array(active.values) + finished
        }
        guard let snapshot, let data = try? JSONEncoder().encode(snapshot) else { return }
        try? data.write(to: file, options: .atomic)
    }

    /// Everything every writer reported, newest first.
    static func readAll() -> [Transfer] {
        let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
        var all: [Transfer] = []
        for file in files where file.pathExtension == "json" {
            guard let data = try? Data(contentsOf: file),
                  let list = try? JSONDecoder().decode([Transfer].self, from: data) else { continue }
            all += list
        }
        // In flight first (newest first), then finished (most recent first).
        return all.sorted { a, b in
            let fa = a.finished ?? .distantFuture
            let fb = b.finished ?? .distantFuture
            return fa != fb ? fa > fb : a.started > b.started
        }
    }
}
