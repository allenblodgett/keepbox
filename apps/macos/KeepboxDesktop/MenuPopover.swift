import AppKit
import KeepboxCore
import SwiftUI
import UniformTypeIdentifiers

/// The menu bar popover, as current Dropbox does it: quick buttons, search,
/// your activity and others', and one line saying whether everything's synced.
struct MenuPopover: View {
    @Environment(DesktopModel.self) private var model
    @Environment(AccountStore.self) private var accounts
    @Environment(\.openWindow) private var openWindow
    @Environment(\.openURL) private var openURL

    enum Tab: String, CaseIterable, Identifiable {
        case yours = "Your activity"
        case sharing = "Sharing activity"
        case notifications = "Notifications"
        var id: String { rawValue }
    }

    @State private var tab = Tab.yours
    @State private var query = ""
    @State private var results: [FileNode] = []
    @State private var searching = false

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            if accounts.current == nil {
                signedOut
            } else if !query.trimmingCharacters(in: .whitespaces).isEmpty {
                searchResults
            } else {
                if !model.activeTransfers.isEmpty { syncingNow }
                tabs
                list
            }
            Divider()
            footer
        }
        .frame(width: 380, height: 540)
        // Solid, so the list reads the same whatever window is behind it.
        .background(Color(nsColor: .windowBackgroundColor))
        .task { await model.refresh() }
        .task(id: query) { await search() }
    }

    // MARK: header

    private var header: some View {
        VStack(spacing: 12) {
            HStack(spacing: 14) {
                Image("keepbox")
                    .font(.title2)
                    .foregroundStyle(.tint)
                Text("Keepbox").font(.headline)
                Spacer()
                foldersButton
                Button { open("/files") } label: { Image(systemName: "globe") }
                    .help("Open Keepbox on the web")
                Button {
                    tab = .notifications
                    Task { await model.markNotificationsRead() }
                } label: {
                    Image(systemName: model.unread > 0 ? "bell.badge" : "bell")
                        .symbolRenderingMode(.multicolor)
                }
                .help(model.unread > 0 ? "\(model.unread) unread notifications" : "Notifications")
                accountMenu
            }
            .buttonStyle(.borderless)
            .font(.title3)

            if accounts.current != nil {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("Search for anything", text: $query)
                        .textFieldStyle(.plain)
                    if searching { ProgressView().controlSize(.small) }
                    if !query.isEmpty {
                        Button { query = "" } label: { Image(systemName: "xmark.circle.fill") }
                            .buttonStyle(.borderless)
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(.quaternary.opacity(0.6), in: .rect(cornerRadius: 8))
            }
        }
        .padding(14)
    }

    /// The synced folders, to open in Finder.
    private var foldersButton: some View {
        Menu {
            let mine = accounts.current.map { model.targets.targets(for: $0) } ?? []
            ForEach(mine) { target in
                Button(target.title) { model.reveal(target) }
            }
            if !mine.isEmpty { Divider() }
            Button("Add a Folder to Sync…") { showWindow() }
        } label: {
            Image(systemName: "folder")
        }
        .menuIndicator(.hidden)
        .fixedSize()
        .help("Your synced folders")
    }

    private var accountMenu: some View {
        Menu {
            ForEach(accounts.accounts) { account in
                Toggle(isOn: Binding(
                    get: { accounts.current?.id == account.id },
                    set: { if $0 { accounts.currentID = account.id; Task { await model.refresh() } } }
                )) {
                    Text("\(account.displayName) — \(account.publicURL.host() ?? account.serverName)")
                }
            }
            Button("Add Account…") { showWindow() }
            Divider()
            Button("Open Keepbox…") { showWindow() }
            Divider()
            Button("Quit Keepbox") { NSApp.terminate(nil) }
        } label: {
            Avatar(name: accounts.current?.displayName ?? "?", size: 24, outlined: true)
        }
        .menuIndicator(.hidden)
        .fixedSize()
        .help(accounts.current.map { "\($0.displayName) (\($0.email))" } ?? "Accounts")
    }

    // MARK: syncing now

    /// Files moving right now, with progress, above everything else.
    private var syncingNow: some View {
        let active = model.activeTransfers
        return VStack(alignment: .leading, spacing: 0) {
            Text("Syncing now")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .textCase(.uppercase)
                .padding(.horizontal, 14)
                .padding(.top, 10)
                .padding(.bottom, 2)
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(active) { t in TransferRow(transfer: t) }
                }
            }
            .frame(maxHeight: min(CGFloat(active.count) * 56, 170))
            Divider()
        }
    }

    // MARK: lists

    private var tabs: some View {
        HStack(spacing: 8) {
            ForEach(Tab.allCases.filter { $0 != .notifications || tab == .notifications }) { t in
                Button(t.rawValue) { tab = t }
                    .buttonStyle(Pill(selected: tab == t))
            }
            Spacer()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    @ViewBuilder
    private var list: some View {
        switch tab {
        case .yours: activityList(model.yourActivity, empty: "Files you add or change anywhere show up here.")
        case .sharing: activityList(model.sharingActivity, empty: "When someone shares with you or changes a shared file, it shows up here.")
        case .notifications: notificationList
        }
    }

    private func activityList(_ items: [ActivityItem], empty: String) -> some View {
        Group {
            if items.isEmpty {
                Quiet(text: model.loadError ?? empty)
            } else {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(items) { item in
                            Row(icon: FileIcon(name: item.item.name, folder: item.item.kind == .folder),
                                title: item.item.name,
                                detail: "\(ActivityText.sentence(item)) · \(item.at.formatted(.relative(presentation: .named)))",
                                dimmed: !item.item.available) {
                                if item.item.available { open("/files?open=\(item.item.id.uuidString.lowercased())") }
                            }
                        }
                    }
                }
            }
        }
        .frame(maxHeight: .infinity)
    }

    private var notificationList: some View {
        Group {
            if model.notifications.isEmpty {
                Quiet(text: "No notifications.")
            } else {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(model.notifications) { n in
                            Row(icon: Image(systemName: Self.symbol(for: n.type)).font(.title2).foregroundStyle(.tint),
                                title: n.text,
                                detail: [n.excerpt, n.updatedAt.formatted(.relative(presentation: .named))]
                                    .compactMap { $0 }.joined(separator: " · "),
                                dimmed: false) { open(n.link) }
                        }
                    }
                }
            }
        }
        .frame(maxHeight: .infinity)
    }

    private static func symbol(for type: String) -> String {
        switch type {
        case let t where t.contains("comment") || t.contains("mention"): "text.bubble"
        case let t where t.contains("share"): "person.2"
        default: "bell"
        }
    }

    private var searchResults: some View {
        Group {
            if results.isEmpty {
                Quiet(text: searching ? "Searching…" : "Nothing called “\(query)”.")
            } else {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(results) { node in
                            Row(icon: FileIcon(name: node.name, folder: node.isFolder),
                                title: node.name,
                                detail: node.isFolder
                                    ? "Folder"
                                    : (node.size.map { ByteCountFormatter.string(fromByteCount: $0, countStyle: .file) } ?? "File"),
                                dimmed: false) {
                                open("/files?open=\(node.id.uuidString.lowercased())")
                            }
                        }
                    }
                }
            }
        }
        .frame(maxHeight: .infinity)
    }

    private var signedOut: some View {
        VStack(spacing: 14) {
            Spacer()
            Image("keepbox").font(.system(size: 44)).foregroundStyle(.tint)
            Text("Sign in to start syncing").font(.headline)
            Button("Sign In…") { showWindow() }
                .buttonStyle(.borderedProminent)
            Spacer()
        }
        .frame(maxWidth: .infinity)
    }

    // MARK: footer

    private var footer: some View {
        HStack {
            Menu {
                if model.paused {
                    Button("Resume Syncing") { model.resume() }
                } else {
                    Button("Pause for 1 Hour") { model.pause(for: .seconds(3600)) }
                    Button("Pause Until Tomorrow") { model.pause(for: .seconds(Self.secondsUntilTomorrow)) }
                    Button("Pause Until Resumed") { model.pause(for: nil) }
                }
                Divider()
                Button("Open Keepbox…") { showWindow() }
                Button("Quit Keepbox") { NSApp.terminate(nil) }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: model.overall.symbol)
                    Text(model.overall.text)
                    Image(systemName: "chevron.down").font(.caption2.weight(.semibold))
                }
            }
            .menuIndicator(.hidden)
            .menuStyle(.borderlessButton)
            .fixedSize()
            Spacer()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }

    private static var secondsUntilTomorrow: Int {
        let start = Calendar.current.startOfDay(for: .now.addingTimeInterval(86_400))
        return Int(start.timeIntervalSinceNow) + 8 * 3600 // 8 in the morning
    }

    // MARK: actions

    private func open(_ path: String) {
        if let url = model.webURL(path) { openURL(url) }
    }

    private func showWindow() {
        openWindow(id: MainWindow.id)
        Dock.show(true)
    }

    private func search() async {
        let q = query.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty, let client = model.client else {
            results = []
            return
        }
        try? await Task.sleep(for: .milliseconds(300)) // typing: wait for a pause
        guard !Task.isCancelled else { return }
        searching = true
        defer { searching = false }
        results = (try? await client.search(q, limit: 30)) ?? []
    }
}

/// A file uploading or downloading: name, direction, how far.
private struct TransferRow: View {
    let transfer: Transfer

    var body: some View {
        HStack(spacing: 12) {
            FileIcon(name: transfer.name, folder: false)
                .frame(width: 30, height: 30)
                .overlay(alignment: .bottomTrailing) {
                    Image(systemName: transfer.direction == .upload ? "arrow.up.circle.fill" : "arrow.down.circle.fill")
                        .font(.caption)
                        .foregroundStyle(.white, Color.accentColor)
                        .offset(x: 4, y: 4)
                }
            VStack(alignment: .leading, spacing: 4) {
                Text(transfer.name).fontWeight(.medium).lineLimit(1).truncationMode(.middle)
                if let fraction = transfer.fraction {
                    ProgressView(value: fraction).controlSize(.small)
                } else {
                    ProgressView().progressViewStyle(.linear).controlSize(.small)
                }
                Text(detail).font(.caption).foregroundStyle(.secondary).monospacedDigit()
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
    }

    private var detail: String {
        let verb = transfer.direction == .upload ? "Uploading" : "Downloading"
        guard let total = transfer.total else { return "\(verb)…" }
        let size = { (n: Int64) in ByteCountFormatter.string(fromByteCount: n, countStyle: .file) }
        return transfer.done > 0 ? "\(verb) · \(size(transfer.done)) of \(size(total))" : "\(verb) · \(size(total))"
    }
}

/// A clickable list row with a hover highlight.
private struct Row<Icon: View>: View {
    let icon: Icon
    let title: String
    let detail: String
    let dimmed: Bool
    let action: () -> Void
    @State private var hovering = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                icon.frame(width: 34, height: 34)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).fontWeight(.medium).lineLimit(1).truncationMode(.middle)
                    Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                }
                Spacer(minLength: 0)
            }
            .opacity(dimmed ? 0.55 : 1)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .contentShape(.rect)
            .background(hovering ? Color.primary.opacity(0.06) : .clear)
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
    }
}

/// Finder's icon for a file of this type.
struct FileIcon: View {
    let name: String
    let folder: Bool

    var body: some View {
        let type = folder ? UTType.folder : (UTType(filenameExtension: (name as NSString).pathExtension) ?? .data)
        Image(nsImage: NSWorkspace.shared.icon(for: type))
            .resizable()
            .aspectRatio(contentMode: .fit)
    }
}

/// The empty state.
private struct Quiet: View {
    let text: String

    var body: some View {
        VStack(spacing: 12) {
            Spacer()
            ZStack {
                Image(systemName: "bubble.left.fill").font(.system(size: 40)).foregroundStyle(.tint.opacity(0.35))
                    .offset(x: -18, y: -10)
                Image("keepbox").font(.system(size: 46)).foregroundStyle(.tint)
                    .offset(x: 14, y: 8)
            }
            .frame(height: 70)
            Text("It’s quiet in here…").font(.headline).foregroundStyle(.secondary)
            Text(text)
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 260)
            Spacer()
        }
        .frame(maxWidth: .infinity)
    }
}

/// The tab buttons, as pills.
private struct Pill: ButtonStyle {
    let selected: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.callout.weight(.medium))
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .foregroundStyle(selected ? Color(nsColor: .windowBackgroundColor) : .primary)
            .background(selected ? Color.primary : Color.primary.opacity(0.07), in: .capsule)
            .opacity(configuration.isPressed ? 0.8 : 1)
    }
}

/// Initials in a circle.
struct Avatar: View {
    let name: String
    var size: CGFloat = 28
    /// A ring instead of a filled circle: inside menu buttons, which draw in one color.
    var outlined = false

    var body: some View {
        let initials = name.split(separator: " ").prefix(2).compactMap(\.first).map(String.init).joined()
        let text = Text(initials.isEmpty ? "?" : initials.uppercased())
            .font(.system(size: size * 0.42, weight: .semibold))
            .frame(width: size, height: size)
        if outlined {
            text.foregroundStyle(.primary).overlay(Circle().strokeBorder(.primary, lineWidth: 1.5))
        } else {
            text.foregroundStyle(.white).background(Circle().fill(Color.accentColor.gradient))
        }
    }
}

/// "You edited", "Alice shared"…
enum ActivityText {
    static func sentence(_ item: ActivityItem) -> String {
        let who: String
        switch item.actor.kind {
        case "user": who = item.actor.you == true ? "You" : (item.actor.name ?? "Someone")
        case "link": who = "Someone with a link"
        default: who = "Keepbox"
        }
        let verb: String = switch item.action {
        case "created": "added"
        case "updated": "edited"
        case "renamed": "renamed"
        case "moved": "moved"
        case "trashed": "deleted"
        case "restored": "restored"
        case "deleted": "permanently deleted"
        case "shared": "shared"
        case "unshared": "stopped sharing"
        case "link_created": "made a link to"
        case "commented": "commented on"
        default: item.action
        }
        let count = item.count > 1 ? " (\(item.count)×)" : ""
        let place = item.parent.map { " in \($0.name)" } ?? ""
        return "\(who) \(verb)\(count)\(place)"
    }
}
