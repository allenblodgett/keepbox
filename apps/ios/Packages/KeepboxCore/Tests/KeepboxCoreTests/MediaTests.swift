import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import KeepboxCore

private let env = ProcessInfo.processInfo.environment

/// A small, unique JPEG (random colour, so the library has never seen it).
private func makeJPEG() throws -> URL {
    let context = CGContext(data: nil, width: 640, height: 480, bitsPerComponent: 8, bytesPerRow: 0,
                            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
    context.setFillColor(red: .random(in: 0...1), green: .random(in: 0...1), blue: .random(in: 0...1), alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: 640, height: 480))
    context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
    context.fillEllipse(in: CGRect(x: .random(in: 0...400), y: 100, width: 200, height: 200))
    let url = FileManager.default.temporaryDirectory.appending(path: "IMG_\(UUID().uuidString.prefix(6)).jpg")
    let destination = CGImageDestinationCreateWithURL(url as CFURL, UTType.jpeg.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(destination, context.makeImage()!, nil)
    CGImageDestinationFinalize(destination)
    return url
}

/// Progress reports from another thread.
private final class Reports: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [Double] = []
    func add(_ value: Double) { lock.withLock { values.append(value) } }
    var last: Double? { lock.withLock { values.last } }
}

@Suite(.enabled(if: env["KEEPBOX_TEST_SERVER"] != nil), .serialized)
struct Media {
    @Test func backsUpToTheLibraryOnceAndBrowsesIt() async throws {
        let discovery = try await ServerDiscovery.discover(env["KEEPBOX_TEST_SERVER"]!)
        let anonymous = KeepboxClient(apiBaseURL: discovery.apiBaseUrl, token: nil)
        var request = anonymous.request("POST", "/auth/login")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["email": env["KEEPBOX_TEST_EMAIL"]!, "password": env["KEEPBOX_TEST_PASSWORD"]!])
        struct Login: Decodable { var token: String }
        let client = KeepboxClient(apiBaseURL: discovery.apiBaseUrl, token: try JSONDecoder().decode(Login.self, from: try await anonymous.perform(request)).token)
        let space = try #require(try await client.spaces().first(where: \.isPersonal))

        let photo = try makeJPEG()
        let uploader = Uploader(client: client)
        let first = try await uploader.addToLibrary(file: photo, name: photo.lastPathComponent, spaceId: space.id, contentType: "image/jpeg")
        #expect(first.outcome == .added)
        let assetId = try #require(first.assetId)
        // Backing up again: the library already has it.
        let again = try await uploader.addToLibrary(file: photo, name: photo.lastPathComponent, spaceId: space.id, contentType: "image/jpeg")
        #expect(again.outcome == .duplicate)

        let page = try await client.timeline(limit: 50)
        #expect(page.items.contains { $0.id == assetId })
        // The worker makes the renditions.
        var asset = try await client.mediaAsset(assetId).asset
        let deadline = Date.now.addingTimeInterval(60)
        while asset.renditions.thumb == nil && Date.now < deadline {
            try await Task.sleep(for: .seconds(1))
            asset = try await client.mediaAsset(assetId).asset
        }
        #expect(asset.renditions.thumb != nil, "no thumbnail (is the worker running?)")
        if asset.renditions.thumb != nil {
            #expect(try await client.rendition(asset, .thumb).count > 100)
        }
        #expect(asset.width == 640 && asset.height == 480)

        try await client.setFavorite(assetId, true)
        #expect(try await client.timeline(favorites: true).items.contains { $0.id == assetId })
        try await client.setFavorite(assetId, false)
        _ = try await client.albums()
        let original = try await client.downloadOriginal(asset)
        #expect(try Data(contentsOf: original) == Data(contentsOf: photo))
        // With progress, into a file of our choosing (the viewer's full-resolution download).
        let target = FileManager.default.temporaryDirectory.appending(path: "original-\(UUID().uuidString)")
        let seen = Reports()
        try await client.downloadOriginal(asset, to: target) { seen.add($0) }
        #expect(try Data(contentsOf: target) == Data(contentsOf: photo))
        #expect(seen.last == 1)
        // Albums: make one with the photo, add a second, take one out.
        let second = try #require(try await uploader.addToLibrary(file: try makeJPEG(), name: "second.jpg", spaceId: space.id, contentType: "image/jpeg").assetId)
        let albumId = try await client.createAlbum(title: "Trip \(UUID().uuidString.prefix(4))", spaceId: space.id, assetIds: [assetId])
        try await client.addToAlbum(albumId, [second])
        #expect(Set(try await client.album(albumId).items.map(\.id)) == [assetId, second])
        try await client.removeFromAlbum(albumId, [assetId])
        #expect(try await client.album(albumId).items.map(\.id) == [second])
        #expect(try await client.albums().contains { $0.id == albumId && $0.count == 1 })
        // Removing from an album keeps the photo in the library.
        #expect(try await client.timeline(limit: 50).items.contains { $0.id == assetId })

        // Comments on a photo.
        try await client.addComment(on: .photo(assetId), body: "Golden hour")
        #expect(try await client.comments(on: .photo(assetId)).comments.map(\.body) == ["Golden hour"])
        #expect(try await client.commentCounts([assetId], type: "media.asset")[assetId]?.total == 1)

        // Face recognition: whatever this server allows, the settings answer.
        let faces = try await client.faceSettings(space.id)
        if faces.enabled { _ = try await client.people(in: space.id) }
        #expect(try await client.faces(in: assetId).isEmpty) // a plain colour has no faces

        // Details and tags, as on the web.
        try await client.updateAsset(assetId, title: .some("Golden hour"), description: .some("From the ridge"), rating: 4)
        try await client.setTags(assetId, ["sunset", "hike"])
        let detail = try await client.mediaAsset(assetId)
        #expect(detail.asset.title == "Golden hour" && detail.asset.rating == 4)
        #expect(Set(detail.detail.tags?.map(\.name) ?? []) == ["sunset", "hike"])
        #expect(detail.detail.canEdit)
        let sunset = try #require(try await client.tags(in: space.id).first { $0.name == "sunset" })
        #expect(try await client.timeline(TimelineQuery(tagId: sunset.id)).items.map(\.id) == [assetId])
        #expect(try await client.timeline(TimelineQuery(kind: .video)).items.contains { $0.id == assetId } == false)

        // Archive: out of the timeline, still in the archive.
        try await client.updateAsset(assetId, archived: true)
        #expect(try await client.timeline(limit: 50).items.contains { $0.id == assetId } == false)
        #expect(try await client.timeline(TimelineQuery(archived: true)).items.contains { $0.id == assetId })
        try await client.updateAsset(assetId, archived: false)

        // Trash: restore, and delete for good.
        try await client.trashMedia([second])
        #expect(try await client.timeline(TimelineQuery(trashed: true)).items.contains { $0.id == second })
        try await client.restoreMedia([second])
        #expect(try await client.timeline(limit: 50).items.contains { $0.id == second })
        try await client.trashMedia([second])
        try await client.deleteMediaForever([second])
        #expect(try await client.timeline(TimelineQuery(trashed: true)).items.contains { $0.id == second } == false)

        // Places and duplicates answer (empty for plain colours).
        _ = try await client.places()
        let duplicates = try await client.duplicates(in: space.id)
        #expect(duplicates.canEdit)

        // Albums: rename, describe, cover, share by link, delete (the photos stay).
        try await client.updateAlbum(albumId, title: "Renamed", description: .some("Summer"), coverAssetId: nil)
        #expect(try await client.albums().first { $0.id == albumId }?.title == "Renamed")
        if try await client.sharingPolicy().linksEnabled {
            let link = try await client.createLink(for: .album(albumId), scope: .view, expiresAt: nil, password: nil)
            #expect(try await client.links(for: .album(albumId)).map(\.id) == [link.link.id])
        }
        try await client.deleteAlbum(albumId)
        #expect(try await client.albums().contains { $0.id == albumId } == false)

        try await client.trashMedia([assetId])
        #expect(try await client.timeline(limit: 50).items.contains { $0.id == assetId } == false)
    }
}
