import Foundation
import Observation

/// One person on one installation. Accounts are keyed by the installation's
/// `instanceId`, so two servers (or one server under two addresses) never mix.
public struct Account: Codable, Sendable, Hashable, Identifiable {
    public var id: String { "\(instanceId.uuidString.lowercased())|\(userId.uuidString.lowercased())" }
    /// Its location in Apple's Files app (File Provider domain, CLOUD-61).
    public var domainIdentifier: String { "\(instanceId.uuidString.lowercased())_\(userId.uuidString.lowercased())" }
    public var instanceId: UUID
    public var serverName: String
    public var publicURL: URL
    public var apiBaseURL: URL
    public var userId: UUID
    public var email: String
    public var displayName: String
    public var addedAt: Date

    public init(discovery: Discovery, user: User, addedAt: Date = .now) {
        instanceId = discovery.instanceId
        serverName = discovery.name
        publicURL = discovery.publicUrl
        apiBaseURL = discovery.apiBaseUrl
        userId = user.id
        email = user.email
        displayName = user.displayName
        self.addedAt = addedAt
    }
}

/// The accounts on this device, and which one is in use. Tokens are in the Keychain;
/// everything else (non-secret) in UserDefaults.
@MainActor
@Observable
public final class AccountStore {
    public private(set) var accounts: [Account] = []
    public var currentID: Account.ID? {
        didSet { defaults.set(currentID, forKey: currentKey) }
    }

    public var current: Account? { accounts.first { $0.id == currentID } ?? accounts.first }

    let keychain: Keychain
    let defaults: UserDefaults
    let session: URLSession
    private let accountsKey = "cloud.accounts"
    private let currentKey = "cloud.currentAccount"

    public init(keychain: Keychain, defaults: UserDefaults = .standard, session: URLSession = KeepboxClient.defaultSession) {
        self.keychain = keychain
        self.defaults = defaults
        self.session = session
        if let data = defaults.data(forKey: accountsKey),
           let saved = try? JSONDecoder().decode([Account].self, from: data) {
            // An account whose token is gone (device restore, Keychain reset) needs signing in again.
            accounts = saved.filter { keychain.get($0.id) != nil }
        }
        currentID = defaults.string(forKey: currentKey)
    }

    /// Moves accounts saved before the app and its extensions shared storage
    /// (app group), so nobody has to sign in again. Does nothing once moved.
    public static func migrate(from oldKeychain: Keychain, defaults oldDefaults: UserDefaults, to keychain: Keychain, defaults: UserDefaults) {
        let key = "cloud.accounts"
        guard defaults.data(forKey: key) == nil,
              let data = oldDefaults.data(forKey: key),
              let old = try? JSONDecoder().decode([Account].self, from: data)
        else { return }
        // Copy everything first; only when all of it arrived is the old copy removed.
        var moved: [Account] = []
        for account in old {
            guard let token = oldKeychain.get(account.id), (try? keychain.set(token, for: account.id)) != nil,
                  keychain.get(account.id) == token
            else { continue }
            moved.append(account)
        }
        guard moved.count == old.count, !moved.isEmpty else {
            for account in moved { keychain.remove(account.id) }
            return // try again next launch; the old accounts keep working meanwhile
        }
        defaults.set(try? JSONEncoder().encode(moved), forKey: key)
        defaults.set(oldDefaults.string(forKey: "cloud.currentAccount"), forKey: "cloud.currentAccount")
        for account in moved { oldKeychain.remove(account.id) }
        oldDefaults.removeObject(forKey: key)
    }

    /// Accounts as saved, without observing (for extensions, which read but don't manage them).
    public nonisolated static func saved(keychain: Keychain, defaults: UserDefaults) -> [Account] {
        guard let data = defaults.data(forKey: "cloud.accounts"),
              let saved = try? JSONDecoder().decode([Account].self, from: data)
        else { return [] }
        return saved.filter { keychain.get($0.id) != nil }
    }

    /// An API client for an account (nil when it has no token any more).
    public func client(for account: Account) -> KeepboxClient? {
        keychain.get(account.id).map { KeepboxClient(apiBaseURL: account.apiBaseURL, token: $0, session: session) }
    }

    /// Finishes signing in: checks the token, learns who it is, stores it.
    @discardableResult
    public func add(discovery: Discovery, token: String) async throws -> Account {
        let client = KeepboxClient(apiBaseURL: discovery.apiBaseUrl, token: token, session: session)
        struct SessionResponse: Decodable { var user: User }
        let me = try await client.send("GET", "/auth/session", as: SessionResponse.self)
        let account = Account(discovery: discovery, user: me.user)
        // Signing in again as the same person replaces the old token (and ends that session).
        if let old = accounts.first(where: { $0.id == account.id }), let oldClient = self.client(for: old) {
            try? await oldClient.send("POST", "/auth/logout")
        }
        try keychain.set(token, for: account.id)
        accounts.removeAll { $0.id == account.id }
        accounts.append(account)
        currentID = account.id
        save()
        return account
    }

    /// Signs out on the server (best effort) and forgets the account here.
    public func remove(_ account: Account) async {
        if let client = client(for: account) { try? await client.send("POST", "/auth/logout") }
        forget(account)
    }

    /// The server said the token is no longer valid.
    public func forget(_ account: Account) {
        keychain.remove(account.id)
        accounts.removeAll { $0.id == account.id }
        if currentID == account.id { currentID = accounts.first?.id }
        save()
    }

    private func save() {
        defaults.set(try? JSONEncoder().encode(accounts), forKey: accountsKey)
    }
}
