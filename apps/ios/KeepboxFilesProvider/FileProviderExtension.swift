import KeepboxCore
import FileProvider
import UniformTypeIdentifiers

/// Keepbox in Apple's Files app (CLOUD-61): one instance per account (domain).
/// Folders are listed on demand, files download when opened, and changes made
/// in Files (new items, edits, renames, moves, deletes) go to the server.
/// Deleting moves things to Keepbox's trash, where they can be restored.
final class FileProviderExtension: NSObject, NSFileProviderReplicatedExtension, @unchecked Sendable {
    private let domain: NSFileProviderDomain
    private let state: ProviderState?
    /// Downloads and uploads, for the app's Sync tab.
    private let transfers: ProviderTransferLog

    required init(domain: NSFileProviderDomain) {
        self.domain = domain
        transfers = ProviderTransferLog(domainIdentifier: domain.identifier.rawValue)
        if let account = SharedStorage.account(forDomain: domain.identifier.rawValue),
           let token = SharedStorage.keychain.get(account.id) {
            state = ProviderState(account: account, client: KeepboxClient(apiBaseURL: account.apiBaseURL, token: token))
        } else {
            state = nil // signed out in the app: everything answers "not signed in"
        }
        super.init()
    }

    func invalidate() {}

    /// The system's set of downloaded files changed: tally it for the app's
    /// storage screen, once things settle (this is called on every change).
    func materializedItemsDidChange(completionHandler: @escaping () -> Void) {
        completionHandler()
        let domain = domain
        tally?.cancel()
        tally = Task {
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled, let manager = NSFileProviderManager(for: domain) else { return }
            await MaterializedSummary.measure(manager).save(domain.identifier.rawValue)
        }
    }
    private var tally: Task<Void, Never>?

    /// Runs async work for a completion-handler API, with a Progress the system can show.
    private func run(_ work: @escaping @Sendable (ProviderState) async throws -> Void, failed: @escaping @Sendable (Error) -> Void) -> Progress {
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
        return run({ state in done.call(try await state.item(for: identifier), nil) }, failed: { done.call(nil, $0) })
    }

    func fetchContents(
        for itemIdentifier: NSFileProviderItemIdentifier, version requestedVersion: NSFileProviderItemVersion?,
        request: NSFileProviderRequest, completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void
    ) -> Progress {
        let done = Handler3(completionHandler)
        let transfers = transfers
        return run({ state in
            guard case .node(let id) = Identifier.parse(itemIdentifier) else { throw NSFileProviderError(.noSuchItem) }
            let item = try await state.item(for: itemIdentifier)
            let size = item.documentSize?.int64Value
            let file = try await transfers.record(item.filename, upload: false, size: size) { progress in
                try await state.client.download(id, progress: progress)
            }
            done.call(file, item, nil)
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
        return run({ state in
            defer { if let contents { try? FileManager.default.removeItem(at: contents.deletingLastPathComponent()) } }
            let place = try await state.location(of: parent)
            // Re-imports (after a reset) shouldn't duplicate what's already there.
            if mayExist,
               let existing = try await state.client.list(spaceId: place.spaceId, folderId: place.parentId)
                .first(where: { $0.name == name && $0.isFolder == isFolder }) {
                done.call(Item.node(existing, parent: parent), [], false, nil)
                return
            }
            let node: FileNode
            if isFolder {
                node = try await state.client.createFolder(name: name, spaceId: place.spaceId, parentId: place.parentId)
            } else {
                let file = try contents ?? Self.emptyFile(named: name)
                let id = try await transfers.record(name, upload: true, size: Self.size(of: file)) { progress in
                    try await Uploader(client: state.client).upload(
                        file: file, name: name, to: .init(spaceId: place.spaceId, parentId: place.parentId),
                        contentType: UTType(filenameExtension: (name as NSString).pathExtension)?.preferredMIMEType,
                        onConflict: .rename, progress: progress
                    )
                }
                guard let id else { throw NSFileProviderError(.noSuchItem) }
                node = try await state.client.info(id).node
            }
            done.call(Item.node(node, parent: parent), [], false, nil)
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
        return run({ state in
            defer { if let contents { try? FileManager.default.removeItem(at: contents.deletingLastPathComponent()) } }
            guard case .node(let id) = Identifier.parse(identifier) else {
                // Keepbox's own folders (spaces, Shared with me) can't be changed from Files.
                done.call(try await state.item(for: identifier), [], false, nil)
                return
            }
            var node = try await state.client.info(id).node
            if changedFields.contains(.parentItemIdentifier) {
                let place = try await state.location(of: newParent)
                guard place.spaceId == node.spaceId else {
                    throw NSError(domain: NSCocoaErrorDomain, code: NSFeatureUnsupportedError, userInfo: [
                        NSLocalizedDescriptionKey: "Moving between spaces isn’t possible yet; copy it instead.",
                    ])
                }
                node = try await state.client.move(id, to: place.parentId)
            }
            if changedFields.contains(.filename), newName != node.name {
                node = try await state.client.rename(id, to: newName)
            }
            if let contents, !node.isFolder {
                let current = node
                node = try await transfers.record(node.name, upload: true, size: Self.size(of: contents)) { progress in
                    try await state.client.replaceContents(of: current, with: contents, progress: progress)
                }
            }
            done.call(Item.node(node, parent: try await state.parent(of: node)), [], false, nil)
        }, failed: { done.call(nil, [], false, $0) })
    }

    func deleteItem(
        identifier: NSFileProviderItemIdentifier, baseVersion version: NSFileProviderItemVersion,
        options: NSFileProviderDeleteItemOptions = [], request: NSFileProviderRequest,
        completionHandler: @escaping (Error?) -> Void
    ) -> Progress {
        let done = Handler1(completionHandler)
        return run({ state in
            guard case .node(let id) = Identifier.parse(identifier) else {
                throw NSError(domain: NSCocoaErrorDomain, code: NSFileWriteNoPermissionError, userInfo: [
                    NSLocalizedDescriptionKey: "This folder belongs to Keepbox and can’t be deleted.",
                ])
            }
            do {
                // To Keepbox's trash: restorable in the app or on the web.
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

    /// The system's copy of new contents is only valid during the call: keep our own.
    private static func size(of file: URL) -> Int64? {
        (try? FileManager.default.attributesOfItem(atPath: file.path))?[.size] as? Int64
    }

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
        let file = try SafeFileName.url(for: name, in: folder)
        try Data().write(to: file)
        return file
    }
}

/// Lists a container; for the working set, also reports changes since the last look.
final class Enumerator: NSObject, NSFileProviderEnumerator, @unchecked Sendable {
    let container: NSFileProviderItemIdentifier
    let state: ProviderState

    init(container: NSFileProviderItemIdentifier, state: ProviderState) {
        self.container = container
        self.state = state
    }

    func invalidate() {}

    func enumerateItems(for observer: NSFileProviderEnumerationObserver, startingAt page: NSFileProviderPage) {
        let observer = Observer(observer)
        let container = container
        Task {
            do {
                let items = container == .workingSet
                    ? try await state.enumerateWorkingSet()
                    : try await state.children(of: container)
                observer.value.didEnumerate(items)
                observer.value.finishEnumerating(upTo: nil)
            } catch {
                observer.value.finishEnumeratingWithError(error.fileProviderError)
            }
        }
    }

    func enumerateChanges(for observer: NSFileProviderChangeObserver, from anchor: NSFileProviderSyncAnchor) {
        let observer = ChangeObserver(observer)
        guard container == .workingSet else {
            // A folder's changes reach the system through the working set (it covers the
            // folders the Files app has open). Answering "anchor expired" here made the
            // system list the folder again at once and ask again, many times a second.
            observer.value.finishEnumeratingChanges(upTo: anchor, moreComing: false)
            return
        }
        Task {
            do {
                guard let changes = try await state.changes(since: anchor) else {
                    observer.value.finishEnumeratingWithError(NSFileProviderError(.syncAnchorExpired))
                    return
                }
                if !changes.updated.isEmpty { observer.value.didUpdate(changes.updated) }
                if !changes.deleted.isEmpty { observer.value.didDeleteItems(withIdentifiers: changes.deleted) }
                observer.value.finishEnumeratingChanges(upTo: await state.anchor, moreComing: false)
            } catch {
                observer.value.finishEnumeratingWithError(error.fileProviderError)
            }
        }
    }

    func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
        let done = AnchorHandler(completionHandler)
        Task { done.call(container == .workingSet ? await state.anchor : NSFileProviderSyncAnchor(Data("folder".utf8))) }
    }
}

/// "Add to Keepbox Photos" in the Files app's menu (CLOUD-26): the chosen
/// folders, photos and videos go into the person's own Photos library, a
/// folder becoming an album. Nothing is copied, and doing it again is harmless.
/// The app's own "Add to Photos…" can choose a team space's library instead.
extension FileProviderExtension: NSFileProviderCustomAction {
    static let addToPhotos = NSFileProviderExtensionActionIdentifier("com.allenjblodgett.keepbox.files.add-to-photos")

    func performAction(
        identifier actionIdentifier: NSFileProviderExtensionActionIdentifier,
        onItemsWithIdentifiers itemIdentifiers: [NSFileProviderItemIdentifier],
        completionHandler: @escaping (Error?) -> Void
    ) -> Progress {
        let done = Handler1(completionHandler)
        return run({ state in
            guard actionIdentifier == Self.addToPhotos else { throw CocoaError(.featureUnsupported) }
            let ids = itemIdentifiers.compactMap { identifier -> UUID? in
                if case .node(let id) = Identifier.parse(identifier) { return id }
                return nil
            }
            guard !ids.isEmpty else { throw NSFileProviderError(.noSuchItem) }
            guard let library = try await state.spaces().first(where: \.isPersonal) else {
                throw NSError(domain: NSCocoaErrorDomain, code: NSFileWriteNoPermissionError, userInfo: [
                    NSLocalizedDescriptionKey: "You don’t have a Photos library on this server.",
                ])
            }
            _ = try await state.client.addToPhotos(ids, library: library.id, albumPerFolder: true)
            done.call(nil)
        }, failed: { done.call($0) })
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
