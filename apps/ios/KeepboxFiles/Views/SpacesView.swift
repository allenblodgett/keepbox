import KeepboxCore
import SwiftUI

/// Where a folder view points: a space's top level, or a folder in it.
struct Location: Hashable {
    var spaceId: UUID
    var folderId: UUID?
    var title: String
    /// Unknown for things shared with you (the server decides).
    var canEdit: Bool?
    /// An item to scroll to and point out ("Show in Folder" from search).
    var reveal: UUID?
}

/// The top: your own files and the team spaces you're in.
struct SpacesView: View {
    @Environment(Session.self) private var session
    @State private var spaces: [Space] = []
    @State private var error: String?
    @State private var loaded = false

    var body: some View {
        List {
            if let mine = spaces.first(where: \.isPersonal) {
                Section {
                    NavigationLink(value: Location(spaceId: mine.id, title: "My files", canEdit: true)) {
                        Label("My files", systemImage: "person.crop.circle")
                    }
                }
            }
            let teams = spaces.filter { !$0.isPersonal }
            if !teams.isEmpty {
                Section("Team spaces") {
                    ForEach(teams) { space in
                        NavigationLink(value: Location(spaceId: space.id, title: space.name, canEdit: space.canEdit)) {
                            Label(space.name, systemImage: "person.3")
                        }
                    }
                }
            }
            if let error {
                // In the list (not over it), so offline files below stay reachable.
                Section {
                    ContentUnavailableView("Can’t load your files", systemImage: "wifi.exclamationmark", description: Text(error))
                }
            }
            if loaded {
                Section {
                    if !spaces.isEmpty {
                        NavigationLink { TrashView() } label: { Label("Trash", systemImage: "trash") }
                            .accessibilityIdentifier("trash")
                    }
                    NavigationLink { StorageView() } label: { Label("Offline & Storage", systemImage: "internaldrive") }
                        .accessibilityIdentifier("storage")
                }
            }
        }
        .overlay {
            if !loaded { ProgressView() }
        }
        .navigationTitle(session.account.serverName)
        .navigationDestination(for: Location.self) { FolderView(location: $0) }
        .toolbar { ToolbarItem(placement: .topBarLeading) { AccountMenu() } }
        .refreshable { await load() }
        .task { if !loaded { await load() } }
    }

    private func load() async {
        do {
            spaces = try await session.client.spaces()
            error = nil
        } catch {
            self.error = session.message(for: error)
        }
        loaded = true
    }
}

/// Items shared with you by others.
struct SharedView: View {
    @Environment(Session.self) private var session

    var body: some View {
        ItemsView(title: "Shared with me", location: nil, canEdit: nil) { client in
            try await client.sharedWithMe()
        }
        .navigationDestination(for: Location.self) { FolderView(location: $0) }
    }
}

/// Search by name, everywhere you can see.
struct SearchView: View {
    @Environment(Session.self) private var session
    @State private var query = ""
    @State private var results: [FileNode] = []
    @State private var searching = false
    @State private var actions = ItemActions()

    var body: some View {
        List(results) { node in
            ItemRow(node: node, showsPath: true)
        }
        .environment(actions)
        .itemActionSheets(actions: actions, location: nil) { await search() }
        .navigationDestination(item: $actions.revealing) { FolderView(location: $0) }
        .task { actions.canReveal = true }
        .overlay {
            if query.isEmpty { ContentUnavailableView("Search your files", systemImage: "magnifyingglass", description: Text("Find files and folders by name.")) }
            else if !searching && results.isEmpty { ContentUnavailableView.search(text: query) }
        }
        .navigationTitle("Search")
        .navigationDestination(for: Location.self) { FolderView(location: $0) }
        .searchable(text: $query, prompt: "Files and folders")
        .task(id: query) {
            guard !query.trimmed.isEmpty else { results = []; return }
            searching = true
            try? await Task.sleep(for: .milliseconds(250)) // wait for typing to pause
            guard !Task.isCancelled else { return }
            await search()
        }
    }

    private func search() async {
        let q = query.trimmed
        guard !q.isEmpty else { return }
        let found = (try? await session.client.search(q)) ?? []
        guard q == query.trimmed else { return } // typed on meanwhile
        results = found
        searching = false
    }
}

struct AccountMenu: View {
    @Environment(Session.self) private var session
    @Environment(AccountStore.self) private var accounts
    @State private var adding = false
    @State private var confirmSignOut = false

    var body: some View {
        Menu {
            Section("\(session.account.displayName) · \(session.account.serverName)") {
                Text(session.account.email)
            }
            let others = accounts.accounts.filter { $0.id != session.account.id }
            if !others.isEmpty {
                Section("Switch account") {
                    ForEach(others) { account in
                        Button("\(account.displayName) · \(account.serverName)") { accounts.currentID = account.id }
                    }
                }
            }
            Button("Add an account…", systemImage: "plus") { adding = true }
            Button("Sign out", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) { confirmSignOut = true }
        } label: {
            Image(systemName: "person.crop.circle")
                .accessibilityLabel("Account")
        }
        .sheet(isPresented: $adding) {
            NavigationStack { AddServerView(isSheet: true) }
        }
        .confirmationDialog("Sign out of \(session.account.serverName)?", isPresented: $confirmSignOut, titleVisibility: .visible) {
            Button("Sign out", role: .destructive) {
                let account = session.account
                Task { await accounts.remove(account) }
            }
        } message: {
            Text("Files downloaded to this device, including ones kept offline, are removed. Your files stay on the server.")
        }
    }
}
