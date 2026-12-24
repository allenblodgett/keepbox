import KeepboxCore
import Foundation

/// Files opened recently, kept in Caches (the system may clear them) per account,
/// and keyed by the file's last change so an edited file is fetched again. Only
/// the newest version of a file is kept, and the least recently opened go once
/// they add up to more than `limit`.
enum Downloads {
    static let root = URL.cachesDirectory.appending(path: "Downloads", directoryHint: .isDirectory)
    static let limit: Int64 = 2_000_000_000

    static func folder(for account: Account) -> URL {
        root.appending(path: account.id.replacingOccurrences(of: "|", with: "-"), directoryHint: .isDirectory)
    }

    static func location(of node: FileNode, account: Account) -> URL {
        let version = Int(node.updatedAt.timeIntervalSince1970 * 1000)
        return folder(for: account)
            .appending(path: "\(node.id.lower)-\(version)", directoryHint: .isDirectory)
            .appending(path: SafeFileName.make(node.name, fallback: node.id.lower))
    }

    /// The local copy, downloading it first if needed.
    static func fetch(_ node: FileNode, account: Account, client: KeepboxClient, transfers: Transfers) async throws -> URL {
        let target = location(of: node, account: account)
        let entry = target.deletingLastPathComponent()
        if FileManager.default.fileExists(atPath: target.path) {
            // Most recently opened stays longest.
            try? FileManager.default.setAttributes([.modificationDate: Date.now], ofItemAtPath: entry.path)
            return target
        }
        let temporary = try await transfers.track(node, .opening) { try await client.download(node.id, progress: $0) }
        try FileManager.default.createDirectory(at: entry, withIntermediateDirectories: true)
        try? FileManager.default.removeItem(at: target)
        guard SafeFileName.isInside(target, entry) else { throw KeepboxError.network("Unsafe file name") }
        try FileManager.default.moveItem(at: temporary, to: target)
        LocalProtection.protect(target)
        prune(folder(for: account), keeping: entry, limit: limit)
        return target
    }

    /// Drops older versions of the file in `keeping`, then the least recently
    /// used entries until the rest fit in `limit`.
    static func prune(_ folder: URL, keeping: URL, limit: Int64) {
        let id = keeping.lastPathComponent.split(separator: "-").dropLast().joined(separator: "-")
        var entries = Storage.entries(in: folder)
        for entry in entries where entry.url.lastPathComponent != keeping.lastPathComponent
            && entry.url.lastPathComponent.hasPrefix(id + "-") {
            try? FileManager.default.removeItem(at: entry.url)
        }
        entries = Storage.entries(in: folder).sorted { $0.modified > $1.modified }
        var total: Int64 = 0
        for entry in entries {
            total += entry.size
            if total > limit && entry.url.lastPathComponent != keeping.lastPathComponent {
                try? FileManager.default.removeItem(at: entry.url)
            }
        }
    }

    /// What's here for this account: one file per entry.
    static func usage(_ account: Account) -> (count: Int, size: Int64) {
        let entries = Storage.entries(in: folder(for: account))
        return (entries.count, entries.reduce(0) { $0 + $1.size })
    }

    static func clear(_ account: Account) {
        try? FileManager.default.removeItem(at: folder(for: account))
    }
}

/// Sizes on disk.
enum Storage {
    struct Entry {
        var url: URL
        var size: Int64
        var modified: Date
    }

    /// The items directly in `folder`, each with everything under it added up.
    static func entries(in folder: URL) -> [Entry] {
        let items = (try? FileManager.default.contentsOfDirectory(
            at: folder, includingPropertiesForKeys: [.contentModificationDateKey], options: [.skipsHiddenFiles]
        )) ?? []
        return items.map { url in
            let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            return Entry(url: url, size: size(of: url), modified: modified)
        }
    }

    /// A file's size, or a folder's contents added up (as allocated on disk).
    static func size(of url: URL) -> Int64 {
        let keys: Set<URLResourceKey> = [.totalFileAllocatedSizeKey, .fileAllocatedSizeKey, .isDirectoryKey]
        guard let values = try? url.resourceValues(forKeys: keys) else { return 0 }
        guard values.isDirectory == true else {
            return Int64(values.totalFileAllocatedSize ?? values.fileAllocatedSize ?? 0)
        }
        var total: Int64 = 0
        let walker = FileManager.default.enumerator(at: url, includingPropertiesForKeys: Array(keys))
        while let file = walker?.nextObject() as? URL {
            let values = try? file.resourceValues(forKeys: keys)
            if values?.isDirectory != true {
                total += Int64(values?.totalFileAllocatedSize ?? values?.fileAllocatedSize ?? 0)
            }
        }
        return total
    }

    static func format(_ bytes: Int64) -> String {
        let formatter = ByteCountFormatter()
        formatter.countStyle = .file
        formatter.allowsNonnumericFormatting = false // "0 KB", not "Zero KB"
        return formatter.string(fromByteCount: bytes)
    }
}
