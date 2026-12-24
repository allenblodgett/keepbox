import CryptoKit
import Foundation
import KeepboxCore

/// Tells the app what's moving, for the menu bar.
public struct TransferReporter: Sendable {
    public var start: @Sendable (_ id: String, _ name: String, _ upload: Bool, _ total: Int64?) -> Void
    public var progress: @Sendable (_ id: String, _ done: Int64) -> Void
    public var finish: @Sendable (_ id: String, _ error: Error?) -> Void

    public init(
        start: @escaping @Sendable (String, String, Bool, Int64?) -> Void,
        progress: @escaping @Sendable (String, Int64) -> Void,
        finish: @escaping @Sendable (String, Error?) -> Void
    ) {
        self.start = start; self.progress = progress; self.finish = finish
    }

    public static let none = TransferReporter(start: { _, _, _, _ in }, progress: { _, _ in }, finish: { _, _ in })
}

/// How a pass went.
public struct PassResult: Sendable {
    /// Steps carried out.
    public var done = 0
    /// Steps that failed (retried next pass), with why.
    public var failures: [String] = []
    /// Conflicted copies made (they upload on the next pass).
    public var conflicts = 0
    /// Server items left alone because their names can't be file names here (“path” why): not retried.
    public var skipped: [String] = []
    /// Worth another pass soon (something was left for it).
    public var again: Bool { conflicts > 0 || !failures.isEmpty }
}

/// Full-offline sync for one target (ADR-0042): a real folder kept in step
/// with a space or a folder in it. One pass at a time: pull the server's
/// changes, look at the folder, plan, carry it out.
public actor OfflineEngine {
    let root: URL
    let spaceId: UUID
    let rootId: UUID?
    let client: KeepboxClient
    let store: SyncStore
    let transfers: TransferReporter
    /// "from Allen’s MacBook Pro", in conflicted copies' names.
    let deviceName: String
    /// Files written more recently than this may still be being written: left for the next pass.
    let settleSeconds: Double
    /// Where local deletions go: the Mac's Trash (tests use a folder of their own).
    let trash: @Sendable (URL) throws -> Void
    /// What's waiting and what failed (relative paths), for Finder's badges: on
    /// every change during a pass and at its end.
    public var onStatus: @Sendable (_ pending: Set<String>, _ failed: [String: String]) -> Void = { _, _ in }
    private var failedPaths: [String: String] = [:]

    public func setStatusHandler(_ handler: @escaping @Sendable (Set<String>, [String: String]) -> Void) {
        onStatus = handler
    }

    private var remote: [UUID: RemoteItem] = [:]
    private var base: [String: BaseItem] = [:] // by key(path)

    public init(root: URL, spaceId: UUID, rootId: UUID?, client: KeepboxClient, store: SyncStore,
                transfers: TransferReporter = .none, deviceName: String, settleSeconds: Double = 2,
                trash: @escaping @Sendable (URL) throws -> Void = { try FileManager.default.trashItem(at: $0, resultingItemURL: nil) }) {
        self.root = root; self.spaceId = spaceId; self.rootId = rootId; self.client = client
        self.store = store; self.transfers = transfers; self.deviceName = deviceName
        self.settleSeconds = settleSeconds; self.trash = trash
    }

    public func pass() async throws -> PassResult {
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        // Not ours to write (made by another user, or a read-only drive): say so
        // now, rather than download every file only for each to fail at the end.
        guard FileManager.default.isWritableFile(atPath: root.path) else { throw SyncError.notWritable(root.path) }
        try await pull()
        base = Dictionary(try store.loadBase().map { (key($0.path), $0) }, uniquingKeysWith: { a, _ in a })
        // Files written a moment ago may still be being written: next pass.
        let settled = Date.now.timeIntervalSince1970 - settleSeconds
        let scanned = Scanner.scan(root)
        let local = scanned.filter { $0.isFolder || $0.mtime < settled }
        let busy = Set(scanned.filter { !$0.isFolder && $0.mtime >= settled }.map { key($0.path) })
        let actions = Planner.plan(remote: remote, rootId: rootId, local: local, base: Array(base.values))
            .filter { !busy.contains(key($0.path)) }

        var result = PassResult()
        // Still waiting: this pass's steps, plus files still being written.
        var pending = Set(actions.map(\.path)).union(scanned.filter { busy.contains(key($0.path)) }.map(\.path))
        var failed: [String: String] = [:]
        for (path, reason) in Planner.unsyncable(remote, rootId: rootId) {
            result.skipped.append("“\(path)” \(reason)")
            failed[path] = "Can’t sync to this Mac: the name \(reason)"
        }
        onStatus(pending, failedPaths.merging(failed) { $1 })
        for action in actions {
            try Task.checkCancellation()
            do {
                if try await perform(action) { result.conflicts += 1 }
                result.done += 1
                failedPaths[action.path] = nil
            } catch let error as CancellationError {
                throw error
            } catch {
                result.failures.append("\(action.path): \(error.localizedDescription)")
                failed[action.path] = error.localizedDescription
            }
            pending.remove(action.path)
            onStatus(pending, failedPaths.merging(failed) { $1 })
        }
        failedPaths = failed
        onStatus(pending, failedPaths)
        return result
    }

    // MARK: the server's side

    /// The server's tree, brought up to date through the feed (listed in full the first time or after a gap).
    private func pull() async throws {
        if remote.isEmpty { remote = try store.loadRemote() }
        if let cursor = store.meta("cursor") {
            do {
                var cursor = cursor
                while true {
                    let page = try await client.syncChanges(spaceId: spaceId, rootId: rootId, cursor: cursor)
                    var upserts: [RemoteItem] = []
                    var deletes: [UUID] = []
                    for change in page.items {
                        switch change {
                        case .node(let n): upserts.append(Self.item(n))
                        case .deleted(let id): deletes.append(id)
                        }
                    }
                    try store.upsertRemote(upserts)
                    try store.deleteRemote(deletes)
                    for r in upserts { remote[r.id] = r }
                    for id in deletes { remote[id] = nil }
                    cursor = page.cursor
                    try store.setMeta("cursor", cursor)
                    if !page.more { return }
                }
            } catch KeepboxError.http(410, _) {
                try store.setMeta("cursor", nil) // too far behind: list again
            }
        }
        var all: [RemoteItem] = []
        var after: UUID?
        var cursor: String?
        repeat {
            let page = try await client.syncTree(spaceId: spaceId, rootId: rootId, after: after, limit: 2000)
            cursor = cursor ?? page.cursor
            all += page.items.map(Self.item)
            after = page.next
        } while after != nil
        try store.clearRemote()
        try store.upsertRemote(all)
        remote = Dictionary(all.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        try store.setMeta("cursor", cursor)
    }

    static func item(_ n: SyncNode) -> RemoteItem {
        RemoteItem(id: n.id, parentId: n.parentId, name: n.name, isFolder: n.isFolder, versionId: n.currentVersionId,
                   sha256: n.sha256, size: n.size, modifiedAt: n.modifiedAt)
    }

    // MARK: carrying out a plan

    /// Always inside the root, never through a link: anything else throws (`SafePaths.resolve`).
    private func url(_ path: String) throws -> URL { try SafePaths.resolve(path, in: root) }

    /// The server folder a path goes in: the synced folder (or space top) or a linked folder.
    private func parentId(of path: String) throws -> UUID? {
        let parent = (path as NSString).deletingLastPathComponent
        if parent.isEmpty { return rootId }
        guard let b = base[key(parent)], b.isFolder else { throw SyncError.parentNotSynced(parent) }
        return b.nodeId
    }

    private func link(_ path: String, nodeId: UUID, versionId: UUID?) throws {
        guard let now = Scanner.stat(try url(path), relative: path) else { return }
        let b = BaseItem(path: path, nodeId: nodeId, isFolder: now.isFolder, versionId: versionId,
                         size: now.size, mtime: now.mtime, inode: now.inode)
        try store.upsertBase(b)
        base = base.filter { $0.value.nodeId != nodeId }
        base[key(path)] = b
    }

    private func forget(_ path: String) throws {
        try store.deleteBase(path: path)
        base = base.filter { key($0.key) != key(path) && !isInside($0.value.path, path) }
    }

    private func moved(from: String, to: String) throws {
        try store.moveBase(from: from, to: to)
        base = Dictionary(try store.loadBase().map { (key($0.path), $0) }, uniquingKeysWith: { a, _ in a })
    }

    /// Returns whether a conflicted copy was made.
    private func perform(_ action: SyncAction) async throws -> Bool {
        switch action {
        case .forget(let path):
            try forget(path)

        case .linkFolder(let path, let nodeId):
            try link(path, nodeId: nodeId, versionId: nil)

        case .createLocalFolder(let path, let nodeId):
            try FileManager.default.createDirectory(at: try url(path), withIntermediateDirectories: true)
            try link(path, nodeId: nodeId, versionId: nil)

        case .download(let path, let nodeId):
            try await download(path, nodeId: nodeId)

        case .moveLocal(let from, let to, let nodeId):
            let dest = try url(to)
            let source = try url(from)
            try FileManager.default.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
            if key(from) != key(to), FileManager.default.fileExists(atPath: dest.path) {
                try keepAside(to) // something unsynced is in the way: keep it, renamed
            }
            if key(from) == key(to) {
                // Only the case changed: macOS needs a step in between.
                let temp = try url(from + ".keepbox-rename")
                try FileManager.default.moveItem(at: source, to: temp)
                try FileManager.default.moveItem(at: temp, to: dest)
            } else {
                try FileManager.default.moveItem(at: source, to: dest)
            }
            if base[key(from)] != nil { try moved(from: from, to: to) } else { try link(to, nodeId: nodeId, versionId: remote[nodeId]?.versionId) }

        case .trashLocal(let path):
            let here = try url(path)
            if FileManager.default.fileExists(atPath: here.path) {
                try trash(here)
            }
            try forget(path)

        case .createRemoteFolder(let path):
            let name = (path as NSString).lastPathComponent
            let parent = try parentId(of: path)
            let folder: FileNode
            do {
                folder = try await client.createFolder(name: name, spaceId: spaceId, parentId: parent)
            } catch KeepboxError.http(409, _) {
                // Already there (made elsewhere meanwhile): use it.
                guard let existing = try await client.list(spaceId: spaceId, folderId: parent)
                    .first(where: { $0.isFolder && $0.name.caseInsensitiveCompare(name) == .orderedSame })
                else { throw KeepboxError.http(status: 409, title: "A file named \(name) is in the way") }
                folder = existing
            }
            try link(path, nodeId: folder.id, versionId: nil)

        case .upload(let path, let nodeId):
            try await upload(path, nodeId: nodeId)

        case .moveRemote(let nodeId, let to):
            let from = base.values.first { $0.nodeId == nodeId }?.path
            let newParent = try parentId(of: to)
            let newName = (to as NSString).lastPathComponent
            if let from, (from as NSString).deletingLastPathComponent.lowercased() != (to as NSString).deletingLastPathComponent.lowercased() {
                _ = try await client.move(nodeId, to: newParent)
            }
            if let from, (from as NSString).lastPathComponent != newName {
                _ = try await client.rename(nodeId, to: newName)
            }
            if let from { try moved(from: from, to: to) }

        case .trashRemote(let nodeId, let path):
            do {
                try await client.trash(nodeId)
            } catch KeepboxError.http(404, _) {
                // Already gone.
            }
            try forget(path)

        case .compare(let path, let nodeId):
            guard let r = remote[nodeId] else { return false }
            let here = try url(path)
            var isDir: ObjCBool = false
            let exists = FileManager.default.fileExists(atPath: here.path, isDirectory: &isDir)
            if exists, !isDir.boolValue, !r.isFolder, let sha = r.sha256, (try? Self.sha256(of: here)) == sha {
                try link(path, nodeId: nodeId, versionId: r.versionId) // the same bytes: nothing to move
                return false
            }
            if exists { try keepAside(path) }
            if r.isFolder {
                try FileManager.default.createDirectory(at: here, withIntermediateDirectories: true)
                try link(path, nodeId: nodeId, versionId: nil)
            } else {
                try await download(path, nodeId: nodeId)
            }
            return exists
        }
        return false
    }

    /// The server's file, into place (replacing what's there), with its time.
    private func download(_ path: String, nodeId: UUID) async throws {
        guard let r = remote[nodeId] else { throw SyncError.gone(path) }
        let id = "down-\(nodeId.lower)"
        transfers.start(id, (path as NSString).lastPathComponent, false, r.size)
        do {
            let temp = try await client.download(nodeId)
            let dest = try url(path)
            try FileManager.default.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
            if FileManager.default.fileExists(atPath: dest.path) {
                _ = try FileManager.default.replaceItemAt(dest, withItemAt: temp)
            } else {
                try FileManager.default.moveItem(at: temp, to: dest)
            }
            try FileManager.default.setAttributes([.modificationDate: r.modifiedAt], ofItemAtPath: dest.path)
            try link(path, nodeId: nodeId, versionId: r.versionId)
            transfers.finish(id, nil)
        } catch {
            transfers.finish(id, error)
            throw error
        }
    }

    /// A local file up: new (nodeId nil) or a new version of a linked one.
    private func upload(_ path: String, nodeId: UUID?) async throws {
        let file = try url(path)
        guard let before = Scanner.stat(file, relative: path), !before.isFolder else { return }
        let name = (path as NSString).lastPathComponent
        let id = "up-\(path)"
        transfers.start(id, name, true, before.size)
        do {
            let reporter = transfers
            let size = before.size
            let uploaded = try await Uploader(client: client).upload(
                file: file, name: name, to: .init(spaceId: spaceId, parentId: try parentId(of: path)),
                onConflict: nodeId == nil ? .fail : .version,
                progress: { fraction in reporter.progress(id, Int64(Double(size) * fraction)) }
            )
            guard let uploaded else { throw SyncError.gone(path) }
            let node = try await client.info(uploaded).node
            // Linked as it was when it went up: if it changed meanwhile, the next pass sends that too.
            let b = BaseItem(path: path, nodeId: node.id, isFolder: false, versionId: node.currentVersionId,
                             size: before.size, mtime: before.mtime, inode: before.inode)
            try store.upsertBase(b)
            base = base.filter { $0.value.nodeId != node.id }
            base[key(path)] = b
            transfers.finish(id, nil)
        } catch KeepboxError.http(409, _) where nodeId == nil {
            // One with that name arrived on the server meanwhile: the next pass compares them.
            transfers.finish(id, nil)
        } catch {
            transfers.finish(id, error)
            throw error
        }
    }

    /// Renames a local item out of the way: "plan (conflicted copy from Mac 2026-11-21).md".
    /// It's unlinked, so it uploads as its own file next pass.
    private func keepAside(_ path: String) throws {
        let here = try url(path)
        let ext = here.pathExtension
        let stem = ext.isEmpty ? here.lastPathComponent : String(here.lastPathComponent.dropLast(ext.count + 1))
        let day = Date.now.formatted(.iso8601.year().month().day())
        var candidate: URL
        var n = 1
        repeat {
            let suffix = n == 1 ? "" : " \(n)"
            let name = "\(stem) (conflicted copy from \(deviceName) \(day)\(suffix))" + (ext.isEmpty ? "" : ".\(ext)")
            candidate = here.deletingLastPathComponent().appending(path: name)
            n += 1
        } while FileManager.default.fileExists(atPath: candidate.path)
        try FileManager.default.moveItem(at: here, to: candidate)
        try forget(path)
    }

    static func sha256(of file: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var hasher = SHA256()
        while let chunk = try handle.read(upToCount: 1 << 20), !chunk.isEmpty { hasher.update(data: chunk) }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }
}

public enum SyncError: LocalizedError {
    /// Why a folder can't be synced into, and what to do.
    public static func notWritableMessage(_ path: String) -> String {
        let name = (path as NSString).lastPathComponent
        let owner = (try? FileManager.default.attributesOfItem(atPath: path)[.ownerAccountName] as? String) ?? nil
        let whose = owner.map { $0 == NSUserName() ? "" : " (it belongs to \($0))" } ?? ""
        return "Can’t write to “\(name)”\(whose). In Finder, Get Info → Sharing & Permissions, give yourself Read & Write, or choose another folder."
    }

    case parentNotSynced(String)
    case gone(String)
    case notWritable(String)
    /// A path from the server that would land outside the synced folder.
    case unsafePath(String)
    /// A path that goes through a symbolic link inside the synced folder.
    case throughLink(String)

    public var errorDescription: String? {
        switch self {
        case .parentNotSynced(let path): "Waiting for the folder “\(path)” to sync first"
        case .gone(let path): "“\(path)” is no longer on the server"
        case .notWritable(let path): SyncError.notWritableMessage(path)
        case .unsafePath(let path): "“\(path)” isn’t a safe place in the synced folder"
        case .throughLink(let path): "“\(path)” is inside a link to another place, which doesn’t sync"
        }
    }
}
