import CryptoKit
import FileProvider
import Foundation
import KeepboxCore
import UniformTypeIdentifiers

/// On-demand sync (ADR-0042): each on-demand target is a location in Finder's
/// sidebar. Everything is listed; files download when opened ("Keep
/// Downloaded" keeps them). Changes made in Finder go to the server; changes on
/// the server come in through the sync feed, so nothing is polled folder by folder.
final class FileProviderExtension: NSObject, NSFileProviderReplicatedExtension, @unchecked Sendable {
    private let domain: NSFileProviderDomain
    private let lock = NSLock()
    private var loaded: LocationState?

    /// What's uploading and downloading, for the menu bar.
    private let transfers: TransferLog

    required init(domain: NSFileProviderDomain) {
        self.domain = domain
        transfers = TransferLog(writer: "location-\(domain.identifier.rawValue)")
        super.init()
    }

    /// The location's account and target, looked up again until found: signed
    /// out now can be signed in by the next request (the app signals that).
    private var state: LocationState? {
        lock.withLock {
            if loaded == nil { loaded = LocationState.load(domain: domain) }
            return loaded
        }
    }

    func invalidate() {}

    /// Runs async work for a completion-handler API, with a Progress the system can show.
    private func run(
        _ work: @escaping @Sendable (LocationState) async throws -> Void,
        failed: @escaping @Sendable (Error) -> Void
    ) -> Progress {
        let progress = Progress(totalUnitCount: 1)
        guard let state else {
            failed(NSFileProviderError(.notAuthenticated))
            return progress
        }
        let task = Task {
            do {
                try await work(state)
            } catch {
                failed(error.fileProviderError)
            }
            progress.completedUnitCount = 1
        }
        progress.cancellationHandler = { task.cancel() }
        return progress
    }

    func item(
        for identifier: NSFileProviderItemIdentifier, request: NSFileProviderRequest,
        completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void
    ) -> Progress {
        let done = Handler(completionHandler)
        return run({ state in done.call(try await state.item(for: identifier), nil) },
                   failed: { done.call(nil, $0) })
    }

    func fetchContents(
        for itemIdentifier: NSFileProviderItemIdentifier, version requestedVersion: NSFileProviderItemVersion?,
        request: NSFileProviderRequest, completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void
    ) -> Progress {
        let done = Handler3(completionHandler)
        let transfers = transfers
        return run({ state in
            guard let id = Item.nodeID(itemIdentifier) else { throw NSFileProviderError(.noSuchItem) }
            let item = try await state.item(for: itemIdentifier)
            let key = "down-\(id.lower)"
            transfers.start(key, name: item.filename, direction: .download, total: item.documentSize?.int64Value)
            do {
                let file = try await state.client.download(id)
                transfers.finish(key)
                done.call(file, item, nil)
            } catch {
                transfers.finish(key, error: error)
                throw error
            }
        }, failed: { done.call(nil, nil, $0) })
    }

    func createItem(
        basedOn itemTemplate: NSFileProviderItem, fields: NSFileProviderItemFields, contents url: URL?,
        options: NSFileProviderCreateItemOptions = [], request: NSFileProviderRequest,
        completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void
    ) -> Progress {
        let done = ItemHandler(completionHandler)
        let name = itemTemplate.filename
        let parent = itemTemplate.parentItemIdentifier
        let isFolder = itemTemplate.contentType == .folder
        let mayExist = options.contains(.mayAlreadyExist)
        let contents = url.flatMap { try? Self.keep($0) }
        let transfers = transfers
        // Finder's own clutter never goes to the server, nor do symbolic links: they
        // point at places on this Mac (After Effects links its presets in
        // /Applications) and would arrive as empty files.
        if Self.ignored(name) || itemTemplate.contentType == .symbolicLink || itemTemplate.contentType == .aliasFile {
            done.call(nil, [], false, NSFileProviderError(.excludedFromSync))
            return Progress(totalUnitCount: 1)
        }
        return run({ state in
            defer { if let contents { try? FileManager.default.removeItem(at: contents.deletingLastPathComponent()) } }
            let folderId = try state.folder(for: parent)
            // Re-imports (after a reset) shouldn't duplicate what's already there.
            if mayExist,
               let existing = try await state.client.list(spaceId: state.spaceId, folderId: folderId)
                .first(where: { $0.name == name && $0.isFolder == isFolder }) {
                done.call(state.item(Entry(existing)), [], false, nil)
                return
            }
            let node: FileNode
            if isFolder {
                node = try await state.client.createFolder(name: name, spaceId: state.spaceId, parentId: folderId)
            } else {
                let file = try contents ?? Self.emptyFile(named: name)
                node = try await Self.uploadNew(file: file, name: name, folderId: folderId, state: state, transfers: transfers)
            }
            done.call(state.item(Entry(node)), [], false, nil)
        }, failed: { done.call(nil, [], false, $0) })
    }

    func modifyItem(
        _ item: NSFileProviderItem, baseVersion version: NSFileProviderItemVersion, changedFields: NSFileProviderItemFields,
        contents newContents: URL?, options: NSFileProviderModifyItemOptions = [], request: NSFileProviderRequest,
        completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void
    ) -> Progress {
        let done = ItemHandler(completionHandler)
        let identifier = item.itemIdentifier
        let newName = item.filename
        let newParent = item.parentItemIdentifier
        let contents = changedFields.contains(.contents) ? newContents.flatMap { try? Self.keep($0) } : nil
        let transfers = transfers
        if item.contentType == .symbolicLink {
            done.call(nil, [], false, NSFileProviderError(.excludedFromSync))
            return Progress(totalUnitCount: 1)
        }
        return run({ state in
            defer { if let contents { try? FileManager.default.removeItem(at: contents.deletingLastPathComponent()) } }
            guard let id = Item.nodeID(identifier) else {
                // The location's root itself can't be renamed or moved from Finder.
                done.call(try await state.item(for: identifier), [], false, nil)
                return
            }
            var node = try await state.client.info(id).node
            if changedFields.contains(.parentItemIdentifier) {
                node = try await state.client.move(id, to: try state.folder(for: newParent))
            }
            if changedFields.contains(.filename), newName != node.name {
                node = try await state.client.rename(id, to: newName)
            }
            if let contents, !node.isFolder {
                let key = "up-\(id.lower)"
                let size = Self.size(of: contents)
                transfers.start(key, name: node.name, direction: .upload, total: size)
                do {
                    _ = try await Uploader(client: state.client).upload(
                        file: contents, name: node.name, to: .init(spaceId: node.spaceId, parentId: node.parentId),
                        onConflict: .version,
                        progress: { fraction in transfers.progress(key, done: Int64(Double(size ?? 0) * fraction)) }
                    )
                    transfers.finish(key)
                } catch {
                    transfers.finish(key, error: error)
                    throw error
                }
                node = try await state.client.info(id).node
            }
            done.call(state.item(Entry(node)), [], false, nil)
        }, failed: { done.call(nil, [], false, $0) })
    }

    func deleteItem(
        identifier: NSFileProviderItemIdentifier, baseVersion version: NSFileProviderItemVersion,
        options: NSFileProviderDeleteItemOptions = [], request: NSFileProviderRequest,
        completionHandler: @escaping (Error?) -> Void
    ) -> Progress {
        let done = Handler1(completionHandler)
        return run({ state in
            guard let id = Item.nodeID(identifier) else {
                throw NSError(domain: NSCocoaErrorDomain, code: NSFileWriteNoPermissionError, userInfo: [
                    NSLocalizedDescriptionKey: "Stop syncing it in Keepbox instead.",
                ])
            }
            do {
                // To Keepbox's trash: restorable on the web.
                try await state.client.trash(id)
            } catch KeepboxError.http(404, _) {
                // Already gone.
            }
            done.call(nil)
        }, failed: { done.call($0) })
    }

    func enumerator(for containerItemIdentifier: NSFileProviderItemIdentifier, request: NSFileProviderRequest) throws -> NSFileProviderEnumerator {
        guard let state else { throw NSFileProviderError(.notAuthenticated) }
        return Enumerator(container: containerItemIdentifier, state: state)
    }

    /// A new file. If one by that name is already there with the same bytes, it's
    /// this upload arriving twice (the system retries after errors), so that one
    /// is the result; different bytes are a real name clash, which the system resolves.
    private static func uploadNew(
        file: URL, name: String, folderId: UUID?, state: LocationState, transfers: TransferLog
    ) async throws -> FileNode {
        let key = "up-\(UUID().uuidString)"
        let size = size(of: file)
        transfers.start(key, name: name, direction: .upload, total: size)
        do {
            let id = try await Uploader(client: state.client).upload(
                file: file, name: name, to: .init(spaceId: state.spaceId, parentId: folderId),
                contentType: UTType(filenameExtension: (name as NSString).pathExtension)?.preferredMIMEType,
                onConflict: .fail,
                progress: { fraction in transfers.progress(key, done: Int64(Double(size ?? 0) * fraction)) }
            )
            transfers.finish(key)
            guard let id else { throw NSFileProviderError(.noSuchItem) }
            return try await state.client.info(id).node
        } catch KeepboxError.http(409, _) {
            transfers.finish(key)
            let existing = try await state.client.list(spaceId: state.spaceId, folderId: folderId)
                .first { $0.name.caseInsensitiveCompare(name) == .orderedSame }
            struct Version: Decodable { var sha256: String }
            if let existing, !existing.isFolder, let hash = try? sha256(of: file),
               let current = try? await state.client.send("GET", "/files/\(existing.id.lower)/versions", as: [Version].self).first,
               current.sha256 == hash {
                return existing
            }
            throw NSFileProviderError(.filenameCollision)
        } catch {
            transfers.finish(key, error: error)
            throw error
        }
    }

    private static func size(of file: URL) -> Int64? {
        (try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize).map(Int64.init)
    }

    private static func sha256(of file: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var hasher = SHA256()
        while let chunk = try handle.read(upToCount: 1 << 20), !chunk.isEmpty { hasher.update(data: chunk) }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    /// Names that are only the Mac's business.
    static func ignored(_ name: String) -> Bool {
        name == ".DS_Store" || name.hasPrefix("._") || name == ".localized" || name.hasSuffix(".nosync")
    }

    /// The system's copy of new contents is only valid during the call: keep our own.
    private static func keep(_ url: URL) throws -> URL {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let copy = folder.appending(path: url.lastPathComponent)
        try FileManager.default.copyItem(at: url, to: copy)
        return copy
    }

    private static func emptyFile(named name: String) throws -> URL {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = folder.appending(path: name)
        try Data().write(to: file)
        return file
    }
}

/// Lists folders; the working set (everything, for Spotlight and Finder's
/// badges) pages through the whole location and then follows the change feed.
final class Enumerator: NSObject, NSFileProviderEnumerator, @unchecked Sendable {
    let container: NSFileProviderItemIdentifier
    let state: LocationState

    init(container: NSFileProviderItemIdentifier, state: LocationState) {
        self.container = container
        self.state = state
    }

    func invalidate() {}

    func enumerateItems(for observer: NSFileProviderEnumerationObserver, startingAt page: NSFileProviderPage) {
        let observer = Observer(observer)
        let container = container
        let state = state
        Task {
            do {
                if container == .workingSet {
                    // Pages of the whole location, by id.
                    let after = Self.afterID(page)
                    let tree = try await state.client.syncTree(spaceId: state.spaceId, rootId: state.rootId, after: after, limit: 1000)
                    observer.value.didEnumerate(tree.items.map { state.item(Entry($0)) })
                    observer.value.finishEnumerating(upTo: tree.next.map { NSFileProviderPage(Data($0.lower.utf8)) })
                } else {
                    observer.value.didEnumerate(try await state.children(of: container))
                    observer.value.finishEnumerating(upTo: nil)
                }
            } catch {
                observer.value.finishEnumeratingWithError(error.fileProviderError)
            }
        }
    }

    func enumerateChanges(for observer: NSFileProviderChangeObserver, from anchor: NSFileProviderSyncAnchor) {
        let observer = ChangeObserver(observer)
        let state = state
        guard container == .workingSet else {
            // Single folders are listed again; the working set reports their changes.
            observer.value.finishEnumeratingWithError(NSFileProviderError(.syncAnchorExpired))
            return
        }
        Task {
            do {
                let cursor = String(decoding: anchor.rawValue, as: UTF8.self)
                let page = try await state.client.syncChanges(spaceId: state.spaceId, rootId: state.rootId, cursor: cursor)
                var updated: [Item] = []
                var deleted: [NSFileProviderItemIdentifier] = []
                for change in page.items {
                    switch change {
                    case .node(let node): updated.append(state.item(Entry(node)))
                    case .deleted(let id): deleted.append(Item.identifier(id))
                    }
                }
                if !updated.isEmpty { observer.value.didUpdate(updated) }
                if !deleted.isEmpty { observer.value.didDeleteItems(withIdentifiers: deleted) }
                observer.value.finishEnumeratingChanges(upTo: NSFileProviderSyncAnchor(Data(page.cursor.utf8)),
                                                        moreComing: page.more)
            } catch {
                observer.value.finishEnumeratingWithError(error.fileProviderError)
            }
        }
    }

    /// Now, as a feed cursor: asked before the working set is listed, so
    /// changes during the listing come through the feed afterwards.
    func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
        let done = AnchorHandler(completionHandler)
        let state = state
        Task {
            let tree = try? await state.client.syncTree(spaceId: state.spaceId, rootId: state.rootId, limit: 1)
            done.call(tree.map { NSFileProviderSyncAnchor(Data($0.cursor.utf8)) })
        }
    }

    private static func afterID(_ page: NSFileProviderPage) -> UUID? {
        let raw = page.rawValue
        if raw == NSFileProviderPage.initialPageSortedByName as Data || raw == NSFileProviderPage.initialPageSortedByDate as Data {
            return nil
        }
        return UUID(uuidString: String(decoding: raw, as: UTF8.self))
    }
}

// The system's callbacks aren't Sendable; each is called exactly once from our tasks.
struct Handler: @unchecked Sendable {
    let f: (NSFileProviderItem?, Error?) -> Void
    init(_ f: @escaping (NSFileProviderItem?, Error?) -> Void) { self.f = f }
    func call(_ a: NSFileProviderItem?, _ b: Error?) { f(a, b) }
}
struct Handler1: @unchecked Sendable {
    let f: (Error?) -> Void
    init(_ f: @escaping (Error?) -> Void) { self.f = f }
    func call(_ a: Error?) { f(a) }
}
struct Handler3: @unchecked Sendable {
    let f: (URL?, NSFileProviderItem?, Error?) -> Void
    init(_ f: @escaping (URL?, NSFileProviderItem?, Error?) -> Void) { self.f = f }
    func call(_ a: URL?, _ b: NSFileProviderItem?, _ c: Error?) { f(a, b, c) }
}
struct ItemHandler: @unchecked Sendable {
    let f: (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void
    init(_ f: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) { self.f = f }
    func call(_ a: NSFileProviderItem?, _ b: NSFileProviderItemFields, _ c: Bool, _ d: Error?) { f(a, b, c, d) }
}
struct AnchorHandler: @unchecked Sendable {
    let f: (NSFileProviderSyncAnchor?) -> Void
    init(_ f: @escaping (NSFileProviderSyncAnchor?) -> Void) { self.f = f }
    func call(_ a: NSFileProviderSyncAnchor?) { f(a) }
}
struct Observer: @unchecked Sendable {
    let value: NSFileProviderEnumerationObserver
    init(_ value: NSFileProviderEnumerationObserver) { self.value = value }
}
struct ChangeObserver: @unchecked Sendable {
    let value: NSFileProviderChangeObserver
    init(_ value: NSFileProviderChangeObserver) { self.value = value }
}
