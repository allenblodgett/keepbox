import Foundation

/// Signing an app in through the browser (ADR-0033): the app never sees a
/// password, and whatever the server uses (password, two-step, single
/// sign-on, a directory) just works.
public struct ClientLogin: Sendable {
    public struct Started: Codable, Sendable {
        public var loginUrl: URL
        public var code: String
        public var pollToken: String
        public var pollUrl: URL
        public var expiresAt: Date
    }

    public enum Answer: Sendable, Equatable {
        case pending
        case approved(token: String)
    }

    let discovery: Discovery
    let session: URLSession

    public init(discovery: Discovery, session: URLSession = KeepboxClient.defaultSession) {
        self.discovery = discovery
        self.session = session
    }

    var client: KeepboxClient { KeepboxClient(apiBaseURL: discovery.apiBaseUrl, token: nil, session: session) }

    /// `returnURL` (the app's own URL scheme) is where the browser goes after the
    /// person answers, which closes the sign-in sheet.
    public func start(clientName: String, returnURL: URL?) async throws -> Started {
        struct Body: Encodable { var clientName: String; var returnUrl: String? }
        return try await client.send(
            "POST", "/auth/client-login",
            body: Body(clientName: String(clientName.prefix(100)), returnUrl: returnURL?.absoluteString),
            as: Started.self
        )
    }

    /// One look: still waiting, or approved (the token is handed over once).
    public func poll(_ started: Started) async throws -> Answer {
        var request = client.request("POST", "/auth/client-login/poll")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["pollToken": started.pollToken])
        let (data, response) = try await KeepboxClient.transport { try await session.data(for: request) }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        struct Approved: Decodable { var token: String; var instanceId: UUID }
        struct Ended: Decodable { var status: String }
        switch status {
        case 202:
            return .pending
        case 200:
            let approved = try KeepboxClient.decode(Approved.self, from: data)
            // The token must come from the installation we discovered (ADR-0002).
            guard approved.instanceId == discovery.instanceId else { throw KeepboxError.serverChanged }
            return .approved(token: approved.token)
        case 410:
            let ended = try? JSONDecoder().decode(Ended.self, from: data)
            throw ended?.status == "denied" ? KeepboxError.signInDenied : KeepboxError.signInExpired
        default:
            try KeepboxClient.check(response, data)
            throw KeepboxError.network("Unexpected answer \(status)")
        }
    }

    /// Polls until the person answers, the code expires, or the task is cancelled.
    public func waitForAnswer(_ started: Started, every interval: Duration = .seconds(2)) async throws -> String {
        while Date.now < started.expiresAt {
            try Task.checkCancellation()
            if case .approved(let token) = try await poll(started) { return token }
            try await Task.sleep(for: interval)
        }
        throw KeepboxError.signInExpired
    }
}
