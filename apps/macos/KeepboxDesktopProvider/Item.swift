import FileProvider
import Foundation
import KeepboxCore
import UniformTypeIdentifiers

/// What an item needs from the server, whether it came from a listing
/// (`FileNode`) or the change feed (`SyncNode`).
struct Entry: Sendable {
    var id: UUID
    var spaceId: UUID
    var parentId: UUID?
    var isFolder: Bool
    var name: String
    var size: Int64?
    var mimeType: String?
    var currentVersionId: UUID?
    var sha256: String?
    var createdAt: Date
    var updatedAt: Date
    var modifiedAt: Date

    init(_ n: FileNode) {
        id = n.id; spaceId = n.spaceId; parentId = n.parentId; isFolder = n.isFolder; name = n.name
        size = n.size; mimeType = n.mimeType; currentVersionId = n.currentVersionId
        createdAt = n.createdAt; updatedAt = n.updatedAt; modifiedAt = n.updatedAt
    }

    init(_ n: SyncNode) {
        id = n.id; spaceId = n.spaceId; parentId = n.parentId; isFolder = n.isFolder; name = n.name
        size = n.size; mimeType = n.mimeType; currentVersionId = n.currentVersionId; sha256 = n.sha256
        createdAt = n.createdAt; updatedAt = n.updatedAt; modifiedAt = n.modifiedAt
    }
}

/// One file or folder as Finder sees it. The location's root is the synced
/// space or folder; everything below is a node, by id.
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
    /// Full offline: the location's root downloads everything and keeps it
    /// (everything inside inherits). On demand: the system default (lazily).
    let contentPolicy: NSFileProviderContentPolicy

    private init(
        id: NSFileProviderItemIdentifier, parent: NSFileProviderItemIdentifier, name: String, type: UTType,
        capabilities: NSFileProviderItemCapabilities, content: String, metadata: String,
        size: Int64? = nil, created: Date? = nil, modified: Date? = nil,
        policy: NSFileProviderContentPolicy = .inherited
    ) {
        itemIdentifier = id
        parentItemIdentifier = parent
        filename = name
        contentType = type
        self.capabilities = capabilities
        itemVersion = NSFileProviderItemVersion(contentVersion: Data(content.utf8), metadataVersion: Data(metadata.utf8))
        documentSize = size.map { NSNumber(value: $0) }
        creationDate = created
        contentModificationDate = modified
        contentPolicy = policy
    }

    static let folderCapabilities: NSFileProviderItemCapabilities = [
        .allowsReading, .allowsContentEnumerating, .allowsAddingSubItems,
        .allowsRenaming, .allowsReparenting, .allowsDeleting,
    ]

    static func root(name: String, editable: Bool, keepDownloaded: Bool) -> Item {
        Item(id: .rootContainer, parent: .rootContainer, name: name, type: .folder,
             capabilities: editable ? [.allowsReading, .allowsContentEnumerating, .allowsAddingSubItems]
                                    : [.allowsReading, .allowsContentEnumerating],
             content: "root", metadata: "\(name)|\(keepDownloaded)",
             policy: keepDownloaded ? .downloadEagerlyAndKeepDownloaded : .downloadLazily)
    }

    static func node(_ entry: Entry, parent: NSFileProviderItemIdentifier, editable: Bool) -> Item {
        let millis = Int(entry.updatedAt.timeIntervalSince1970 * 1000)
        // Name, place and time: any of them changing is a metadata change.
        let metadata = "\(millis)|\(entry.name)|\(parent.rawValue)"
        if entry.isFolder {
            return Item(id: identifier(entry.id), parent: parent, name: entry.name, type: .folder,
                        capabilities: editable ? folderCapabilities : [.allowsReading, .allowsContentEnumerating],
                        content: "folder", metadata: metadata, created: entry.createdAt, modified: entry.modifiedAt)
        }
        let ext = (entry.name as NSString).pathExtension
        let type = UTType(filenameExtension: ext) ?? entry.mimeType.flatMap { UTType(mimeType: $0) } ?? .data
        return Item(id: identifier(entry.id), parent: parent, name: entry.name, type: type,
                    capabilities: editable ? [.allowsReading, .allowsWriting, .allowsRenaming, .allowsReparenting, .allowsDeleting]
                                           : [.allowsReading],
                    // The same everywhere an item comes from (listings have no hash, the
                    // feed does): differing would make Finder download it again.
                    content: entry.currentVersionId?.lower ?? "empty",
                    metadata: metadata, size: entry.size, created: entry.createdAt, modified: entry.modifiedAt)
    }

    static func identifier(_ id: UUID) -> NSFileProviderItemIdentifier { .init(id.lower) }

    static func nodeID(_ identifier: NSFileProviderItemIdentifier) -> UUID? { UUID(uuidString: identifier.rawValue) }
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
        case .http(410, _): return NSFileProviderError(.syncAnchorExpired)
        case .http(403, let title):
            return NSError(domain: NSCocoaErrorDomain, code: NSFileWriteNoPermissionError,
                           userInfo: [NSLocalizedDescriptionKey: title])
        case .http(507, _), .http(413, _): return NSFileProviderError(.insufficientQuota)
        default:
            return NSError(domain: NSCocoaErrorDomain, code: NSFeatureUnsupportedError,
                           userInfo: [NSLocalizedDescriptionKey: error.localizedDescription])
        }
    }
}
