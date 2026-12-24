import KeepboxCore
import Foundation
import Observation

/// "Extract here" (CLOUD-51): the server unpacks the archive into a folder
/// beside it; this follows its progress, and the folder appears when done.
@MainActor
@Observable
final class ExtractQueue {
    private(set) var jobs: [ExtractJob] = []

    var active: [ExtractJob] { jobs }

    func start(_ archive: FileNode, client: KeepboxClient, onDone: @escaping @MainActor () -> Void) async throws {
        let job = try await client.extract(archive.id)
        jobs.append(job)
        onDone() // the target folder appears right away
        Task { await follow(job, client: client, onDone: onDone) }
    }

    func cancel(_ job: ExtractJob, client: KeepboxClient) {
        Task { try? await client.cancelExtract(job.id) }
    }

    func dismiss(_ id: UUID) {
        jobs.removeAll { $0.id == id }
    }

    private func follow(_ initial: ExtractJob, client: KeepboxClient, onDone: @escaping @MainActor () -> Void) async {
        var job = initial
        while !job.isFinished {
            try? await Task.sleep(for: .seconds(1))
            guard let next = try? await client.extractJob(job.id) else { continue }
            job = next
            if let index = jobs.firstIndex(where: { $0.id == job.id }) { jobs[index] = job }
        }
        onDone()
        // Finished ones go away by themselves; failures stay until dismissed.
        if job.status != .failed {
            try? await Task.sleep(for: .seconds(3))
            dismiss(job.id)
        }
    }
}
