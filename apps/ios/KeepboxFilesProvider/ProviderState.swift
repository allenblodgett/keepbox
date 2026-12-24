import KeepboxCore
import FileProvider
import Foundation

/// One account's view of Keepbox for the File Provider: listing, lookups, and
/// the working set (the folders the Files app has open, with a snapshot of
/// their contents so changes on the server can be reported precisely).
actor ProviderState {
    let account: Account
    let client: KeepboxClient
    private var spacesCache: [Space]?
    private var sharedTop: Set<UUID>?

    /// Persisted in the app group, per account.
    private struct WorkingSet: Codable {
        var anchor = 1
        /// Containers the Files app has listed, most recent last (capped).
        var watched: [String] = []
        /// Item → version, as last reported.
        var snapshot: [String: String] = [:]
    }
    private var workingSet: WorkingSet
    private let workingSetFile: URL

    init(account: Account, client: KeepboxClient) {
        self.account = account
        self.client = client
        let folder = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: SharedStorage.appGroup)
            ?? URL.temporaryDirectory
        workingSetFile = folder.appending(path: "FileProvider-\(account.domainIdentifier).json")
        workingSet = (try? Data(contentsOf: workingSetFile)).flatMap { try? JSONDecoder().decode(WorkingSet.self, from: $0) } ?? WorkingSet()
    }

    // ---- lookups ----

    func spaces() async throws -> [Space] {
        if let spacesCache { return spacesCache }
        let spaces = try await client.spaces()
        spacesCache = spaces
        return spaces
    }

    /// Things shared with this person that sit directly under "Shared with me".
    private func sharedTopLevel() async throws -> Set<UUID> {
        if let sharedTop { return sharedTop }
        let ids = Set(try await client.sharedWithMe().map(\.id))
        sharedTop = ids
        return ids
    }

    /// Where a node appears: its folder, its space's top level, or "Shared with me".
    func parent(of node: FileNode) async throws -> NSFileProviderItemIdentifier {
        let mine = try await spaces().contains { $0.id == node.spaceId }
        if !mine, try await sharedTopLevel().contains(node.id) { return Identifier.shared }
        if let parentId = node.parentId { return Identifier.node(parentId) }
        return mine ? Identifier.space(node.spaceId) : Identifier.shared
    }

    func item(for identifier: NSFileProviderItemIdentifier) async throws -> Item {
        switch Identifier.parse(identifier) {
        case .root: return .root(name: account.serverName)
        case .shared: return .shared()
        case .space(let id):
            guard let space = try await spaces().first(where: { $0.id == id }) else { throw NSFileProviderError(.noSuchItem) }
            return .space(space)
        case .node(let id):
            let node = try await client.info(id).node
            return .node(node, parent: try await parent(of: node))
        case .workingSet, .trash, nil:
            throw NSFileProviderError(.noSuchItem)
        }
    }

    /// A container's contents, remembered for the working set.
    func children(of container: NSFileProviderItemIdentifier) async throws -> [Item] {
        let items = try await list(container)
        watch(container.rawValue)
        return items
    }

    private func list(_ container: NSFileProviderItemIdentifier) async throws -> [Item] {
        switch Identifier.parse(container) {
        case .root:
            spacesCache = nil
            let spaces = try await spaces().sorted { a, b in a.isPersonal != b.isPersonal ? a.isPersonal : a.name < b.name }
            return spaces.map(Item.space) + [.shared()]
        case .shared:
            let nodes = try await client.sharedWithMe()
            sharedTop = Set(nodes.map(\.id))
            return nodes.map { .node($0, parent: Identifier.shared) }
        case .space(let id):
            return try await client.list(spaceId: id, folderId: nil).map { .node($0, parent: container) }
        case .node(let id):
            let folder = try await client.info(id).node
            guard folder.isFolder else { return [] }
            return try await client.list(spaceId: folder.spaceId, folderId: id).map { .node($0, parent: container) }
        case .workingSet:
            return try await workingSetItems()
        case .trash, nil:
            return []
        }
    }

    /// Where new things in a container go.
    func location(of container: NSFileProviderItemIdentifier) async throws -> (spaceId: UUID, parentId: UUID?) {
        switch Identifier.parse(container) {
        case .space(let id):
            return (id, nil)
        case .node(let id):
            let folder = try await client.info(id).node
            guard folder.isFolder else { throw NSFileProviderError(.noSuchItem) }
            return (folder.spaceId, id)
        default:
            // The account's top level and "Shared with me" only hold Keepbox's own folders.
            throw NSError(domain: NSCocoaErrorDomain, code: NSFileWriteNoPermissionError, userInfo: [
                NSLocalizedDescriptionKey: "Put things inside My files, a team space, or a shared folder.",
            ])
        }
    }

    // ---- the working set ----

    private func watch(_ container: String) {
        guard Identifier.parse(.init(container)) != .workingSet else { return }
        workingSet.watched.removeAll { $0 == container }
        workingSet.watched.append(container)
        if workingSet.watched.count > 200 { workingSet.watched.removeFirst(workingSet.watched.count - 200) }
        save()
    }

    private func workingSetItems() async throws -> [Item] {
        var items: [Item] = []
        var stillThere: [String] = []
        for container in workingSet.watched {
            do {
                items += try await list(.init(container))
                stillThere.append(container)
            } catch NSFileProviderError.noSuchItem, KeepboxError.http(404, _) {
                // Gone (deleted, or no longer shared): its parent's listing reports that.
            }
        }
        workingSet.watched = stillThere
        return items
    }

    var anchor: NSFileProviderSyncAnchor { NSFileProviderSyncAnchor(Data(String(workingSet.anchor).utf8)) }

    /// Full listing of the working set (after an expired anchor); becomes the new snapshot.
    func enumerateWorkingSet() async throws -> [Item] {
        let items = try await workingSetItems()
        workingSet.snapshot = Self.versions(items)
        workingSet.anchor += 1
        save()
        return items
    }

    /// What changed since `from`: nil when that anchor is too old (start over).
    func changes(since from: NSFileProviderSyncAnchor) async throws -> (updated: [Item], deleted: [NSFileProviderItemIdentifier])? {
        guard from.rawValue == anchor.rawValue else { return nil }
        let items = try await workingSetItems()
        let now = Self.versions(items)
        let updated = items.filter { workingSet.snapshot[$0.itemIdentifier.rawValue] != now[$0.itemIdentifier.rawValue] }
        let deleted = workingSet.snapshot.keys.filter { now[$0] == nil }.map { NSFileProviderItemIdentifier($0) }
        if !updated.isEmpty || !deleted.isEmpty {
            workingSet.snapshot = now
            workingSet.anchor += 1
            save()
        }
        return (updated, deleted)
    }

    private static func versions(_ items: [Item]) -> [String: String] {
        Dictionary(items.map { item in
            let version = String(decoding: item.itemVersion.contentVersion, as: UTF8.self) + "|"
                + String(decoding: item.itemVersion.metadataVersion, as: UTF8.self)
            return (item.itemIdentifier.rawValue, version)
        }, uniquingKeysWith: { first, _ in first })
    }

    private func save() {
        try? JSONEncoder().encode(workingSet).write(to: workingSetFile, options: .atomic)
    }
}
