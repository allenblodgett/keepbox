import Foundation

/// A file or folder as the sync feed reports it (ADR-0042): the listing plus the
/// content's SHA-256, so a client can tell a real edit from a touch.
public struct SyncNode: Codable, Sendable, Hashable, Identifiable {
    public var id: UUID
    public var spaceId: UUID
    public var parentId: UUID?
    public var kind: FileNode.Kind
    public var name: String
    public var size: Int64?
    public var mimeType: String?
    public var currentVersionId: UUID?
    public var createdAt: Date
    public var updatedAt: Date
    public var modifiedAt: Date
    public var sha256: String?

    public var isFolder: Bool { kind == .folder }
}

/// One entry of the change feed: a node's current state, or that it's gone
/// (deleted, trashed, moved out of scope, or no longer visible).
public enum SyncChange: Decodable, Sendable, Hashable {
    case node(SyncNode)
    case deleted(UUID)

    public var id: UUID {
        switch self {
        case .node(let node): node.id
        case .deleted(let id): id
        }
    }

    private enum Keys: String, CodingKey { case node, id, deleted }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        if let node = try c.decodeIfPresent(SyncNode.self, forKey: .node) {
            self = .node(node)
        } else {
            self = .deleted(try c.decode(UUID.self, forKey: .id))
        }
    }
}

public struct SyncTreePage: Decodable, Sendable {
    public var items: [SyncNode]
    /// Pass as `after` for the next page; nil on the last one.
    public var next: UUID?
    /// Where to read changes from once listed (keep the first page's).
    public var cursor: String
}

public struct SyncChangesPage: Decodable, Sendable {
    public var items: [SyncChange]
    public var cursor: String
    /// Ask again at once with the new cursor.
    public var more: Bool
}

extension KeepboxClient {
    /// One page of everything in a space (or under a folder in it).
    public func syncTree(spaceId: UUID, rootId: UUID? = nil, after: UUID? = nil, limit: Int = 1000) async throws -> SyncTreePage {
        try await send("GET", "/files/sync/tree", query: [
            "spaceId": spaceId.lower, "rootId": rootId?.lower, "after": after?.lower, "limit": String(limit),
        ])
    }

    /// What changed since `cursor`. `KeepboxError.http(status: 410, …)` means the
    /// cursor is older than the server's journal: list the tree again.
    public func syncChanges(spaceId: UUID, rootId: UUID? = nil, cursor: String, limit: Int = 1000) async throws -> SyncChangesPage {
        try await send("GET", "/files/sync/changes", query: [
            "spaceId": spaceId.lower, "rootId": rootId?.lower, "cursor": cursor, "limit": String(limit),
        ])
    }
}
