import Foundation
import Testing
@testable import KeepboxSync

/// Server names and the paths built from them stay inside the synced folder.
struct SafePathsTests {
    @Test(arguments: ["..", ".", "", "a/b", "../../Library/LaunchAgents", "bell\u{7}", "nul\u{0}"])
    func namesAMacCantHoldAreSkippedWithWhatsInside(_ name: String) {
        let bad = UUID(), inside = UUID(), fine = UUID()
        let remote: [UUID: RemoteItem] = [
            bad: RemoteItem(id: bad, parentId: nil, name: name, isFolder: true),
            inside: RemoteItem(id: inside, parentId: bad, name: "x.plist", isFolder: false, versionId: UUID(), size: 1),
            fine: RemoteItem(id: fine, parentId: nil, name: "ok.txt", isFolder: false, versionId: UUID(), size: 1),
        ]
        #expect(Planner.remotePaths(remote, rootId: nil) == [fine: "ok.txt"])
        #expect(Planner.unsyncable(remote, rootId: nil).map(\.path) == [name])
        #expect(Planner.plan(remote: remote, rootId: nil, local: [], base: []) == [.download(path: "ok.txt", nodeId: fine)])
    }

    @Test(arguments: ["a:b", ".hidden", "CON", "a.", "Q1: plans"])
    func ordinaryMacNamesStillSync(_ name: String) {
        #expect(SafePaths.unsyncable(name) == nil)
    }

    @Test(arguments: ["..", ".", "", "a/../../x", "../x", "a//b", "/etc/passwd", "a/"])
    func pathsLeavingTheFolderAreRefused(_ path: String) {
        let root = URL.temporaryDirectory.appending(path: "keepbox-safe-\(UUID().uuidString)")
        #expect(throws: SyncError.self) { try SafePaths.resolve(path, in: root) }
    }

    @Test func ordinaryPathsResolveInside() throws {
        let root = URL.temporaryDirectory.appending(path: "keepbox-safe-\(UUID().uuidString)")
        #expect(try SafePaths.resolve("Docs/a.txt", in: root).path == root.appending(path: "Docs/a.txt").path)
    }

    @Test func nothingGoesThroughALinkInTheFolder() throws {
        let base = URL.temporaryDirectory.appending(path: "keepbox-safe-\(UUID().uuidString)")
        let root = base.appending(path: "Synced"), outside = base.appending(path: "Elsewhere")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: outside, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: base) }
        try FileManager.default.createSymbolicLink(at: root.appending(path: "Projects"), withDestinationURL: outside)
        #expect(throws: SyncError.self) { try SafePaths.resolve("Projects/plan.md", in: root) }
        #expect(throws: SyncError.self) { try SafePaths.resolve("Projects/a/b.md", in: root) }
        // The link itself can still be named (to trash it), just not gone through.
        #expect(try SafePaths.resolve("Projects", in: root).lastPathComponent == "Projects")
    }
}
