import Foundation

/// Who can reach an item: members of its space, and people, groups and links it was shared with.
public struct AccessEntry: Codable, Sendable, Hashable, Identifiable {
    public enum Role: String, Codable, Sendable, CaseIterable { case viewer, commenter, editor, owner }
    public var id: String { "\(source)-\(principalType)-\(principalId)" }
    /// "space": from being a member of the space (managed there). "grant": shared directly.
    public var source: String
    public var grantId: UUID?
    public var principalType: String
    public var principalId: String
    public var name: String
    public var role: Role
    public var expiresAt: Date?

    public var isDirectShare: Bool { source == "grant" && grantId != nil }
}

public struct PublicLink: Codable, Sendable, Hashable, Identifiable {
    public enum Scope: String, Codable, Sendable, CaseIterable { case view, upload, edit }
    public var id: UUID
    public var scope: Scope
    public var label: String?
    public var hasPassword: Bool
    public var expiresAt: Date?
    public var createdAt: Date
    public var accessCount: Int
}

public struct SharingPolicy: Codable, Sendable, Hashable {
    public var linksEnabled: Bool
    public var maxDays: Int?
    public var defaultDays: Int?
}

/// Someone (or a group) to share with.
public struct Principal: Codable, Sendable, Hashable, Identifiable {
    public enum Kind: String, Codable, Sendable { case user, group }
    public var kind: Kind
    public var id: UUID
    public var name: String
    public var detail: String

    public init(kind: Kind, id: UUID, name: String, detail: String) {
        self.kind = kind
        self.id = id
        self.name = name
        self.detail = detail
    }
}

/// What's being shared.
public enum ShareTarget: Sendable, Hashable {
    case file(UUID)
    case album(UUID)
    var type: String { if case .album = self { "media.album" } else { "files.node" } }
    var id: UUID { switch self { case .file(let id), .album(let id): id } }
}

/// Sharing (ADR-0015, ADR-0019) for files, folders and albums.
extension KeepboxClient {
    public func access(to target: ShareTarget) async throws -> [AccessEntry] {
        try await send("GET", "/access/\(target.type)/\(target.id.lower)")
    }

    public func share(_ target: ShareTarget, with principal: Principal, role: AccessEntry.Role) async throws {
        struct Body: Encodable { var principalType: String; var principalId: String; var role: String }
        try await send("POST", "/access/\(target.type)/\(target.id.lower)", body: Body(
            principalType: principal.kind.rawValue, principalId: principal.id.lower, role: role.rawValue
        ))
    }

    public func links(for target: ShareTarget) async throws -> [PublicLink] {
        if case .album(let id) = target { return try await send("GET", "/sharing/links", query: ["albumId": id.lower]) }
        return try await send("GET", "/sharing/links", query: ["nodeId": target.id.lower])
    }

    public func createLink(for target: ShareTarget, scope: PublicLink.Scope, expiresAt: Date?, password: String?) async throws -> (link: PublicLink, url: URL) {
        struct Body: Encodable { var nodeId: String?; var albumId: String?; var scope: String; var expiresAt: Date?; var password: String? }
        struct Created: Decodable { var link: PublicLink; var url: URL }
        let isAlbum: Bool = if case .album = target { true } else { false }
        let created: Created = try await send("POST", "/sharing/links", body: Body(
            nodeId: isAlbum ? nil : target.id.lower, albumId: isAlbum ? target.id.lower : nil,
            scope: scope.rawValue, expiresAt: expiresAt, password: password?.isEmpty == false ? password : nil
        ))
        return (created.link, created.url)
    }

    public func access(to node: UUID) async throws -> [AccessEntry] {
        try await send("GET", "/access/files.node/\(node.lower)")
    }

    /// Shares with a person or group (sharing again changes the role).
    public func share(_ node: UUID, with principal: Principal, role: AccessEntry.Role) async throws {
        struct Body: Encodable { var principalType: String; var principalId: String; var role: String }
        try await send("POST", "/access/files.node/\(node.lower)", body: Body(
            principalType: principal.kind.rawValue, principalId: principal.id.lower, role: role.rawValue
        ))
    }

    public func removeAccess(grant: UUID) async throws {
        try await send("DELETE", "/access/grants/\(grant.lower)")
    }

    /// People (by name or email) and groups to share with.
    public func findPrincipals(_ query: String) async throws -> [Principal] {
        struct Person: Decodable { var id: UUID; var displayName: String; var email: String }
        struct Group: Decodable { var id: UUID; var name: String; var memberCount: Int }
        async let people: [Person] = send("GET", "/directory/users", query: ["q": query])
        async let groups: [Group] = send("GET", "/groups")
        let q = query.lowercased()
        let matchingGroups = ((try? await groups) ?? []).filter { $0.name.lowercased().contains(q) }
        return try await people.map { Principal(kind: .user, id: $0.id, name: $0.displayName, detail: $0.email) }
            + matchingGroups.map { Principal(kind: .group, id: $0.id, name: $0.name, detail: "Group · \($0.memberCount) people") }
    }

    public func sharingPolicy() async throws -> SharingPolicy {
        try await send("GET", "/sharing/policy")
    }

    public func links(for node: UUID) async throws -> [PublicLink] {
        try await send("GET", "/sharing/links", query: ["nodeId": node.lower])
    }

    /// A new public link; its address is only shown now (the server keeps just a hash).
    public func createLink(for node: UUID, scope: PublicLink.Scope, expiresAt: Date?, password: String?) async throws -> (link: PublicLink, url: URL) {
        struct Body: Encodable { var nodeId: String; var scope: String; var expiresAt: Date?; var password: String? }
        struct Created: Decodable { var link: PublicLink; var url: URL }
        let created: Created = try await send("POST", "/sharing/links", body: Body(
            nodeId: node.lower, scope: scope.rawValue, expiresAt: expiresAt, password: password?.isEmpty == false ? password : nil
        ))
        return (created.link, created.url)
    }

    public func revokeLink(_ id: UUID) async throws {
        try await send("DELETE", "/sharing/links/\(id.lower)")
    }
}
