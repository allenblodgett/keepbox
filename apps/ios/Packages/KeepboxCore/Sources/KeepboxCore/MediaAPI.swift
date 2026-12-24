import Foundation

/// A photo or video in a Photos library (CLOUD-4).
public struct MediaAsset: Codable, Sendable, Hashable, Identifiable {
    public enum Kind: String, Codable, Sendable { case photo, video }
    /// Which renditions exist, as short content hashes (cache keys).
    public struct Renditions: Codable, Sendable, Hashable {
        public var thumb: String?
        public var preview: String?
        public var poster: String?
        public var video: String?
    }
    public var id: UUID
    public var spaceId: UUID
    public var kind: Kind
    public var mimeType: String
    public var originalName: String?
    public var title: String?
    public var takenAt: Date?
    /// When it sorts in the timeline (taken, or added when unknown).
    public var sortAt: Date
    public var width: Int?
    public var height: Int?
    public var durationMs: Int?
    public var rating: Int
    public var favorite: Bool
    public var archived: Bool
    public var renditions: Renditions

    public var aspectRatio: Double? {
        guard let width, let height, width > 0, height > 0 else { return nil }
        return Double(width) / Double(height)
    }
}

/// More about one asset, for its info sheet.
public struct MediaAssetDetail: Codable, Sendable, Hashable {
    public struct Camera: Codable, Sendable, Hashable {
        public var make: String?
        public var model: String?
        public var lens: String?
        public var iso: Int?
        public var fNumber: Double?
        public var exposureTime: String?
        public var focalLength: Double?
    }
    public struct Location: Codable, Sendable, Hashable {
        public var latitude: Double?
        public var longitude: Double?
        public var city: String?
        public var country: String?
    }
    public struct Tag: Codable, Sendable, Hashable, Identifiable { public var id: UUID; public var name: String }
    public struct AlbumRef: Codable, Sendable, Hashable, Identifiable { public var id: UUID; public var title: String }
    public var description: String?
    public var sizeBytes: Int64?
    public var camera: Camera?
    public var location: Location?
    public var tags: [Tag]?
    public var albums: [AlbumRef]?
    /// What this person may do with it ("owner", "editor", "viewer"…).
    public var role: String?
    public var canEdit: Bool { role == "owner" || role == "editor" }
}

public struct TimelinePage: Codable, Sendable {
    public var items: [MediaAsset]
    public var nextCursor: String?
}

public struct Album: Codable, Sendable, Hashable, Identifiable {
    public var id: UUID
    public var spaceId: UUID
    public var title: String
    public var description: String?
    public var coverAssetId: UUID?
    public var count: Int
    public var firstAt: Date?
    public var lastAt: Date?
    public var sharedWithMe: Bool?
}

public struct AlbumDetail: Codable, Sendable {
    public var id: UUID
    public var title: String
    public var description: String?
    public var items: [MediaAsset]
}

public enum RenditionKind: String, Sendable { case thumb, preview, poster, video }

/// Photos (CLOUD-4): the timeline, renditions, favorites, albums.
extension KeepboxClient {
    /// Newest first (or oldest first), a page at a time; filters are optional.
    public func timeline(cursor: String? = nil, limit: Int = 200, favorites: Bool = false, query: String? = nil, spaceId: UUID? = nil) async throws -> TimelinePage {
        try await timeline(TimelineQuery(favorites: favorites, query: query, spaceId: spaceId), cursor: cursor, limit: limit)
    }

    public func timeline(_ q: TimelineQuery, cursor: String? = nil, limit: Int = 200) async throws -> TimelinePage {
        try await send("GET", "/media/timeline", query: [
            "cursor": cursor, "limit": String(limit),
            "favorites": q.favorites ? "true" : nil, "archived": q.archived ? "true" : nil, "trashed": q.trashed ? "true" : nil,
            "q": q.query?.isEmpty == false ? q.query : nil, "spaceId": q.spaceId?.lower, "kind": q.kind?.rawValue,
            "place": q.place, "tagId": q.tagId?.lower, "personId": q.personId?.lower,
            "order": q.oldestFirst ? "oldest" : nil,
        ])
    }

    public func mediaAsset(_ id: UUID) async throws -> (asset: MediaAsset, detail: MediaAssetDetail) {
        let data = try await sendRaw("GET", "/media/assets/\(id.lower)")
        return (try Self.decode(MediaAsset.self, from: data), try Self.decode(MediaAssetDetail.self, from: data))
    }

    /// Where a rendition is (with its version, so it can be cached for good).
    public func renditionURL(_ asset: MediaAsset, _ kind: RenditionKind) -> URL {
        let version: String? = switch kind {
        case .thumb: asset.renditions.thumb
        case .preview: asset.renditions.preview
        case .poster: asset.renditions.poster
        case .video: asset.renditions.video
        }
        return url("/media/assets/\(asset.id.lower)/rendition/\(kind.rawValue)", query: ["v": version])
    }

    public func rendition(_ asset: MediaAsset, _ kind: RenditionKind) async throws -> Data {
        var request = URLRequest(url: renditionURL(asset, kind))
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        let (data, response) = try await Self.transport { try await session.data(for: request) }
        try Self.check(response, data)
        return data
    }

    /// A link to play this video without the sign-in header (an Apple TV over
    /// AirPlay fetches it itself), signed by the server and good for 12 hours.
    public func playbackLink(_ asset: MediaAsset) async throws -> URL {
        try await playbackLink(path: "/media/assets/\(asset.id.lower)/playback-link")
    }

    /// The same for a file in Files.
    public func playbackLink(file id: UUID) async throws -> URL {
        try await playbackLink(path: "/files/\(id.lower)/playback-link")
    }

    private func playbackLink(path: String) async throws -> URL {
        struct Link: Decodable { let url: URL }
        let link: Link = try await send("GET", path)
        return link.url
    }

    public func originalURL(_ asset: MediaAsset) -> URL {
        url("/media/assets/\(asset.id.lower)/original")
    }

    /// The original, downloaded to a temporary file.
    public func downloadOriginal(_ asset: MediaAsset) async throws -> URL {
        var request = URLRequest(url: originalURL(asset))
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        let (file, response) = try await Self.transport { try await session.download(for: request) }
        try Self.check(response, Data())
        // A fresh folder of its own, and the server's name made safe: a name like ".."
        // must never point at (and replace) anything outside it.
        let folder = URL.temporaryDirectory.appending(path: "Original-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let named = try SafeFileName.url(for: asset.originalName, in: folder, fallback: asset.id.lower)
        try FileManager.default.moveItem(at: file, to: named)
        return named
    }

    /// The original, downloaded to `destination`, reporting how much has arrived (0…1) as it goes.
    /// Cancelling the calling task cancels the download.
    public func downloadOriginal(
        _ asset: MediaAsset,
        to destination: URL,
        progress: @escaping @Sendable (Double) -> Void
    ) async throws {
        var request = URLRequest(url: originalURL(asset))
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        let observer = DownloadProgress(progress)
        let (file, response) = try await Self.transport { try await session.download(for: request, delegate: observer) }
        try Self.check(response, Data())
        progress(1)
        try? FileManager.default.removeItem(at: destination)
        try FileManager.default.moveItem(at: file, to: destination)
    }

    /// The header that authorizes media requests (for players that fetch by themselves).
    public var authorizationHeader: [String: String] {
        token.map { ["Authorization": "Bearer \($0)"] } ?? [:]
    }

    public func setFavorite(_ id: UUID, _ favorite: Bool) async throws {
        try await send(favorite ? "PUT" : "DELETE", "/media/assets/\(id.lower)/favorite")
    }

    /// To the library's trash (restorable for a while).
    public func trashMedia(_ ids: [UUID]) async throws {
        try await send("POST", "/media/assets/trash", body: ["ids": ids.map(\.lower)])
    }

    public func albums() async throws -> [Album] {
        try await send("GET", "/media/albums")
    }

    public func album(_ id: UUID) async throws -> AlbumDetail {
        try await send("GET", "/media/albums/\(id.lower)")
    }
}

/// Adding to a Photos library (backup): straight into the library, never through Files.
extension Uploader {
    public enum MediaOutcome: String, Sendable {
        /// New in the library.
        case added
        /// The library already had exactly this (by content).
        case duplicate
        /// Joined its photo as a sidecar (XMP, RAW+JPEG).
        case sidecar
    }

    public func addToLibrary(
        file: URL, name: String, spaceId: UUID, contentType: String?, progress: @Sendable (Double) -> Void = { _ in }
    ) async throws -> (assetId: UUID?, outcome: MediaOutcome) {
        let size = try FileManager.default.attributesOfItem(atPath: file.path)[.size] as? Int64 ?? 0
        let status = try await start(
            file: file, size: size, name: name, to: .init(spaceId: spaceId, parentId: nil, target: .media),
            contentType: contentType, onConflict: .rename
        )
        let done = try await finish(status, file: file, progress: progress)
        return (done.assetId, MediaOutcome(rawValue: done.status ?? "added") ?? .added)
    }
}

// MARK: - Albums: adding and removing

extension KeepboxClient {
    /// A new album in a library, optionally with photos already in it.
    @discardableResult
    public func createAlbum(title: String, spaceId: UUID, assetIds: [UUID] = []) async throws -> UUID {
        struct Body: Encodable { var title: String; var spaceId: String; var assetIds: [String] }
        struct Created: Decodable { var id: UUID }
        return try await send("POST", "/media/albums", body: Body(title: title, spaceId: spaceId.lower, assetIds: assetIds.map(\.lower)), as: Created.self).id
    }

    public func addToAlbum(_ album: UUID, _ assets: [UUID]) async throws {
        try await send("POST", "/media/albums/\(album.lower)/items", body: ["ids": assets.map(\.lower)])
    }

    /// Out of the album only (the photos stay in the library).
    public func removeFromAlbum(_ album: UUID, _ assets: [UUID]) async throws {
        try await send("POST", "/media/albums/\(album.lower)/items/remove", body: ["ids": assets.map(\.lower)])
    }
}

// MARK: - People (face recognition, CLOUD-44)

public struct FaceSettings: Codable, Sendable, Hashable {
    /// The installation allows face recognition at all.
    public var allowed: Bool
    /// This library has it on.
    public var enabled: Bool
    /// This person may turn it on or off for the library.
    public var canChange: Bool
    public var scanned: Int
    public var total: Int
}

public struct Person: Codable, Sendable, Hashable, Identifiable {
    public var id: UUID
    public var name: String?
    public var hidden: Bool
    public var faceCount: Int
    public var photoCount: Int
    public var coverFaceId: UUID?
}

public struct Face: Codable, Sendable, Hashable, Identifiable {
    public struct Box: Codable, Sendable, Hashable { public var x: Double; public var y: Double; public var w: Double; public var h: Double }
    public var id: UUID
    public var box: Box
    public var personId: UUID?
    public var personName: String?
}

extension KeepboxClient {
    public func faceSettings(_ spaceId: UUID) async throws -> FaceSettings {
        try await send("GET", "/media/faces/settings", query: ["spaceId": spaceId.lower])
    }

    public func setFaceRecognition(_ spaceId: UUID, enabled: Bool) async throws {
        struct Body: Encodable { var spaceId: String; var enabled: Bool }
        try await send("PUT", "/media/faces/settings", body: Body(spaceId: spaceId.lower, enabled: enabled))
    }

    public func people(in spaceId: UUID) async throws -> [Person] {
        try await send("GET", "/media/people", query: ["spaceId": spaceId.lower])
    }

    public func renamePerson(_ id: UUID, to name: String) async throws {
        try await send("PATCH", "/media/people/\(id.lower)", body: ["name": name])
    }

    public func hidePerson(_ id: UUID, _ hidden: Bool) async throws {
        try await send("PATCH", "/media/people/\(id.lower)", body: ["hidden": hidden])
    }

    /// Who's in a photo.
    public func faces(in asset: UUID) async throws -> [Face] {
        try await send("GET", "/media/assets/\(asset.lower)/faces")
    }

    /// A square crop of one face.
    public func faceCrop(_ face: UUID, size: Int = 160) async throws -> Data {
        try await sendRaw("GET", "/media/faces/\(face.lower)/crop", query: ["size": String(size)])
    }

    /// One person's photos, newest first.
    public func timeline(person: UUID, cursor: String? = nil) async throws -> TimelinePage {
        try await send("GET", "/media/timeline", query: ["personId": person.lower, "cursor": cursor, "limit": "200"])
    }
}

extension KeepboxClient {
    /// Says who a face is: by name (an existing person with that name, or a new one).
    @discardableResult
    public func nameFace(_ face: UUID, as name: String) async throws -> UUID {
        struct Named: Decodable { var personId: UUID }
        return try await send("PUT", "/media/faces/\(face.lower)/person", body: ["name": name], as: Named.self).personId
    }
}

/// Passes a download's progress on: URLSession tells it the task it made, and it watches that task.
final class DownloadProgress: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let report: @Sendable (Double) -> Void
    private var observation: NSKeyValueObservation?

    init(_ report: @escaping @Sendable (Double) -> Void) {
        self.report = report
    }

    func urlSession(_ session: URLSession, didCreateTask task: URLSessionTask) {
        observation = task.progress.observe(\.fractionCompleted) { [report] progress, _ in
            report(progress.fractionCompleted)
        }
    }
}
