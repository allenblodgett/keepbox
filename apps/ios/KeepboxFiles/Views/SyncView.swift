import KeepboxCore
import SwiftUI

/// The Sync tab: everything moving between this device and the server.
/// Uploads (three at a time, the rest waiting their turn), downloads (files
/// opened, kept offline, or fetched by Apple's Files app), archives being
/// extracted, and what finished recently.
struct SyncView: View {
    @Environment(Session.self) private var session

    var body: some View {
        let uploads = session.uploads
        let transfers = session.transfers
        let extracting = session.extractions.active
        let recent = recentRows
        List {
            let sending = uploads.uploading + uploads.waiting
            if !sending.isEmpty || !transfers.providerActive.filter(\.upload).isEmpty {
                Section {
                    ForEach(sending) { UploadRow(item: $0) }
                    ForEach(transfers.providerActive.filter(\.upload)) { ProviderRow(transfer: $0) }
                } header: {
                    HStack {
                        Text("Uploading")
                        Spacer()
                        if !sending.isEmpty {
                            Button("Stop All", role: .destructive) { uploads.cancelAll() }
                                .font(.footnote).textCase(nil)
                        }
                    }
                } footer: {
                    if !uploads.waiting.isEmpty {
                        Text("\(UploadQueue.concurrent) at a time; the rest start in order.")
                    }
                }
            }

            let receiving = transfers.providerActive.filter { !$0.upload }
            if !transfers.running.isEmpty || !receiving.isEmpty {
                Section("Downloading") {
                    ForEach(transfers.running) { DownloadRow(download: $0) }
                    ForEach(receiving) { ProviderRow(transfer: $0) }
                }
            }

            if !uploads.failed.isEmpty || !transfers.failed.isEmpty || !transfers.providerFailed.isEmpty {
                Section {
                    ForEach(uploads.failed) { UploadRow(item: $0) }
                    ForEach(transfers.failed) { DownloadRow(download: $0) }
                    ForEach(transfers.providerFailed) { ProviderRow(transfer: $0) }
                } header: {
                    HStack {
                        Text("Didn’t Finish")
                        Spacer()
                        if !uploads.failed.isEmpty {
                            Button("Try Uploads Again") { uploads.retryAll() }
                                .font(.footnote).textCase(nil)
                        }
                    }
                }
            }

            if !extracting.isEmpty {
                Section("Extracting") {
                    ForEach(extracting) { ExtractRow(job: $0) }
                }
            }

            if !recent.isEmpty {
                Section {
                    ForEach(recent) { row in
                        switch row {
                        case .upload(let item): UploadRow(item: item)
                        case .download(let download): DownloadRow(download: download)
                        case .provider(let transfer): ProviderRow(transfer: transfer)
                        }
                    }
                } header: {
                    HStack {
                        Text("Recent")
                        Spacer()
                        Button("Clear") {
                            uploads.clearFinished()
                            transfers.clearFinished()
                        }
                        .font(.footnote).textCase(nil)
                    }
                }
            }
        }
        .overlay {
            if uploads.items.isEmpty && transfers.running.isEmpty && transfers.failed.isEmpty && transfers.providerActive.isEmpty
                && transfers.providerFailed.isEmpty && extracting.isEmpty && recent.isEmpty {
                ContentUnavailableView("Everything’s Up to Date", systemImage: "checkmark.icloud",
                                       description: Text("Files going to and from \(session.account.serverName) show here, including ones opened in Apple’s Files app."))
            }
        }
        .navigationTitle("Sync")
        .accessibilityIdentifier("sync")
    }

    private enum Recent: Identifiable {
        case upload(UploadQueue.Item), download(Transfers.Download), provider(ProviderTransfer)

        var id: UUID {
            switch self {
            case .upload(let item): item.id
            case .download(let download): download.id
            case .provider(let transfer): transfer.id
            }
        }

        var finished: Date {
            switch self {
            case .upload(let item): item.finished ?? .distantPast
            case .download(let download): download.finished ?? .distantPast
            case .provider(let transfer): transfer.finished ?? transfer.updated
            }
        }
    }

    /// Finished both ways, newest first.
    private var recentRows: [Recent] {
        let rows = session.uploads.finished.map(Recent.upload)
            + session.transfers.finished.map(Recent.download)
            + session.transfers.providerFinished.map(Recent.provider)
        return rows.sorted { $0.finished > $1.finished }
    }

    /// What the tab's badge counts: transfers still going or that didn't finish, and extractions running.
    static func badge(_ session: Session) -> Int {
        let transfers = session.transfers
        return session.uploads.activeCount + session.uploads.failed.count
            + transfers.running.count + transfers.failed.count
            + transfers.providerActive.count + transfers.providerFailed.count
            + session.extractions.active.count { !$0.isFinished }
    }
}

// ---- rows ----

/// One transfer: its icon with an arrow for the direction, name, progress and a line about it.
private struct TransferRow<Trailing: View>: View {
    let name: String
    let symbol: String
    let color: Color
    let upload: Bool
    /// Nil: not moving. NaN: moving, amount unknown.
    let fraction: Double?
    let detail: String
    var failed = false
    @ViewBuilder let trailing: Trailing

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: symbol)
                .font(.system(size: 22))
                .foregroundStyle(color)
                .frame(width: 30, height: 30)
                .overlay(alignment: .bottomTrailing) {
                    Image(systemName: upload ? "arrow.up.circle.fill" : "arrow.down.circle.fill")
                        .font(.system(size: 13))
                        .foregroundStyle(.white, upload ? Color.accentColor : Color.blue)
                        .offset(x: 4, y: 4)
                }
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(name).lineLimit(1)
                if let fraction {
                    if fraction.isNaN { ProgressView().progressViewStyle(.linear) } else { ProgressView(value: fraction) }
                }
                Text(detail).font(.caption).foregroundStyle(failed ? Color.red : Color.secondary).lineLimit(2)
            }
            Spacer(minLength: 0)
            trailing
        }
        .accessibilityElement(children: .combine)
    }
}

private func amount(_ fraction: Double, of size: Int64?) -> String {
    if let size, size > 0 { return "\(Storage.format(Int64(Double(size) * fraction))) of \(Storage.format(size))" }
    return fraction.formatted(.percent.precision(.fractionLength(0)))
}

private func ago(_ date: Date?) -> String? {
    date.map { $0.formatted(.relative(presentation: .named)) }
}

private struct UploadRow: View {
    @Environment(Session.self) private var session
    let item: UploadQueue.Item

    var body: some View {
        let type = FileType(name: item.name)
        TransferRow(name: item.name, symbol: type.symbol, color: type.color, upload: true,
                    fraction: item.state == .uploading ? item.fraction : nil, detail: detail, failed: item.error != nil) {
            switch item.state {
            case .waiting, .uploading:
                Button("Stop", systemImage: "xmark.circle.fill") { session.uploads.cancel(item.id) }
                    .labelStyle(.iconOnly).foregroundStyle(.secondary).buttonStyle(.borderless)
            case .failed:
                Button("Try Again", systemImage: "arrow.clockwise") { session.uploads.retry(item.id) }
                    .labelStyle(.iconOnly).buttonStyle(.borderless)
            case .done:
                Image(systemName: "checkmark.circle.fill").foregroundStyle(.green).accessibilityLabel("Uploaded")
            case .cancelled:
                EmptyView()
            }
        }
        .swipeActions {
            if item.isActive {
                Button("Stop", role: .destructive) { session.uploads.cancel(item.id) }
            } else {
                Button("Remove", role: .destructive) { session.uploads.dismiss(item.id) }
            }
        }
        .accessibilityIdentifier("upload-\(item.name)")
    }

    private var detail: String {
        let into = "to \(item.folder)"
        let size = item.size > 0 ? Storage.format(item.size) : nil
        switch item.state {
        case .waiting: return ["Waiting", size, into].compactMap { $0 }.joined(separator: " · ")
        case .uploading where item.fraction >= 1: return "Finishing · \(into)" // sent; the server is putting it together
        case .uploading: return "\(amount(item.fraction, of: item.size)) · \(into)"
        case .done: return ["Uploaded \(into)", ago(item.finished)].compactMap { $0 }.joined(separator: " · ")
        case .failed(let message): return message
        case .cancelled: return "Stopped"
        }
    }
}

private struct DownloadRow: View {
    @Environment(Session.self) private var session
    let download: Transfers.Download

    var body: some View {
        let type = FileType(download.node)
        TransferRow(name: download.node.name, symbol: type.symbol, color: type.color, upload: false,
                    fraction: download.state == .running ? (download.fraction ?? .nan) : nil, detail: detail,
                    failed: download.error != nil) {
            if download.state == .done {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(.green).accessibilityLabel("Downloaded")
            } else if download.error != nil {
                Button("Dismiss", systemImage: "xmark") { session.transfers.dismiss(download.id) }
                    .labelStyle(.iconOnly).buttonStyle(.borderless)
            }
        }
        .swipeActions {
            if download.state != .running {
                Button("Remove", role: .destructive) { session.transfers.dismiss(download.id) }
            }
        }
        .accessibilityIdentifier("download-\(download.node.name)")
    }

    private var detail: String {
        switch download.state {
        case .running: [download.kind.active, download.fraction.map { amount($0, of: download.node.size) }].compactMap { $0 }.joined(separator: " · ")
        case .done: [download.kind.done, ago(download.finished)].compactMap { $0 }.joined(separator: " · ")
        case .failed(let message): "\(download.kind.active): \(message)"
        }
    }
}

/// One of Apple's Files app's, through the extension (the app can't stop those).
private struct ProviderRow: View {
    @Environment(Session.self) private var session
    let transfer: ProviderTransfer

    var body: some View {
        let type = FileType(name: transfer.name)
        TransferRow(name: transfer.name, symbol: type.symbol, color: type.color, upload: transfer.upload,
                    fraction: transfer.isActive ? (transfer.fraction ?? .nan) : nil, detail: detail,
                    failed: transfer.error != nil) {
            if transfer.error != nil {
                Button("Dismiss", systemImage: "xmark") { session.transfers.dismissProvider(transfer.id) }
                    .labelStyle(.iconOnly).buttonStyle(.borderless)
            } else if !transfer.isActive {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                    .accessibilityLabel(transfer.upload ? "Uploaded" : "Downloaded")
            }
        }
        .swipeActions {
            if !transfer.isActive {
                Button("Remove", role: .destructive) { session.transfers.dismissProvider(transfer.id) }
            }
        }
        .accessibilityIdentifier("filesapp-\(transfer.name)")
    }

    private var detail: String {
        let place = transfer.upload ? "Saved in the Files app" : "Opened in the Files app"
        if let error = transfer.error { return "\(place): \(error)" }
        if transfer.isActive {
            return [transfer.upload ? "From the Files app" : "For the Files app", transfer.fraction.map { amount($0, of: transfer.size) }]
                .compactMap { $0 }.joined(separator: " · ")
        }
        return [place, ago(transfer.finished)].compactMap { $0 }.joined(separator: " · ")
    }
}

private struct ExtractRow: View {
    @Environment(Session.self) private var session
    let job: ExtractJob

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: job.status == .failed ? "exclamationmark.triangle.fill" : "doc.zipper")
                .font(.system(size: 22))
                .foregroundStyle(job.status == .failed ? Color.red : Color.gray)
                .frame(width: 30, height: 30)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).lineLimit(1)
                if let error = job.error, job.status == .failed {
                    Text(error).font(.caption).foregroundStyle(.red).lineLimit(2)
                } else if !job.isFinished {
                    ProgressView(value: job.fraction)
                }
            }
            Spacer(minLength: 0)
            if !job.isFinished {
                Button("Stop", systemImage: "xmark.circle.fill") { session.extractions.cancel(job, client: session.client) }
                    .labelStyle(.iconOnly).foregroundStyle(.secondary).buttonStyle(.borderless)
            } else if job.status == .failed {
                Button("Dismiss", systemImage: "xmark") { session.extractions.dismiss(job.id) }
                    .labelStyle(.iconOnly).buttonStyle(.borderless)
            }
        }
        .accessibilityIdentifier("extract-\(job.archiveName)")
    }

    private var title: String {
        switch job.status {
        case .queued: "Waiting to extract \(job.archiveName)"
        case .running: "Extracting \(job.archiveName)" + (job.totalEntries.map { " · \(job.doneEntries) of \($0)" } ?? "")
        case .done: "Extracted \(job.archiveName)" + (job.skipped > 0 ? " · \(job.skipped) skipped" : "")
        case .failed: "Couldn’t extract \(job.archiveName)"
        case .cancelled: "Stopped extracting \(job.archiveName)"
        }
    }
}
