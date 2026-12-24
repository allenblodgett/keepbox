import KeepboxCore
import Foundation

/// What Keepbox Files and its File Provider extension share (CLOUD-61): the
/// accounts (app group defaults) and their tokens (Keychain, app group access).
enum SharedStorage {
    static let appGroup = "group.com.allenjblodgett.keepbox"
    static let keychain = Keychain(service: "com.allenjblodgett.keepbox.session", accessGroup: appGroup)
    static var defaults: UserDefaults { UserDefaults(suiteName: appGroup) ?? .standard }

    /// The account behind a Files app location.
    static func account(forDomain identifier: String) -> Account? {
        AccountStore.saved(keychain: keychain, defaults: defaults).first { $0.domainIdentifier == identifier }
    }
}
