import BackgroundTasks
import KeepboxCore
import Foundation
import Network
import Observation
import Photos
import UniformTypeIdentifiers

/// Camera roll backup (CLOUD-45): every photo and video goes into the
/// account's own Photos library, oldest first and three at a time, as its original. A record
/// of what's done makes re-runs quick, and the server skips exact
/// duplicates anyway, so nothing is stored twice. Waits for Wi-Fi unless
/// cellular is allowed, pauses in Low Power Mode, continues in the background.
@MainActor
@Observable
final class Backup {
    static let shared = Backup()
    static let taskIdentifier = "com.allenjblodgett.keepbox.photos.backup"

    enum Phase: Equatable {
        case idle
        case preparing
        case uploading
        case waiting(String)
        case finished
        case failed(String)
    }

    /// A photo or video on its way up.
    struct Transfer: Identifiable, Equatable {
        let id: String
        let name: String
        var fraction: Double = 0
    }

    static let concurrent = 3

    private(set) var phase: Phase = .idle
    /// Up to `concurrent` at once.
    private(set) var transfers: [Transfer] = []
    private(set) var total = 0
    private(set) var done = 0
    private(set) var skippedErrors = 0
    private(set) var lastFinished: Date?
    private(set) var authorization = PHPhotoLibrary.authorizationStatus(for: .readWrite)

    var enabled: Bool { didSet { defaults.set(enabled, forKey: "backup.enabled") } }
    var allowCellular: Bool { didSet { defaults.set(allowCellular, forKey: "backup.cellular"); conditionsChanged() } }
    var includeVideos: Bool { didSet { defaults.set(includeVideos, forKey: "backup.videos") } }

    var isRunning: Bool { task != nil }

    private let defaults = UserDefaults.standard
    private var task: Task<Void, Never>?
    private var current: (account: Account, client: KeepboxClient)?
    private var record: [String: String] = [:]
    private var recordAccount: String?
    private let monitor = NWPathMonitor()
    private var path: NWPath?

    private init() {
        enabled = defaults.bool(forKey: "backup.enabled")
        allowCellular = defaults.bool(forKey: "backup.cellular")
        includeVideos = defaults.object(forKey: "backup.videos") as? Bool ?? true
        lastFinished = defaults.object(forKey: "backup.lastFinished") as? Date
        monitor.pathUpdateHandler = { path in
            Task { @MainActor in
                Backup.shared.path = path
                Backup.shared.conditionsChanged()
            }
        }
        monitor.start(queue: .global(qos: .utility))
        NotificationCenter.default.addObserver(forName: .NSProcessInfoPowerStateDidChange, object: nil, queue: .main) { _ in
            Task { @MainActor in Backup.shared.conditionsChanged() }
        }
    }

    // ---- control ----

    func requestAccess() async {
        authorization = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
    }

    /// Starts (or continues) backing up for this account, if turned on.
    func start(account: Account, client: KeepboxClient) {
        current = (account, client)
        guard enabled, task == nil else { return }
        task = Task {
            await runOnce(account: account, client: client)
            task = nil
        }
    }

    func stop() {
        task?.cancel()
        task = nil
        if phase == .uploading || phase == .preparing { phase = .idle }
        transfers = []
    }

    /// Wi-Fi came back, Low Power Mode ended, a setting changed: carry on.
    private func conditionsChanged() {
        if case .waiting = phase, task == nil, let current { start(account: current.account, client: current.client) }
    }

    /// Why it can't upload right now, if it can't.
    private var blocker: String? {
        if ProcessInfo.processInfo.isLowPowerModeEnabled { return "Paused in Low Power Mode" }
        guard let path else { return nil }
        if path.status != .satisfied { return "Waiting for a connection" }
        if !allowCellular && (path.isExpensive || path.usesInterfaceType(.cellular)) { return "Waiting for Wi-Fi" }
        return nil
    }

    // ---- the work ----

    func runOnce(account: Account, client: KeepboxClient) async {
        authorization = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard enabled, authorization == .authorized || authorization == .limited else { return }
        phase = .preparing
        loadRecord(for: account)
        skippedErrors = 0
        do {
            guard let library = try await client.spaces().first(where: \.isPersonal) else {
                phase = .failed("There’s no personal library on this server")
                return
            }
            let options = PHFetchOptions()
            options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: true)]
            if !includeVideos { options.predicate = NSPredicate(format: "mediaType == %d", PHAssetMediaType.image.rawValue) }
            let fetched = PHAsset.fetchAssets(with: options)
            var pending: [PHAsset] = []
            fetched.enumerateObjects { asset, _, _ in
                if asset.mediaType == .image || asset.mediaType == .video { pending.append(asset) }
            }
            total = pending.count
            pending.removeAll { record[$0.localIdentifier] != nil }
            done = total - pending.count

            let uploader = Uploader(client: client)
            phase = .uploading
            var stopped: Phase?
            await withTaskGroup(of: Outcome.self) { group in
                var next = pending.makeIterator()
                var running = 0
                while true {
                    while running < Self.concurrent, stopped == nil, !Task.isCancelled, let asset = next.next() {
                        if let blocker {
                            stopped = .waiting(blocker)
                            break
                        }
                        group.addTask { await self.attempt(asset, to: library.id, with: uploader) }
                        running += 1
                    }
                    guard let outcome = await group.next() else { break }
                    running -= 1
                    switch outcome {
                    case .done: done += 1
                    case .skipped: skippedErrors += 1 // damaged, too large…: tried again next time
                    case .stop(let phase): stopped = stopped ?? phase
                    case .cancelled: break
                    }
                }
            }
            if Task.isCancelled { return }
            if let stopped {
                phase = stopped
                return
            }
            phase = .finished
            lastFinished = .now
            defaults.set(lastFinished, forKey: "backup.lastFinished")
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    private enum Outcome { case done, skipped, stop(Phase), cancelled }

    private func attempt(_ asset: PHAsset, to library: UUID, with uploader: Uploader) async -> Outcome {
        do {
            try await upload(asset, to: library, with: uploader)
            return .done
        } catch let error as KeepboxError {
            switch error {
            case .offline, .network: return .stop(.waiting("Waiting for a connection"))
            case .unauthorized, .cancelled: return .stop(.idle)
            default: return .skipped
            }
        } catch is CancellationError {
            return .cancelled
        } catch {
            return .skipped
        }
    }

    private func upload(_ asset: PHAsset, to library: UUID, with uploader: Uploader) async throws {
        let resources = PHAssetResource.assetResources(for: asset)
        // The original as taken (edits stay on the device).
        guard let resource = resources.first(where: { $0.type == (asset.mediaType == .video ? .video : .photo) }) ?? resources.first else {
            record[asset.localIdentifier] = "none"
            return
        }
        let name = resource.originalFilename
        let id = asset.localIdentifier
        transfers.append(Transfer(id: id, name: name))
        defer { transfers.removeAll { $0.id == id } }
        let folder = URL.temporaryDirectory.appending(path: "Backup-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appending(path: name)
        try await Self.export(resource, to: file)
        // The library dates photos without EXIF dates by the file's time.
        if let created = asset.creationDate {
            try? FileManager.default.setAttributes([.modificationDate: created], ofItemAtPath: file.path)
        }
        let type = UTType(resource.uniformTypeIdentifier)?.preferredMIMEType
        let result = try await uploader.addToLibrary(file: file, name: name, spaceId: library, contentType: type) { fraction in
            Task { @MainActor in
                if let index = Backup.shared.transfers.firstIndex(where: { $0.id == id }) {
                    Backup.shared.transfers[index].fraction = fraction
                }
            }
        }
        record[asset.localIdentifier] = result.assetId?.lower ?? result.outcome.rawValue
        saveRecord()
    }

    /// The original's bytes, from iCloud if they aren't on the device.
    private static func export(_ resource: PHAssetResource, to file: URL) async throws {
        let options = PHAssetResourceRequestOptions()
        options.isNetworkAccessAllowed = true
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            PHAssetResourceManager.default().writeData(for: resource, toFile: file, options: options) { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            }
        }
    }

    // ---- what's done, per account ----

    private func recordFile(_ account: Account) -> URL {
        URL.applicationSupportDirectory.appending(path: "backup-\(account.domainIdentifier).json")
    }

    private func loadRecord(for account: Account) {
        guard recordAccount != account.id else { return }
        recordAccount = account.id
        record = (try? Data(contentsOf: recordFile(account))).flatMap { try? JSONDecoder().decode([String: String].self, from: $0) } ?? [:]
    }

    private func saveRecord() {
        guard let current else { return }
        try? FileManager.default.createDirectory(at: .applicationSupportDirectory, withIntermediateDirectories: true)
        try? JSONEncoder().encode(record).write(to: recordFile(current.account), options: .atomic)
    }

    /// Accounts signed out (here, in Keepbox Files, or by the server): stop backing up
    /// for them and forget what they backed up.
    func signedOut(keeping accounts: [Account]) {
        let domains = Set(accounts.map(\.domainIdentifier))
        if let current, !domains.contains(current.account.domainIdentifier) {
            stop()
            self.current = nil
        }
        if let recordAccount, !accounts.contains(where: { $0.id == recordAccount }) {
            record = [:]
            self.recordAccount = nil
        }
        AccountCleanup.sweep(.applicationSupportDirectory, keeping: domains, prefix: "backup-", suffix: ".json")
    }

    func resetForTests() {
        for key in ["backup.enabled", "backup.cellular", "backup.videos", "backup.lastFinished"] { defaults.removeObject(forKey: key) }
        enabled = false
        allowCellular = true // the simulator's network may look like cellular
        includeVideos = true
        record = [:]
        recordAccount = nil
        if let files = try? FileManager.default.contentsOfDirectory(at: .applicationSupportDirectory, includingPropertiesForKeys: nil) {
            for file in files where file.lastPathComponent.hasPrefix("backup-") { try? FileManager.default.removeItem(at: file) }
        }
    }

    // ---- background ----

    /// The system runs backup later (charging, on Wi-Fi…) when the app isn't open.
    static func registerBackgroundTask(accounts: AccountStore) {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: taskIdentifier, using: nil) { task in
            let box = TaskBox(task)
            Task { @MainActor in
                guard let account = accounts.current, let client = accounts.client(for: account) else {
                    box.task.setTaskCompleted(success: true)
                    return
                }
                box.task.expirationHandler = { Task { @MainActor in Backup.shared.stop() } }
                Backup.shared.current = (account, client)
                await Backup.shared.runOnce(account: account, client: client)
                scheduleBackgroundTask()
                box.task.setTaskCompleted(success: true)
            }
        }
    }

    static func scheduleBackgroundTask() {
        guard shared.enabled else { return }
        let request = BGProcessingTaskRequest(identifier: taskIdentifier)
        request.requiresNetworkConnectivity = true
        try? BGTaskScheduler.shared.submit(request)
    }
}

/// The system's task object, handed to the main actor.
private struct TaskBox: @unchecked Sendable {
    let task: BGTask
    init(_ task: BGTask) { self.task = task }
}
