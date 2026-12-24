import FileProvider
import Foundation
import UniformTypeIdentifiers

/// How much of an account the Files app has downloaded. The File Provider
/// extension works it out whenever the system says the set of downloaded files
/// changed (only the extension is told), and saves it where the app can read it.
struct MaterializedSummary: Codable, Sendable {
    var count: Int
    var size: Int64
    var updated: Date

    private static func file(_ domainIdentifier: String) -> URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: SharedStorage.appGroup)?
            .appending(path: "Materialized-\(domainIdentifier).json")
    }

    static func load(_ domainIdentifier: String) -> MaterializedSummary? {
        guard let file = file(domainIdentifier), let data = try? Data(contentsOf: file) else { return nil }
        return try? JSONDecoder().decode(MaterializedSummary.self, from: data)
    }

    func save(_ domainIdentifier: String) {
        guard let file = Self.file(domainIdentifier) else { return }
        try? JSONEncoder().encode(self).write(to: file, options: .atomic)
    }

    /// Adds up the downloaded files the system lists for this domain.
    static func measure(_ manager: NSFileProviderManager) async -> MaterializedSummary {
        let items = await Collector.all(manager.enumeratorForMaterializedItems())
            .filter { !($0.contentType ?? .data).conforms(to: .folder) }
        return MaterializedSummary(
            count: items.count,
            size: items.reduce(0) { $0 + ($1.documentSize??.int64Value ?? 0) },
            updated: .now
        )
    }
}

/// Gathers every page an enumerator gives.
final class Collector: NSObject, NSFileProviderEnumerationObserver, @unchecked Sendable {
    private var items: [NSFileProviderItem] = []
    private let enumerator: NSFileProviderEnumerator
    private var done: CheckedContinuation<[NSFileProviderItem], Never>?

    private init(_ enumerator: NSFileProviderEnumerator) { self.enumerator = enumerator }

    static func all(_ enumerator: NSFileProviderEnumerator) async -> [NSFileProviderItem] {
        let collector = Collector(enumerator)
        return await withCheckedContinuation { continuation in
            collector.done = continuation
            enumerator.enumerateItems(for: collector, startingAt: NSFileProviderPage(Data()))
        }
    }

    func didEnumerate(_ updatedItems: [NSFileProviderItem]) { items += updatedItems }

    func finishEnumerating(upTo nextPage: NSFileProviderPage?) {
        if let nextPage {
            enumerator.enumerateItems(for: self, startingAt: nextPage)
        } else {
            finish()
        }
    }

    func finishEnumeratingWithError(_ error: Error) { finish() }

    private func finish() {
        enumerator.invalidate()
        done?.resume(returning: items)
        done = nil
    }
}
