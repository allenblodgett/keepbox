import Foundation
import Testing
@testable import KeepboxSync

/// The planner's decisions, case by case (ADR-0042).
struct PlannerTests {
    let root: UUID? = nil
    let folderId = UUID()
    let fileId = UUID()
    let v1 = UUID()
    let v2 = UUID()

    func folder(_ id: UUID, _ name: String, in parent: UUID? = nil) -> RemoteItem {
        RemoteItem(id: id, parentId: parent, name: name, isFolder: true)
    }

    func file(_ id: UUID, _ name: String, in parent: UUID? = nil, version: UUID) -> RemoteItem {
        RemoteItem(id: id, parentId: parent, name: name, isFolder: false, versionId: version, size: 10)
    }

    func plan(_ remote: [RemoteItem], _ local: [LocalItem], _ base: [BaseItem], rootId: UUID? = nil) -> [SyncAction] {
        Planner.plan(remote: Dictionary(uniqueKeysWithValues: remote.map { ($0.id, $0) }), rootId: rootId, local: local, base: base)
    }

    // A synced "Docs/a.txt".
    var syncedRemote: [RemoteItem] { [folder(folderId, "Docs"), file(fileId, "a.txt", in: folderId, version: v1)] }
    var syncedLocal: [LocalItem] {
        [LocalItem(path: "Docs", isFolder: true, inode: 1), LocalItem(path: "Docs/a.txt", isFolder: false, size: 10, mtime: 100, inode: 2)]
    }
    var syncedBase: [BaseItem] {
        [BaseItem(path: "Docs", nodeId: folderId, isFolder: true, inode: 1),
         BaseItem(path: "Docs/a.txt", nodeId: fileId, isFolder: false, versionId: v1, size: 10, mtime: 100, inode: 2)]
    }

    @Test func firstSyncDownloadsEverything() {
        #expect(plan(syncedRemote, [], []) == [
            .createLocalFolder(path: "Docs", nodeId: folderId),
            .download(path: "Docs/a.txt", nodeId: fileId),
        ])
    }

    @Test func firstSyncUploadsWhatsOnlyHere_foldersFirst() {
        let local = [LocalItem(path: "New/b.txt", isFolder: false, size: 3), LocalItem(path: "New", isFolder: true)]
        #expect(plan([], local, []) == [.createRemoteFolder(path: "New"), .upload(path: "New/b.txt", nodeId: nil)])
    }

    @Test func firstSyncWithBothSidesComparesInsteadOfCopying() {
        let local = [LocalItem(path: "Docs", isFolder: true), LocalItem(path: "Docs/a.txt", isFolder: false, size: 10)]
        #expect(plan(syncedRemote, local, []) == [
            .linkFolder(path: "Docs", nodeId: folderId),
            .compare(path: "Docs/a.txt", nodeId: fileId),
        ])
    }

    @Test func nothingChangedNothingToDo() {
        #expect(plan(syncedRemote, syncedLocal, syncedBase) == [])
    }

    @Test func editsGoTheRightWay() {
        var remote = syncedRemote
        remote[1].versionId = v2
        #expect(plan(remote, syncedLocal, syncedBase) == [.download(path: "Docs/a.txt", nodeId: fileId)])

        var local = syncedLocal
        local[1].mtime = 200
        #expect(plan(syncedRemote, local, syncedBase) == [.upload(path: "Docs/a.txt", nodeId: fileId)])

        // Both: compared (same bytes link, different bytes keep a conflicted copy).
        #expect(plan(remote, local, syncedBase) == [.compare(path: "Docs/a.txt", nodeId: fileId)])
    }

    @Test func renamesFollowEachOther() {
        var remote = syncedRemote
        remote[1].name = "b.txt"
        #expect(plan(remote, syncedLocal, syncedBase) == [.moveLocal(from: "Docs/a.txt", to: "Docs/b.txt", nodeId: fileId)])

        // Renamed here: recognized by inode, not uploaded again.
        var local = syncedLocal
        local[1].path = "Docs/c.txt"
        #expect(plan(syncedRemote, local, syncedBase) == [.moveRemote(nodeId: fileId, to: "Docs/c.txt")])

        // Both: the server's name wins.
        #expect(plan(remote, local, syncedBase) == [.moveLocal(from: "Docs/c.txt", to: "Docs/b.txt", nodeId: fileId)])
    }

    @Test func aRenamedFolderMovesOnceNotItsContents() {
        var remote = syncedRemote
        remote[0].name = "Papers"
        #expect(plan(remote, syncedLocal, syncedBase) == [.moveLocal(from: "Docs", to: "Papers", nodeId: folderId)])
    }

    @Test func aFolderRenamedHereMovesOnceOnTheServer() {
        let local = [LocalItem(path: "Papers", isFolder: true, inode: 1),
                     LocalItem(path: "Papers/a.txt", isFolder: false, size: 10, mtime: 100, inode: 2)]
        #expect(plan(syncedRemote, local, syncedBase) == [.moveRemote(nodeId: folderId, to: "Papers")])
    }

    @Test func aFileRenamedInsideAFolderRenamedOnTheServer() {
        var remote = syncedRemote
        remote[0].name = "Papers"
        remote[1].name = "b.txt"
        #expect(plan(remote, syncedLocal, syncedBase) == [
            .moveLocal(from: "Docs", to: "Papers", nodeId: folderId),
            .moveLocal(from: "Papers/a.txt", to: "Papers/b.txt", nodeId: fileId),
        ])
    }

    @Test func deletedOnTheServer() {
        // Unchanged here: to the Mac's Trash.
        #expect(plan([syncedRemote[0]], syncedLocal, syncedBase) == [.trashLocal(path: "Docs/a.txt")])

        // Changed here since: kept, and it goes up again as new.
        var local = syncedLocal
        local[1].mtime = 300
        #expect(plan([syncedRemote[0]], local, syncedBase) == [
            .forget(path: "Docs/a.txt"),
            .upload(path: "Docs/a.txt", nodeId: nil),
        ])
    }

    @Test func aFolderDeletedOnTheServerGoesToTheTrashWhole() {
        #expect(plan([], syncedLocal, syncedBase) == [.forget(path: "Docs/a.txt"), .trashLocal(path: "Docs")])
    }

    @Test func aFolderDeletedOnTheServerIsKeptForNewWorkInIt() {
        let local = syncedLocal + [LocalItem(path: "Docs/new.txt", isFolder: false, size: 1)]
        let actions = plan([], local, syncedBase)
        #expect(!actions.contains(.trashLocal(path: "Docs")))
        #expect(actions.contains(.createRemoteFolder(path: "Docs")))
        #expect(actions.contains(.upload(path: "Docs/new.txt", nodeId: nil)))
        #expect(actions.contains(.upload(path: "Docs/a.txt", nodeId: nil)))
    }

    @Test func deletedHere() {
        // To Keepbox's trash.
        #expect(plan(syncedRemote, [syncedLocal[0]], syncedBase) == [.trashRemote(nodeId: fileId, path: "Docs/a.txt")])

        // But edited on the server meanwhile: the edit comes back.
        var remote = syncedRemote
        remote[1].versionId = v2
        #expect(plan(remote, [syncedLocal[0]], syncedBase) == [.download(path: "Docs/a.txt", nodeId: fileId)])
    }

    @Test func aFolderDeletedHereIsTrashedOnceOnTheServer() {
        #expect(plan(syncedRemote, [], syncedBase) == [.forget(path: "Docs/a.txt"), .trashRemote(nodeId: folderId, path: "Docs")])
    }

    @Test func aFolderSyncShowsOnlyWhatsInside() {
        let top = UUID(), inside = UUID(), outside = UUID()
        let remote = [
            folder(top, "Synced"),
            file(inside, "in.txt", in: top, version: v1),
            file(outside, "out.txt", version: v1),
        ]
        #expect(plan(remote, [], [], rootId: top) == [.download(path: "in.txt", nodeId: inside)])
    }

    @Test func pathsIgnoreCase() {
        let local = [LocalItem(path: "docs", isFolder: true), LocalItem(path: "docs/A.TXT", isFolder: false, size: 10)]
        #expect(plan(syncedRemote, local, []) == [
            .linkFolder(path: "Docs", nodeId: folderId),
            .compare(path: "Docs/a.txt", nodeId: fileId),
        ])
    }
}
