import Foundation
import KeepboxCore
import Observation

/// Something synced to this Mac (ADR-0042): a whole space, or a folder in one,
/// either on demand (in Finder, downloaded when opened) or fully offline (all
/// real folder that holds everything).
struct SyncTarget: Codable, Identifiable, Hashable, Sendable {
    enum Mode: String, Codable, Sendable, CaseIterable, Identifiable {
        /// File Provider: everything listed, files downloaded when opened.
        case onDemand
        /// Keepbox's own engine: a real folder with everything in it.
        case offline

        var id: String { rawValue }
        var title: String {
            switch self {
            case .onDemand: "On demand"
            case .offline: "Full offline"
            }
        }
        var summary: String {
            switch self {
            case .onDemand: "Everything shows in Finder; files download when you open them. Saves space."
            case .offline: "Every file kept in a folder you choose, on any drive, in sync both ways, with Finder’s status badges."
            }
        }
        var symbol: String {
            switch self {
            case .onDemand: "icloud.and.arrow.down"
            case .offline: "externaldrive.fill.badge.checkmark"
            }
        }
    }

    var id = UUID()
    /// `Account.id`.
    var accountID: String
    var spaceId: UUID
    var spaceName: String
    /// A folder in the space, or nil for all of it.
    var rootId: UUID?
    /// The folder's path in the space ("Projects/2026"), for showing.
    var rootPath: String?
    var mode: Mode
    /// Full offline with Keepbox's own engine: the folder on this Mac it keeps in sync.
    var localPath: String?
    /// Full offline: Apple's sync (Finder badges) or Keepbox's own engine (any folder).
    /// nil from before this choice existed: Apple's sync on this Mac's disk.
    var engine: Engine?
    /// Apple's sync on another drive: that drive, and the location's id (the system makes it up).
    var volumePath: String?
    var domainId: String?

    enum Engine: String, Codable, Sendable {
        /// File Provider, keeping everything downloaded: Finder's status badges. Only on this
        /// Mac's disk or an encrypted APFS drive.
        case appleSync
        /// Keepbox's own engine: the exact folder chosen, on any drive; no Finder badges.
        case folder
    }

    /// A Finder location (File Provider domain): on demand, or full offline with Apple's sync.
    var usesFileProvider: Bool { mode == .onDemand || engine != .folder }
    var usesFolderEngine: Bool { mode == .offline && engine == .folder && localPath != nil }
    /// The File Provider domain's identifier.
    var domainIdentifier: String { domainId ?? id.uuidString }
    var paused = false
    var addedAt = Date.now
    /// Whether you may change things there (nil: not known, e.g. shared with you; the server decides).
    var editable: Bool?

    /// The saved targets, without observing (for the File Provider extension).
    static func saved(file: URL = Storage.container.appending(path: "sync-targets.json")) -> [SyncTarget] {
        (try? Data(contentsOf: file)).flatMap { try? JSONDecoder().decode([SyncTarget].self, from: $0) } ?? []
    }

    /// "Personal" or "Personal › Projects/2026".
    var title: String {
        guard let rootPath, !rootPath.isEmpty else { return spaceName }
        return "\(spaceName) › \(rootPath)"
    }

    var name: String {
        rootPath.flatMap { $0.split(separator: "/").last.map(String.init) } ?? spaceName
    }
}

/// Where a target is right now (not saved).
enum TargetStatus: Equatable, Sendable {
    case starting
    case upToDate
    case syncing(remaining: Int)
    case paused
    case error(String)
    /// The engine for this mode isn't built yet.
    case notYetAvailable
    /// macOS keeps a new Finder location off until it's turned on in System Settings.
    case needsEnabling

    var text: String {
        switch self {
        case .starting: "Starting…"
        case .upToDate: "Up to date"
        case .syncing(let n): n == 0 ? "Syncing…" : n == 1 ? "Syncing 1 item…" : "Syncing \(n) items…"
        case .paused: "Paused"
        case .error(let message): message
        case .notYetAvailable: "Coming soon"
        case .needsEnabling: "Turn on in System Settings"
        }
    }
}

/// The saved targets, in the shared container so the File Provider extension can read them.
@MainActor
@Observable
final class TargetStore {
    private(set) var targets: [SyncTarget] = []
    var status: [SyncTarget.ID: TargetStatus] = [:]
    /// Called after every change (the sync engines catch up).
    var onChange: () -> Void = {}
    private let file: URL

    init(file: URL = Storage.container.appending(path: "sync-targets.json")) {
        self.file = file
        targets = SyncTarget.saved(file: file)
    }

    func targets(for account: Account) -> [SyncTarget] {
        targets.filter { $0.accountID == account.id }
    }

    func add(_ target: SyncTarget) {
        targets.append(target)
        save()
    }

    func update(_ target: SyncTarget) {
        guard let i = targets.firstIndex(where: { $0.id == target.id }) else { return }
        targets[i] = target
        save()
    }

    func remove(_ target: SyncTarget) {
        targets.removeAll { $0.id == target.id }
        status[target.id] = nil
        save()
    }

    func removeAll(for account: Account) {
        for target in targets(for: account) { remove(target) }
    }

    /// A target already covering this place, if any (no syncing the same folder twice).
    func overlapping(accountID: String, spaceId: UUID, rootId: UUID?) -> SyncTarget? {
        targets.first {
            $0.accountID == accountID && $0.spaceId == spaceId && ($0.rootId == nil || $0.rootId == rootId)
        }
    }

    private func save() {
        guard let data = try? JSONEncoder().encode(targets) else { return }
        try? data.write(to: file, options: .atomic)
        onChange()
    }
}

/// Folders on this Mac for full offline: what a space's name becomes, and which folders
/// may never be synced (everything in a synced folder goes up to the server, and anything
/// on the server comes down into it).
enum SyncFolders {
    /// A folder name from a space's or folder's name (chosen by whoever made it): no "/", ":"
    /// or control characters, no leading dots, never "." or "..".
    static func safeName(_ name: String) -> String {
        var clean = String(String.UnicodeScalarView(name.unicodeScalars.map {
            $0 == "/" || $0 == ":" || $0.value < 0x20 || $0.value == 0x7F ? "-" : $0
        })).trimmingCharacters(in: .whitespacesAndNewlines)
        while clean.hasPrefix(".") { clean.removeFirst() }
        clean = clean.trimmingCharacters(in: .whitespacesAndNewlines)
        return clean.isEmpty ? "Keepbox" : clean
    }

    /// ~/Keepbox/<name>, the suggestion before a folder is chosen.
    static func defaultFolder(named name: String) -> URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appending(path: "Keepbox", directoryHint: .isDirectory)
            .appending(path: safeName(name), directoryHint: .isDirectory)
    }

    /// Why a folder can't be kept in sync, in words for the sheet; nil when it can.
    static func unsuitable(_ url: URL) -> String? {
        let path = resolved(url.standardizedFileURL.path).lowercased()
        let home = resolved(FileManager.default.homeDirectoryForCurrentUser.standardizedFileURL.path).lowercased()
        func isOrInside(_ folder: String) -> Bool { path == folder || path.hasPrefix(folder + "/") }
        if path == home || home.hasPrefix(path == "/" ? "/" : path + "/") {
            return "Choose a folder of its own, not your home folder or a folder that contains it."
        }
        let system = ["/system", "/library", "/applications", "/bin", "/sbin", "/usr", "/etc", "/private", "/var",
                      "/tmp", "/opt", "/cores", "/dev", "/volumes"]
        if system.contains(where: { path == $0 }) || system.filter({ $0 != "/volumes" }).contains(where: isOrInside) {
            return "That’s a folder macOS uses. Choose a folder of your own."
        }
        // In your home folder: never Library, Applications or the hidden folders (settings, keys).
        if path.hasPrefix(home + "/") {
            let first = path.dropFirst(home.count + 1).split(separator: "/").first.map(String.init) ?? ""
            if first == "library" || first == "applications" || first.hasPrefix(".") {
                return "That folder holds your Mac’s and apps’ settings. Choose a folder of your own."
            }
        }
        return nil
    }

    /// The real path (links followed) of a folder that may not exist yet.
    private static func resolved(_ path: String) -> String {
        var existing = path
        var rest: [String] = []
        while !existing.isEmpty, existing != "/", !FileManager.default.fileExists(atPath: existing) {
            rest.insert((existing as NSString).lastPathComponent, at: 0)
            existing = (existing as NSString).deletingLastPathComponent
        }
        let real = (existing.isEmpty ? "/" : existing).withCString { raw -> String in
            guard let out = realpath(raw, nil) else { return existing }
            defer { free(out) }
            return String(cString: out)
        }
        return rest.reduce(real) { ($0 as NSString).appendingPathComponent($1) }
    }
}
