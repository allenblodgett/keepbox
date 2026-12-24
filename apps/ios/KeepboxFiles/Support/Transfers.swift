import KeepboxCore
import Foundation
import Observation

/// Downloads from the server, for the Sync tab: files the app fetches (to open,
/// or to keep offline), and what Apple's Files app is fetching and saving
/// through the File Provider extension.
@MainActor
@Observable
final class Transfers {
    enum Kind {
        case opening, keepingOffline, updatingOffline

        var active: String {
            switch self {
            case .opening: "Opening"
            case .keepingOffline: "Keeping offline"
            case .updatingOffline: "Updating offline copy"
            }
        }

        var done: String {
            switch self {
            case .opening: "Opened"
            case .keepingOffline: "Kept offline"
            case .updatingOffline: "Offline copy updated"
            }
        }
    }

    enum State: Equatable { case running, done, failed(String) }

    struct Download: Identifiable {
        let id = UUID()
        let node: FileNode
        let kind: Kind
        var fraction: Double?
        var state: State = .running
        var finished: Date?
        var error: String? { if case .failed(let message) = state { message } else { nil } }
    }

    private static let history = 50
    private let domainIdentifier: String
    private(set) var downloads: [Download] = []
    /// The Files app's, as the extension last wrote them.
    private(set) var provider: [ProviderTransfer] = []
    private var hidden: Set<UUID> = []
    /// Cleared from view (the extension's own record isn't the app's to change).
    private var clearedBefore: Date {
        didSet { UserDefaults.standard.set(clearedBefore, forKey: "sync.clearedBefore.\(domainIdentifier)") }
    }

    init(account: Account) {
        domainIdentifier = account.domainIdentifier
        clearedBefore = UserDefaults.standard.object(forKey: "sync.clearedBefore.\(account.domainIdentifier)") as? Date ?? .distantPast
    }

    var running: [Download] { downloads.filter { $0.state == .running } }
    var failed: [Download] { downloads.filter { $0.error != nil } }
    var finished: [Download] { downloads.filter { $0.state == .done } }

    var providerActive: [ProviderTransfer] { provider.filter(\.isActive) }
    var providerFailed: [ProviderTransfer] { providerShown.filter { $0.error != nil } }
    var providerFinished: [ProviderTransfer] { providerShown.filter { $0.error == nil } }
    private var providerShown: [ProviderTransfer] {
        provider.filter { !$0.isActive && !hidden.contains($0.id) && ($0.finished ?? $0.updated) > clearedBefore }
    }

    /// Downloads `node`, listed while it runs and afterwards.
    func track(_ node: FileNode, _ kind: Kind, _ work: (@escaping @Sendable (Double) -> Void) async throws -> URL) async throws -> URL {
        let item = Download(node: node, kind: kind)
        let id = item.id
        downloads.append(item)
        do {
            let url = try await work { fraction in
                Task { @MainActor in self.update(id) { if $0.state == .running { $0.fraction = fraction } } }
            }
            update(id) { $0.state = .done; $0.fraction = 1; $0.finished = .now }
            trim()
            return url
        } catch {
            if case KeepboxError.cancelled = error {
                downloads.removeAll { $0.id == id }
            } else {
                update(id) { $0.state = .failed(error.localizedDescription); $0.finished = .now }
            }
            throw error
        }
    }

    func dismiss(_ id: UUID) {
        downloads.removeAll { $0.id == id && $0.state != .running }
    }

    func dismissProvider(_ id: UUID) {
        hidden.insert(id)
    }

    func clearFinished() {
        downloads.removeAll { $0.state != .running }
        clearedBefore = .now
    }

    /// Reads what the extension last wrote.
    func reloadProvider() {
        let latest = ProviderTransferLog.load(domainIdentifier)
        if latest != provider { provider = latest }
    }

    private func trim() {
        let done = downloads.filter { $0.state != .running }
        guard done.count > Self.history else { return }
        let dropped = Set(done.sorted { ($0.finished ?? .distantPast) < ($1.finished ?? .distantPast) }
            .prefix(done.count - Self.history).map(\.id))
        downloads.removeAll { dropped.contains($0.id) }
    }

    private func update(_ id: UUID, _ change: (inout Download) -> Void) {
        if let index = downloads.firstIndex(where: { $0.id == id }) { change(&downloads[index]) }
    }
}
