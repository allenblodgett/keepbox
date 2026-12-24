import Foundation

/// `/.well-known/cloud-configuration`: what an installation is and offers (ADR-0002).
public struct Discovery: Codable, Sendable, Hashable {
    public var instanceId: UUID
    public var name: String
    public var publicUrl: URL
    public var apiBaseUrl: URL
    public var apiVersions: [String]
    public var serverVersion: String
    public var authMethods: [String]
    public var clientLoginUrl: URL?
    public var realtimeUrl: URL?

    public init(
        instanceId: UUID, name: String, publicUrl: URL, apiBaseUrl: URL, apiVersions: [String], serverVersion: String,
        authMethods: [String], clientLoginUrl: URL? = nil, realtimeUrl: URL? = nil
    ) {
        self.instanceId = instanceId
        self.name = name
        self.publicUrl = publicUrl
        self.apiBaseUrl = apiBaseUrl
        self.apiVersions = apiVersions
        self.serverVersion = serverVersion
        self.authMethods = authMethods
        self.clientLoginUrl = clientLoginUrl
        self.realtimeUrl = realtimeUrl
    }
}

public struct User: Codable, Sendable, Hashable, Identifiable {
    public var id: UUID
    public var email: String
    public var displayName: String
    public var isAdmin: Bool

    public init(id: UUID, email: String, displayName: String, isAdmin: Bool) {
        self.id = id
        self.email = email
        self.displayName = displayName
        self.isAdmin = isAdmin
    }
}

/// A personal or team space (ADR-0015).
public struct Space: Codable, Sendable, Hashable, Identifiable {
    public var id: UUID
    public var name: String
    public var kind: String
    public var role: String

    public var isPersonal: Bool { kind == "personal" }
    /// Owners and editors can change what's inside.
    public var canEdit: Bool { role == "owner" || role == "editor" }
}

public struct FileNode: Codable, Sendable, Hashable, Identifiable {
    public enum Kind: String, Codable, Sendable { case file, folder }

    public var id: UUID
    public var spaceId: UUID
    public var parentId: UUID?
    public var kind: Kind
    public var name: String
    public var size: Int64?
    public var mimeType: String?
    /// Changes whenever the content does (a new version).
    public var currentVersionId: UUID?
    public var createdAt: Date
    public var updatedAt: Date
    public var trashedAt: Date?

    public var isFolder: Bool { kind == .folder }
    public var fileExtension: String { (name as NSString).pathExtension.lowercased() }

    public init(
        id: UUID, spaceId: UUID, parentId: UUID?, kind: Kind, name: String, size: Int64?,
        mimeType: String?, currentVersionId: UUID? = nil, createdAt: Date, updatedAt: Date, trashedAt: Date? = nil
    ) {
        self.currentVersionId = currentVersionId
        self.id = id
        self.spaceId = spaceId
        self.parentId = parentId
        self.kind = kind
        self.name = name
        self.size = size
        self.mimeType = mimeType
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.trashedAt = trashedAt
    }
}

/// A node and the folders it's in, outermost first.
public struct NodeInfo: Codable, Sendable, Hashable {
    public struct Ancestor: Codable, Sendable, Hashable {
        public var id: UUID
        public var name: String
    }
    public var node: FileNode
    public var ancestors: [Ancestor]
}

/// RFC 9457 problem details, as every API error is returned.
struct Problem: Decodable {
    var title: String
    var status: Int?
    var detail: String?
}

public enum KeepboxError: LocalizedError, Sendable, Equatable {
    case invalidServerAddress
    case notAKeepboxServer
    case unsupportedServer(String)
    case serverChanged
    case unauthorized
    case http(status: Int, title: String)
    case offline
    case network(String)
    case decoding(String)
    case signInDenied
    case signInExpired
    case cancelled

    public var errorDescription: String? {
        switch self {
        case .invalidServerAddress: "That doesn’t look like a server address."
        case .notAKeepboxServer: "No Keepbox server answered at that address."
        case .unsupportedServer(let version): "This server (\(version)) is too old or too new for this app."
        case .serverChanged: "This address now points to a different Keepbox installation. Sign in again."
        case .unauthorized: "You’ve been signed out. Sign in again."
        case .http(_, let title): title
        case .offline: "You’re offline."
        case .network(let message): message
        case .decoding(let message): "The server sent something unexpected (\(message))."
        case .signInDenied: "Signing in wasn’t allowed."
        case .signInExpired: "Signing in took too long. Try again."
        case .cancelled: "Cancelled."
        }
    }
}

enum JSON {
    /// The API's timestamps: ISO 8601, with or without fractional seconds.
    static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let text = try decoder.singleValueContainer().decode(String.self)
            if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(text) { return date }
            if let date = try? Date.ISO8601FormatStyle().parse(text) { return date }
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Bad date \(text)"))
        }
        return decoder
    }()

    static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        return encoder
    }()
}
