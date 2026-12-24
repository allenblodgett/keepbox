import AppKit
@preconcurrency import CoreServices

/// Full-offline targets in Finder's Favorites (and their folders' icons), as ownCloud's.
@MainActor
enum FinderPresence {
    /// Targets already put in Favorites once: if you take one out, it stays out.
    private static let favoritedKey = "finder.favorited"

    /// Adds a location to Favorites once: if you take it out, it stays out.
    static func addFavorite(_ url: URL, id: UUID) {
        var done = Set(UserDefaults.standard.stringArray(forKey: favoritedKey) ?? [])
        guard !done.contains(id.uuidString) else { return }
        addToFavorites(url)
        done.insert(id.uuidString)
        UserDefaults.standard.set(Array(done), forKey: favoritedKey)
    }

    static func removeFavorite(_ url: URL, id: UUID) {
        removeFromFavorites(url)
        var done = Set(UserDefaults.standard.stringArray(forKey: favoritedKey) ?? [])
        done.remove(id.uuidString)
        UserDefaults.standard.set(Array(done), forKey: favoritedKey)
    }

    /// A folder synced by Keepbox's own engine: the app icon (Finder's sidebar shows
    /// it, as ownCloud's) and a place in Favorites.
    static func showFolder(_ target: SyncTarget) {
        guard let path = target.localPath else { return }
        NSWorkspace.shared.setIcon(NSApp.applicationIconImage, forFile: path, options: [])
        addFavorite(URL(fileURLWithPath: path, isDirectory: true), id: target.id)
    }

    /// No longer synced: a plain folder again, out of Favorites (its files stay).
    static func retire(path: String, id: UUID? = nil) {
        NSWorkspace.shared.setIcon(nil, forFile: path, options: [])
        let url = URL(fileURLWithPath: path, isDirectory: true)
        if let id { removeFavorite(url, id: id) } else { removeFromFavorites(url) }
    }

    // The sidebar's Favorites (LSSharedFileList: deprecated, but still what Finder reads).

    private static var favorites: LSSharedFileList? {
        LSSharedFileListCreate(nil, kLSSharedFileListFavoriteItems.takeUnretainedValue(), nil)?.takeRetainedValue()
    }

    private static func items(_ list: LSSharedFileList) -> [LSSharedFileListItem] {
        var seed: UInt32 = 0
        return (LSSharedFileListCopySnapshot(list, &seed)?.takeRetainedValue() as? [LSSharedFileListItem]) ?? []
    }

    private static func url(of item: LSSharedFileListItem) -> URL? {
        LSSharedFileListItemCopyResolvedURL(item, UInt32(kLSSharedFileListNoUserInteraction | kLSSharedFileListDoNotMountVolumes), nil)?
            .takeRetainedValue() as URL?
    }

    private static func addToFavorites(_ folder: URL) {
        guard let list = favorites else { return }
        let current = items(list)
        if current.contains(where: { url(of: $0)?.standardizedFileURL == folder.standardizedFileURL }) { return }
        // After the last favorite. (kLSSharedFileListItemLast is a sentinel that
        // Swift crashes on when it retains it.)
        guard let last = current.last else { return }
        LSSharedFileListInsertItemURL(list, last, nil, nil, folder as CFURL, nil, nil)
    }

    private static func removeFromFavorites(_ folder: URL) {
        guard let list = favorites else { return }
        for item in items(list) where url(of: item)?.standardizedFileURL == folder.standardizedFileURL {
            LSSharedFileListItemRemove(list, item)
        }
    }
}
