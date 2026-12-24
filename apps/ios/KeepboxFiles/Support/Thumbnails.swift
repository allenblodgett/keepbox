import KeepboxCore
import SwiftUI
import UIKit

/// Thumbnails, cached in memory and on disk per file version (a new version is
/// a new thumbnail, so cached ones never go stale). Files without one are
/// remembered so they aren't asked for again.
@MainActor
final class Thumbnails {
    static let shared = Thumbnails()
    private let memory = NSCache<NSString, UIImage>()
    private var none = Set<String>()
    private var loading: [String: Task<UIImage?, Never>] = [:]
    nonisolated static let directory = URL.cachesDirectory.appending(path: "Thumbnails", directoryHint: .isDirectory)
    private var directory: URL { Self.directory }

    private init() {
        memory.totalCostLimit = 48 * 1024 * 1024
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    private func key(_ node: FileNode) -> String {
        "\(node.id.lower)-\(node.currentVersionId?.lower ?? String(Int(node.updatedAt.timeIntervalSince1970)))"
    }

    func cached(_ node: FileNode) -> UIImage? { memory.object(forKey: key(node) as NSString) }

    func clear() {
        memory.removeAllObjects()
        none = []
        try? FileManager.default.removeItem(at: directory)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    func image(for node: FileNode, client: KeepboxClient) async -> UIImage? {
        guard node.mayHaveThumbnail else { return nil }
        let key = key(node)
        if let image = memory.object(forKey: key as NSString) { return image }
        if none.contains(key) { return nil }
        if let task = loading[key] { return await task.value }
        let file = directory.appending(path: "\(key).webp")
        let task = Task<UIImage?, Never> {
            if let data = try? Data(contentsOf: file), let image = UIImage(data: data) { return image }
            guard let data = try? await client.thumbnail(of: node) else { return nil }
            try? data.write(to: file, options: .atomic)
            return UIImage(data: data)
        }
        loading[key] = task
        let image = await task.value
        loading[key] = nil
        if let image {
            memory.setObject(image, forKey: key as NSString, cost: Int(image.size.width * image.size.height * 4))
        } else {
            none.insert(key)
        }
        return image
    }
}

/// A file's thumbnail, or its icon while loading and when there's none.
struct FileThumbnail: View {
    let node: FileNode
    var size: CGFloat
    var cornerRadius: CGFloat = 6
    @Environment(Session.self) private var session
    @State private var image: UIImage?

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
                    .frame(width: size, height: size)
                    .clipShape(.rect(cornerRadius: cornerRadius))
                    .accessibilityHidden(true)
            } else {
                FileIcon(node: node, size: size)
            }
        }
        .task(id: node.currentVersionId) {
            image = Thumbnails.shared.cached(node)
            if image == nil { image = await Thumbnails.shared.image(for: node, client: session.client) }
        }
    }
}
