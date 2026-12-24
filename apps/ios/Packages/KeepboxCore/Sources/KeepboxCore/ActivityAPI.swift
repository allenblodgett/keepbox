import Foundation

/// Something that happened in your files or in what's shared with you (CLOUD-49).
public struct ActivityItem: Decodable, Sendable, Hashable, Identifiable {
    public struct Actor: Decodable, Sendable, Hashable {
        public var kind: String // user, link, system
        public var id: UUID?
        public var name: String?
        public var you: Bool?
    }
    public struct Item: Decodable, Sendable, Hashable {
        public var id: UUID
        public var kind: FileNode.Kind
        public var name: String
        /// Still there and visible to you.
        public var available: Bool
    }
    public struct Parent: Decodable, Sendable, Hashable {
        public var id: UUID
        public var name: String
    }

    public var id: UUID
    public var at: Date
    /// created, updated, renamed, moved, trashed, restored, deleted, shared, commented…
    public var action: String
    public var actor: Actor
    public var item: Item
    public var parent: Parent?
    /// Several of the same thing in a row (e.g. 12 uploads).
    public var count: Int
}

public struct ActivityPage: Decodable, Sendable {
    public var items: [ActivityItem]
    public var nextCursor: String?
}

/// A notification for the bell (CLOUD-48).
public struct AppNotification: Decodable, Sendable, Hashable, Identifiable {
    public struct Actor: Decodable, Sendable, Hashable {
        public var id: UUID
        public var name: String
    }
    public var id: UUID
    public var type: String
    public var text: String
    public var excerpt: String?
    /// A web path such as "/files?open=…".
    public var link: String
    public var actor: Actor?
    public var count: Int
    public var createdAt: Date
    public var updatedAt: Date
    public var read: Bool
}

public struct NotificationsPage: Decodable, Sendable {
    public var items: [AppNotification]
    public var unread: Int
}

extension KeepboxClient {
    /// `who`: all, me or others. `kind`: all, changes, sharing or comments.
    public func activity(who: String = "all", kind: String = "all", limit: Int = 30) async throws -> ActivityPage {
        try await send("GET", "/activity", query: ["who": who, "kind": kind, "limit": String(limit)])
    }

    public func notifications(limit: Int = 30) async throws -> NotificationsPage {
        try await send("GET", "/notifications", query: ["limit": String(limit)])
    }

    public func markNotificationsRead() async throws {
        try await send("POST", "/notifications/read", body: [String: String]())
    }
}
