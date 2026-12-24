import Foundation
import Testing
@testable import KeepboxCore

private let env = ProcessInfo.processInfo.environment

/// A signed-in client for a test user (password sign-in, as a browser would).
private func client(_ email: String, _ discovery: Discovery) async throws -> (KeepboxClient, User) {
    let anonymous = KeepboxClient(apiBaseURL: discovery.apiBaseUrl, token: nil)
    var request = anonymous.request("POST", "/auth/login")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONEncoder().encode(["email": email, "password": env["KEEPBOX_TEST_PASSWORD"]!])
    struct Result: Decodable { var token: String }
    let token = try JSONDecoder().decode(Result.self, from: try await anonymous.perform(request)).token
    let client = KeepboxClient(apiBaseURL: discovery.apiBaseUrl, token: token)
    return (client, try await client.me())
}

@Suite(.enabled(if: env["KEEPBOX_TEST_EMAIL2"] != nil), .serialized)
struct SharingAndComments {
    @Test func sharesWithPeopleAndLinksAndTalksInComments() async throws {
        let discovery = try await ServerDiscovery.discover(env["KEEPBOX_TEST_SERVER"]!)
        let (alice, aliceUser) = try await client(env["KEEPBOX_TEST_EMAIL"]!, discovery)
        let (bob, bobUser) = try await client(env["KEEPBOX_TEST_EMAIL2"]!, discovery)
        let space = try #require(try await alice.spaces().first(where: \.isPersonal))
        let folder = try await alice.createFolder(name: "Shared plans \(UUID().uuidString.prefix(4))", spaceId: space.id, parentId: nil)

        // ---- people ----
        let found = try await alice.findPrincipals(env["KEEPBOX_TEST_EMAIL2"]!)
        let bobPrincipal = try #require(found.first { $0.id == bobUser.id })
        try await alice.share(folder.id, with: bobPrincipal, role: .viewer)
        var entry = try #require(try await alice.access(to: folder.id).first { $0.principalId == bobUser.id.lower })
        #expect(entry.role == .viewer && entry.isDirectShare)
        #expect(try await bob.sharedWithMe().contains { $0.id == folder.id })
        // Sharing again changes the role.
        try await alice.share(folder.id, with: bobPrincipal, role: .editor)
        entry = try #require(try await alice.access(to: folder.id).first { $0.principalId == bobUser.id.lower })
        #expect(entry.role == .editor)

        // ---- comments with a mention ----
        try await alice.addComment(on: folder.id, body: "@{\(bobUser.id.lower)} can you check the budget?")
        let thread = try await bob.comments(on: folder.id)
        #expect(thread.comments.count == 1)
        #expect(thread.display(thread.comments[0]) == "@\(bobUser.displayName) can you check the budget?")
        #expect(try await bob.commentCounts([folder.id])[folder.id] == CommentCount(total: 1, unread: 1))
        try await bob.markCommentsRead(on: folder.id)
        #expect(try await bob.commentCounts([folder.id])[folder.id]?.unread == 0)
        let mentionable = try await bob.mentionable(on: folder.id, query: "")
        // Everyone who can see it, except yourself.
        #expect(mentionable.contains { $0.id == aliceUser.id })
        #expect(!mentionable.contains { $0.id == bobUser.id })
        let reply = try await bob.addComment(on: folder.id, body: "On it")
        #expect(reply.canDelete)
        try await bob.deleteComment(reply.id)
        #expect(try await alice.comments(on: folder.id).comments.count == 1)

        // ---- links ----
        let policy = try await alice.sharingPolicy()
        if policy.linksEnabled {
            let created = try await alice.createLink(for: folder.id, scope: .view, expiresAt: .now.addingTimeInterval(86_400), password: "open sesame")
            #expect(created.url.absoluteString.contains("/s/") || created.url.absoluteString.contains("/l/") || created.url.path.count > 3)
            #expect(created.link.hasPassword)
            #expect(try await alice.links(for: folder.id).map(\.id).contains(created.link.id))
            try await alice.revokeLink(created.link.id)
            #expect(try await alice.links(for: folder.id).isEmpty)
        }

        // ---- removing access ----
        try await alice.removeAccess(grant: try #require(entry.grantId))
        #expect(try await bob.sharedWithMe().contains { $0.id == folder.id } == false)
        try await alice.trash(folder.id)
    }
}
