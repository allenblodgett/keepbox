import AuthenticationServices
import KeepboxCore
import ServiceManagement
import SwiftUI

/// Adding an account: the server's address, then signing in on its own page in
/// the browser (ADR-0033). The app never sees a password; two-step and single
/// sign-on just work.
struct SignInView: View {
    var done: (Account) -> Void = { _ in }

    @Environment(AccountStore.self) private var accounts
    @Environment(\.webAuthenticationSession) private var webAuthentication

    @State private var address = ""
    @State private var discovery: Discovery?
    @State private var code: String?
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        VStack(spacing: 22) {
            Spacer()
            Image("keepbox")
                .font(.system(size: 64))
                .foregroundStyle(.tint)
            VStack(spacing: 6) {
                Text(discovery?.name ?? "Add an account").font(.largeTitle.bold())
                Text(discovery == nil
                     ? "Sync your files from your own Keepbox server."
                     : "Sign in with your account on \(discovery!.publicUrl.host() ?? "this server").")
                    .foregroundStyle(.secondary)
                if let discovery, discovery.apiBaseUrl.scheme?.lowercased() != "https" {
                    Label("This connection isn’t encrypted (http). Anyone on this network could see your files and sign-in. Continue only on a network you trust.",
                          systemImage: "lock.open.fill")
                        .font(.callout)
                        .foregroundStyle(.orange)
                        .frame(maxWidth: 420)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if discovery == nil {
                VStack(alignment: .leading, spacing: 6) {
                    TextField("Server address", text: $address, prompt: Text("cloud.example.com"))
                        .textFieldStyle(.roundedBorder)
                        .controlSize(.large)
                        .onSubmit(findServer)
                    Text("The address you use for Keepbox in a browser.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(width: 340)
                Button(action: findServer) {
                    Text("Continue").frame(width: 120)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                .keyboardShortcut(.defaultAction)
                .disabled(address.trimmingCharacters(in: .whitespaces).isEmpty || busy)
            } else {
                Button(action: signIn) {
                    Label("Sign In with Browser", systemImage: "safari").frame(width: 220)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                .keyboardShortcut(.defaultAction)
                .disabled(busy)
                if let code {
                    Text("If asked, check that the page shows the code **\(code)**.")
                        .foregroundStyle(.secondary)
                }
                Button("Use Another Server") {
                    discovery = nil
                    code = nil
                    error = nil
                }
                .buttonStyle(.link)
                .disabled(busy)
            }

            if busy { ProgressView().controlSize(.small) }
            if let error {
                Label(error, systemImage: "exclamationmark.triangle.fill")
                    .foregroundStyle(.red)
            }
            Spacer()
        }
        .padding(40)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .navigationTitle("Add Account")
    }

    private func findServer() {
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                let found = try await ServerDiscovery.discover(address)
                // The token goes where the document says: only to the server asked (or https on a subdomain of it).
                let asked = try ServerDiscovery.candidates(for: address).first
                guard let asked, Self.sendsSignInTo(found, asked: asked) else {
                    self.error = "This server asks to send your sign-in to another address (\(found.apiBaseUrl.host() ?? "unknown")). Keepbox won’t."
                    return
                }
                discovery = found
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    /// Whether every address in the discovery document (where the token and sign-in go) is the
    /// server that was asked, or https on a subdomain of it. (https down to http is refused by
    /// `ServerDiscovery.discover` itself.)
    static func sendsSignInTo(_ d: Discovery, asked: URL) -> Bool {
        func ok(_ url: URL?) -> Bool {
            guard let url else { return true }
            guard let scheme = url.scheme?.lowercased(), let host = url.host()?.lowercased(),
                  let origin = asked.host()?.lowercased()
            else { return false }
            let secure = scheme == "https" || scheme == "wss"
            guard secure || scheme == "http" || scheme == "ws" else { return false }
            return host == origin || (secure && host.hasSuffix("." + origin))
        }
        return ok(d.apiBaseUrl) && ok(d.publicUrl) && ok(d.clientLoginUrl) && ok(d.realtimeUrl)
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
                // The browser window closes when the page sends it back to the app.
                _ = try? await webAuthentication.authenticate(
                    using: started.loginUrl,
                    callback: .customScheme(AppConfig.scheme),
                    preferredBrowserSession: .shared,
                    additionalHeaderFields: [:]
                )
                // Approved, refused, or closed early: the server knows which.
                guard case .approved(let token) = try await login.poll(started) else {
                    self.error = "Signing in wasn’t finished. Try again."
                    return
                }
                let account = try await accounts.add(discovery: discovery, token: token)
                self.discovery = nil
                self.code = nil
                self.address = ""
                done(account)
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

/// "Open Keepbox when you log in".
enum LoginItem {
    static func set(_ on: Bool) {
        let service = SMAppService.mainApp
        do {
            if on, service.status != .enabled { try service.register() }
            if !on, service.status == .enabled { try service.unregister() }
        } catch {
            // Not allowed (e.g. run from a build folder): the switch just doesn't stick.
        }
    }
}
