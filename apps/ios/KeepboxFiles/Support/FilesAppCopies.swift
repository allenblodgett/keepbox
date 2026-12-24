import KeepboxCore
import FileProvider
import UniformTypeIdentifiers

/// Files downloaded through Apple's Files app (the system keeps them for the
/// File Provider extension, and they count toward this app's storage). Removing
/// them leaves the files in place, to download again when opened.
enum FilesAppCopies {
    struct Copy {
        var identifier: NSFileProviderItemIdentifier
        var name: String
        var size: Int64
    }

    private static func manager(_ account: Account) -> NSFileProviderManager? {
        NSFileProviderManager(for: NSFileProviderDomain(identifier: .init(account.domainIdentifier), displayName: account.serverName))
    }

    /// How much is downloaded: measured on disk where the app may look, otherwise
    /// added up from what the system reports. Nil when neither works.
    static func size(_ account: Account) async -> Int64? {
        // What the extension last tallied (it's told when downloads change; the app isn't).
        if let summary = MaterializedSummary.load(account.domainIdentifier) { return summary.size }
        guard let manager = manager(account) else { return nil }
        if let root = try? await manager.getUserVisibleURL(for: .rootContainer) {
            let reachable = root.startAccessingSecurityScopedResource()
            defer { if reachable { root.stopAccessingSecurityScopedResource() } }
            if FileManager.default.isReadableFile(atPath: root.path) {
                // Allocated sizes: files not downloaded take no space.
                let size = await Task.detached(priority: .userInitiated) { Storage.size(of: root) }.value
                if size > 0 { return size }
            }
        }
        let copies = await list(account)
        return copies.isEmpty ? nil : copies.reduce(0) { $0 + $1.size }
    }

    static func list(_ account: Account) async -> [Copy] {
        guard let manager = manager(account) else { return [] }
        _ = try? await NSFileProviderManager.domains() // the materialized set is only kept after this is called
        let items = await Collector.all(manager.enumeratorForMaterializedItems())
        return items
            .filter { !($0.contentType ?? .data).conforms(to: .folder) }
            .map { Copy(identifier: $0.itemIdentifier, name: $0.filename, size: $0.documentSize??.int64Value ?? 0) }
    }

    /// Asks the system to drop every downloaded copy (the whole tree at once, so
    /// it works even when the list of copies isn't available). Returns a message
    /// when some stayed: open, or with changes not uploaded yet.
    static func removeAll(_ account: Account) async -> String? {
        guard let manager = manager(account) else { return nil }
        let message = await evict(manager, account)
        // All gone: say so now, without waiting for the extension's next tally.
        if message == nil { MaterializedSummary(count: 0, size: 0, updated: .now).save(account.domainIdentifier) }
        return message
    }

    private static func evict(_ manager: NSFileProviderManager, _ account: Account) async -> String? {
        do {
            try await manager.evictItem(identifier: .rootContainer)
            return nil
        } catch {
            // One at a time, so the ones that can go still do.
            var stayed = 0
            for copy in await list(account) {
                do { try await manager.evictItem(identifier: copy.identifier) } catch { stayed += 1 }
            }
            if stayed > 0 {
                return "\(stayed) \(stayed == 1 ? "file is" : "files are") open or still uploading changes. Try again later."
            }
            let nsError = error as NSError
            return nsError.domain == NSFileProviderErrorDomain && nsError.code == NSFileProviderError.Code.nonEvictableChildren.rawValue
                ? "Some files are open or still uploading changes. Try again later."
                : nil
        }
    }
}
