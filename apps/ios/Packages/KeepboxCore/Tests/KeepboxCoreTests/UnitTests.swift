import Foundation
import Testing
@testable import KeepboxCore

@Suite struct ServerAddresses {
    @Test func addsHttpsAndTriesHttpOnlyForLocalHosts() throws {
        #expect(try ServerDiscovery.candidates(for: "cloud.example.com").map(\.absoluteString) == ["https://cloud.example.com"])
        #expect(try ServerDiscovery.candidates(for: " https://cloud.example.com/files?x=1 ").map(\.absoluteString) == ["https://cloud.example.com"])
        #expect(try ServerDiscovery.candidates(for: "localhost:3000").map(\.absoluteString) == ["https://localhost:3000", "http://localhost:3000"])
        #expect(try ServerDiscovery.candidates(for: "192.168.1.20").map(\.absoluteString) == ["https://192.168.1.20", "http://192.168.1.20"])
        // An explicit scheme is respected, and public hosts never fall back to http.
        #expect(try ServerDiscovery.candidates(for: "http://nas.local:8080").map(\.absoluteString) == ["http://nas.local:8080"])
        #expect(try ServerDiscovery.candidates(for: "8.8.8.8").count == 1)
        #expect(throws: KeepboxError.invalidServerAddress) { try ServerDiscovery.candidates(for: "not a server") }
        #expect(throws: KeepboxError.invalidServerAddress) { try ServerDiscovery.candidates(for: "ftp://x.example") }
    }

    @Test func knowsLocalNetworks() {
        for host in ["localhost", "nas.local", "10.0.0.2", "172.20.1.1", "192.168.0.10", "127.0.0.1", "100.100.1.1"] {
            #expect(ServerDiscovery.isLocal(host), "\(host)")
        }
        for host in ["example.com", "172.32.0.1", "8.8.8.8"] { #expect(!ServerDiscovery.isLocal(host), "\(host)") }
    }
}

@Suite struct PlainHTTPFallback {
    @Test func onlyWhenNothingSpeaksTLS() {
        for code: URLError.Code in [.cannotConnectToHost, .secureConnectionFailed, .timedOut, .networkConnectionLost] {
            #expect(ServerDiscovery.mayTryPlainHTTP(after: URLError(code)), "\(code)")
        }
        for code: URLError.Code in [.serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateHasUnknownRoot,
                                    .serverCertificateNotYetValid, .clientCertificateRejected, .clientCertificateRequired,
                                    .cannotFindHost, .notConnectedToInternet] {
            #expect(!ServerDiscovery.mayTryPlainHTTP(after: URLError(code)), "\(code)")
        }
        // A TLS failure that came with the server's certificate: someone speaks TLS there.
        let withTrust = URLError(.secureConnectionFailed, userInfo: [NSURLErrorFailingURLPeerTrustErrorKey: "trust"])
        #expect(!ServerDiscovery.mayTryPlainHTTP(after: withTrust))
    }
}

@Suite struct DiscoveryAddresses {
    @Test func onlyTheHostAskedOrHttpsSubdomains() {
        let https = URL(string: "https://cloud.example.com")!
        let http = URL(string: "http://nas.local:3000")!
        #expect(ServerDiscovery.trusted(URL(string: "https://cloud.example.com/api/v1"), asked: https))
        #expect(ServerDiscovery.trusted(URL(string: "https://api.cloud.example.com/v1"), asked: https))
        #expect(ServerDiscovery.trusted(URL(string: "wss://cloud.example.com/rt"), asked: https))
        #expect(ServerDiscovery.trusted(nil, asked: https))
        #expect(!ServerDiscovery.trusted(URL(string: "http://cloud.example.com/api/v1"), asked: https))
        #expect(!ServerDiscovery.trusted(URL(string: "ws://cloud.example.com/rt"), asked: https))
        #expect(!ServerDiscovery.trusted(URL(string: "https://evil.example/api"), asked: https))
        #expect(!ServerDiscovery.trusted(URL(string: "https://cloud.example.com.evil.example/api"), asked: https))
        #expect(!ServerDiscovery.trusted(URL(string: "ftp://cloud.example.com"), asked: https))
        #expect(ServerDiscovery.trusted(URL(string: "http://nas.local:3000/api/v1"), asked: http))
        #expect(ServerDiscovery.trusted(URL(string: "https://nas.local/api/v1"), asked: http))
        #expect(!ServerDiscovery.trusted(URL(string: "http://sub.nas.local/api/v1"), asked: http))
    }
}

@Suite struct SafeNames {
    @Test func neverLeavesTheFolder() throws {
        #expect(SafeFileName.make("..") == "file")
        #expect(SafeFileName.make(".", fallback: "abc") == "abc")
        #expect(SafeFileName.make("...") == "file")
        #expect(SafeFileName.make(nil, fallback: "id") == "id")
        #expect(SafeFileName.make("", fallback: "..") == "file")
        #expect(SafeFileName.make("../../Library/x") == ".._.._Library_x")
        #expect(SafeFileName.make("a\\b\u{0}c\nd") == "a_b_c_d")
        #expect(SafeFileName.make(".env") == ".env")
        #expect(SafeFileName.make("Report.pdf") == "Report.pdf")
        let long = String(repeating: "é", count: 300) + ".jpeg"
        let short = SafeFileName.make(long)
        #expect(short.utf8.count <= SafeFileName.maxBytes)
        #expect(short.hasSuffix(".jpeg"))
        let folder = URL.temporaryDirectory.appending(path: "x", directoryHint: .isDirectory)
        for name in ["..", ".", "../y", "/etc/passwd", "a/../../b"] {
            let url = try SafeFileName.url(for: name, in: folder)
            #expect(SafeFileName.isInside(url, folder), "\(name)")
        }
        #expect(!SafeFileName.isInside(folder.appending(path: ".."), folder))
    }
}

@Suite struct Decoding {
    @Test func readsTheApiTimestamps() throws {
        let json = #"""
        {"id":"01a1fa68-120f-766c-ab82-ee24ef1e167e","spaceId":"01a1fa68-0fb1-77b5-8377-57a72af8fee6","parentId":null,
         "kind":"file","name":"Report.PDF","size":70,"mimeType":"application/pdf","currentVersionId":null,
         "createdAt":"2026-11-20T19:21:26.791Z","updatedAt":"2026-11-20T19:21:26Z","trashedAt":null}
        """#
        let node = try JSON.decoder.decode(FileNode.self, from: Data(json.utf8))
        #expect(node.kind == .file && node.fileExtension == "pdf" && node.parentId == nil)
        #expect(node.createdAt.timeIntervalSince1970 == 1_795_202_486.791)
    }

    @Test func buildsApiUrls() {
        let client = KeepboxClient(apiBaseURL: URL(string: "https://c.example/api/v1/")!, token: nil)
        #expect(client.url("/files", query: ["spaceId": "s", "parentId": nil]).absoluteString == "https://c.example/api/v1/files?spaceId=s")
        #expect(client.url("/files/search", query: ["q": "a&b c"]).absoluteString == "https://c.example/api/v1/files/search?q=a%26b%20c")
    }
}

@Suite(.serialized) @MainActor struct Migration {
    @Test func movesAccountsToSharedStorageOnce() throws {
        let oldKeychain = Keychain(service: "cloud.tests.old.\(UUID())")
        let newKeychain = Keychain(service: "cloud.tests.new.\(UUID())")
        let oldDefaults = UserDefaults(suiteName: "cloud.tests.old.\(UUID())")!
        let newDefaults = UserDefaults(suiteName: "cloud.tests.new.\(UUID())")!
        let discovery = Discovery(
            instanceId: UUID(), name: "Home", publicUrl: URL(string: "https://c.example")!,
            apiBaseUrl: URL(string: "https://c.example/api/v1")!, apiVersions: ["v1"], serverVersion: "1", authMethods: []
        )
        let account = Account(discovery: discovery, user: User(id: UUID(), email: "a@example.com", displayName: "A", isAdmin: false))
        try oldKeychain.set("token-1", for: account.id)
        oldDefaults.set(try JSONEncoder().encode([account]), forKey: "cloud.accounts")
        oldDefaults.set(account.id, forKey: "cloud.currentAccount")

        AccountStore.migrate(from: oldKeychain, defaults: oldDefaults, to: newKeychain, defaults: newDefaults)
        let store = AccountStore(keychain: newKeychain, defaults: newDefaults)
        #expect(store.accounts == [account])
        #expect(store.current == account)
        #expect(newKeychain.get(account.id) == "token-1")
        #expect(oldKeychain.get(account.id) == nil)
        #expect(oldDefaults.data(forKey: "cloud.accounts") == nil)
        // Running again changes nothing.
        AccountStore.migrate(from: oldKeychain, defaults: oldDefaults, to: newKeychain, defaults: newDefaults)
        #expect(AccountStore(keychain: newKeychain, defaults: newDefaults).accounts == [account])
        newKeychain.remove(account.id)
    }
}
