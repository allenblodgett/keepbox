import KeepboxCore
import FileProvider
import UniformTypeIdentifiers

/// How Keepbox's things are named in the File Provider: the account's top level
/// holds "My files", team spaces and "Shared with me"; below that, nodes by id.
enum Identifier {
    static let shared = NSFileProviderItemIdentifier("shared")
    static func space(_ id: UUID) -> NSFileProviderItemIdentifier { .init("space-\(id.lower)") }
    static func node(_ id: UUID) -> NSFileProviderItemIdentifier { .init(id.lower) }

    enum Parsed: Equatable {
        case root, workingSet, trash, shared, space(UUID), node(UUID)
    }

    static func parse(_ identifier: NSFileProviderItemIdentifier) -> Parsed? {
        switch identifier {
        case .rootContainer: return .root
        case .workingSet: return .workingSet
        case .trashContainer: return .trash
        case shared: return .shared
        default:
            let raw = identifier.rawValue
            if raw.hasPrefix("space-"), let id = UUID(uuidString: String(raw.dropFirst(6))) { return .space(id) }
            return UUID(uuidString: raw).map(Parsed.node)
        }
    }
}

/// One item as the Files app sees it.
final class Item: NSObject, NSFileProviderItem, @unchecked Sendable {
    let itemIdentifier: NSFileProviderItemIdentifier
    let parentItemIdentifier: NSFileProviderItemIdentifier
    let filename: String
    let contentType: UTType
    let capabilities: NSFileProviderItemCapabilities
    let itemVersion: NSFileProviderItemVersion
    let documentSize: NSNumber?
    let creationDate: Date?
    let contentModificationDate: Date?
    /// The node behind it (nil for the account's top level and its fixed folders).
    let node: FileNode?
    /// Read by the Info.plist action rules: `photos` offers "Add to Keepbox Photos".
    var userInfo: [AnyHashable: Any]? { node?.canAddToPhotos == true ? ["photos": true] : nil }

    private init(
        id: NSFileProviderItemIdentifier, parent: NSFileProviderItemIdentifier, name: String, type: UTType,
        capabilities: NSFileProviderItemCapabilities, version: String, node: FileNode? = nil
    ) {
        itemIdentifier = id
        parentItemIdentifier = parent
        filename = name
        contentType = type
        self.capabilities = capabilities
        let content = Data((node?.currentVersionId?.lower ?? version).utf8)
        itemVersion = NSFileProviderItemVersion(contentVersion: content, metadataVersion: Data(version.utf8))
        documentSize = node?.size.map { NSNumber(value: $0) }
        creationDate = node?.createdAt
        contentModificationDate = node?.updatedAt
        self.node = node
    }

    static let folderReading: NSFileProviderItemCapabilities = [.allowsReading, .allowsContentEnumerating]

    static func root(name: String) -> Item {
        Item(id: .rootContainer, parent: .rootContainer, name: name, type: .folder, capabilities: folderReading, version: "root")
    }

    static func shared() -> Item {
        Item(id: Identifier.shared, parent: .rootContainer, name: "Shared with me", type: .folder, capabilities: folderReading, version: "shared")
    }

    static func space(_ space: Space) -> Item {
        Item(
            id: Identifier.space(space.id), parent: .rootContainer, name: space.isPersonal ? "My files" : space.name,
            type: .folder,
            capabilities: space.canEdit ? folderReading.union(.allowsAddingSubItems) : folderReading,
            version: "\(space.name)|\(space.role)"
        )
    }

    static func node(_ node: FileNode, parent: NSFileProviderItemIdentifier) -> Item {
        let millis = Int(node.updatedAt.timeIntervalSince1970 * 1000)
        // Name, place and time: any of them changing is a metadata change.
        let version = "\(millis)|\(node.name)|\(parent.rawValue)"
        if node.isFolder {
            return Item(
                id: Identifier.node(node.id), parent: parent, name: node.name, type: .folder,
                capabilities: folderReading.union([.allowsAddingSubItems, .allowsRenaming, .allowsReparenting, .allowsDeleting]),
                version: version, node: node
            )
        }
        let type = UTType(filenameExtension: node.fileExtension)
            ?? node.mimeType.flatMap { UTType(mimeType: $0) } ?? .data
        return Item(
            id: Identifier.node(node.id), parent: parent, name: node.name, type: type,
            capabilities: [.allowsReading, .allowsWriting, .allowsRenaming, .allowsReparenting, .allowsDeleting],
            version: version, node: node
        )
    }
}

extension Error {
    /// Keepbox's errors as the File Provider understands them.
    var fileProviderError: Error {
        guard let error = self as? KeepboxError else { return self }
        switch error {
        case .unauthorized: return NSFileProviderError(.notAuthenticated)
        case .offline, .network: return NSFileProviderError(.serverUnreachable)
        case .cancelled: return CocoaError(.userCancelled)
        case .http(404, _): return NSFileProviderError(.noSuchItem)
        case .http(409, _): return NSFileProviderError(.filenameCollision)
        case .http(403, let title): return NSError(domain: NSCocoaErrorDomain, code: NSFileWriteNoPermissionError, userInfo: [NSLocalizedDescriptionKey: title])
        case .http(507, _), .http(413, _): return NSFileProviderError(.insufficientQuota)
        default: return NSError(domain: NSCocoaErrorDomain, code: NSFeatureUnsupportedError, userInfo: [NSLocalizedDescriptionKey: error.localizedDescription])
        }
    }
}
