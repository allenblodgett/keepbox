import FileProvider
import Foundation
import KeepboxCore
import os

let log = Logger(subsystem: "com.allenjblodgett.keepbox.desktop.provider", category: "location")

/// One on-demand sync target (one Finder location) as the extension sees it:
/// which space or folder is its root, and the account's API client.
struct LocationState: Sendable {
    let target: SyncTarget
    let client: KeepboxClient
    /// Viewers can browse and open, not change.
    let editable: Bool

    var spaceId: UUID { target.spaceId }
    var rootId: UUID? { target.rootId }

    /// The location for a File Provider domain (its identifier is the target's id).
    static func load(domain: NSFileProviderDomain) -> LocationState? {
        let saved = SyncTarget.saved()
        guard let target = saved.first(where: { $0.domainIdentifier == domain.identifier.rawValue })
                ?? (domain.userInfo?["target"] as? String).flatMap({ id in saved.first { $0.id.uuidString == id } })
        else {
            log.error("no sync target for domain \(domain.identifier.rawValue, privacy: .public)")
            return nil
        }
        guard let account = AccountStore.saved(keychain: Storage.keychain, defaults: Storage.defaults)
                .first(where: { $0.id == target.accountID }),
              let token = Storage.keychain.get(account.id)
        else {
            let stored = Storage.defaults.data(forKey: "cloud.accounts") != nil
            log.error("no signed-in account for target \(target.id, privacy: .public) (accounts saved: \(stored, privacy: .public))")
            return nil
        }
        return LocationState(target: target, client: KeepboxClient(apiBaseURL: account.apiBaseURL, token: token),
                             editable: target.editable ?? true)
    }

    /// Where an entry sits in Finder: the location's root, or its folder.
    func parent(of entry: Entry) -> NSFileProviderItemIdentifier {
        guard let parentId = entry.parentId, parentId != rootId else { return .rootContainer }
        return Item.identifier(parentId)
    }

    func item(_ entry: Entry) -> Item { .node(entry, parent: parent(of: entry), editable: editable) }

    func item(for identifier: NSFileProviderItemIdentifier) async throws -> Item {
        if identifier == .rootContainer { return .root(name: target.name, editable: editable, keepDownloaded: target.mode == .offline) }
        guard let id = Item.nodeID(identifier) else { throw NSFileProviderError(.noSuchItem) }
        let node = try await client.info(id).node
        guard node.spaceId == spaceId, node.trashedAt == nil else { throw NSFileProviderError(.noSuchItem) }
        return item(Entry(node))
    }

    /// A folder's contents (the root: the space's top level or the synced folder).
    func children(of container: NSFileProviderItemIdentifier) async throws -> [Item] {
        let folderId: UUID?
        if container == .rootContainer {
            folderId = rootId
        } else if let id = Item.nodeID(container) {
            folderId = id
        } else {
            return []
        }
        return try await client.list(spaceId: spaceId, folderId: folderId).map { item(Entry($0)) }
    }

    /// The folder new things in `container` go into (nil: the space's top level).
    func folder(for container: NSFileProviderItemIdentifier) throws -> UUID? {
        if container == .rootContainer { return rootId }
        guard let id = Item.nodeID(container) else { throw NSFileProviderError(.noSuchItem) }
        return id
    }
}
