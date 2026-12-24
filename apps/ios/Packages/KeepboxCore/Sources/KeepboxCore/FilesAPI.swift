import CryptoKit
import Foundation

/// Files (ADR-0015): spaces, folders, search and changes, as the signed-in person.
extension KeepboxClient {
    public func me() async throws -> User {
        struct SessionResponse: Decodable { var user: User }
        return try await send("GET", "/auth/session", as: SessionResponse.self).user
    }

    public func spaces() async throws -> [Space] {
        try await send("GET", "/spaces")
    }

    /// A folder's contents (nil: the top of the space). Folders first, then by name.
    public func list(spaceId: UUID, folderId: UUID?) async throws -> [FileNode] {
        try await send("GET", "/files", query: ["spaceId": spaceId.lower, "parentId": folderId?.lower])
    }

    public func sharedWithMe() async throws -> [FileNode] {
        try await send("GET", "/files/shared")
    }

    public func search(_ query: String, limit: Int = 50) async throws -> [FileNode] {
        try await send("GET", "/files/search", query: ["q": query, "limit": String(limit)])
    }

    public func info(_ id: UUID) async throws -> NodeInfo {
        try await send("GET", "/files/\(id.lower)")
    }

    public func createFolder(name: String, spaceId: UUID, parentId: UUID?) async throws -> FileNode {
        struct Body: Encodable { var name: String; var spaceId: String; var parentId: String? }
        return try await send("POST", "/files/folders", body: Body(name: name, spaceId: spaceId.lower, parentId: parentId?.lower))
    }

    public func rename(_ id: UUID, to name: String) async throws -> FileNode {
        try await send("PATCH", "/files/\(id.lower)", body: ["name": name])
    }

    /// Into a folder, or to the top of its space (nil).
    public func move(_ id: UUID, to parentId: UUID?) async throws -> FileNode {
        let body: [String: String?] = ["parentId": parentId?.lower]
        return try await send("PATCH", "/files/\(id.lower)", body: body)
    }

    /// A new version of an existing file (same name and folder), from a local file.
    public func replaceContents(of node: FileNode, with file: URL, progress: @Sendable (Double) -> Void = { _ in }) async throws -> FileNode {
        let uploader = Uploader(client: self)
        _ = try await uploader.upload(
            file: file, name: node.name, to: .init(spaceId: node.spaceId, parentId: node.parentId), onConflict: .version,
            progress: progress
        )
        return try await info(node.id).node
    }

    /// Recoverable from the trash.
    public func trash(_ id: UUID) async throws {
        try await send("POST", "/files/\(id.lower)/trash", body: [String: String]())
    }

    /// What's in a space's trash (kept 30 days).
    public func trashed(spaceId: UUID) async throws -> [FileNode] {
        try await send("GET", "/files/trash", query: ["spaceId": spaceId.lower])
    }

    /// Back from the trash, to where it was.
    @discardableResult
    public func restore(_ id: UUID) async throws -> FileNode {
        try await send("POST", "/files/\(id.lower)/restore", body: [String: String]())
    }

    /// For good: from the trash only (owners only).
    public func deleteForever(_ id: UUID) async throws {
        try await send("DELETE", "/files/\(id.lower)")
    }

    /// Where the current version is, for streaming (Range requests, with `authorizationHeader`).
    public func contentURL(_ id: UUID) -> URL { url("/files/\(id.lower)/content") }

    /// Downloads the current version to a temporary file (the caller moves it).
    public func download(_ id: UUID, progress: (@Sendable (Double) -> Void)? = nil) async throws -> URL {
        let request = request("GET", "/files/\(id.lower)/content")
        let delegate = progress.map(DownloadProgress.init)
        let (file, response) = try await Self.transport { try await session.download(for: request, delegate: delegate) }
        try Self.check(response, (try? Data(contentsOf: file, options: .mappedIfSafe).prefix(4096)).map(Data.init) ?? Data())
        return file
    }
}

/// Uploads (CLOUD-19): small files in one request; larger ones in resumable
/// 8 MiB parts with checksums, so an interrupted upload continues where it stopped.
public struct Uploader: Sendable {
    public enum OnConflict: String, Sendable { case version, rename, fail }
    public enum Target: String, Sendable { case files, media }

    public struct Destination: Sendable {
        public var spaceId: UUID
        public var parentId: UUID?
        public var target: Target
        public init(spaceId: UUID, parentId: UUID?, target: Target = .files) {
            self.spaceId = spaceId
            self.parentId = parentId
            self.target = target
        }
    }

    public struct Status: Codable, Sendable {
        public var id: UUID
        public var size: Int64
        public var chunkSize: Int64
        public var partCount: Int
        public var received: [Int]
        public var receivedBytes: Int64
        public var nextPart: Int?
        public var status: String
    }

    /// One-request uploads up to this size.
    public static let singleRequestLimit: Int64 = 8 * 1024 * 1024

    let client: KeepboxClient
    public init(client: KeepboxClient) { self.client = client }

    /// Uploads a file; `progress` gets the fraction sent (0…1).
    public func upload(
        file: URL,
        name: String,
        to destination: Destination,
        contentType: String? = nil,
        onConflict: OnConflict = .rename,
        progress: @Sendable (Double) -> Void = { _ in }
    ) async throws -> UUID? {
        let size = try FileManager.default.attributesOfItem(atPath: file.path)[.size] as? Int64 ?? 0
        if size <= Self.singleRequestLimit && destination.target == .files {
            var request = client.request("PUT", "/files/content", query: [
                "name": name, "spaceId": destination.spaceId.lower, "parentId": destination.parentId?.lower,
                "onConflict": onConflict.rawValue,
            ])
            request.setValue(contentType ?? "application/octet-stream", forHTTPHeaderField: "Content-Type")
            let (data, response) = try await KeepboxClient.transport { try await client.session.upload(for: request, fromFile: file) }
            try KeepboxClient.check(response, data)
            progress(1)
            struct Put: Decodable { var node: FileNode }
            return try KeepboxClient.decode(Put.self, from: data).node.id
        }
        let status = try await start(file: file, size: size, name: name, to: destination, contentType: contentType, onConflict: onConflict)
        return try await resume(status, file: file, progress: progress)
    }

    func start(file: URL, size: Int64, name: String, to destination: Destination, contentType: String?, onConflict: OnConflict) async throws -> Status {
        struct Body: Encodable {
            var spaceId: String; var parentId: String?; var name: String; var size: Int64; var sha256: String
            var contentType: String?; var onConflict: String; var target: String; var fileModifiedAt: Int64?
        }
        let modified = (try? FileManager.default.attributesOfItem(atPath: file.path)[.modificationDate] as? Date)
            .flatMap { $0 }.map { Int64($0.timeIntervalSince1970 * 1000) }
        return try await client.send("POST", "/uploads", body: Body(
            spaceId: destination.spaceId.lower, parentId: destination.parentId?.lower, name: name, size: size,
            sha256: try Self.sha256(of: file), contentType: contentType, onConflict: onConflict.rawValue,
            target: destination.target.rawValue, fileModifiedAt: modified
        ))
    }

    /// Sends whatever parts the server doesn't have yet, then completes.
    /// Works for a session started earlier (after a restart: `client.send("GET", "/uploads/<id>")`).
    public func resume(_ initial: Status, file: URL, progress: @Sendable (Double) -> Void = { _ in }) async throws -> UUID? {
        let done = try await finish(initial, file: file, progress: progress)
        return done.nodeId ?? done.assetId
    }

    struct Completed: Decodable { var nodeId: UUID?; var assetId: UUID?; var status: String? }

    func finish(_ initial: Status, file: URL, progress: @Sendable (Double) -> Void) async throws -> Completed {
        var status = initial
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        while let part = status.nextPart {
            try Task.checkCancellation()
            try handle.seek(toOffset: UInt64(Int64(part - 1) * status.chunkSize))
            let chunk = try handle.read(upToCount: Int(status.chunkSize)) ?? Data()
            var request = client.request("PUT", "/uploads/\(status.id.lower)/parts/\(part)")
            request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
            request.setValue(SHA256.hash(data: chunk).hex, forHTTPHeaderField: "x-content-sha256")
            let (data, response) = try await KeepboxClient.transport { try await client.session.upload(for: request, from: chunk) }
            try KeepboxClient.check(response, data)
            status = try KeepboxClient.decode(Status.self, from: data)
            progress(status.size == 0 ? 1 : Double(status.receivedBytes) / Double(status.size))
        }
        let done: Completed = try await client.send("POST", "/uploads/\(status.id.lower)/complete")
        progress(1)
        return done
    }

    static func sha256(of file: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var hasher = SHA256()
        while let chunk = try handle.read(upToCount: 1 << 20), !chunk.isEmpty { hasher.update(data: chunk) }
        return hasher.finalize().hex
    }
}

extension Digest {
    var hex: String { map { String(format: "%02x", $0) }.joined() }
}

extension UUID {
    /// The API's spelling.
    public var lower: String { uuidString.lowercased() }
}

/// Thumbnails (CLOUD-59): photos, video frames and document pages, made by the server.
extension FileNode {
    private static let thumbnailExtensions: Set<String> = [
        "jpg", "jpeg", "png", "gif", "webp", "avif", "tif", "tiff", "bmp", "heic", "heif",
        "3fr", "arw", "cr2", "cr3", "crw", "dng", "erf", "nef", "nrw", "orf", "pef", "raf", "raw", "rw2", "rwl", "sr2", "srf", "srw", "x3f",
        "mp4", "m4v", "mov", "webm", "mkv", "avi", "3gp", "mts", "m2ts",
        "pdf", "doc", "docx", "odt", "rtf", "xls", "xlsx", "ods", "ppt", "pptx", "odp", "odg",
    ]

    /// Whether the server may have a preview (it answers 404 when it can't make one).
    public var mayHaveThumbnail: Bool {
        guard !isFolder else { return false }
        let mime = mimeType ?? ""
        return Self.thumbnailExtensions.contains(fileExtension)
            || (mime.hasPrefix("image/") && mime != "image/svg+xml") || mime.hasPrefix("video/") || mime == "application/pdf"
    }
}

extension KeepboxClient {
    /// A small WebP preview, or nil when the server has none for this file.
    public func thumbnail(of node: FileNode) async throws -> Data? {
        let request = request("GET", "/files/\(node.id.lower)/thumbnail", query: ["v": node.currentVersionId?.lower])
        let (data, response) = try await Self.transport { try await session.data(for: request) }
        if (response as? HTTPURLResponse)?.statusCode == 404 { return nil }
        try Self.check(response, data)
        return data
    }
}

/// Unzipping on the server (CLOUD-51): into a folder beside the archive.
public struct ExtractJob: Codable, Sendable, Hashable, Identifiable {
    public enum Status: String, Codable, Sendable { case queued, running, done, failed, cancelled }
    public var id: UUID
    public var nodeId: UUID
    public var spaceId: UUID
    public var archiveName: String
    /// The folder it unpacks into (once made).
    public var targetId: UUID?
    public var status: Status
    public var totalEntries: Int?
    public var doneEntries: Int
    public var totalBytes: Int64?
    public var doneBytes: Int64
    public var skipped: Int
    public var error: String?

    public var isFinished: Bool { status == .done || status == .failed || status == .cancelled }
    /// 0…1, by bytes when known, else by entries.
    public var fraction: Double {
        if let total = totalBytes, total > 0 { return min(1, Double(doneBytes) / Double(total)) }
        if let total = totalEntries, total > 0 { return min(1, Double(doneEntries) / Double(total)) }
        return status == .done ? 1 : 0
    }
}

extension FileNode {
    public var isZip: Bool { !isFolder && fileExtension == "zip" }
    /// A video the iPhone plays itself, so it can stream instead of downloading first.
    public var isStreamableVideo: Bool {
        guard !isFolder else { return false }
        return ["mp4", "m4v", "mov"].contains(fileExtension) || ["video/mp4", "video/quicktime", "video/x-m4v"].contains(mimeType ?? "")
    }
}

extension KeepboxClient {
    public func extract(_ archive: UUID) async throws -> ExtractJob {
        try await send("POST", "/files/\(archive.lower)/extract", body: [String: String]())
    }

    public func extractJob(_ id: UUID) async throws -> ExtractJob {
        try await send("GET", "/files/extract-jobs/\(id.lower)")
    }

    public func cancelExtract(_ id: UUID) async throws {
        try await send("POST", "/files/extract-jobs/\(id.lower)/cancel", body: [String: String]())
    }
}
