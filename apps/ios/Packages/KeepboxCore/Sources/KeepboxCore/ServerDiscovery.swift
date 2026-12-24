import Foundation

/// Finding an installation from what a person types (CLOUD-58).
public enum ServerDiscovery {
    /// "cloud.example.com", "https://cloud.example.com/files", "localhost:3000" → candidate origins.
    /// https first; plain http only for this device's own network (local development, a LAN box).
    public static func candidates(for input: String) throws -> [URL] {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains(" ") else { throw KeepboxError.invalidServerAddress }
        let withScheme = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
        guard var components = URLComponents(string: withScheme),
              let scheme = components.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = components.host, !host.isEmpty
        else { throw KeepboxError.invalidServerAddress }
        components.path = ""
        components.query = nil
        components.fragment = nil
        components.user = nil
        components.password = nil
        let given = components.url!
        if trimmed.contains("://") { return [given] }
        guard isLocal(host) else { return [given] }
        components.scheme = "http"
        return [given, components.url!]
    }

    /// Hosts where plain http is reasonable to try.
    public static func isLocal(_ host: String) -> Bool {
        let h = host.lowercased()
        if h == "localhost" || h.hasSuffix(".local") || h.hasSuffix(".localhost") || h == "::1" { return true }
        let parts = h.split(separator: ".").compactMap { Int($0) }
        guard parts.count == 4 else { return false }
        return parts[0] == 10 || parts[0] == 127 || (parts[0] == 192 && parts[1] == 168)
            || (parts[0] == 172 && (16...31).contains(parts[1])) || (parts[0] == 100 && (64...127).contains(parts[1]))
    }

    /// Asks each candidate for its discovery document; the first Keepbox server wins.
    /// Plain http is only tried after https found nothing listening with TLS at all;
    /// any certificate or TLS problem stops there (it could be someone in between).
    public static func discover(_ input: String, session: URLSession = KeepboxClient.defaultSession) async throws -> Discovery {
        var lastError: KeepboxError = .notAKeepboxServer
        for origin in try candidates(for: input) {
            let url = origin.appending(path: ".well-known/cloud-configuration")
            var request = URLRequest(url: url, timeoutInterval: 15)
            request.setValue("application/json", forHTTPHeaderField: "Accept")
            let data: Data
            let response: URLResponse
            do {
                (data, response) = try await session.data(for: request)
            } catch let error as URLError {
                if error.code == .cancelled { throw KeepboxError.cancelled }
                lastError = describe(error)
                if origin.scheme == "https" && !mayTryPlainHTTP(after: error) { throw lastError }
                continue
            } catch is CancellationError {
                throw KeepboxError.cancelled
            }
            guard (response as? HTTPURLResponse)?.statusCode == 200,
                  let discovery = try? JSON.decoder.decode(Discovery.self, from: data)
            else { lastError = .notAKeepboxServer; continue }
            guard discovery.apiVersions.contains("v1") else { throw KeepboxError.unsupportedServer(discovery.serverVersion) }
            // The token and sign-in go where the document says: only to the host asked, or https
            // on a subdomain of it, and never from https down to http. Checked before any token exists.
            guard trusted(discovery, asked: origin) else {
                throw KeepboxError.network(
                    "This server asks to send your sign-in to another address (\(discovery.apiBaseUrl.host() ?? "unknown")). Keepbox won’t."
                )
            }
            return discovery
        }
        throw lastError
    }

    /// Whether https failing this way means there's simply no TLS server there
    /// (refused, closed, timed out, not speaking TLS), so plain http may be tried.
    /// Never after a certificate problem: a server that showed a certificate speaks TLS.
    public static func mayTryPlainHTTP(after error: URLError) -> Bool {
        if error.userInfo[NSURLErrorFailingURLPeerTrustErrorKey] != nil { return false }
        switch error.code {
        case .cannotConnectToHost, .networkConnectionLost, .timedOut, .secureConnectionFailed: return true
        default: return false // certificate errors, client certificates, unknown host, offline…
        }
    }

    /// Whether every address in a discovery document is the host that was asked (`origin`),
    /// or https/wss on a subdomain of it, and none goes from https down to http.
    public static func trusted(_ discovery: Discovery, asked origin: URL) -> Bool {
        trusted(discovery.apiBaseUrl, asked: origin) && trusted(discovery.publicUrl, asked: origin)
            && trusted(discovery.clientLoginUrl, asked: origin) && trusted(discovery.realtimeUrl, asked: origin)
    }

    static func trusted(_ advertised: URL?, asked origin: URL) -> Bool {
        guard let advertised else { return true }
        guard let scheme = advertised.scheme?.lowercased(), let host = advertised.host()?.lowercased(),
              let asked = origin.host()?.lowercased(), !host.isEmpty
        else { return false }
        let secure = scheme == "https" || scheme == "wss"
        guard secure || scheme == "http" || scheme == "ws" else { return false }
        if origin.scheme?.lowercased() == "https" && !secure { return false }
        return host == asked || (secure && host.hasSuffix("." + asked))
    }

    /// Whether the app would talk to this server without encryption (http to
    /// anything but this device itself): the sign-in screen says so and asks first.
    public static func isUnencrypted(_ discovery: Discovery) -> Bool {
        guard discovery.apiBaseUrl.scheme?.lowercased() != "https" else { return false }
        let host = (discovery.apiBaseUrl.host() ?? "").lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        return !(host == "localhost" || host.hasSuffix(".localhost") || host == "::1" || host.hasPrefix("127."))
    }

    private static func describe(_ error: URLError) -> KeepboxError {
        switch error.code {
        case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed: .offline
        default: .network(error.localizedDescription)
        }
    }
}
