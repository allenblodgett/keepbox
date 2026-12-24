import Foundation
import UniformTypeIdentifiers

/// The timeline's filters, as on the web.
public struct TimelineQuery: Sendable, Hashable {
    public var favorites = false
    public var archived = false
    public var trashed = false
    public var query: String?
    /// One library (nil: all of them).
    public var spaceId: UUID?
    public var kind: MediaAsset.Kind?
    /// "City, Country" as places list it.
    public var place: String?
    public var tagId: UUID?
    public var personId: UUID?
    /// Oldest first instead of newest first.
    public var oldestFirst = false

    public init(favorites: Bool = false, archived: Bool = false, trashed: Bool = false, query: String? = nil, spaceId: UUID? = nil,
                kind: MediaAsset.Kind? = nil, place: String? = nil, tagId: UUID? = nil, personId: UUID? = nil,
                oldestFirst: Bool = false) {
        self.oldestFirst = oldestFirst
        self.favorites = favorites
        self.archived = archived
        self.trashed = trashed
        self.query = query
        self.spaceId = spaceId
        self.kind = kind
        self.place = place
        self.tagId = tagId
        self.personId = personId
    }
}

public struct Place: Codable, Sendable, Hashable, Identifiable {
    public var city: String?
    public var country: String?
    public var count: Int
    public var coverAssetId: UUID
    public var label: String { [city, country].compactMap(\.self).joined(separator: ", ") }
    public var id: String { label }
}

public struct MediaTag: Codable, Sendable, Hashable, Identifiable {
    public var id: UUID
    public var name: String
    public var count: Int
}

public struct DuplicateReport: Codable, Sendable {
    public var canEdit: Bool
    /// Photos still being fingerprinted.
    public var pending: Int
    /// Each group: the same picture, best version first.
    public var groups: [[MediaAsset]]
}

public struct FaceSuggestion: Codable, Sendable, Hashable, Identifiable {
    public struct Suggested: Codable, Sendable, Hashable { public var id: UUID; public var name: String; public var coverFaceId: UUID? }
    public var kind: String
    public var faceId: UUID?
    public var assetId: UUID?
    public var fromPersonId: UUID?
    public var fromCoverFaceId: UUID?
    public var fromFaceCount: Int?
    public var person: Suggested
    public var score: Double
    public var id: String { "\(kind)-\(faceId?.lower ?? fromPersonId?.lower ?? "")-\(person.id.lower)" }
}

extension KeepboxClient {
    // ---- one asset ----

    /// Title, description, rating (0–5) or archived; nil leaves a field alone.
    public func updateAsset(_ id: UUID, title: String?? = nil, description: String?? = nil, rating: Int? = nil, archived: Bool? = nil) async throws {
        var body: [String: JSONValue] = [:]
        if let title { body["title"] = title.map(JSONValue.string) ?? .null }
        if let description { body["description"] = description.map(JSONValue.string) ?? .null }
        if let rating { body["rating"] = .number(Double(rating)) }
        if let archived { body["archived"] = .bool(archived) }
        try await send("PATCH", "/media/assets/\(id.lower)", body: body)
    }

    @discardableResult
    public func setTags(_ id: UUID, _ names: [String]) async throws -> [String] {
        struct Names: Decodable { var names: [String] }
        return try await send("PUT", "/media/assets/\(id.lower)/tags", body: ["names": names], as: Names.self).names
    }

    public func tags(in spaceId: UUID) async throws -> [MediaTag] {
        try await send("GET", "/media/tags", query: ["spaceId": spaceId.lower])
    }

    // ---- trash ----

    public func restoreMedia(_ ids: [UUID]) async throws {
        try await send("POST", "/media/assets/restore", body: ["ids": ids.map(\.lower)])
    }

    /// For good: from the trash only.
    public func deleteMediaForever(_ ids: [UUID]) async throws {
        try await send("POST", "/media/assets/delete", body: ["ids": ids.map(\.lower)])
    }

    // ---- places and duplicates ----

    public func places(spaceId: UUID? = nil) async throws -> [Place] {
        try await send("GET", "/media/places", query: ["spaceId": spaceId?.lower])
    }

    public func duplicates(in spaceId: UUID) async throws -> DuplicateReport {
        try await send("GET", "/media/duplicates", query: ["spaceId": spaceId.lower])
    }

    /// Looks again for near-duplicates (fingerprints new photos).
    public func scanDuplicates(in spaceId: UUID) async throws {
        try await send("POST", "/media/duplicates/scan", body: ["spaceId": spaceId.lower])
    }

    /// These look alike but are different pictures: stop suggesting them.
    public func notDuplicates(_ ids: [UUID]) async throws {
        try await send("POST", "/media/duplicates/not", body: ["ids": ids.map(\.lower)])
    }

    // ---- albums ----

    public func updateAlbum(_ id: UUID, title: String? = nil, description: String?? = nil, coverAssetId: UUID? = nil) async throws {
        var body: [String: JSONValue] = [:]
        if let title { body["title"] = .string(title) }
        if let description { body["description"] = description.map(JSONValue.string) ?? .null }
        if let coverAssetId { body["coverAssetId"] = .string(coverAssetId.lower) }
        try await send("PATCH", "/media/albums/\(id.lower)", body: body)
    }

    /// The album only: its photos stay in the library.
    public func deleteAlbum(_ id: UUID) async throws {
        try await send("DELETE", "/media/albums/\(id.lower)")
    }

    // ---- people ----

    public func people(in spaceId: UUID, hidden: Bool) async throws -> [Person] {
        try await send("GET", "/media/people", query: ["spaceId": spaceId.lower, "hidden": hidden ? "true" : nil])
    }

    /// The others become this person (same person, found twice).
    public func mergePeople(into id: UUID, from others: [UUID]) async throws {
        try await send("POST", "/media/people/\(id.lower)/merge", body: ["ids": others.map(\.lower)])
    }

    /// This face isn't that person.
    public func notThisPerson(face: UUID, person: UUID) async throws {
        try await send("POST", "/media/faces/\(face.lower)/not", body: ["personId": person.lower])
    }

    /// Says a face is this existing person. Only that face moves, and it stays put.
    public func assignFace(_ face: UUID, to person: UUID) async throws {
        struct Assigned: Decodable { var personId: UUID }
        _ = try await send("PUT", "/media/faces/\(face.lower)/person", body: ["personId": person.lower], as: Assigned.self)
    }

    public func faceSuggestions(in spaceId: UUID) async throws -> [FaceSuggestion] {
        try await send("GET", "/media/faces/suggestions", query: ["spaceId": spaceId.lower])
    }

    /// Yes puts them together; no is remembered.
    public func answer(_ suggestion: FaceSuggestion, same: Bool) async throws {
        var body: [String: JSONValue] = ["kind": .string(suggestion.kind), "personId": .string(suggestion.person.id.lower), "same": .bool(same)]
        if let face = suggestion.faceId { body["faceId"] = .string(face.lower) }
        if let from = suggestion.fromPersonId { body["fromPersonId"] = .string(from.lower) }
        try await send("POST", "/media/faces/suggestions/answer", body: body)
    }
}

/// Just enough JSON to send fields that may be null.
public enum JSONValue: Encodable, Sendable, Hashable {
    case string(String), number(Double), bool(Bool), null

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .bool(let value): try container.encode(value)
        case .null: try container.encodeNil()
        }
    }
}

// ---- from Files (CLOUD-26) ----

/// What "Add to Photos" did.
public struct PhotosImport: Codable, Sendable, Hashable {
    public struct AlbumResult: Codable, Sendable, Hashable {
        public var id: UUID
        public var title: String
        /// Made just now, rather than an album with that title already there.
        public var created: Bool
        public var added: Int
    }
    public var added: Int
    public var alreadyThere: Int
    /// Edits from sidecar files (.xmp, Google Takeout .json) applied to their pictures.
    public var sidecars: Int
    /// Files that aren't photos or videos.
    public var skipped: Int
    public var albums: [AlbumResult]
}

extension KeepboxClient {
    /// Puts photos and videos from Files (folders with everything inside) into a
    /// library. Nothing is copied, and pictures already there are skipped.
    public func addToPhotos(_ nodeIds: [UUID], library spaceId: UUID, albumPerFolder: Bool) async throws -> PhotosImport {
        struct Body: Encodable { var spaceId: String; var nodeIds: [String]; var albumPerFolder: Bool }
        return try await send("POST", "/media/import/files",
                              body: Body(spaceId: spaceId.lower, nodeIds: nodeIds.map(\.lower), albumPerFolder: albumPerFolder))
    }
}

extension FileNode {
    /// Whether "Add to Photos" applies: folders, photos and videos.
    public var canAddToPhotos: Bool {
        if isFolder { return true }
        if let type = UTType(filenameExtension: fileExtension), type.conforms(to: .image) || type.conforms(to: .movie) { return true }
        let mime = mimeType ?? ""
        return mime.hasPrefix("image/") || mime.hasPrefix("video/")
    }
}
