import KeepboxCore
import Foundation
import Observation
import CoreTransferable
import UniformTypeIdentifiers

/// Uploads, shown on the Sync tab: three run at a time and the rest wait
/// their turn, in order. Each reports its progress; a failed one can be
/// tried again, and any can be stopped.
@MainActor
@Observable
final class UploadQueue {
    static let concurrent = 3

    enum State: Equatable {
        case waiting, uploading, done, failed(String), cancelled
    }

    struct Item: Identifiable {
        let id = UUID()
        let name: String
        /// The folder it goes into, by name.
        let folder: String
        let destination: Uploader.Destination
        let size: Int64
        var fraction: Double = 0
        var state: State = .waiting
        var finished: Date?

        var isActive: Bool { state == .waiting || state == .uploading }
        var error: String? { if case .failed(let message) = state { message } else { nil } }
    }

    private struct Job {
        let file: URL
        let client: KeepboxClient
        let onDone: @MainActor () -> Void
    }

    private(set) var items: [Item] = []
    private var jobs: [UUID: Job] = [:]
    private var running: [UUID: Task<Void, Never>] = [:]

    var uploading: [Item] { items.filter { $0.state == .uploading } }
    var waiting: [Item] { items.filter { $0.state == .waiting } }
    var failed: [Item] { items.filter { $0.error != nil } }
    /// Finished this session, newest first.
    var finished: [Item] { items.filter { $0.state == .done }.sorted { ($0.finished ?? .distantPast) > ($1.finished ?? .distantPast) } }
    /// Waiting or uploading.
    var activeCount: Int { items.count { $0.isActive } }
    /// Copies still needed: uploading, waiting, or failed (kept to try again).
    var holdsFiles: Bool { !jobs.isEmpty }

    /// `file` is a copy this queue owns (deleted once uploaded, stopped or dismissed).
    func add(file: URL, name: String, folder: String, to destination: Uploader.Destination, client: KeepboxClient,
             onDone: @escaping @MainActor () -> Void) {
        let size = (try? FileManager.default.attributesOfItem(atPath: file.path))?[.size] as? Int64 ?? 0
        let item = Item(name: name, folder: folder, destination: destination, size: size)
        items.append(item)
        jobs[item.id] = Job(file: file, client: client, onDone: onDone)
        startNext()
    }

    func cancel(_ id: UUID) {
        guard let item = items.first(where: { $0.id == id }), item.isActive else { return }
        running[id]?.cancel()
        running[id] = nil
        update(id) { $0.state = .cancelled; $0.finished = .now }
        discard(id)
        startNext()
    }

    func cancelAll() {
        for item in items where item.isActive { cancel(item.id) }
    }

    func retry(_ id: UUID) {
        guard jobs[id] != nil else { return }
        update(id) { $0.state = .waiting; $0.fraction = 0 }
        startNext()
    }

    func retryAll() {
        for item in failed { retry(item.id) }
    }

    /// Takes a failed (or finished) one off the list.
    func dismiss(_ id: UUID) {
        guard let item = items.first(where: { $0.id == id }), !item.isActive else { return }
        discard(id)
        items.removeAll { $0.id == id }
    }

    func clearFinished() {
        items.removeAll { $0.state == .done || $0.state == .cancelled }
    }

    private func startNext() {
        while running.count < Self.concurrent, let next = items.first(where: { $0.state == .waiting && running[$0.id] == nil }) {
            let id = next.id
            update(id) { $0.state = .uploading }
            running[id] = Task { await self.upload(id) }
        }
    }

    private func upload(_ id: UUID) async {
        guard let job = jobs[id], let item = items.first(where: { $0.id == id }) else { return }
        let type = UTType(filenameExtension: (item.name as NSString).pathExtension)?.preferredMIMEType
        do {
            _ = try await Uploader(client: job.client).upload(
                file: job.file, name: item.name, to: item.destination, contentType: type, onConflict: .rename
            ) { fraction in
                Task { @MainActor in self.update(id) { if $0.state == .uploading { $0.fraction = fraction } } }
            }
            guard !Task.isCancelled else { return }
            update(id) { $0.fraction = 1; $0.state = .done; $0.finished = .now }
            discard(id)
            job.onDone()
        } catch {
            guard !Task.isCancelled else { return } // stopped: cancel() did the rest
            update(id) { $0.state = .failed(error.localizedDescription) }
        }
        running[id] = nil
        startNext()
    }

    /// Deletes the queue's copy of the file.
    private func discard(_ id: UUID) {
        guard let job = jobs.removeValue(forKey: id) else { return }
        // Each copy has a folder of its own (see PickedFile).
        let folder = job.file.deletingLastPathComponent()
        try? FileManager.default.removeItem(at: folder.lastPathComponent.hasPrefix("Uploads-") ? folder : job.file)
    }

    private func update(_ id: UUID, _ change: (inout Item) -> Void) {
        if let index = items.firstIndex(where: { $0.id == id }) { change(&items[index]) }
    }
}

/// A picked file, copied somewhere the upload can read after the picker is gone.
struct PickedFile: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .item) { received in
            .init(url: try copyToTemporary(received.file))
        }
    }

    static func copyToTemporary(_ source: URL) throws -> URL {
        let folder = URL.temporaryDirectory.appending(path: "Uploads-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let target = folder.appending(path: source.lastPathComponent)
        try FileManager.default.copyItem(at: source, to: target)
        return target
    }
}
