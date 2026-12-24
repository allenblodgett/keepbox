import KeepboxCore
import Foundation

/// Removing what an account left on this device once it's signed out, however
/// that happened: signing out here, the server ending the session (401), or the
/// other Keepbox app signing out (they share one sign-in). Each app sweeps its own
/// sandbox, and both sweep what they share in the app group, so an account that's
/// gone loses its data the next time either app is opened.
enum AccountCleanup {
    /// The accounts signed in right now: the store in use (it may be the legacy one)
    /// plus whatever the other app saved since, each only while it still has a token.
    @MainActor
    static func live(_ store: AccountStore) -> [Account] {
        var accounts = store.accounts.filter { store.client(for: $0) != nil }
        for account in AccountStore.saved(keychain: SharedStorage.keychain, defaults: SharedStorage.defaults)
        where !accounts.contains(where: { $0.id == account.id }) {
            accounts.append(account)
        }
        return accounts
    }

    /// The app group's per-account files (File Provider state, its transfers and
    /// downloaded-copy tally) for accounts that are gone.
    static func sweepAppGroup(keeping accounts: [Account]) {
        guard let group = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: SharedStorage.appGroup)
        else { return }
        let domains = Set(accounts.map(\.domainIdentifier))
        for prefix in ["Transfers-", "FileProvider-", "Materialized-"] {
            sweep(group, keeping: domains, prefix: prefix, suffix: ".json")
        }
    }

    /// Deletes the items in `folder` named `<prefix><key><suffix>` whose key isn't in `keeping`.
    /// Anything not named that way is left alone.
    static func sweep(_ folder: URL, keeping: Set<String>, prefix: String = "", suffix: String = "") {
        let items = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? []
        for item in items {
            let name = item.lastPathComponent
            guard name.hasPrefix(prefix), name.hasSuffix(suffix), name.count > prefix.count + suffix.count else { continue }
            let key = String(name.dropFirst(prefix.count).dropLast(suffix.count))
            if !keeping.contains(key) { try? FileManager.default.removeItem(at: item) }
        }
    }

    /// Whether an account this app saw before is gone now; remembers the current ones.
    /// (Shared caches that aren't kept per account are cleared when this is true.)
    static func accountsWentAway(_ accounts: [Account], defaults: UserDefaults = .standard) -> Bool {
        let key = "keepbox.cleanup.knownAccounts"
        let now = Set(accounts.map(\.id))
        let before = defaults.stringArray(forKey: key).map(Set.init)
        defaults.set(Array(now), forKey: key)
        guard let before else { return false } // first run: nothing to compare with
        return !before.subtracting(now).isEmpty
    }
}

/// How local copies of people's files are protected on disk (L3).
///
/// File contents (kept-offline files, recently opened files, photo originals) use
/// `.completeUnlessOpen`: unreadable while the device is locked, except for a file
/// that was already open when it locked (AirPlay keeps playing a local video, a
/// download in progress can finish). `.complete` would break both. Indexes and
/// records that background work reads or writes while locked (the Photos backup
/// record, the File Provider state) keep the default, `completeUntilFirstUserAuthentication`.
/// Kept-offline files are also left out of iCloud and computer backups: the server
/// holds the real copy, and a backup shouldn't carry a second one off the device.
enum LocalProtection {
    static func protect(_ file: URL) {
        try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUnlessOpen], ofItemAtPath: file.path)
    }

    static func excludeFromBackup(_ folder: URL) {
        var url = folder
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
    }
}
