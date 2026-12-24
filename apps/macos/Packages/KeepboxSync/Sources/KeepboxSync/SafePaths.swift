import Darwin
import Foundation

/// Names from the server and the paths built from them, checked before they touch
/// the Mac. The server is trusted to send names, not to decide where files land: a
/// name like ".." or "a/b" (from a compromised server, or one reached over plain
/// http) would otherwise write, move or delete outside the synced folder.
public enum SafePaths {
    /// Why a server name can't be a file or folder name here; nil when it can.
    /// (":" is fine: APFS keeps it, and Finder shows it as "/".)
    public static func unsyncable(_ name: String) -> String? {
        if name.isEmpty || name == "." || name == ".." { return "isn’t a name a Mac allows" }
        if name.contains("/") { return "has a “/”, which a Mac doesn’t allow in names" }
        if name.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) { return "has a control character" }
        return nil
    }

    /// `relative` ("Docs/a.txt") under `root`, refusing anything that would land outside it
    /// or go through a symbolic link inside it.
    public static func resolve(_ relative: String, in root: URL) throws -> URL {
        let segments = relative.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard !segments.isEmpty, segments.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." && !$0.contains("\0") })
        else { throw SyncError.unsafePath(relative) }
        let top = root.standardizedFileURL
        let topPath = top.path.hasSuffix("/") ? top.path : top.path + "/"
        let full = top.appending(path: relative)
        guard full.standardizedFileURL.path.hasPrefix(topPath), full.standardizedFileURL.path.count > topPath.count
        else { throw SyncError.unsafePath(relative) }

        // Nothing between the root and the item may be a link: writing through one lands elsewhere.
        var current = top
        for segment in segments.dropLast() {
            current = current.appending(path: segment)
            var st = Darwin.stat()
            if lstat(current.path, &st) == 0, st.st_mode & S_IFMT == S_IFLNK { throw SyncError.throughLink(relative) }
        }
        return full
    }
}
