import Foundation

/// What Apple's Files app is downloading and uploading through the File Provider
/// extension, written where the app can read it (the Sync tab shows it). The
/// extension keeps it; the app only reads.
struct ProviderTransfer: Codable, Sendable, Identifiable, Equatable {
    var id: UUID
    var name: String
    var upload: Bool
    var size: Int64?
    var fraction: Double?
    var started: Date
    /// Last written; one that stops changing for a while was cut off (the extension was stopped).
    var updated: Date
    var finished: Date?
    var error: String?

    var isActive: Bool { finished == nil && updated > .now.addingTimeInterval(-120) }
}

actor ProviderTransferLog {
    /// Finished ones kept to show as recent.
    private static let history = 30
    private let file: URL?
    private var transfers: [ProviderTransfer]
    private var lastWrite = Date.distantPast

    init(domainIdentifier: String) {
        file = Self.file(domainIdentifier)
        transfers = Self.load(domainIdentifier).filter { $0.finished != nil }
    }

    private static func file(_ domainIdentifier: String) -> URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: SharedStorage.appGroup)?
            .appending(path: "Transfers-\(domainIdentifier).json")
    }

    static func load(_ domainIdentifier: String) -> [ProviderTransfer] {
        guard let file = file(domainIdentifier), let data = try? Data(contentsOf: file) else { return [] }
        return (try? JSONDecoder().decode([ProviderTransfer].self, from: data)) ?? []
    }

    func begin(_ name: String, upload: Bool, size: Int64?) -> UUID {
        let transfer = ProviderTransfer(id: UUID(), name: name, upload: upload, size: size, started: .now, updated: .now)
        transfers.append(transfer)
        save()
        return transfer.id
    }

    /// Written at most twice a second.
    func progress(_ id: UUID, _ fraction: Double) {
        guard let index = transfers.firstIndex(where: { $0.id == id }), transfers[index].finished == nil else { return }
        transfers[index].fraction = fraction
        transfers[index].updated = .now
        if Date.now.timeIntervalSince(lastWrite) > 0.5 { save() }
    }

    func end(_ id: UUID, error: Error? = nil) {
        guard let index = transfers.firstIndex(where: { $0.id == id }) else { return }
        transfers[index].finished = .now
        transfers[index].updated = .now
        if error == nil { transfers[index].fraction = 1 }
        transfers[index].error = error?.localizedDescription
        let finished = transfers.filter { $0.finished != nil }.sorted { $0.finished! > $1.finished! }
        if finished.count > Self.history {
            let dropped = Set(finished.dropFirst(Self.history).map(\.id))
            transfers.removeAll { dropped.contains($0.id) }
        }
        save()
    }

    /// Runs `work`, recorded from start to finish.
    func record<T: Sendable>(_ name: String, upload: Bool, size: Int64?,
                             _ work: (@escaping @Sendable (Double) -> Void) async throws -> T) async throws -> T {
        let id = begin(name, upload: upload, size: size)
        do {
            let result = try await work { fraction in Task { await self.progress(id, fraction) } }
            end(id)
            return result
        } catch {
            end(id, error: error)
            throw error
        }
    }

    private func save() {
        lastWrite = .now
        guard let file, let data = try? JSONEncoder().encode(transfers) else { return }
        try? data.write(to: file, options: .atomic)
    }
}
