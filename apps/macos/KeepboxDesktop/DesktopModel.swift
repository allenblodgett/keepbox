import AppKit
import Foundation
import KeepboxCore
import Observation

/// The app's state: accounts, sync targets, and what the menu bar shows.
@MainActor
@Observable
final class DesktopModel {
    let accounts: AccountStore
    let targets: TargetStore
    /// "Pause syncing" from the menu bar: every target, until resumed (or until `pausedUntil`).
    var paused = false {
        didSet {
            guard paused != oldValue else { return }
            Task { await onDemand.reconcile(paused: paused) }
            offline.paused = paused
        }
    }
    var pausedUntil: Date?
    let onDemand: OnDemandSync
    let offline: OfflineSync

    // The menu bar's lists, for the current account.
    private(set) var yourActivity: [ActivityItem] = []
    private(set) var sharingActivity: [ActivityItem] = []
    private(set) var notifications: [AppNotification] = []
    private(set) var unread = 0
    private(set) var loadError: String?
    /// Files moving now, then the ones that just finished (from the sync engines).
    private(set) var transfers: [Transfer] = []
    var activeTransfers: [Transfer] { transfers.filter { $0.finished == nil } }
    private(set) var lastLoaded: Date?

    init() {
        Self.moveTokensToModernKeychain()
        accounts = AccountStore(keychain: Storage.keychain, defaults: Storage.defaults)
        targets = TargetStore()
        onDemand = OnDemandSync(targets: targets)
        offline = OfflineSync(targets: targets, accounts: accounts)
        targets.onChange = { [weak self] in
            guard let self else { return }
            Task { await self.onDemand.reconcile(paused: self.paused) }
            self.offline.reconcile()
        }
        useOwnEngineForFullOffline()
        offline.start()
        onDemand.start { [weak self] in self?.paused ?? true }
        observeSignIns()
        watchTransfers()
        #if DEBUG
        Task { await self.testSignIn() }
        #endif
    }

    /// Full offline is Keepbox's own engine in a folder you choose (any drive, Finder
    /// badges, the Keepbox icon). Targets made with Apple's sync for full offline move
    /// to ~/Keepbox/<name>; files already there are compared, not downloaded again.
    private func useOwnEngineForFullOffline() {
        for var target in targets.targets where target.mode == .offline && target.engine != .folder {
            let folder = SyncFolders.defaultFolder(named: target.name)
            guard SyncFolders.unsuitable(folder) == nil else { continue }
            target.engine = .folder
            target.localPath = folder.path
            target.volumePath = nil
            target.domainId = nil
            try? FileManager.default.createDirectory(atPath: target.localPath!, withIntermediateDirectories: true)
            targets.update(target)
        }
    }

    /// A new or returning account: its Finder locations stop saying "signed out" at once.
    private func observeSignIns() {
        withObservationTracking { _ = accounts.accounts } onChange: { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                await self.onDemand.signalAll()
                self.offline.restartAll() // new tokens
                self.observeSignIns()
            }
        }
    }

    /// Early builds kept tokens in the login keychain, which asks for its password
    /// whenever the app changes. Move them (once) to the app's own keychain group.
    private static func moveTokensToModernKeychain() {
        let legacy = Keychain(service: Storage.keychain.service)
        guard let data = Storage.defaults.data(forKey: "cloud.accounts"),
              let saved = try? JSONDecoder().decode([Account].self, from: data)
        else { return }
        for account in saved where Storage.keychain.get(account.id) == nil {
            guard let token = legacy.get(account.id) else { continue }
            if (try? Storage.keychain.set(token, for: account.id)) != nil { legacy.remove(account.id) }
        }
    }

    #if DEBUG
    /// For automated tests: KEEPBOX_TEST_SERVER and KEEPBOX_TEST_TOKEN sign in
    /// without the browser; KEEPBOX_TEST_ON_DEMAND=1 adds the personal space on demand.
    private func testSignIn() async {
        let env = ProcessInfo.processInfo.environment
        guard let server = env["KEEPBOX_TEST_SERVER"], let token = env["KEEPBOX_TEST_TOKEN"],
              let discovery = try? await ServerDiscovery.discover(server)
        else { return }
        // Adding the same person again ends their previous session: only sign in once.
        let account: Account
        if let existing = accounts.accounts.first(where: { $0.instanceId == discovery.instanceId }),
           Storage.keychain.get(existing.id) == token {
            account = existing
        } else {
            guard let added = try? await accounts.add(discovery: discovery, token: token) else { return }
            account = added
        }
        guard let client = accounts.client(for: account),
              let personal = try? await client.spaces().first(where: \.isPersonal)
        else { return }
        if env["KEEPBOX_TEST_ON_DEMAND"] == "1", !targets.targets(for: account).contains(where: { $0.mode == .onDemand }) {
            targets.add(SyncTarget(accountID: account.id, spaceId: personal.id, spaceName: personal.name,
                                   mode: .onDemand, editable: true))
        }
        // KEEPBOX_TEST_OFFLINE_FOLDER=<path>: the personal space, full offline into that folder (own engine).
        if let folder = env["KEEPBOX_TEST_OFFLINE_FOLDER"],
           !targets.targets(for: account).contains(where: { $0.localPath == folder }) {
            var target = SyncTarget(accountID: account.id, spaceId: personal.id, spaceName: personal.name,
                                    mode: .offline, editable: true)
            target.engine = .folder
            target.localPath = folder
            targets.add(target)
        }
    }
    #endif

    /// Opens a target's folder in Finder (on demand: its location under CloudStorage).
    func reveal(_ target: SyncTarget) {
        Task {
            let url: URL? = if target.usesFolderEngine, let path = target.localPath {
                URL(fileURLWithPath: path)
            } else {
                await onDemand.folderURL(for: target)
            }
            guard let url else { return }
            // In a Finder window, never "opened": a folder named "….app" would launch.
            NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: url.path)
        }
    }

    /// One line for the whole app, as the menu bar's footer says it.
    enum Overall: Equatable {
        case signedOut, upToDate, syncing(Int), transferring(up: Int, down: Int), paused, error(String)

        var text: String {
            switch self {
            case .signedOut: "Not signed in"
            case .upToDate: "Your files are up to date"
            case .syncing(let n): n == 1 ? "Syncing 1 item…" : "Syncing \(n) items…"
            case .transferring(let up, let down):
                [up > 0 ? (up == 1 ? "Uploading 1 file" : "Uploading \(up) files") : nil,
                 down > 0 ? (down == 1 ? "downloading 1 file" : "downloading \(down) files") : nil]
                    .compactMap { $0 }.joined(separator: ", ").capitalizedFirst + "…"
            case .paused: "Syncing is paused"
            case .error(let message): message
            }
        }

        /// The menu bar icon (template images in the asset catalog).
        var icon: String {
            switch self {
            case .signedOut, .upToDate: "MenuIcon"
            case .syncing, .transferring: "MenuIconSyncing"
            case .paused: "MenuIconPaused"
            case .error: "MenuIconError"
            }
        }

        var symbol: String {
            switch self {
            case .signedOut: "person.crop.circle.badge.questionmark"
            case .upToDate: "checkmark"
            case .syncing, .transferring: "arrow.triangle.2.circlepath"
            case .paused: "pause.circle"
            case .error: "exclamationmark.triangle.fill"
            }
        }
    }

    var overall: Overall {
        if accounts.accounts.isEmpty { return .signedOut }
        if paused { return .paused }
        var syncing = 0
        for target in targets.targets {
            switch targets.status[target.id] {
            case .error(let message): return .error(message)
            case .syncing(let n): syncing += n
            default: break
            }
        }
        let active = activeTransfers
        if !active.isEmpty {
            return .transferring(up: active.filter { $0.direction == .upload }.count,
                                 down: active.filter { $0.direction == .download }.count)
        }
        return syncing > 0 ? .syncing(syncing) : .upToDate
    }

    /// Reads what the sync engines report, every second (a few small files).
    private func watchTransfers() {
        Task { [weak self] in
            while !Task.isCancelled {
                let now = TransferLog.readAll()
                guard let self else { return }
                if now != self.transfers { self.transfers = now }
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    var client: KeepboxClient? { accounts.current.flatMap { accounts.client(for: $0) } }

    /// Fresh activity and notifications for the current account (the popover calls this when shown).
    func refresh() async {
        guard let account = accounts.current, let client = accounts.client(for: account) else {
            yourActivity = []
            sharingActivity = []
            notifications = []
            unread = 0
            return
        }
        do {
            async let mine = client.activity(who: "me", limit: 30)
            async let others = client.activity(who: "others", limit: 30)
            async let bell = client.notifications(limit: 30)
            let (m, o, b) = try await (mine, others, bell)
            yourActivity = m.items
            sharingActivity = o.items
            notifications = b.items
            unread = b.unread
            loadError = nil
            lastLoaded = .now
        } catch KeepboxError.unauthorized {
            accounts.forget(account)
        } catch {
            loadError = error.localizedDescription
        }
    }

    func markNotificationsRead() async {
        guard unread > 0, let client else { return }
        try? await client.markNotificationsRead()
        unread = 0
    }

    func pause(for duration: Duration?) {
        paused = true
        pausedUntil = duration.map { .now.addingTimeInterval(TimeInterval($0.components.seconds)) }
        if let pausedUntil {
            let until = pausedUntil
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(until.timeIntervalSinceNow))
                guard let self, self.pausedUntil == until else { return }
                self.resume()
            }
        }
    }

    func resume() {
        paused = false
        pausedUntil = nil
    }

    func signOut(_ account: Account) async {
        targets.removeAll(for: account)
        await accounts.remove(account)
    }

    /// A web page on the account's server ("/files?open=…"). A link the server sent (a
    /// notification's) may only lead to that same server, over http(s): anything else gives nil.
    func webURL(_ path: String, account: Account? = nil) -> URL? {
        guard let base = (account ?? accounts.current)?.publicURL,
              let url = URL(string: path, relativeTo: base)?.absoluteURL,
              url.host()?.lowercased() == base.host()?.lowercased()
        else { return nil }
        return Self.webOnly(url)
    }

    /// The URL if it's a web address (http or https), else nil: addresses from the server
    /// never open files, apps or other URL schemes.
    nonisolated static func webOnly(_ url: URL) -> URL? {
        guard let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http",
              let host = url.host(), !host.isEmpty
        else { return nil }
        return url
    }
}

extension String {
    var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}
