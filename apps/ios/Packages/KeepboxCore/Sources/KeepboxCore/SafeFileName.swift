import Foundation

/// Names from the server made safe to use on this device's disk. A name is only
/// ever one path component: separators, NUL and control characters are replaced,
/// "." and ".." (and any name made only of dots) become the fallback, so nothing
/// climbs out of its folder, and very long names are shortened. Use it everywhere a server-supplied name
/// becomes part of a local path.
public enum SafeFileName {
    /// The longest name kept, in UTF-8 bytes (APFS allows 255).
    public static let maxBytes = 200

    /// `name` as one safe path component; `fallback` when nothing usable is left.
    public static func make(_ name: String?, fallback: String = "file") -> String {
        var cleaned = String(String.UnicodeScalarView((name ?? "").unicodeScalars.map { scalar -> Unicode.Scalar in
            switch scalar {
            case "/", "\\", ":": "_"
            case _ where scalar.properties.generalCategory == .control: "_"
            default: scalar
            }
        }))
        cleaned = cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
        // Never ".", ".." or any other name made only of dots.
        if cleaned.allSatisfy({ $0 == "." }) { cleaned = "" }
        if cleaned.utf8.count > maxBytes { cleaned = shorten(cleaned) }
        if cleaned.isEmpty { return fallback == "file" ? "file" : make(fallback, fallback: "file") }
        return cleaned
    }

    /// `folder/<safe name>`, checked to be directly inside `folder` (throws otherwise).
    public static func url(for name: String?, in folder: URL, fallback: String = "file") throws -> URL {
        let child = folder.appending(path: make(name, fallback: fallback), directoryHint: .notDirectory)
        guard isInside(child, folder) else { throw KeepboxError.network("Unsafe file name") }
        return child
    }

    /// Whether `url` resolves to something directly inside `folder`.
    public static func isInside(_ url: URL, _ folder: URL) -> Bool {
        let parent = url.standardizedFileURL.deletingLastPathComponent().standardizedFileURL.path(percentEncoded: false)
        let expected = folder.standardizedFileURL.path(percentEncoded: false)
        func trimmed(_ path: String) -> String { path.hasSuffix("/") && path.count > 1 ? String(path.dropLast()) : path }
        return trimmed(parent) == trimmed(expected)
    }

    /// Keeps the extension, cutting the stem so the whole fits in `maxBytes`.
    private static func shorten(_ name: String) -> String {
        let ext = (name as NSString).pathExtension
        let keepExt = !ext.isEmpty && ext.utf8.count <= 20
        var stem = keepExt ? (name as NSString).deletingPathExtension : name
        let budget = maxBytes - (keepExt ? ext.utf8.count + 1 : 0)
        while stem.utf8.count > budget { stem.removeLast() }
        return keepExt ? "\(stem).\(ext)" : stem
    }
}
