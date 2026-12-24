import AppKit
import FinderSync

/// Badges on files and folders in full-offline folders (ADR-0042): synced,
/// syncing, or an error, as ownCloud and Nextcloud show them. Reads the
/// status the app writes for each folder.
final class FinderSync: FIFinderSync, @unchecked Sendable {
    private var statuses: [FolderStatus] = []
    private var lastData: [Data] = []
    /// Items Finder has asked about, to update when their status changes.
    private var shown: [URL: FolderStatus.Badge] = [:]
    private let lock = NSLock()
    private var timer: Timer?

    override init() {
        super.init()
        let controller = FIFinderSyncController.default()
        controller.setBadgeImage(Self.badge("checkmark.circle.fill", .systemGreen), label: "Synced", forBadgeIdentifier: FolderStatus.Badge.synced.rawValue)
        controller.setBadgeImage(Self.badge("arrow.triangle.2.circlepath.circle.fill", .systemBlue), label: "Syncing", forBadgeIdentifier: FolderStatus.Badge.syncing.rawValue)
        controller.setBadgeImage(Self.badge("exclamationmark.circle.fill", .systemYellow), label: "Couldn’t sync", forBadgeIdentifier: FolderStatus.Badge.error.rawValue)
        controller.setBadgeImage(Self.badge("pause.circle.fill", .systemGray), label: "Paused", forBadgeIdentifier: FolderStatus.Badge.paused.rawValue)
        reload()
        // The app rewrites the status files as it syncs; look every second.
        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.reload() }
    }

    private func reload() {
        let files = (try? FileManager.default.contentsOfDirectory(at: FolderStatus.folder, includingPropertiesForKeys: nil)) ?? []
        let data = files.sorted { $0.path < $1.path }.compactMap { try? Data(contentsOf: $0) }
        guard data != lastData else { return }
        lastData = data
        let now = data.compactMap { try? JSONDecoder().decode(FolderStatus.self, from: $0) }
        lock.withLock { statuses = now }
        FIFinderSyncController.default().directoryURLs = Set(now.map { URL(fileURLWithPath: $0.root, isDirectory: true) })
        // Update what Finder is showing whose badge changed.
        let changed: [(URL, FolderStatus.Badge)] = lock.withLock {
            shown.compactMap { url, old in
                guard let new = badge(for: url), new != old else { return nil }
                return (url, new)
            }
        }
        for (url, badge) in changed {
            lock.withLock { shown[url] = badge }
            FIFinderSyncController.default().setBadgeIdentifier(badge.rawValue, for: url)
        }
    }

    private func badge(for url: URL) -> FolderStatus.Badge? {
        let path = url.standardizedFileURL.path
        for status in statuses {
            let root = URL(fileURLWithPath: status.root).standardizedFileURL.path
            if path == root { return status.badge(for: "") }
            if path.hasPrefix(root + "/") { return status.badge(for: String(path.dropFirst(root.count + 1))) }
        }
        return nil
    }

    override func requestBadgeIdentifier(for url: URL) {
        let result: FolderStatus.Badge? = lock.withLock {
            let b = badge(for: url)
            shown[url] = b
            return b
        }
        guard let result else { return }
        FIFinderSyncController.default().setBadgeIdentifier(result.rawValue, for: url)
    }

    override func endObservingDirectory(at url: URL) {
        lock.withLock { shown = shown.filter { !$0.key.path.hasPrefix(url.path + "/") } }
    }

    private static func badge(_ symbol: String, _ color: NSColor) -> NSImage {
        let config = NSImage.SymbolConfiguration(pointSize: 64, weight: .bold)
            .applying(.init(paletteColors: [.white, color]))
        return NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?.withSymbolConfiguration(config) ?? NSImage()
    }
}
