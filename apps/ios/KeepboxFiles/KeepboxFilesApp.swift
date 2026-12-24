import KeepboxCore
import SwiftUI

@main
struct KeepboxFilesApp: App {
    @State private var accounts: AccountStore

    init() {
        // Accounts saved before the app shared storage with its extension move over once.
        let legacyKeychain = Keychain(service: "com.allenjblodgett.keepbox.session")
        AccountStore.migrate(
            from: legacyKeychain, defaults: .standard,
            to: SharedStorage.keychain, defaults: SharedStorage.defaults
        )
        var store = AccountStore(keychain: SharedStorage.keychain, defaults: SharedStorage.defaults)
        // If moving didn't work this time, keep using the old place (signed in, without Files app access).
        let legacy = AccountStore(keychain: legacyKeychain, defaults: .standard)
        if store.accounts.isEmpty && !legacy.accounts.isEmpty { store = legacy }
        #if DEBUG
        // UI tests start from a clean slate.
        if ProcessInfo.processInfo.arguments.contains("-resetForUITests") {
            for account in store.accounts { store.forget(account) }
            try? FileManager.default.removeItem(at: Downloads.root)
        }
        #endif
        _accounts = State(initialValue: store)
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(accounts)
        }
    }
}

enum AppConfig {
    /// Also the app's URL scheme: the sign-in page sends the browser back here.
    static let scheme = "com.allenjblodgett.keepbox.files"
    static let appName = "Keepbox Files"
    /// The Keepbox mark, a custom symbol in this app's asset catalog.
    static var symbol: Image { Image("keepbox") }
    static let tagline = "Your files, on your own server."
    static var clientName: String { "Keepbox Files on \(UIDevice.current.name)" }
}
