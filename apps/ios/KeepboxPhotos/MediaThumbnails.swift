import KeepboxCore
import SwiftUI
import UIKit

/// Renditions cached in memory and on disk by their content hash (they never change).
@MainActor
final class MediaImages {
    static let shared = MediaImages()
    private let memory = NSCache<NSString, UIImage>()
    private var loading: [String: Task<UIImage?, Never>] = [:]
    nonisolated static let directory = URL.cachesDirectory.appending(path: "Renditions", directoryHint: .isDirectory)
    /// Thumbnails and previews beyond this go, oldest first (they load again when needed).
    nonisolated static let limit: Int64 = 3_000_000_000
    private var directory: URL { Self.directory }

    private init() {
        memory.totalCostLimit = 96 * 1024 * 1024
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    private func key(_ asset: MediaAsset, _ kind: RenditionKind) -> String? {
        let hash: String? = switch kind {
        case .thumb: asset.renditions.thumb
        case .preview: asset.renditions.preview ?? asset.renditions.poster
        case .poster: asset.renditions.poster
        case .video: nil
        }
        return hash.map { "\(asset.id.lower)-\(kind.rawValue)-\($0)" }
    }

    func clear() {
        memory.removeAllObjects()
        try? FileManager.default.removeItem(at: directory)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    /// Keeps the folder under `limit`, dropping the oldest first. Slow on a big
    /// library: run it off the main thread.
    nonisolated static func prune() {
        CacheFolder.prune(directory, limit: limit)
    }

    func cached(_ asset: MediaAsset, _ kind: RenditionKind) -> UIImage? {
        key(asset, kind).flatMap { memory.object(forKey: $0 as NSString) }
    }

    func image(_ asset: MediaAsset, _ kind: RenditionKind, client: KeepboxClient) async -> UIImage? {
        // Videos' previews are their poster frames.
        let kind: RenditionKind = kind == .preview && asset.kind == .video ? .poster : kind
        guard let key = key(asset, kind) else { return nil }
        if let image = memory.object(forKey: key as NSString) { return image }
        if let task = loading[key] { return await task.value }
        let file = directory.appending(path: "\(key).webp")
        let task = Task<UIImage?, Never> {
            if let data = try? Data(contentsOf: file), let image = UIImage(data: data) { return image }
            guard let data = try? await client.rendition(asset, kind) else { return nil }
            try? data.write(to: file, options: .atomic)
            return UIImage(data: data)
        }
        loading[key] = task
        let image = await task.value
        loading[key] = nil
        if let image { memory.setObject(image, forKey: key as NSString, cost: Int(image.size.width * image.size.height * 4)) }
        return image
    }
}

/// A square grid tile.
struct AssetTile: View {
    let asset: MediaAsset
    /// Selecting: whether this one is chosen (nil when not selecting).
    var selected: Bool?
    /// Exactly this size (mosaic); square when nil.
    var size: CGSize?
    /// Large tiles: the preview rendition, sharper than the thumbnail.
    var sharp = false
    @Environment(PhotosSession.self) private var session
    @State private var image: UIImage?

    @ViewBuilder private var tileBase: some View {
        if let size {
            Color(.secondarySystemFill).frame(width: size.width, height: size.height)
        } else {
            Color(.secondarySystemFill).aspectRatio(1, contentMode: .fit)
        }
    }

    var body: some View {
        tileBase
            .overlay {
                if let image {
                    Image(uiImage: image).resizable().scaledToFill()
                }
            }
            .clipped()
            .overlay(alignment: .bottomTrailing) {
                if asset.kind == .video, let ms = asset.durationMs {
                    Text(Duration.milliseconds(ms).formatted(.time(pattern: .minuteSecond)))
                        .font(.caption2.bold())
                        .foregroundStyle(.white)
                        .shadow(radius: 2)
                        .padding(4)
                }
            }
            .overlay(alignment: .bottomLeading) {
                if asset.favorite {
                    Image(systemName: "heart.fill").font(.caption2).foregroundStyle(.white).shadow(radius: 2).padding(4)
                }
            }
            .overlay(alignment: .topTrailing) {
                if let selected {
                    Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                        .font(.title3)
                        .foregroundStyle(selected ? Color.white : Color.white.opacity(0.9), selected ? Color.accentColor : Color.black.opacity(0.25))
                        .padding(5)
                }
            }
            .opacity(selected == true ? 0.85 : 1)
            .contentShape(.rect)
            .accessibilityElement()
            .accessibilityAddTraits(selected == true ? .isSelected : [])
            .accessibilityLabel(asset.title ?? asset.originalName ?? (asset.kind == .video ? "Video" : "Photo"))
            .accessibilityIdentifier("asset")
            .task(id: "\(asset.renditions.thumb ?? "")|\(sharp)") {
                let images = MediaImages.shared
                image = (sharp ? images.cached(asset, .preview) : nil) ?? images.cached(asset, .thumb)
                if image == nil { image = await images.image(asset, .thumb, client: session.client) }
                if sharp, let better = await images.image(asset, .preview, client: session.client) { image = better }
            }
    }
}
