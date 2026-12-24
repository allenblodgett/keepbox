import AuthenticationServices
import KeepboxCore
import SwiftUI

/// Adding a server: its address, then signing in through the browser
/// (ADR-0033). The app never sees a password; two-step and single sign-on
/// work because the server's own sign-in page does everything.
struct AddServerView: View {
    @Environment(AccountStore.self) private var accounts
    @Environment(\.webAuthenticationSession) private var webAuthentication
    @Environment(\.dismiss) private var dismiss
    /// Shown as a sheet when adding another account.
    var isSheet = false

    @State private var address = ""
    @State private var discovery: Discovery?
    @State private var code: String?
    @State private var busy = false
    @State private var error: String?
    @State private var confirmUnencrypted = false
    @FocusState private var focused: Bool

    var body: some View {
        Form {
            Section {
                VStack(spacing: 12) {
                    AppConfig.symbol
                        .font(.system(size: 52))
                        .foregroundStyle(.tint)
                    Text(discovery?.name ?? AppConfig.appName)
                        .font(.title2.bold())
                    Text(discovery == nil
                         ? AppConfig.tagline
                         : "Sign in with your account on \(discovery!.publicUrl.host() ?? "this server").")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity)
                .listRowBackground(Color.clear)
            }

            if discovery == nil {
                Section {
                    TextField("Server address", text: $address, prompt: Text("cloud.example.com"))
                        .textContentType(.URL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($focused)
                        .submitLabel(.continue)
                        .onSubmit(findServer)
                        .accessibilityIdentifier("serverAddress")
                } footer: {
                    Text("The address you use for Keepbox in a browser.")
                }
                Section {
                    Button(action: findServer) {
                        HStack {
                            Text("Continue")
                            if busy { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(address.trimmingCharacters(in: .whitespaces).isEmpty || busy)
                    .accessibilityIdentifier("findServer")
                }
            } else {
                if let discovery, ServerDiscovery.isUnencrypted(discovery) {
                    Section {
                        Label {
                            Text("**This connection isn’t encrypted.** Anyone on this network could see your files and take over your session. Only continue on a network you trust, such as your home network.")
                        } icon: {
                            Image(systemName: "lock.open.trianglebadge.exclamationmark").foregroundStyle(.orange)
                        }
                        .accessibilityIdentifier("unencryptedWarning")
                    }
                }
                Section {
                    Button {
                        if let discovery, ServerDiscovery.isUnencrypted(discovery) { confirmUnencrypted = true } else { signIn() }
                    } label: {
                        HStack {
                            Label(
                                discovery.map(ServerDiscovery.isUnencrypted) == true
                                    ? "Sign in without encryption" : "Sign in with browser",
                                systemImage: "safari"
                            )
                            if busy { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(busy)
                    .accessibilityIdentifier("signIn")
                    Button("Use another server") {
                        discovery = nil
                        code = nil
                        error = nil
                    }
                    .disabled(busy)
                } footer: {
                    if let code {
                        Text("If asked, check that the page shows the code **\(code)**.")
                    } else {
                        Text("You’ll sign in on \(discovery!.name)’s own page, then allow this app.")
                    }
                }
            }

            if let error {
                Section {
                    Label(error, systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(.red)
                        .accessibilityIdentifier("signInError")
                }
            }
        }
        .navigationTitle(isSheet ? "Add an account" : "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if isSheet {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
        .onAppear { focused = discovery == nil }
        .confirmationDialog(
            "Sign in without encryption?", isPresented: $confirmUnencrypted, titleVisibility: .visible
        ) {
            Button("Sign In Anyway", role: .destructive, action: signIn)
        } message: {
            Text("\(discovery?.apiBaseUrl.host() ?? "This server") uses plain http. Your session and your files would cross the network unencrypted.")
        }
    }

    private func findServer() {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                discovery = try await ServerDiscovery.discover(address)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func signIn() {
        guard let discovery else { return }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                let login = ClientLogin(discovery: discovery)
                let started = try await login.start(
                    clientName: AppConfig.clientName,
                    returnURL: URL(string: "\(AppConfig.scheme):/signed-in")
                )
                code = started.code
                // The browser sheet closes when the page sends it back to the app.
                // Shared session: an existing sign-in in Safari is reused.
                _ = try? await webAuthentication.authenticate(
                    using: started.loginUrl,
                    callback: .customScheme(AppConfig.scheme),
                    preferredBrowserSession: .shared,
                    additionalHeaderFields: [:]
                )
                // Approved, refused, or closed early: the server knows which.
                let answer = try await login.poll(started)
                guard case .approved(let token) = answer else {
                    self.error = "Signing in wasn’t finished. Try again."
                    return
                }
                try await accounts.add(discovery: discovery, token: token)
                if isSheet { dismiss() }
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}
