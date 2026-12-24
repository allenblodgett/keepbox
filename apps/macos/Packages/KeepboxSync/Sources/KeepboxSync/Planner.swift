import Foundation

/// A file or folder on the server, as the sync feed last described it.
public struct RemoteItem: Codable, Sendable, Hashable {
    public var id: UUID
    public var parentId: UUID?
    public var name: String
    public var isFolder: Bool
    public var versionId: UUID?
    public var sha256: String?
    public var size: Int64?
    public var modifiedAt: Date

    public init(id: UUID, parentId: UUID?, name: String, isFolder: Bool, versionId: UUID? = nil,
                sha256: String? = nil, size: Int64? = nil, modifiedAt: Date = .now) {
        self.id = id; self.parentId = parentId; self.name = name; self.isFolder = isFolder
        self.versionId = versionId; self.sha256 = sha256; self.size = size; self.modifiedAt = modifiedAt
    }
}

/// A file or folder in the local folder now. `path` is relative ("Projects/plan.md").
public struct LocalItem: Sendable, Hashable {
    public var path: String
    public var isFolder: Bool
    public var size: Int64
    /// Modification time, seconds since 1970.
    public var mtime: Double
    /// Survives renames and moves within the folder: how a local move is recognized.
    public var inode: UInt64

    public init(path: String, isFolder: Bool, size: Int64 = 0, mtime: Double = 0, inode: UInt64 = 0) {
        self.path = path; self.isFolder = isFolder; self.size = size; self.mtime = mtime; self.inode = inode
    }
}

/// What both sides agreed on after the last sync of this item.
public struct BaseItem: Codable, Sendable, Hashable {
    public var path: String
    public var nodeId: UUID
    public var isFolder: Bool
    public var versionId: UUID?
    public var size: Int64
    public var mtime: Double
    public var inode: UInt64

    public init(path: String, nodeId: UUID, isFolder: Bool, versionId: UUID? = nil,
                size: Int64 = 0, mtime: Double = 0, inode: UInt64 = 0) {
        self.path = path; self.nodeId = nodeId; self.isFolder = isFolder; self.versionId = versionId
        self.size = size; self.mtime = mtime; self.inode = inode
    }

    /// Whether the local file is still the one that was synced.
    func unchanged(_ local: LocalItem) -> Bool {
        isFolder ? local.isFolder : (!local.isFolder && local.size == size && abs(local.mtime - mtime) < 0.001)
    }
}

/// One step to bring the two sides together.
public enum SyncAction: Sendable, Hashable {
    // The server changed: bring it here.
    case createLocalFolder(path: String, nodeId: UUID)
    case download(path: String, nodeId: UUID)
    case moveLocal(from: String, to: String, nodeId: UUID)
    /// To the Mac's Trash, never deleted outright.
    case trashLocal(path: String)
    // This Mac changed: take it to the server.
    case createRemoteFolder(path: String)
    /// A new file (nodeId nil) or a new version.
    case upload(path: String, nodeId: UUID?)
    case moveRemote(nodeId: UUID, to: String)
    /// To Keepbox's trash, restorable on the web.
    case trashRemote(nodeId: UUID, path: String)
    // Both sides.
    /// Both have a file here: the same bytes are simply linked; different bytes
    /// keep the local copy as a "conflicted copy" and take the server's.
    case compare(path: String, nodeId: UUID)
    /// Both sides have this folder: remember they're the same.
    case linkFolder(path: String, nodeId: UUID)
    /// Gone on both sides, or now only local (it uploads as new): forget the old link.
    case forget(path: String)

    /// The order steps run in: moves before anything uses the new places,
    /// folders before what goes in them, deletions last (deepest first).
    var rank: Int {
        switch self {
        case .forget: 0
        case .moveLocal, .moveRemote: 1
        case .createLocalFolder, .createRemoteFolder, .linkFolder: 2
        case .compare, .download, .upload: 3
        case .trashLocal, .trashRemote: 4
        }
    }

    var path: String {
        switch self {
        case .createLocalFolder(let p, _), .download(let p, _), .trashLocal(let p), .createRemoteFolder(let p),
             .upload(let p, _), .trashRemote(_, let p), .compare(let p, _), .linkFolder(let p, _), .forget(let p):
            p
        case .moveLocal(_, let to, _): to
        case .moveRemote(_, let to): to
        }
    }
}

func baseByKey(_ base: [BaseItem]) -> [String: BaseItem] {
    Dictionary(base.map { (key($0.path), $0) }, uniquingKeysWith: { a, _ in a })
}

/// Paths compare without case, as on the Mac's disk and the server.
func key(_ path: String) -> String { path.lowercased() }

func depth(_ path: String) -> Int { path.split(separator: "/").count }

func isInside(_ path: String, _ folder: String) -> Bool { key(path).hasPrefix(key(folder) + "/") }

/// Decides what to do (ADR-0042), from three pictures: the server now, the
/// folder now, and what both agreed on last time. Pure, so every case is tested.
public enum Planner {
    /// Server paths for the items in scope (those under the synced folder or space top level).
    /// Items whose names can't be file names here (`SafePaths.unsyncable`) are left out, with
    /// everything inside them.
    public static func remotePaths(_ remote: [UUID: RemoteItem], rootId: UUID?) -> [UUID: String] {
        var skipped: [UUID: (path: String, reason: String)] = [:]
        return remotePaths(remote, rootId: rootId, skipped: &skipped)
    }

    /// The server's items that can't sync here because of their names (path as on the server, and why).
    public static func unsyncable(_ remote: [UUID: RemoteItem], rootId: UUID?) -> [(path: String, reason: String)] {
        var skipped: [UUID: (path: String, reason: String)] = [:]
        _ = remotePaths(remote, rootId: rootId, skipped: &skipped)
        return skipped.values.sorted { $0.path < $1.path }
    }

    static func remotePaths(
        _ remote: [UUID: RemoteItem], rootId: UUID?, skipped: inout [UUID: (path: String, reason: String)]
    ) -> [UUID: String] {
        var paths: [UUID: String] = [:]
        func path(_ id: UUID, _ seen: Int = 0) -> String? {
            if let known = paths[id] { return known }
            guard seen < 256, let item = remote[id] else { return nil }
            let parentPath: String
            if item.parentId == rootId {
                parentPath = ""
            } else if let parent = item.parentId, let p = path(parent, seen + 1) {
                parentPath = p + "/"
            } else {
                return nil // its folder isn't in scope (or isn't known yet)
            }
            if let why = SafePaths.unsyncable(item.name) {
                if skipped[id] == nil { skipped[id] = (parentPath + item.name, why) }
                return nil
            }
            let result = parentPath + item.name
            paths[id] = result
            return result
        }
        for id in remote.keys { _ = path(id) }
        return paths
    }

    public static func plan(
        remote: [UUID: RemoteItem], rootId: UUID?, local: [LocalItem], base: [BaseItem]
    ) -> [SyncAction] {
        let remotePath = remotePaths(remote, rootId: rootId)
        let localByKey = Dictionary(local.map { (key($0.path), $0) }, uniquingKeysWith: { a, _ in a })
        let baseKeys = Set(base.map { key($0.path) })
        let baseByNode = Dictionary(base.map { ($0.nodeId, $0) }, uniquingKeysWith: { a, _ in a })
        // Local items not where the last sync left anything: new, or moved here.
        let unbasedByInode = Dictionary(
            local.filter { !baseKeys.contains(key($0.path)) && $0.inode != 0 }.map { ($0.inode, $0) },
            uniquingKeysWith: { a, _ in a }
        )

        var actions: [SyncAction] = []
        var handled = Set<String>() // local keys accounted for

        // Locally changed or new anywhere under a folder (so it isn't thrown away).
        func hasLocalWork(under folder: String) -> Bool {
            local.contains { item in
                guard isInside(item.path, folder) else { return false }
                guard let b = base.first(where: { key($0.path) == key(item.path) }) else { return true }
                return !b.unchanged(item)
            }
        }

        // Folders moved or renamed as a whole, on each side: what's inside moves
        // with them, so their contents' new places aren't moves of their own.
        var remoteFolderMoves: [(from: String, to: String)] = []
        var localFolderMoves: [(from: String, to: String)] = []
        for b in base where b.isFolder {
            if let rPath = remotePath[b.nodeId], key(rPath) != key(b.path) { remoteFolderMoves.append((b.path, rPath)) }
            if localByKey[key(b.path)] == nil, b.inode != 0, let moved = unbasedByInode[b.inode], moved.isFolder {
                localFolderMoves.append((b.path, moved.path))
            }
        }
        /// Where `path` ends up once the enclosing folder's move (deepest first) is applied.
        func carried(_ path: String, by moves: [(from: String, to: String)]) -> String {
            guard let move = moves.filter({ isInside(path, $0.from) }).max(by: { depth($0.from) < depth($1.from) })
            else { return path }
            return move.to + path.dropFirst(move.from.count)
        }

        // 1. Everything that was in sync last time.
        for b in base {
            let r = remote[b.nodeId]
            let rPath = r.flatMap { _ in remotePath[b.nodeId] }
            // Here, at its old place or carried along by its folder's local move.
            let localPath = localByKey[key(b.path)] != nil ? b.path : carried(b.path, by: localFolderMoves)
            let l = localByKey[key(localPath)]

            guard let r, let rPath else {
                // Gone from the server (deleted, trashed, moved out of scope, or access lost).
                if let l {
                    handled.insert(key(l.path))
                    if b.isFolder ? hasLocalWork(under: b.path) : !b.unchanged(l) {
                        actions.append(.forget(path: b.path)) // changed here since: keep it, it uploads as new
                    } else if !base.contains(where: { $0.nodeId != b.nodeId && isInside(b.path, $0.path) && remote[$0.nodeId] == nil }) {
                        actions.append(.trashLocal(path: b.path)) // (a folder going takes its contents)
                    } else {
                        actions.append(.forget(path: b.path))
                    }
                } else {
                    actions.append(.forget(path: b.path))
                }
                continue
            }

            let remoteChanged = !b.isFolder && r.versionId != b.versionId
            // Its own move on the server, beyond its folder's.
            let remoteMoved = key(rPath) != key(carried(b.path, by: remoteFolderMoves))
            // Where it is here once folder moves from the server are done.
            let herePath = carried(localPath, by: remoteFolderMoves)

            guard let l else {
                // Not where it was here: moved locally (same inode elsewhere), or deleted.
                if b.inode != 0, let moved = unbasedByInode[b.inode], moved.isFolder == b.isFolder {
                    handled.insert(key(moved.path))
                    if remoteMoved {
                        // Moved on both sides: the server's place wins.
                        actions.append(.moveLocal(from: moved.path, to: rPath, nodeId: b.nodeId))
                    } else {
                        actions.append(.moveRemote(nodeId: b.nodeId, to: moved.path))
                    }
                    let finalPath = remoteMoved ? rPath : moved.path
                    if !b.isFolder {
                        let localChanged = moved.size != b.size || abs(moved.mtime - b.mtime) >= 0.001
                        if remoteChanged && localChanged { actions.append(.compare(path: finalPath, nodeId: b.nodeId)) }
                        else if remoteChanged { actions.append(.download(path: finalPath, nodeId: b.nodeId)) }
                        else if localChanged { actions.append(.upload(path: finalPath, nodeId: b.nodeId)) }
                    }
                } else if remoteChanged {
                    // Deleted here, edited there: the edit wins and comes back.
                    actions.append(.download(path: rPath, nodeId: b.nodeId))
                } else if !(base.contains { $0.nodeId != b.nodeId && isInside(b.path, $0.path) && localByKey[key($0.path)] == nil }) {
                    // Deleted here (a deleted folder's contents go with it, so only the top is trashed).
                    actions.append(.trashRemote(nodeId: b.nodeId, path: b.path))
                } else {
                    actions.append(.forget(path: b.path))
                }
                continue
            }

            handled.insert(key(l.path))
            if l.isFolder != b.isFolder {
                // A file became a folder (or the reverse) here: keep both.
                actions.append(.compare(path: rPath, nodeId: b.nodeId))
                continue
            }
            if remoteMoved {
                actions.append(.moveLocal(from: herePath, to: rPath, nodeId: b.nodeId))
            }
            if !b.isFolder {
                let localChanged = !b.unchanged(l)
                if remoteChanged && localChanged { actions.append(.compare(path: rPath, nodeId: b.nodeId)) }
                else if remoteChanged { actions.append(.download(path: rPath, nodeId: b.nodeId)) }
                else if localChanged { actions.append(.upload(path: rPath, nodeId: b.nodeId)) }
            }
        }

        // 2. New on the server.
        for (id, r) in remote where baseByNode[id] == nil {
            guard let rPath = remotePath[id] else { continue }
            if let l = localByKey[key(rPath)], !handled.contains(key(rPath)) {
                handled.insert(key(l.path))
                if r.isFolder && l.isFolder {
                    actions.append(.linkFolder(path: rPath, nodeId: id))
                } else {
                    actions.append(.compare(path: rPath, nodeId: id))
                }
            } else if !handled.contains(key(rPath)) {
                handled.insert(key(rPath))
                actions.append(r.isFolder ? .createLocalFolder(path: rPath, nodeId: id) : .download(path: rPath, nodeId: id))
            }
        }

        // 3. New on this Mac.
        for l in local where !handled.contains(key(l.path)) && !baseKeys.contains(key(l.path)) {
            actions.append(l.isFolder ? .createRemoteFolder(path: l.path) : .upload(path: l.path, nodeId: nil))
        }
        // Linked last time, gone from the server, still here (changed, or inside a
        // folder kept for its changes): it goes up again as new.
        let trashedHere = actions.compactMap { if case .trashLocal(let p) = $0 { p } else { nil } }
        let forgotten = actions.compactMap { if case .forget(let p) = $0 { p } else { nil } }
        for path in forgotten where remote[baseByKey(base)[key(path)]?.nodeId ?? UUID()] == nil {
            guard let l = localByKey[key(path)],
                  !trashedHere.contains(where: { isInside(path, $0) })
            else { continue }
            actions.append(l.isFolder ? .createRemoteFolder(path: l.path) : .upload(path: l.path, nodeId: nil))
        }

        return order(actions)
    }

    /// Runs in rank order; within a rank, shallow first, except deletions (deep first).
    static func order(_ actions: [SyncAction]) -> [SyncAction] {
        var seen = Set<SyncAction>()
        return actions.filter { seen.insert($0).inserted }.sorted { a, b in
            if a.rank != b.rank { return a.rank < b.rank }
            let da = depth(a.path), db = depth(b.path)
            if da != db { return a.rank == 4 ? da > db : da < db }
            return a.path < b.path
        }
    }
}
