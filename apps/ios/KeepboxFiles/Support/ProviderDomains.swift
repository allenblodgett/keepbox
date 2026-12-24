import KeepboxCore
import FileProvider
import UIKit

/// Each signed-in account is a location in Apple's Files app (CLOUD-61):
/// added when signing in, removed (with its local copies) when signing out.
enum ProviderDomains {
    static func sync(_ accounts: [Account]) async {
        let existing = (try? await NSFileProviderManager.domains()) ?? []
        let wanted = Set(accounts.map(\.domainIdentifier))
        for domain in existing where !wanted.contains(domain.identifier.rawValue) {
            try? await NSFileProviderManager.remove(domain, mode: .removeAll)
        }
        let servers = Dictionary(grouping: accounts, by: \.serverName)
        for account in accounts where !existing.contains(where: { $0.identifier.rawValue == account.domainIdentifier }) {
            // The server's name, plus whose account when there are several on one server.
            let name = (servers[account.serverName]?.count ?? 0) > 1
                ? "\(account.serverName) (\(account.displayName))" : account.serverName
            let domain = NSFileProviderDomain(identifier: .init(account.domainIdentifier), displayName: name)
            try? await NSFileProviderManager.add(domain)
        }
    }

    /// Asks the Files app to look again (after changes made in this app).
    static func refresh(_ account: Account) {
        let domain = NSFileProviderDomain(identifier: .init(account.domainIdentifier), displayName: account.serverName)
        NSFileProviderManager(for: domain)?.signalEnumerator(for: .workingSet) { _ in }
    }
}

/// Removes what signed-out accounts left in this app (see `AccountCleanup`): its
/// location in Apple's Files app with the copies downloaded there, kept-offline
/// files, recently opened files, thumbnails and the shared per-account records.
/// Runs whenever the accounts change and whenever the app comes to the front, so
/// signing out here, the server ending the session, and signing out in Keepbox
/// Photos all end up here.
@MainActor
enum FilesCleanup {
    static func run(_ store: AccountStore) async {
        // Locked before the first unlock, the Keychain can't be read and every account would look signed out.
        guard UIApplication.shared.isProtectedDataAvailable else { return }
        let live = AccountCleanup.live(store)
        await ProviderDomains.sync(live)
        AccountCleanup.sweep(OfflineFiles.root, keeping: Set(live.map(\.domainIdentifier)))
        AccountCleanup.sweep(Downloads.root, keeping: Set(live.map { Downloads.folder(for: $0).lastPathComponent }))
        AccountCleanup.sweepAppGroup(keeping: live)
        if AccountCleanup.accountsWentAway(live) { Thumbnails.shared.clear() }
    }
}
