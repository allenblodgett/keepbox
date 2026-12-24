import Foundation
import KeepboxCore

/// What the app and (later) its File Provider extension share: the accounts
/// (app group defaults), their tokens (Keychain, app group access) and the
/// sync targets (a file in the app group container).
enum Storage {
    static let appGroup = "VRUDVPH2YU.com.allenjblodgett.keepbox"
    static let keychain = Keychain(service: "com.allenjblodgett.keepbox.session", accessGroup: appGroup)
    static var defaults: UserDefaults { UserDefaults(suiteName: appGroup) ?? .standard }

    /// The shared container (Application Support when unsigned, e.g. previews).
    static var container: URL {
        let url = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup)
            ?? URL.applicationSupportDirectory.appending(path: "Keepbox")
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }
}

enum AppConfig {
    /// The sign-in page sends the browser back here.
    static let scheme = "com.allenjblodgett.keepbox.desktop"
    static let appName = "Keepbox"
    static var clientName: String { "Keepbox on \(Host.current().localizedName ?? "this Mac")" }
}
