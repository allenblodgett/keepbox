import Foundation

/// The Keepbox API (`/api/v1`) as one signed-in account, or anonymously.
/// Errors arrive as `KeepboxError`, with the server's own wording.
public struct KeepboxClient: Sendable {
    public let apiBaseURL: URL
    let token: String?
    let session: URLSession

    /// Bearer tokens only: no cookies stored or sent (cookies are the web app's,
    /// and the server treats cookie requests without an Origin as cross-site).
    public static let defaultSession: URLSession = {
        let configuration = URLSessionConfiguration.default
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.waitsForConnectivity = false
        #if os(macOS)
        configuration.httpAdditionalHeaders = ["User-Agent": "Keepbox-macOS/1 (KeepboxCore)"]
        #else
        configuration.httpAdditionalHeaders = ["User-Agent": "Keepbox-iOS/1 (KeepboxCore)"]
        #endif
        return URLSession(configuration: configuration)
    }()

    public init(apiBaseURL: URL, token: String?, session: URLSession = KeepboxClient.defaultSession) {
        self.apiBaseURL = apiBaseURL
        self.token = token
        self.session = session
    }

    /// `path` like "/files"; query items are added and encoded.
    public func url(_ path: String, query: [String: String?] = [:]) -> URL {
        var components = URLComponents(url: apiBaseURL, resolvingAgainstBaseURL: false)!
        components.path = components.path.trimmingSuffix("/") + path
        let items = query.compactMap { key, value in value.map { URLQueryItem(name: key, value: $0) } }
        if !items.isEmpty { components.queryItems = items.sorted { $0.name < $1.name } }
        return components.url!
    }

    func request(_ method: String, _ path: String, query: [String: String?] = [:]) -> URLRequest {
        var request = URLRequest(url: url(path, query: query))
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        return request
    }

    /// Sends JSON (if any) and decodes the JSON answer.
    public func send<Response: Decodable>(
        _ method: String,
        _ path: String,
        query: [String: String?] = [:],
        body: (any Encodable)? = nil,
        as type: Response.Type = Response.self
    ) async throws -> Response {
        let data = try await sendRaw(method, path, query: query, body: body)
        return try Self.decode(Response.self, from: data)
    }

    /// For answers without a body (204).
    public func send(_ method: String, _ path: String, query: [String: String?] = [:], body: (any Encodable)? = nil) async throws {
        _ = try await sendRaw(method, path, query: query, body: body)
    }

    func sendRaw(_ method: String, _ path: String, query: [String: String?] = [:], body: (any Encodable)? = nil) async throws -> Data {
        var request = request(method, path, query: query)
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSON.encoder.encode(body)
        }
        return try await perform(request)
    }

    func perform(_ request: URLRequest) async throws -> Data {
        let (data, response) = try await Self.transport { try await session.data(for: request) }
        try Self.check(response, data)
        return data
    }

    static func transport<T>(_ work: () async throws -> T) async throws -> T {
        do {
            return try await work()
        } catch let error as URLError {
            switch error.code {
            case .cancelled: throw KeepboxError.cancelled
            case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed: throw KeepboxError.offline
            default: throw KeepboxError.network(error.localizedDescription)
            }
        } catch is CancellationError {
            throw KeepboxError.cancelled
        }
    }

    static func check(_ response: URLResponse, _ data: Data) throws {
        guard let http = response as? HTTPURLResponse else { throw KeepboxError.network("No HTTP response") }
        guard (200..<300).contains(http.statusCode) else {
            if http.statusCode == 401 { throw KeepboxError.unauthorized }
            let problem = try? JSONDecoder().decode(Problem.self, from: data)
            throw KeepboxError.http(
                status: http.statusCode,
                title: problem?.title ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode).capitalized
            )
        }
    }

    static func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try JSON.decoder.decode(T.self, from: data)
        } catch {
            throw KeepboxError.decoding(String(describing: error).prefix(200).description)
        }
    }
}

extension String {
    func trimmingSuffix(_ suffix: String) -> String {
        hasSuffix(suffix) ? String(dropLast(suffix.count)) : self
    }
}
