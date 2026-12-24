import FileProvider
import Foundation
import KeepboxCore
import os

private let log = Logger(subsystem: "com.allenjblodgett.keepbox.desktop", category: "locations")

/// On-demand targets as Finder locations (File Provider domains, one per
/// target, identified by the target's id). Keeps the domains matching the
/// targets, pauses them, and tells Finder when the server may have changed.
@MainActor
final class OnDemandSync {
    private let targets: TargetStore
    private var poller: Task<Void, Never>?
    /// Locations this app paused (and so must reconnect when resumed).
    private var disconnected = Set<SyncTarget.ID>()

    init(targets: TargetStore) {
        self.targets = targets
    }

    /// Makes the domains match the on-demand targets, then keeps them fresh.
    func start(paused: @escaping @MainActor () -> Bool) {
        Task { await reconcile(paused: paused()) }
        poller?.cancel()
        poller = Task { [weak self] in
            // The extension reads the change feed; this only nudges it. Cheap:
            // one small request per location when nothing changed.
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(20))
                guard let self, !paused() else { continue }
                await self.signalAll()
            }
        }
    }

    /// A target's Finder location (its domain), by the id it has or will have.
    static func domain(for target: SyncTarget) -> NSFileProviderDomain {
        NSFileProviderDomain(identifier: NSFileProviderDomainIdentifier(target.domainIdentifier), displayName: target.name)
    }

    func reconcile(paused: Bool) async {
        // On demand, and full offline with Apple's sync (its root keeps everything downloaded).
        let wanted = targets.targets.filter(\.usesFileProvider)
        let existing = (try? await NSFileProviderManager.domains()) ?? []
        log.notice("reconcile: wanted \(wanted.map { "\($0.name)=\($0.domainIdentifier)" }.joined(separator: ", "), privacy: .public); exist \(existing.map { "\($0.displayName)=\($0.identifier.rawValue)" }.joined(separator: ", "), privacy: .public)")

        // Gone from the app: remove the location (downloaded copies go with it; the server keeps everything).
        for domain in existing where !wanted.contains(where: { $0.domainIdentifier == domain.identifier.rawValue }) {
            if let manager = NSFileProviderManager(for: domain),
               let url = try? await manager.getUserVisibleURL(for: .rootContainer) {
                FinderPresence.removeFavorite(url, id: UUID(uuidString: domain.identifier.rawValue) ?? UUID())
            }
            try? await NSFileProviderManager.remove(domain, mode: .removeAll)
        }
        for var target in wanted {
            if let found = existing.first(where: { $0.identifier.rawValue == target.domainIdentifier }) {
                if !found.userEnabled {
                    targets.status[target.id] = .needsEnabling
                    continue
                }
            } else {
                do {
                    let domain: NSFileProviderDomain
                    if let volume = target.volumePath {
                        // Another drive: the system picks the id; userInfo says which target it is.
                        domain = NSFileProviderDomain(displayName: target.name, userInfo: ["target": target.id.uuidString],
                                                      volumeURL: URL(fileURLWithPath: volume, isDirectory: true))
                    } else {
                        domain = Self.domain(for: target)
                    }
                    log.notice("adding \(target.name, privacy: .public) (\(domain.identifier.rawValue, privacy: .public))")
                    try await NSFileProviderManager.add(domain)
                    log.notice("added \(target.name, privacy: .public) as \(domain.identifier.rawValue, privacy: .public)")
                    if target.domainId == nil, domain.identifier.rawValue != target.id.uuidString {
                        target.domainId = domain.identifier.rawValue
                        targets.update(target)
                    }
                    targets.status[target.id] = .upToDate
                } catch {
                    log.error("adding \(target.name, privacy: .public) failed: \(String(describing: error), privacy: .public)")
                    targets.status[target.id] = .error(error.localizedDescription)
                    continue
                }
            }
            guard let manager = NSFileProviderManager(for: Self.domain(for: target)) else { continue }
            // These system calls can take their time (reconnect may not return for long):
            // never let one location hold up the others.
            if paused || target.paused {
                if targets.status[target.id] != .paused {
                    disconnected.insert(target.id)
                    Task { try? await manager.disconnect(reason: "Syncing is paused", options: []) }
                }
                targets.status[target.id] = .paused
            } else {
                if disconnected.remove(target.id) != nil {
                    Task { try? await manager.reconnect() }
                }
                // After a sign-in, locations that answered "not signed in" try again.
                Task { try? await manager.signalErrorResolved(NSFileProviderError(.notAuthenticated)) }
                if [nil, .paused, .needsEnabling].contains(targets.status[target.id]) {
                    targets.status[target.id] = .upToDate
                }
            }
        }
        // Full offline: in Favorites (once; if you take it out, it stays out).
        for target in wanted where target.mode == .offline {
            Task { await addToFavorites(target) }
        }
        // A location just added starts switched off until it's turned on in System Settings.
        for domain in (try? await NSFileProviderManager.domains()) ?? [] where !domain.userEnabled {
            if let target = targets.targets.first(where: { $0.domainIdentifier == domain.identifier.rawValue }) {
                targets.status[target.id] = .needsEnabling
            }
        }
    }

    /// System Settings → General → Login Items & Extensions, where File Providers are turned on.
    static let settingsURL = URL(string: "x-apple.systempreferences:com.apple.LoginItems-Settings.extension")!

    /// Ask every location to read the change feed now.
    func signalAll() async {
        // Turned on in System Settings since the last look?
        if targets.status.values.contains(.needsEnabling) { await reconcile(paused: false) }
        for target in targets.targets where target.usesFileProvider && !target.paused {
            guard let manager = NSFileProviderManager(for: Self.domain(for: target)) else { continue }
            // Signed in (again) since a location said "signed out"? It retries now.
            Task {
                try? await manager.signalErrorResolved(NSFileProviderError(.notAuthenticated))
                try? await manager.signalEnumerator(for: .workingSet)
            }
        }
    }

    /// Full offline: in Favorites too, as ownCloud's folders are.
    private func addToFavorites(_ target: SyncTarget) async {
        // The system makes the folder a moment after the domain is added.
        for _ in 0..<10 {
            if let url = await folderURL(for: target) {
                FinderPresence.addFavorite(url, id: target.id)
                return
            }
            try? await Task.sleep(for: .seconds(1))
        }
    }

    /// Where a location is in Finder (~/Library/CloudStorage/…), once the system has made it.
    func folderURL(for target: SyncTarget) async -> URL? {
        try? await NSFileProviderManager(for: Self.domain(for: target))?.getUserVisibleURL(for: .rootContainer)
    }
}
