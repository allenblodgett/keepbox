import BackgroundTasks
import KeepboxCore
import SwiftUI

@main
struct KeepboxPhotosApp: App {
    @State private var accounts: AccountStore
    @Environment(\.scenePhase) private var phase

    init() {
        // One sign-in for both Keepbox apps (shared app group and Keychain).
        let store = AccountStore(keychain: SharedStorage.keychain, defaults: SharedStorage.defaults)
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-resetForUITests") {
            for account in store.accounts { store.forget(account) }
            Backup.shared.resetForTests()
        }
        #endif
        _accounts = State(initialValue: store)
        Backup.registerBackgroundTask(accounts: store)
    }

    var body: some Scene {
        WindowGroup {
            PhotosRootView()
                .environment(accounts)
        }
        .onChange(of: phase) { _, now in
            // Keep backing up later (the system picks a good moment).
            if now == .background { Backup.scheduleBackgroundTask() }
            // Signed out in Keepbox Files meanwhile? Its data here goes.
            if now == .active { PhotosCleanup.run(accounts) }
        }
    }
}

enum AppConfig {
    static let scheme = "com.allenjblodgett.keepbox.photos"
    static let appName = "Keepbox Photos"
    static var symbol: Image { Image(systemName: "photo.on.rectangle.angled") }
    static let tagline = "Your photos, on your own server."
    static var clientName: String { "Keepbox Photos on \(UIDevice.current.name)" }
}

/// The signed-in account and its client.
@MainActor
@Observable
final class PhotosSession {
    let account: Account
    let client: KeepboxClient
    private let accounts: AccountStore
    /// The tab showing, and what's open under People: so other screens can
    /// take you to a person's page.
    var tab: PhotosTab = .library
    var peoplePath: [PersonRoute] = []
    var albumsPath: [Album] = []

    init(account: Account, client: KeepboxClient, accounts: AccountStore) {
        self.account = account
        self.client = client
        self.accounts = accounts
    }

    /// Goes to a person's page under People.
    func open(_ route: PersonRoute) {
        peoplePath = [route]
        tab = .people
    }

    /// Goes to an album under Albums.
    func open(_ album: Album) {
        albumsPath = [album]
        tab = .albums
    }

    /// A message to show, or nil when the error signed the account out.
    func message(for error: Error) -> String? {
        if let error = error as? KeepboxError {
            if case .unauthorized = error {
                accounts.forget(account)
                return nil
            }
            if case .cancelled = error { return nil }
        }
        return error.localizedDescription
    }
}

struct PhotosRootView: View {
    @Environment(AccountStore.self) private var accounts

    var body: some View {
        Group {
            if let account = accounts.current, let client = accounts.client(for: account) {
                PhotosMainView()
                    .environment(PhotosSession(account: account, client: client, accounts: accounts))
                    .id(account.id)
            } else {
                NavigationStack { AddServerView() }
            }
        }
        // Signing out (here, or the server ending the session) removes the account's data.
        .task(id: accounts.accounts.map(\.id)) { PhotosCleanup.run(accounts) }
    }
}

/// Removes what signed-out accounts left in this app (see `AccountCleanup`):
/// backup records, downloaded originals, cached thumbnails and previews, copies
/// made to send elsewhere, and the shared per-account records. Apple's Files app
/// location and Keepbox Files' own copies go the next time Keepbox Files opens
/// (only the app that has the File Provider extension can remove its location).
@MainActor
enum PhotosCleanup {
    static func run(_ store: AccountStore) {
        // Locked before the first unlock, the Keychain can't be read and every account would look signed out.
        guard UIApplication.shared.isProtectedDataAvailable else { return }
        let live = AccountCleanup.live(store)
        Backup.shared.signedOut(keeping: live)
        AccountCleanup.sweepAppGroup(keeping: live)
        if AccountCleanup.accountsWentAway(live) {
            OriginalImages.shared.clear()
            MediaImages.shared.clear()
            let copies = (try? FileManager.default.contentsOfDirectory(at: .temporaryDirectory, includingPropertiesForKeys: nil)) ?? []
            for copy in copies where copy.lastPathComponent.hasPrefix("Original-") {
                try? FileManager.default.removeItem(at: copy)
            }
        }
    }
}

enum PhotosTab: Hashable { case library, albums, people, backup, search }

/// A person's page, pushed under People.
struct PersonRoute: Hashable {
    let person: Person
    /// Others in the same library (to merge with).
    let others: [Person]
}

struct PhotosMainView: View {
    @Environment(PhotosSession.self) private var session

    var body: some View {
        @Bindable var session = session
        TabView(selection: $session.tab) {
            Tab("Library", systemImage: "photo.on.rectangle", value: .library) {
                NavigationStack { TimelineView(title: "Library") }
            }
            Tab("Albums", systemImage: "rectangle.stack", value: .albums) {
                NavigationStack(path: $session.albumsPath) { AlbumsView() }
            }
            Tab("People", systemImage: "person.2.crop.square.stack", value: .people) {
                NavigationStack(path: $session.peoplePath) { PeopleView() }
            }
            Tab("Backup", systemImage: "arrow.up.circle", value: .backup) {
                NavigationStack { BackupView() }
            }
            Tab(value: .search, role: .search) {
                NavigationStack { TimelineView(title: "Search", filter: .search) }
            }
        }
        .task {
            // Continue (or start) backing up whenever the app opens.
            Backup.shared.start(account: session.account, client: session.client)
            // Keep cached thumbnails and previews within their limit.
            await Task.detached(priority: .background) { MediaImages.prune() }.value
        }
    }
}
