import KeepboxCore
import SwiftUI

/// How a file looks in lists: an SF Symbol and a colour by type.
struct FileType {
    let symbol: String
    let color: Color

    init(_ node: FileNode) {
        if node.isFolder {
            self.init(symbol: "folder.fill", color: .accentColor)
        } else {
            self.init(extension: node.fileExtension, mime: node.mimeType ?? "")
        }
    }

    /// A file known only by its name (one being uploaded).
    init(name: String) {
        self.init(extension: (name as NSString).pathExtension.lowercased(), mime: "")
    }

    private init(symbol: String, color: Color) {
        self.symbol = symbol
        self.color = color
    }

    private init(extension: String, mime: String) {
        switch `extension` {
        case "jpg", "jpeg", "png", "gif", "heic", "heif", "webp", "tif", "tiff", "bmp", "svg", "dng", "cr2", "cr3", "nef", "arw", "raf":
            (symbol, color) = ("photo", .purple)
        case "mov", "mp4", "m4v", "avi", "mkv", "webm":
            (symbol, color) = ("film", .pink)
        case "mp3", "m4a", "aac", "wav", "flac", "ogg", "aiff":
            (symbol, color) = ("music.note", .orange)
        case "pdf":
            (symbol, color) = ("doc.richtext", .red)
        case "doc", "docx", "odt", "rtf", "pages":
            (symbol, color) = ("doc.text", .blue)
        case "xls", "xlsx", "ods", "csv", "numbers":
            (symbol, color) = ("tablecells", .green)
        case "ppt", "pptx", "odp", "key":
            (symbol, color) = ("rectangle.on.rectangle", .orange)
        case "zip", "tar", "gz", "tgz", "7z", "rar":
            (symbol, color) = ("doc.zipper", .gray)
        case "txt", "md", "markdown", "log", "json", "xml", "yaml", "yml", "html", "css", "js", "ts", "swift", "py":
            (symbol, color) = ("doc.plaintext", .secondary)
        default:
            if mime.hasPrefix("image/") { (symbol, color) = ("photo", .purple) }
            else if mime.hasPrefix("video/") { (symbol, color) = ("film", .pink) }
            else if mime.hasPrefix("audio/") { (symbol, color) = ("music.note", .orange) }
            else { (symbol, color) = ("doc", .secondary) }
        }
    }
}

struct FileIcon: View {
    let node: FileNode
    var size: CGFloat = 28

    var body: some View {
        let type = FileType(node)
        Image(systemName: type.symbol)
            .font(.system(size: size * 0.8))
            .foregroundStyle(type.color)
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

extension FileNode {
    /// "1.2 MB · Nov 20" for files, "Nov 20" for folders.
    var subtitle: String {
        let date = updatedAt.formatted(.relative(presentation: .named, unitsStyle: .abbreviated))
        guard !isFolder, let size else { return date }
        return "\(size.formatted(.byteCount(style: .file))) · \(date)"
    }
}
