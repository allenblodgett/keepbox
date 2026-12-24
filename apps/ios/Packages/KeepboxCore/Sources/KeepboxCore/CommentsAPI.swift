import Foundation

public struct Comment: Codable, Sendable, Hashable, Identifiable {
    public struct Author: Codable, Sendable, Hashable { public var id: UUID; public var name: String }
    public var id: UUID
    /// Nil when the author's account is gone.
    public var author: Author?
    /// Plain text; `@{<user id>}` marks a mention.
    public var body: String
    public var createdAt: Date
    public var editedAt: Date?
    public var canEdit: Bool
    public var canDelete: Bool
}

public struct CommentThread: Codable, Sendable, Hashable {
    public var comments: [Comment]
    /// Names for the mentions in the bodies.
    public var people: [String: String]
    public var canComment: Bool
    public var readAt: Date?

    /// A body with its mentions as names ("@Allen").
    public func display(_ comment: Comment) -> String {
        comment.body.replacing(/@\{([0-9a-fA-F-]{36})\}/) { match in
            "@\(people[String(match.1).lowercased()] ?? people[String(match.1)] ?? "someone")"
        }
    }
}

public struct CommentCount: Codable, Sendable, Hashable {
    public var total: Int
    public var unread: Int
}

/// What a comment thread is attached to.
public enum CommentTarget: Sendable, Hashable {
    case file(UUID)
    case photo(UUID)
    case album(UUID)

    var type: String {
        switch self {
        case .file: "files.node"
        case .photo: "media.asset"
        case .album: "media.album"
        }
    }

    var id: UUID {
        switch self {
        case .file(let id), .photo(let id), .album(let id): id
        }
    }

    var path: String { "/comments/\(type)/\(id.lower)" }
}

/// Comments and @mentions (CLOUD-47) on files, folders, photos and albums.
extension KeepboxClient {
    public func comments(on target: CommentTarget) async throws -> CommentThread {
        try await send("GET", target.path)
    }

    /// `body` may contain `@{<user id>}` mentions; the people mentioned are notified.
    @discardableResult
    public func addComment(on target: CommentTarget, body: String) async throws -> Comment {
        struct Posted: Decodable { var comment: Comment }
        return try await send("POST", target.path, body: ["body": body], as: Posted.self).comment
    }

    public func editComment(_ id: UUID, body: String) async throws {
        try await send("PATCH", "/comments/\(id.lower)", body: ["body": body])
    }

    public func deleteComment(_ id: UUID) async throws {
        try await send("DELETE", "/comments/\(id.lower)")
    }

    public func markCommentsRead(on target: CommentTarget) async throws {
        try await send("POST", "\(target.path)/read")
    }

    /// People who can be mentioned (those who can see it).
    public func mentionable(on target: CommentTarget, query: String) async throws -> [Principal] {
        struct Person: Decodable { var id: UUID; var displayName: String; var email: String }
        let people: [Person] = try await send("GET", "\(target.path)/mentionable", query: ["q": query])
        return people.map { Principal(kind: .user, id: $0.id, name: $0.displayName, detail: $0.email) }
    }

    /// Comment counts (and unread ones) for several items of one kind.
    public func commentCounts(_ ids: [UUID], type: String = "files.node") async throws -> [UUID: CommentCount] {
        guard !ids.isEmpty else { return [:] }
        struct Body: Encodable { var type: String; var ids: [String] }
        let raw: [String: CommentCount] = try await send("POST", "/comments/counts", body: Body(type: type, ids: ids.map(\.lower)))
        return Dictionary(uniqueKeysWithValues: raw.compactMap { key, value in UUID(uuidString: key).map { ($0, value) } })
    }

    // Files' spelling (Keepbox Files).
    public func comments(on node: UUID) async throws -> CommentThread { try await comments(on: .file(node)) }
    @discardableResult
    public func addComment(on node: UUID, body: String) async throws -> Comment { try await addComment(on: .file(node), body: body) }
    public func markCommentsRead(on node: UUID) async throws { try await markCommentsRead(on: .file(node)) }
    public func mentionable(on node: UUID, query: String) async throws -> [Principal] { try await mentionable(on: .file(node), query: query) }
}
