import ImageIO
import Network
import KeepboxCore
import SwiftUI
import UIKit

/// Whether the current connection costs money or is in Low Data Mode (cellular,
/// a personal hotspot). Full-resolution originals then wait until you zoom in.
@MainActor
@Observable
final class NetworkCost {
    static let shared = NetworkCost()
    private(set) var expensive = false
    private let monitor = NWPathMonitor()

    private init() {
        monitor.pathUpdateHandler = { path in
            let expensive = path.isExpensive || path.isConstrained
            Task { @MainActor in NetworkCost.shared.expensive = expensive }
        }
        monitor.start(queue: DispatchQueue(label: "keepbox.network-cost", qos: .utility))
    }
}

/// Full-resolution originals of photos, as Apple Photos does it: the viewer shows
/// the thumbnail and the 2048 px preview first, then the original once it has
/// downloaded. Kept on disk (the most recently viewed, up to 1 GB).
@MainActor
final class OriginalImages {
    static let shared = OriginalImages()
    nonisolated static let directory = URL.cachesDirectory.appending(path: "Originals", directoryHint: .isDirectory)
    nonisolated static let limit: Int64 = 1_000_000_000
    private var directory: URL { Self.directory }
    /// The longest side the original is decoded at: a 50-megapixel RAW at full size
    /// would take hundreds of megabytes of memory.
    private let maxPixels = 6144

    private init() {
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    /// Whether the original has more detail than the 2048 px preview (unknown size: assume so).
    static func worthLoading(_ asset: MediaAsset) -> Bool {
        guard asset.kind == .photo else { return false }
        guard let width = asset.width, let height = asset.height else { return true }
        return max(width, height) > 2048
    }

    private func file(_ asset: MediaAsset) -> URL { directory.appending(path: asset.id.lower) }

    /// Already on this device, so it can be shown without any waiting.
    func isDownloaded(_ asset: MediaAsset) -> Bool {
        FileManager.default.fileExists(atPath: file(asset).path)
    }

    /// The original, downloading it first if needed and reporting progress (0…1).
    /// Cancelling the caller's task (swiping to another photo) stops the download.
    func load(_ asset: MediaAsset, client: KeepboxClient, progress: @escaping @MainActor (Double) -> Void) async -> UIImage? {
        let target = file(asset)
        if !FileManager.default.fileExists(atPath: target.path) {
            let partial = directory.appending(path: "\(asset.id.lower).partial")
            do {
                try await client.downloadOriginal(asset, to: partial) { fraction in
                    Task { @MainActor in progress(fraction) }
                }
                try? FileManager.default.removeItem(at: target)
                try FileManager.default.moveItem(at: partial, to: target)
                LocalProtection.protect(target)
            } catch {
                try? FileManager.default.removeItem(at: partial)
                return nil
            }
            prune()
        } else {
            // Most recently viewed stays longest.
            try? FileManager.default.setAttributes([.modificationDate: Date.now], ofItemAtPath: target.path)
        }
        let maxPixels = maxPixels
        return await Task.detached(priority: .userInitiated) {
            Self.decode(target, maxPixels: maxPixels)
        }.value
    }

    /// Decodes at most `maxPixels` on the longest side, upright (EXIF orientation applied).
    nonisolated static func decode(_ url: URL, maxPixels: Int) -> UIImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixels,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: image)
    }

    /// Keeps the folder under its limit, dropping the least recently viewed first.
    private func prune() {
        CacheFolder.prune(directory, limit: Self.limit)
    }

    func clear() {
        try? FileManager.default.removeItem(at: directory)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }
}

/// A folder of cached files: its size, and trimming it.
enum CacheFolder {
    static func size(_ folder: URL) -> Int64 {
        entries(folder).reduce(0) { $0 + $1.size }
    }

    /// Drops the least recently changed files until the rest fit in `limit`.
    static func prune(_ folder: URL, limit: Int64) {
        let entries = entries(folder)
        var total = entries.reduce(0) { $0 + $1.size }
        for entry in entries.sorted(by: { $0.date < $1.date }) where total > limit {
            try? FileManager.default.removeItem(at: entry.url)
            total -= entry.size
        }
    }

    private static func entries(_ folder: URL) -> [(url: URL, date: Date, size: Int64)] {
        let keys: [URLResourceKey] = [.contentModificationDateKey, .totalFileAllocatedSizeKey]
        guard let files = try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: keys) else { return [] }
        return files.compactMap { url in
            guard let values = try? url.resourceValues(forKeys: Set(keys)) else { return nil }
            return (url, values.contentModificationDate ?? .distantPast, Int64(values.totalFileAllocatedSize ?? 0))
        }
    }
}

/// The little pie that fills in while the original downloads.
struct DownloadPie: View {
    let fraction: Double

    var body: some View {
        ZStack {
            Circle().fill(.black.opacity(0.35))
            Circle().stroke(.white.opacity(0.9), lineWidth: 1.5)
            PieSlice(fraction: fraction).fill(.white.opacity(0.9)).padding(3)
        }
        .frame(width: 22, height: 22)
        .animation(.linear(duration: 0.15), value: fraction)
        .accessibilityElement()
        .accessibilityLabel("Downloading full resolution")
        .accessibilityValue("\(Int(fraction * 100)) percent")
        .accessibilityIdentifier("originalProgress")
    }
}

private struct PieSlice: Shape {
    var fraction: Double
    var animatableData: Double {
        get { fraction }
        set { fraction = newValue }
    }

    func path(in rect: CGRect) -> Path {
        var path = Path()
        let center = CGPoint(x: rect.midX, y: rect.midY)
        path.move(to: center)
        path.addArc(center: center, radius: min(rect.width, rect.height) / 2,
                    startAngle: .degrees(-90), endAngle: .degrees(-90 + 360 * max(0, min(1, fraction))), clockwise: false)
        path.closeSubpath()
        return path
    }
}
