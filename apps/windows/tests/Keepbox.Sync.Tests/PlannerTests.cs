using Keepbox.Sync;
using A = Keepbox.Sync.SyncAction;

namespace Keepbox.Sync.Tests;

/// <summary>The planner's decisions, case by case: the same cases as the Mac's (ADR-0042).</summary>
public class PlannerTests
{
    readonly Guid folderId = Guid.NewGuid();
    readonly Guid fileId = Guid.NewGuid();
    readonly Guid v1 = Guid.NewGuid();
    readonly Guid v2 = Guid.NewGuid();

    static RemoteItem Folder(Guid id, string name, Guid? parent = null) => new(id, parent, name, true);
    static RemoteItem File(Guid id, string name, Guid? parent, Guid version) => new(id, parent, name, false, version, Size: 10);

    static List<SyncAction> Plan(IEnumerable<RemoteItem> remote, IReadOnlyList<LocalItem> local, IReadOnlyList<BaseItem> @base, Guid? rootId = null) =>
        Planner.Plan(remote.ToDictionary(r => r.Id), rootId, local, @base);

    // A synced "Docs/a.txt".
    List<RemoteItem> SyncedRemote => [Folder(folderId, "Docs"), File(fileId, "a.txt", folderId, v1)];
    List<LocalItem> SyncedLocal => [new("Docs", true, FileId: 1), new("Docs/a.txt", false, 10, 100, 2)];
    List<BaseItem> SyncedBase => [new("Docs", folderId, true, FileId: 1), new("Docs/a.txt", fileId, false, v1, 10, 100, 2)];

    [Fact]
    public void FirstSyncDownloadsEverything() =>
        Assert.Equal([new A.CreateLocalFolder("Docs", folderId), new A.Download("Docs/a.txt", fileId)], Plan(SyncedRemote, [], []));

    [Fact]
    public void FirstSyncUploadsWhatsOnlyHere_FoldersFirst() =>
        Assert.Equal([new A.CreateRemoteFolder("New"), new A.Upload("New/b.txt", null)],
            Plan([], [new("New/b.txt", false, 3), new("New", true)], []));

    [Fact]
    public void FirstSyncWithBothSidesComparesInsteadOfCopying() =>
        Assert.Equal([new A.LinkFolder("Docs", folderId), new A.Compare("Docs/a.txt", fileId)],
            Plan(SyncedRemote, [new("Docs", true), new("Docs/a.txt", false, 10)], []));

    [Fact]
    public void NothingChangedNothingToDo() => Assert.Empty(Plan(SyncedRemote, SyncedLocal, SyncedBase));

    [Fact]
    public void EditsGoTheRightWay()
    {
        var remote = SyncedRemote;
        remote[1] = remote[1] with { VersionId = v2 };
        Assert.Equal([new A.Download("Docs/a.txt", fileId)], Plan(remote, SyncedLocal, SyncedBase));

        var local = SyncedLocal;
        local[1] = local[1] with { Mtime = 200 };
        Assert.Equal([new A.Upload("Docs/a.txt", fileId)], Plan(SyncedRemote, local, SyncedBase));

        // Both: compared (same bytes link, different bytes keep a conflicted copy).
        Assert.Equal([new A.Compare("Docs/a.txt", fileId)], Plan(remote, local, SyncedBase));
    }

    [Fact]
    public void RenamesFollowEachOther()
    {
        var remote = SyncedRemote;
        remote[1] = remote[1] with { Name = "b.txt" };
        Assert.Equal([new A.MoveLocal("Docs/a.txt", "Docs/b.txt", fileId)], Plan(remote, SyncedLocal, SyncedBase));

        // Renamed here: recognized by file id, not uploaded again.
        var local = SyncedLocal;
        local[1] = local[1] with { Path = "Docs/c.txt" };
        Assert.Equal([new A.MoveRemote(fileId, "Docs/c.txt")], Plan(SyncedRemote, local, SyncedBase));

        // Both: the server's name wins.
        Assert.Equal([new A.MoveLocal("Docs/c.txt", "Docs/b.txt", fileId)], Plan(remote, local, SyncedBase));
    }

    [Fact]
    public void ARenamedFolderMovesOnceNotItsContents()
    {
        var remote = SyncedRemote;
        remote[0] = remote[0] with { Name = "Papers" };
        Assert.Equal([new A.MoveLocal("Docs", "Papers", folderId)], Plan(remote, SyncedLocal, SyncedBase));
    }

    [Fact]
    public void AFolderRenamedHereMovesOnceOnTheServer() =>
        Assert.Equal([new A.MoveRemote(folderId, "Papers")],
            Plan(SyncedRemote, [new("Papers", true, FileId: 1), new("Papers/a.txt", false, 10, 100, 2)], SyncedBase));

    [Fact]
    public void AFileRenamedInsideAFolderRenamedOnTheServer()
    {
        var remote = SyncedRemote;
        remote[0] = remote[0] with { Name = "Papers" };
        remote[1] = remote[1] with { Name = "b.txt" };
        Assert.Equal([new A.MoveLocal("Docs", "Papers", folderId), new A.MoveLocal("Papers/a.txt", "Papers/b.txt", fileId)],
            Plan(remote, SyncedLocal, SyncedBase));
    }

    [Fact]
    public void DeletedOnTheServer()
    {
        // Unchanged here: to the Recycle Bin.
        Assert.Equal([new A.TrashLocal("Docs/a.txt")], Plan([SyncedRemote[0]], SyncedLocal, SyncedBase));

        // Changed here since: kept, and it goes up again as new.
        var local = SyncedLocal;
        local[1] = local[1] with { Mtime = 300 };
        Assert.Equal([new A.Forget("Docs/a.txt"), new A.Upload("Docs/a.txt", null)], Plan([SyncedRemote[0]], local, SyncedBase));
    }

    [Fact]
    public void AFolderDeletedOnTheServerGoesToTheBinWhole() =>
        Assert.Equal([new A.Forget("Docs/a.txt"), new A.TrashLocal("Docs")], Plan([], SyncedLocal, SyncedBase));

    [Fact]
    public void AFolderDeletedOnTheServerIsKeptForNewWorkInIt()
    {
        var actions = Plan([], [.. SyncedLocal, new("Docs/new.txt", false, 1)], SyncedBase);
        Assert.DoesNotContain(new A.TrashLocal("Docs"), actions);
        Assert.Contains(new A.CreateRemoteFolder("Docs"), actions);
        Assert.Contains(new A.Upload("Docs/new.txt", null), actions);
        Assert.Contains(new A.Upload("Docs/a.txt", null), actions);
    }

    [Fact]
    public void DeletedHere()
    {
        Assert.Equal([new A.TrashRemote(fileId, "Docs/a.txt")], Plan(SyncedRemote, [SyncedLocal[0]], SyncedBase));

        // But edited on the server meanwhile: the edit comes back.
        var remote = SyncedRemote;
        remote[1] = remote[1] with { VersionId = v2 };
        Assert.Equal([new A.Download("Docs/a.txt", fileId)], Plan(remote, [SyncedLocal[0]], SyncedBase));
    }

    [Fact]
    public void AFolderDeletedHereIsTrashedOnceOnTheServer() =>
        Assert.Equal([new A.Forget("Docs/a.txt"), new A.TrashRemote(folderId, "Docs")], Plan(SyncedRemote, [], SyncedBase));

    [Fact]
    public void AFolderSyncShowsOnlyWhatsInside()
    {
        Guid top = Guid.NewGuid(), inside = Guid.NewGuid(), outside = Guid.NewGuid();
        RemoteItem[] remote = [Folder(top, "Synced"), File(inside, "in.txt", top, v1), File(outside, "out.txt", null, v1)];
        Assert.Equal([new A.Download("in.txt", inside)], Plan(remote, [], [], top));
    }

    [Fact]
    public void PathsIgnoreCase() =>
        Assert.Equal([new A.LinkFolder("Docs", folderId), new A.Compare("Docs/a.txt", fileId)],
            Plan(SyncedRemote, [new("docs", true), new("docs/A.TXT", false, 10)], []));

    [Theory]
    [InlineData("C:")]
    [InlineData("..")]
    [InlineData(".")]
    [InlineData("CON")]
    [InlineData("con.txt")]
    [InlineData("LPT1")]
    [InlineData("a.")]
    [InlineData("a ")]
    [InlineData("x:stream")]
    [InlineData("a\\b")]
    [InlineData("a/b")]
    [InlineData("what?")]
    [InlineData("bell\u0007")]
    public void NamesWindowsCantHoldAreSkippedWithWhatsInside(string name)
    {
        Guid bad = Guid.NewGuid(), inside = Guid.NewGuid(), deeper = Guid.NewGuid(), fine = Guid.NewGuid();
        RemoteItem[] remote =
        [
            Folder(bad, name), Folder(inside, "Users", bad), File(deeper, "thesis.docx", inside, v1),
            File(fine, "ok.txt", null, v2),
        ];
        Assert.Equal([new A.Download("ok.txt", fine)], Plan(remote, [], []));
        var (path, reason) = Assert.Single(Planner.Unsyncable(remote.ToDictionary(r => r.Id), null));
        Assert.Equal(name, path);
        Assert.NotEmpty(reason);
        // A file with such a name, too.
        Assert.Empty(Plan([File(fileId, name, null, v1)], [], []));
    }

    [Theory]
    [InlineData("CONSOLE.txt")]
    [InlineData("COM10")]
    [InlineData(".hidden")]
    [InlineData("a.b.c")]
    [InlineData("Q1 plans")]
    public void OrdinaryNamesStillSync(string name) => Assert.Null(SafePaths.Unsyncable(name));

    [Fact]
    public void RenamedOnTheServerToANameWindowsCantHoldLeavesTheFolder()
    {
        // Gone as far as this PC can tell: the local copy goes to the Recycle Bin, the server keeps it.
        var remote = SyncedRemote;
        remote[1] = remote[1] with { Name = "a.txt:evil" };
        Assert.Equal([new A.TrashLocal("Docs/a.txt")], Plan(remote, SyncedLocal, SyncedBase));
    }
}
