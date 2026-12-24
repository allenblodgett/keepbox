import Darwin
import Foundation

/// The local folder as it is now: every file and folder, with size, time and
/// inode, minus what never syncs.
public enum Scanner {
    /// Names that are only the Mac's (or an app's) business.
    public static func ignored(_ name: String) -> Bool {
        name == ".DS_Store" || name.hasPrefix("._") || name == ".localized" || name == "Icon\r"
            || name.hasSuffix(".nosync") || name == ".Trash" || name.hasPrefix(".keepbox")
            || name.hasPrefix("~$") || name.hasPrefix(".~lock.") // Office and LibreOffice lock files
    }

    public static func scan(_ root: URL) -> [LocalItem] {
        var items: [LocalItem] = []
        func walk(_ dir: String, _ relative: String) {
            guard let names = try? FileManager.default.contentsOfDirectory(atPath: dir) else { return }
            for name in names where !ignored(name) {
                let full = dir + "/" + name
                var st = Darwin.stat()
                guard lstat(full, &st) == 0 else { continue }
                let type = st.st_mode & S_IFMT
                // Symbolic links point at places on this Mac: they never sync.
                guard type == S_IFDIR || type == S_IFREG else { continue }
                let path = relative.isEmpty ? name : relative + "/" + name
                let mtime = Double(st.st_mtimespec.tv_sec) + Double(st.st_mtimespec.tv_nsec) / 1e9
                items.append(LocalItem(path: path, isFolder: type == S_IFDIR, size: type == S_IFDIR ? 0 : Int64(st.st_size),
                                       mtime: mtime, inode: UInt64(st.st_ino)))
                if type == S_IFDIR { walk(full, path) }
            }
        }
        walk(root.path, "")
        return items
    }

    /// One item, freshly (after a download or before an upload).
    public static func stat(_ url: URL, relative: String) -> LocalItem? {
        var st = Darwin.stat()
        guard lstat(url.path, &st) == 0 else { return nil }
        let isDir = st.st_mode & S_IFMT == S_IFDIR
        let mtime = Double(st.st_mtimespec.tv_sec) + Double(st.st_mtimespec.tv_nsec) / 1e9
        return LocalItem(path: relative, isFolder: isDir, size: isDir ? 0 : Int64(st.st_size), mtime: mtime, inode: UInt64(st.st_ino))
    }
}
