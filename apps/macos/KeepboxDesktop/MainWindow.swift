import AppKit
import KeepboxCore
import SwiftUI

/// The app's window: accounts down the side, each with what it syncs to this
/// Mac; adding an account; general settings.
struct MainWindow: View {
    static let id = "main"

    @Environment(DesktopModel.self) private var model
    @Environment(AccountStore.self) private var accounts

    enum Page: Hashable {
        case account(Account.ID)
        case addAccount
        case general
    }

    @State private var page: Page?

    var body: some View {
        NavigationSplitView {
            List(selection: $page) {
                Section("Accounts") {
                    ForEach(accounts.accounts) { account in
                        HStack(spacing: 10) {
                            Avatar(name: account.displayName, size: 26)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(account.displayName)
                                Text(account.publicURL.host() ?? account.serverName)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .tag(Page.account(account.id))
                    }
                    Label("Add Account", systemImage: "plus.circle")
                        .tag(Page.addAccount)
                }
                Section {
                    Label("General", systemImage: "gearshape").tag(Page.general)
                }
            }
            .navigationSplitViewColumnWidth(min: 210, ideal: 240)
        } detail: {
            switch page {
            case .account(let id):
                if let account = accounts.accounts.first(where: { $0.id == id }) {
                    AccountPage(account: account)
                } else {
                    ContentUnavailableView("Signed out", systemImage: "person.crop.circle.badge.xmark")
                }
            case .addAccount, nil where accounts.accounts.isEmpty:
                SignInView { account in page = .account(account.id) }
            case .general:
                GeneralPage()
            case nil:
                ContentUnavailableView("Choose an account", systemImage: "person.crop.circle")
            }
        }
        .frame(minWidth: 760, minHeight: 500)
        .onAppear {
            Dock.show(true)
            if page == nil { page = accounts.current.map { .account($0.id) } ?? .addAccount }
        }
        .onDisappear { Dock.show(false) }
    }
}

/// One account: who it is, and its sync targets.
private struct AccountPage: View {
    let account: Account
    @Environment(DesktopModel.self) private var model
    @Environment(\.openURL) private var openURL
    @State private var adding = false
    @State private var confirmSignOut = false

    var body: some View {
        let targets = model.targets.targets(for: account)
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                HStack(spacing: 16) {
                    Avatar(name: account.displayName, size: 56)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(account.displayName).font(.title2.bold())
                        Text(account.email).foregroundStyle(.secondary)
                        Text("\(account.serverName) · \(account.publicURL.host() ?? "")")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("Open on the Web") { if let url = DesktopModel.webOnly(account.publicURL) { openURL(url) } }
                    Button("Sign Out…", role: .destructive) { confirmSignOut = true }
                }

                HStack(alignment: .firstTextBaseline) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Synced to this Mac").font(.title3.bold())
                        Text("A whole space or one folder in it, on demand or fully offline.")
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button {
                        adding = true
                    } label: {
                        Label("Add…", systemImage: "plus")
                    }
                    .buttonStyle(.borderedProminent)
                }

                if targets.isEmpty {
                    VStack(spacing: 10) {
                        Image(systemName: "folder.badge.plus").font(.system(size: 40)).foregroundStyle(.tint)
                        Text("Nothing syncs to this Mac yet").font(.headline)
                        Text("Add your personal space, a team space or one folder.")
                            .foregroundStyle(.secondary)
                        Button("Add a Folder to Sync…") { adding = true }
                    }
                    .frame(maxWidth: .infinity)
                    .padding(40)
                    .background(.quaternary.opacity(0.4), in: .rect(cornerRadius: 14))
                } else {
                    VStack(spacing: 10) {
                        ForEach(targets) { target in TargetCard(target: target) }
                    }
                }
            }
            .padding(28)
        }
        .navigationTitle(account.displayName)
        .sheet(isPresented: $adding) { AddTargetSheet(account: account) }
        .confirmationDialog("Sign out of \(account.serverName)?", isPresented: $confirmSignOut) {
            Button("Sign Out", role: .destructive) { Task { await model.signOut(account) } }
        } message: {
            Text("This Mac stops syncing \(account.email), and its locations leave Finder. Nothing is deleted on the server.")
        }
    }
}

/// One synced space or folder.
private struct TargetCard: View {
    let target: SyncTarget
    @Environment(DesktopModel.self) private var model
    @State private var confirmRemove = false

    var body: some View {
        let status = target.paused ? .paused : (model.targets.status[target.id] ?? (target.mode == .onDemand ? .starting : .notYetAvailable))
        HStack(spacing: 14) {
            Image(systemName: target.rootId == nil ? "square.stack.3d.up.fill" : "folder.fill")
                .font(.title)
                .foregroundStyle(.tint)
                .frame(width: 40)
            VStack(alignment: .leading, spacing: 4) {
                Text(target.title).font(.headline)
                HStack(spacing: 6) {
                    Label(target.mode.title, systemImage: target.mode.symbol)
                    Text("·")
                    Text(target.localPath.map { ($0 as NSString).abbreviatingWithTildeInPath } ?? "Finder › Locations › \(target.name)")
                        .truncationMode(.middle)
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }
            Spacer()
            if status == .needsEnabling {
                Button("Turn On in System Settings…") { NSWorkspace.shared.open(OnDemandSync.settingsURL) }
                    .help("macOS keeps new Finder locations off until you turn them on: General › Login Items & Extensions › File Providers › Keepbox.")
            } else {
                Text(status.text)
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
            Menu {
                Button(target.paused ? "Resume" : "Pause") {
                    var t = target
                    t.paused.toggle()
                    model.targets.update(t)
                }
                Button("Show in Finder") { model.reveal(target) }
                Divider()
                Button("Stop Syncing…", role: .destructive) { confirmRemove = true }
            } label: {
                Image(systemName: "ellipsis.circle").font(.title3)
            }
            .menuIndicator(.hidden)
            .menuStyle(.borderlessButton)
            .fixedSize()
        }
        .padding(14)
        .background(.background.secondary, in: .rect(cornerRadius: 12))
        .confirmationDialog("Stop syncing \(target.name)?", isPresented: $confirmRemove) {
            Button("Stop Syncing", role: .destructive) { model.targets.remove(target) }
        } message: {
            Text("It disappears from Finder, with any downloaded copies. Nothing is deleted on the server.")
        }
    }
}

/// App-wide settings.
private struct GeneralPage: View {
    @AppStorage("launchAtLogin") private var launchAtLogin = true

    var body: some View {
        Form {
            Section {
                Toggle("Open Keepbox when you log in", isOn: $launchAtLogin)
                    .onChange(of: launchAtLogin, initial: true) { LoginItem.set($1) }
            }
            Section("About") {
                LabeledContent("Version",
                               value: "\(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "") (\(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""))")
            }
        }
        .formStyle(.grouped)
        .navigationTitle("General")
    }
}
