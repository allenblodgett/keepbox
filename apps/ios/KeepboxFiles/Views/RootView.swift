import KeepboxCore
import SwiftUI

/// Signed in: the files. Otherwise: add a server.
struct RootView: View {
    @Environment(AccountStore.self) private var accounts
    @Environment(\.scenePhase) private var phase

    var body: some View {
        Group {
            if let account = accounts.current, let client = accounts.client(for: account) {
                MainView()
                    .environment(Session(account: account, client: client, accounts: accounts))
                    .id(account.id) // switching accounts starts fresh
            } else {
                NavigationStack { AddServerView() }
            }
        }
        // Accounts appear in (and leave) Apple's Files app with signing in and out, and
        // a signed-out account's local data goes (also when Keepbox Photos signed it out).
        .task(id: accounts.accounts.map(\.id)) { await FilesCleanup.run(accounts) }
        .onChange(of: phase) { _, now in
            if now == .active { Task { await FilesCleanup.run(accounts) } }
        }
    }
}

/// The signed-in account, its API client, and uploads in progress.
@MainActor
@Observable
final class Session {
    let account: Account
    let client: KeepboxClient
    let uploads = UploadQueue()
    let extractions = ExtractQueue()
    let offline: OfflineFiles
    let transfers: Transfers
    private let accounts: AccountStore

    init(account: Account, client: KeepboxClient, accounts: AccountStore) {
        self.account = account
        self.client = client
        self.accounts = accounts
        transfers = Transfers(account: account)
        offline = OfflineFiles(account: account, transfers: transfers)
    }

    /// A message to show, or nil when the error signed the account out (the app goes back to signing in).
    func message(for error: Error) -> String? {
        if let error = error as? KeepboxError {
            switch error {
            case .unauthorized:
                accounts.forget(account)
                return nil
            case .cancelled:
                return nil
            default:
                break
            }
        }
        return error.localizedDescription
    }
}

struct MainView: View {
    @Environment(Session.self) private var session

    var body: some View {
        TabView {
            Tab("Files", systemImage: "folder") {
                NavigationStack { SpacesView() }
            }
            Tab("Shared", systemImage: "person.2") {
                NavigationStack { SharedView() }
            }
            Tab("Sync", systemImage: "arrow.triangle.2.circlepath") {
                NavigationStack { SyncView() }
            }
            .badge(SyncView.badge(session))
            Tab(role: .search) {
                NavigationStack { SearchView() }
            }
        }
        // What the Files app is transferring, for the Sync tab and its badge.
        .task {
            while !Task.isCancelled {
                session.transfers.reloadProvider()
                try? await Task.sleep(for: .seconds(1))
            }
        }
        // Kept-offline files catch up with changes made elsewhere.
        .task {
            #if DEBUG
            if CommandLine.arguments.contains("-testUploads") { await TestUploads.start(session) }
            #endif
            await Task.detached(priority: .background) { AppTemporaryFiles.removeStale() }.value
            await session.offline.refreshAll(client: session.client)
        }
    }
}

#if DEBUG
/// UI tests: several large uploads at once, to watch the Sync tab work through them.
@MainActor
enum TestUploads {
    static func start(_ session: Session) async {
        guard let mine = try? await session.client.spaces().first(where: \.isPersonal) else { return }
        // Written first, then queued together, so some have to wait their turn.
        var files: [URL] = []
        for index in 1...6 {
            let folder = URL.temporaryDirectory.appending(path: "Uploads-\(UUID().uuidString)", directoryHint: .isDirectory)
            let file = folder.appending(path: "sync-test-\(index).bin")
            let written: Bool = await Task.detached {
                try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                // Random, so the server can't skip any as duplicates.
                let bytes = (0..<(30 << 20) / 8).map { _ in UInt64.random(in: .min ... .max) }
                return (try? bytes.withUnsafeBytes { Data($0) }.write(to: file)) != nil
            }.value
            if written { files.append(file) }
        }
        for file in files {
            session.uploads.add(file: file, name: file.lastPathComponent, folder: "My files",
                                to: .init(spaceId: mine.id, parentId: nil), client: session.client) {
                NotificationCenter.default.post(name: .cloudFilesChanged, object: nil)
            }
        }
    }
}
#endif
