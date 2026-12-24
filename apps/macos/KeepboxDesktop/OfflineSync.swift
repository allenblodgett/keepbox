import CoreServices
import Foundation
import KeepboxCore
import KeepboxSync

/// Full-offline targets on drives Apple's sync can't use (ADR-0042): one engine
/// per target, syncing the exact folder chosen, run when its folder
/// changes (FSEvents), every 20 seconds for the server's changes, and when
/// the targets change. One pass at a time per target.
@MainActor
final class OfflineSync {
    private let targets: TargetStore
    private let accounts: AccountStore
    private var runners: [SyncTarget.ID: Runner] = [:]
    private var ticker: Task<Void, Never>?
    var paused = false {
        didSet { if !paused { kickAll() } }
    }

    init(targets: TargetStore, accounts: AccountStore) {
        self.targets = targets
        self.accounts = accounts
    }

    func start() {
        BadgeExtension.enable()
        reconcile()
        ticker?.cancel()
        ticker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(20))
                self?.kickAll()
            }
        }
    }

    /// Runners for exactly the offline targets (with a folder and a signed-in account).
    func reconcile() {
        let wanted = targets.targets.filter { $0.usesFolderEngine }
        for (id, runner) in runners where !wanted.contains(where: { $0.id == id }) {
            runner.remove()
            runners[id] = nil
            if let path = runner.target.localPath { FinderPresence.retire(path: path, id: id) }
        }
        // Stopped syncing: its memory of what was synced goes; the folder and files stay.
        let folder = Storage.container.appending(path: "Offline")
        for file in (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
        where !targets.targets.contains(where: { file.lastPathComponent.hasPrefix($0.id.uuidString) }) {
            try? FileManager.default.removeItem(at: file)
        }
        for target in wanted where runners[target.id] == nil {
            // Saved before folders were checked: never sync home, a folder holding it, or a system folder.
            if let path = target.localPath, let why = SyncFolders.unsuitable(URL(fileURLWithPath: path)) {
                targets.status[target.id] = .error(why)
                continue
            }
            guard let account = accounts.accounts.first(where: { $0.id == target.accountID }),
                  let client = accounts.client(for: account)
            else {
                targets.status[target.id] = .error("Sign in to \(target.spaceName)’s account again")
                continue
            }
            do {
                runners[target.id] = try Runner(target: target, client: client, owner: self)
                FinderPresence.showFolder(target)
            } catch {
                targets.status[target.id] = .error(error.localizedDescription)
            }
        }
        kickAll()
    }

    /// After a sign-in or sign-out: engines start again with the current tokens.
    func restartAll() {
        for runner in runners.values { runner.stop() }
        runners = [:]
        reconcile()
    }

    func kickAll() {
        for runner in runners.values { runner.kick() }
    }

    fileprivate func report(_ id: SyncTarget.ID, _ status: TargetStatus) {
        targets.status[id] = status
    }

    fileprivate func isPaused(_ id: SyncTarget.ID) -> Bool {
        paused || targets.targets.first { $0.id == id }?.paused ?? true
    }

    static func storeFile(_ id: UUID) -> URL {
        Storage.container.appending(path: "Offline/\(id.uuidString).sqlite")
    }
}

/// One target's engine, folder watcher, and pass loop.
@MainActor
private final class Runner {
    let target: SyncTarget
    let engine: OfflineEngine
    /// What Finder's badges show (read by the Finder Sync extension).
    let status: StatusWriter
    private weak var owner: OfflineSync?
    private var watcher: FolderWatcher?
    private var running = false
    private var again = false
    private var task: Task<Void, Never>?

    init(target: SyncTarget, client: KeepboxClient, owner: OfflineSync) throws {
        self.target = target
        self.owner = owner
        let log = TransferLog(writer: "offline-\(target.id.uuidString)")
        let folder = URL(fileURLWithPath: target.localPath!)
        engine = OfflineEngine(
            root: folder, spaceId: target.spaceId, rootId: target.rootId, client: client,
            store: try SyncStore(file: OfflineSync.storeFile(target.id)),
            transfers: TransferReporter(
                start: { id, name, upload, total in log.start(id, name: name, direction: upload ? .upload : .download, total: total) },
                progress: { id, done in log.progress(id, done: done) },
                finish: { id, error in log.finish(id, error: error) }
            ),
            deviceName: Host.current().localizedName ?? "Mac"
        )
        let status = StatusWriter(id: target.id, root: folder.path)
        self.status = status
        let engine = engine
        Task { await engine.setStatusHandler { pending, failed in
            status.update { $0.pending = Array(pending); $0.failed = failed }
        } }
        watcher = FolderWatcher(folder) { [weak self] in self?.kick() }
        owner.report(target.id, .starting)
    }

    func stop() {
        watcher = nil
        task?.cancel()
    }

    /// Stopped syncing for good: no badges any more.
    func remove() {
        stop()
        status.remove()
    }

    /// Run a pass now (or right after the current one).
    func kick() {
        guard let owner else { return }
        let paused = owner.isPaused(target.id)
        status.update { $0.paused = paused }
        if paused {
            owner.report(target.id, .paused)
            return
        }
        if running { again = true; return }
        running = true
        owner.report(target.id, .syncing(remaining: 0))
        task = Task { [weak self] in
            guard let self else { return }
            var status = TargetStatus.upToDate
            do {
                let result = try await engine.pass()
                if let first = result.failures.first {
                    status = .error(result.failures.count == 1 ? first : "\(result.failures.count) items couldn’t sync: \(first)")
                } else if let first = result.skipped.first, !result.again {
                    // Names a Mac can't hold (from the server): only a rename there fixes it.
                    status = .error(result.skipped.count == 1
                        ? "1 item can’t sync to this Mac: \(first)"
                        : "\(result.skipped.count) items can’t sync to this Mac, e.g. \(first)")
                }
                if result.again { self.again = true }
            } catch is CancellationError {
                return
            } catch KeepboxError.offline {
                status = .error("Offline: waiting for the server")
            } catch {
                status = .error(error.localizedDescription)
            }
            self.running = false
            self.owner?.report(self.target.id, status)
            if self.again {
                self.again = false
                try? await Task.sleep(for: .seconds(1))
                self.kick()
            }
        }
    }
}

/// Calls back (debounced) whenever anything under a folder changes.
private final class FolderWatcher: @unchecked Sendable {
    private var stream: FSEventStreamRef?
    private let onChange: @MainActor () -> Void

    init(_ folder: URL, onChange: @escaping @MainActor () -> Void) {
        self.onChange = onChange
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var context = FSEventStreamContext(version: 0, info: Unmanaged.passUnretained(self).toOpaque(),
                                           retain: nil, release: nil, copyDescription: nil)
        let callback: FSEventStreamCallback = { _, info, _, _, _, _ in
            guard let info else { return }
            let watcher = Unmanaged<FolderWatcher>.fromOpaque(info).takeUnretainedValue()
            // Delivered on the main queue (set below).
            MainActor.assumeIsolated { watcher.onChange() }
        }
        // 1.5 s latency: a burst of changes (a copy of many files) arrives as one.
        stream = FSEventStreamCreate(nil, callback, &context, [folder.path] as CFArray,
                                     FSEventStreamEventId(kFSEventStreamEventIdSinceNow), 1.5,
                                     FSEventStreamCreateFlags(kFSEventStreamCreateFlagNoDefer | kFSEventStreamCreateFlagFileEvents))
        if let stream {
            FSEventStreamSetDispatchQueue(stream, .main)
            FSEventStreamStart(stream)
        }
    }

    deinit {
        if let stream {
            FSEventStreamStop(stream)
            FSEventStreamInvalidate(stream)
            FSEventStreamRelease(stream)
        }
    }
}

/// Finder's badges for folders synced by Keepbox's own engine come from a Finder
/// Sync extension. Finder keeps it on only if its app has no File Provider (so it
/// ships in the Keepbox Badges helper) and it was registered explicitly first, as
/// ownCloud's installer does: `pluginkit -a <appex>`, wait, then `pluginkit -e use`.
enum BadgeExtension {
    static let id = "com.allenjblodgett.keepbox.desktop.badges.findersync"

    static func enable() {
        // In the helper app that carries only it (see KeepboxBadges/main.swift).
        let helper = Bundle.main.bundleURL.appending(path: "Contents/Library/Helpers/Keepbox Badges.app")
        let appex = helper.appending(path: "Contents/PlugIns/KeepboxFinderSync.appex")
        Task.detached {
            // Already on for this copy of the app: nothing to do.
            let listed = pluginkit(["-m", "-v", "-i", id])
            if listed.hasPrefix("+"), listed.contains(appex.path) { return }
            // macOS ignores extensions of an app it hasn't registered: register the helper first.
            run("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister",
                ["-f", "-R", helper.path])
            _ = pluginkit(["-a", appex.path + "/"])
            try? await Task.sleep(for: .seconds(10))
            _ = pluginkit(["-e", "use", "-i", id])
        }
    }

    @discardableResult
    private static func pluginkit(_ args: [String]) -> String { run("/usr/bin/pluginkit", args) }

    @discardableResult
    private static func run(_ tool: String, _ args: [String]) -> String {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: tool)
        process.arguments = args
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = Pipe()
        do { try process.run() } catch { return "" }
        process.waitUntilExit()
        return String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
