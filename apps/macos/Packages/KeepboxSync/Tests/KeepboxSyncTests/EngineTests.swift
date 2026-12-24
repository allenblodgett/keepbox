import Foundation
import KeepboxCore
import Testing
@testable import KeepboxSync

/// Two "Macs" syncing one space through the local dev server (scripts/test-sync.sh
/// makes a throwaway user). Skipped without KEEPBOX_TEST_SERVER.
@Suite(.serialized, .enabled(if: ProcessInfo.processInfo.environment["KEEPBOX_TEST_SERVER"] != nil))
struct EngineTests {
    let env = ProcessInfo.processInfo.environment

    final class Mac {
        let folder: URL
        let trashed: URL
        let engine: OfflineEngine

        init(_ name: String, client: KeepboxClient, spaceId: UUID, rootId: UUID?) throws {
            let base = URL.temporaryDirectory.appending(path: "keepbox-sync-test-\(UUID().uuidString)")
            folder = base.appending(path: "Synced")
            trashed = base.appending(path: "Trash")
            try FileManager.default.createDirectory(at: trashed, withIntermediateDirectories: true)
            let trashed = trashed
            engine = OfflineEngine(
                root: folder, spaceId: spaceId, rootId: rootId, client: client,
                store: try SyncStore(file: base.appending(path: "state.sqlite")), deviceName: name, settleSeconds: 0,
                trash: { try FileManager.default.moveItem(at: $0, to: trashed.appending(path: UUID().uuidString + "-" + $0.lastPathComponent)) }
            )
        }

        @discardableResult
        func sync() async throws -> PassResult {
            var result = try await engine.pass()
            // A conflicted copy uploads on the following pass.
            if result.again {
                let next = try await engine.pass()
                result.done += next.done
                result.conflicts += next.conflicts
                result.failures = next.failures
            }
            #expect(result.failures.isEmpty, "\(result.failures)")
            return result
        }

        func write(_ path: String, _ text: String) throws {
            let url = folder.appending(path: path)
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data(text.utf8).write(to: url)
            // A different time than the last sync, as a real edit a moment later would have.
            try FileManager.default.setAttributes([.modificationDate: Date.now.addingTimeInterval(-5)], ofItemAtPath: url.path)
        }

        func read(_ path: String) -> String? {
            (try? Data(contentsOf: folder.appending(path: path))).map { String(decoding: $0, as: UTF8.self) }
        }

        func names(_ folderPath: String = "") -> [String] {
            ((try? FileManager.default.contentsOfDirectory(atPath: folder.appending(path: folderPath).path)) ?? []).sorted()
        }
    }

    func signIn() async throws -> KeepboxClient {
        let server = env["KEEPBOX_TEST_SERVER"]!
        let discovery = try await ServerDiscovery.discover(server)
        var request = URLRequest(url: discovery.apiBaseUrl.appending(path: "auth/login"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(discovery.publicUrl.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")), forHTTPHeaderField: "Origin")
        request.httpBody = try JSONEncoder().encode(["email": env["KEEPBOX_TEST_EMAIL"]!, "password": env["KEEPBOX_TEST_PASSWORD"]!])
        let (data, _) = try await URLSession.shared.data(for: request)
        struct Login: Decodable { var token: String }
        let token = try JSONDecoder().decode(Login.self, from: data).token
        return KeepboxClient(apiBaseURL: discovery.apiBaseUrl, token: token)
    }

    /// A folder made by another user (e.g. root, in Finder with a password):
    /// the pass stops at once with why, instead of downloading every file to fail.
    @Test func folderItCantWriteTo() async throws {
        let client = try await signIn()
        let space = try #require(try await client.spaces().first(where: \.isPersonal))
        let top = try await client.createFolder(name: "Sync test \(UUID().uuidString.prefix(8))", spaceId: space.id, parentId: nil)
        let mac = try Mac("Locked", client: client, spaceId: space.id, rootId: top.id)
        try FileManager.default.createDirectory(at: mac.folder, withIntermediateDirectories: true)
        try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: mac.folder.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: mac.folder.path) }
        do {
            _ = try await mac.engine.pass()
            Issue.record("The pass should have stopped")
        } catch SyncError.notWritable(let path) {
            #expect(path == mac.folder.path)
            #expect(SyncError.notWritable(path).localizedDescription.contains("Can’t write to “Synced”"))
        }
        // Writable again: it syncs.
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: mac.folder.path)
        try await mac.sync()
    }

    @Test func twoMacsStayInStep() async throws {
        let client = try await signIn()
        let space = try #require(try await client.spaces().first(where: \.isPersonal))
        // A folder of its own on the server, so test runs don't meet.
        let top = try await client.createFolder(name: "Sync test \(UUID().uuidString.prefix(8))", spaceId: space.id, parentId: nil)
        let docs = try await client.createFolder(name: "Docs", spaceId: space.id, parentId: top.id)
        let uploader = Uploader(client: client)
        let tmp = URL.temporaryDirectory.appending(path: "hello-\(UUID().uuidString).txt")
        try Data("Hello from the server".utf8).write(to: tmp)
        _ = try await uploader.upload(file: tmp, name: "hello.txt", to: .init(spaceId: space.id, parentId: docs.id))

        let a = try Mac("Mac A", client: client, spaceId: space.id, rootId: top.id)
        let b = try Mac("Mac B", client: client, spaceId: space.id, rootId: top.id)

        // 1. First sync brings the server's files down.
        try await a.sync()
        #expect(a.read("Docs/hello.txt") == "Hello from the server")

        // 2. New, edited and renamed on Mac A reach Mac B.
        try a.write("Notes/idea.md", "# An idea")
        try a.write("Docs/hello.txt", "Hello, edited on A")
        try await a.sync()
        try FileManager.default.moveItem(at: a.folder.appending(path: "Notes/idea.md"), to: a.folder.appending(path: "Notes/plan.md"))
        try await a.sync()
        try await b.sync()
        #expect(b.read("Notes/plan.md") == "# An idea")
        #expect(b.read("Docs/hello.txt") == "Hello, edited on A")
        #expect(b.names("Notes") == ["plan.md"])

        // 3. Both edit the same file: nothing is lost (a conflicted copy keeps Mac A's).
        try b.write("Docs/hello.txt", "B's version")
        try await b.sync()
        try a.write("Docs/hello.txt", "A's version")
        let result = try await a.sync()
        #expect(result.conflicts == 1)
        #expect(a.read("Docs/hello.txt") == "B's version")
        let copy = try #require(a.names("Docs").first { $0.contains("conflicted copy from Mac A") })
        #expect(a.read("Docs/\(copy)") == "A's version")
        try await b.sync()
        #expect(b.names("Docs").contains(copy))

        // 4. Deleted on Mac A: to Keepbox's trash, and to Mac B's Trash.
        try FileManager.default.removeItem(at: a.folder.appending(path: "Notes"))
        try await a.sync()
        try await b.sync()
        #expect(!b.names().contains("Notes"))
        #expect((try FileManager.default.contentsOfDirectory(atPath: b.trashed.path)).contains { $0.hasSuffix("Notes") })

        // 5. Renamed on the server (the web): the folder is renamed here, not copied.
        _ = try await client.rename(docs.id, to: "Papers")
        try await a.sync()
        #expect(a.names() == ["Papers"])
        #expect(a.read("Papers/hello.txt") == "B's version")

        // 6. Nothing left to do.
        let quiet = try await a.engine.pass()
        #expect(quiet.done == 0)

        try await client.trash(top.id)
    }
}
