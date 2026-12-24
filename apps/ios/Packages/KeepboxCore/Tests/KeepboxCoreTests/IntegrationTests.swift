import Foundation
import Testing
@testable import KeepboxCore

/// Against a real server: run through `scripts/test-core.sh` (skipped otherwise).
private let env = ProcessInfo.processInfo.environment
private let configured = env["KEEPBOX_TEST_SERVER"] != nil

/// Approves a client login the way a person does in the browser.
private func approve(_ started: ClientLogin.Started, on discovery: Discovery) async throws {
    let api = KeepboxClient(apiBaseURL: discovery.apiBaseUrl, token: nil)
    struct Login: Encodable { var email: String; var password: String }
    struct Result: Decodable { var token: String }
    var request = api.request("POST", "/auth/login")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONEncoder().encode(Login(email: env["KEEPBOX_TEST_EMAIL"]!, password: env["KEEPBOX_TEST_PASSWORD"]!))
    let browser = try JSONDecoder().decode(Result.self, from: try await api.perform(request)).token
    let flow = URLComponents(url: started.loginUrl, resolvingAgainstBaseURL: false)!.queryItems!.first { $0.name == "flow" }!.value!
    try await KeepboxClient(apiBaseURL: discovery.apiBaseUrl, token: browser).send("POST", "/auth/client-login/\(flow)/approve")
}

@Suite(.enabled(if: configured), .serialized) @MainActor
struct AgainstTheServer {
    let keychain = Keychain(service: "cloud.tests.\(UUID().uuidString)")
    let defaults = UserDefaults(suiteName: "cloud.tests.\(UUID().uuidString)")!

    @Test func signsInThroughTheBrowserFlowAndWorksWithFiles() async throws {
        // Typed like a person would: no scheme; https fails on localhost, http answers.
        let discovery = try await ServerDiscovery.discover(env["KEEPBOX_TEST_SERVER"]!)
        #expect(discovery.apiVersions.contains("v1"))

        let login = ClientLogin(discovery: discovery)
        let started = try await login.start(clientName: "KeepboxCore tests", returnURL: URL(string: "com.allenjblodgett.keepbox.files:/signed-in"))
        #expect(try await login.poll(started) == .pending)
        try await approve(started, on: discovery)
        let token = try await login.waitForAnswer(started, every: .milliseconds(200))
        // Handed over once.
        await #expect(throws: KeepboxError.signInExpired) { try await login.poll(started) }

        let store = AccountStore(keychain: keychain, defaults: defaults)
        let account = try await store.add(discovery: discovery, token: token)
        #expect(account.email == env["KEEPBOX_TEST_EMAIL"])
        #expect(store.current == account)
        // Survives a restart (accounts in defaults, token in the Keychain).
        #expect(AccountStore(keychain: keychain, defaults: defaults).accounts == [account])

        let client = try #require(store.client(for: account))
        let personal = try #require(try await client.spaces().first(where: \.isPersonal))
        let folder = try await client.createFolder(name: "iOS test", spaceId: personal.id, parentId: nil)

        // A small file in one request, a large one in resumable parts.
        let uploader = Uploader(client: client)
        let small = FileManager.default.temporaryDirectory.appending(path: "small-\(UUID()).txt")
        try Data("hello from iOS".utf8).write(to: small)
        let smallId = try #require(try await uploader.upload(file: small, name: "hello.txt", to: .init(spaceId: personal.id, parentId: folder.id), contentType: "text/plain"))
        let big = FileManager.default.temporaryDirectory.appending(path: "big-\(UUID()).bin")
        let bigData = Data((0..<(9 * 1024 * 1024 + 123)).map { UInt8($0 % 251) })
        try bigData.write(to: big)
        let fractions = Fractions()
        let bigId = try #require(try await uploader.upload(file: big, name: "big.bin", to: .init(spaceId: personal.id, parentId: folder.id)) { fractions.add($0) })
        #expect(fractions.values.count >= 2 && fractions.values.last == 1)

        let listed = try await client.list(spaceId: personal.id, folderId: folder.id)
        #expect(Set(listed.map(\.name)) == ["hello.txt", "big.bin"])
        #expect(try Data(contentsOf: try await client.download(bigId)) == bigData)
        #expect(String(decoding: try Data(contentsOf: try await client.download(smallId)), as: UTF8.self) == "hello from iOS")

        #expect(try await client.search("hello").map(\.id).contains(smallId))
        let renamed = try await client.rename(smallId, to: "greeting.txt")
        #expect(renamed.name == "greeting.txt")
        #expect(try await client.info(smallId).ancestors.map(\.name) == ["iOS test"])
        try await client.trash(folder.id)
        #expect(try await client.list(spaceId: personal.id, folderId: nil).contains { $0.id == folder.id } == false)

        // Unzipping on the server: a folder beside the archive, filled as it goes.
        let work = FileManager.default.temporaryDirectory.appending(path: "zip-\(UUID())", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: work.appending(path: "Trip/day1"), withIntermediateDirectories: true)
        try Data("a".utf8).write(to: work.appending(path: "Trip/notes.txt"))
        try Data("b".utf8).write(to: work.appending(path: "Trip/day1/photo.txt"))
        let zip = Process()
        zip.executableURL = URL(fileURLWithPath: "/usr/bin/zip")
        zip.currentDirectoryURL = work
        zip.arguments = ["-qr", "Trip.zip", "Trip"]
        try zip.run()
        zip.waitUntilExit()
        let archiveId = try #require(try await uploader.upload(file: work.appending(path: "Trip.zip"), name: "Trip.zip", to: .init(spaceId: personal.id, parentId: nil)))
        var job = try await client.extract(archiveId)
        while !job.isFinished {
            try await Task.sleep(for: .milliseconds(300))
            job = try await client.extractJob(job.id)
        }
        #expect(job.status == .done && job.fraction == 1)
        let target = try #require(job.targetId)
        let unpacked = try await client.list(spaceId: personal.id, folderId: target)
        let inner = try #require(unpacked.first { $0.name == "Trip" } ?? unpacked.first)
        let names = inner.isFolder ? try await client.list(spaceId: personal.id, folderId: inner.id).map(\.name) : unpacked.map(\.name)
        #expect(Set(names) == ["notes.txt", "day1"])

        // Errors carry the server's wording.
        await #expect(throws: KeepboxError.http(status: 404, title: "Not Found")) { try await client.info(UUID()) }

        // Signing out ends the session on the server too.
        await store.remove(account)
        #expect(store.accounts.isEmpty)
        await #expect(throws: KeepboxError.unauthorized) { try await client.spaces() }
    }
}

/// Collects progress callbacks from any thread.
final class Fractions: @unchecked Sendable {
    private let lock = NSLock()
    private var list: [Double] = []
    func add(_ value: Double) { lock.withLock { list.append(value) } }
    var values: [Double] { lock.withLock { list } }
}
