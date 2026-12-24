using Microsoft.Extensions.Time.Testing;
using Keepbox.Core;
using Keepbox.Sync;

namespace Keepbox.Sync.Tests;

public sealed class TargetsTests : IDisposable
{
    readonly string file = Path.Combine(Path.GetTempPath(), $"keepbox-targets-{Guid.NewGuid():N}.json");

    public void Dispose() => File.Delete(file);

    static SyncTarget Target(string account, Guid space, Guid? root, string path, string? rootPath = null) =>
        new(Guid.NewGuid(), account, space, "Personal", root, rootPath, SyncMode.OnDemand, path);

    [Fact]
    public void TargetsAreSavedAndCheckedForOverlaps()
    {
        var space = Guid.NewGuid();
        var folder = Guid.NewGuid();
        var store = new TargetStore(file);
        var changes = 0;
        store.Changed += () => changes++;
        var whole = Target("a", space, null, @"D:\Archive\Personal");
        store.Add(whole);
        Assert.Equal(1, changes);

        var again = new TargetStore(file);
        Assert.Equal(whole.Id, Assert.Single(again.Targets).Id);
        Assert.NotEqual(default, again.Targets[0].AddedAt);

        // The same place, or a folder inside a whole space already synced.
        Assert.Equal(whole.Id, store.Overlapping("a", space, null)?.Id);
        Assert.Equal(whole.Id, store.Overlapping("a", space, folder)?.Id);
        Assert.Null(store.Overlapping("b", space, null));

        // Folders on this PC: the same, inside, around; case doesn't matter.
        Assert.NotNull(store.FolderClash(@"d:\archive\personal\"));
        Assert.NotNull(store.FolderClash(@"D:\Archive\Personal\Photos"));
        Assert.NotNull(store.FolderClash(@"D:\Archive"));
        Assert.Null(store.FolderClash(@"D:\Archive\Personal 2"));

        store.Update(whole with { Paused = true });
        Assert.IsType<TargetStatus.Paused>(new TargetStore(file).Status(new TargetStore(file).Targets[0]));
        store.RemoveAll("a");
        Assert.Empty(new TargetStore(file).Targets);
    }

    [Fact]
    public void NamesAndTitles()
    {
        var t = Target("a", Guid.NewGuid(), Guid.NewGuid(), @"C:\x", "Projects/2026");
        Assert.Equal("Personal › Projects/2026", t.Title);
        Assert.Equal("2026", t.Name);
        Assert.Equal("Q1- plans", SyncTarget.SafeName("Q1: plans"));
        Assert.EndsWith(@"\Keepbox\Team- A", SyncTarget.DefaultFolder("Team: A"));
    }

    [Fact]
    public void TheOverallLineSaysWhatMatters()
    {
        Transfer Moving(bool up) => new("x" + Guid.NewGuid(), "a", up, 10, 0, DateTimeOffset.UtcNow, null, null);
        Assert.Equal("Not signed in", Overall.Of(false, false, [], []).Text);
        Assert.Equal("Syncing is paused", Overall.Of(true, true, [new TargetStatus.Error("x")], []).Text);
        Assert.Equal("Can't reach the server", Overall.Of(true, false, [new TargetStatus.UpToDate(), new TargetStatus.Error("Can't reach the server")], []).Text);
        Assert.Equal("Uploading 2 files, downloading 1 file…", Overall.Of(true, false, [], [Moving(true), Moving(true), Moving(false)]).Text);
        Assert.Equal("Downloading 1 file…", Overall.Of(true, false, [], [Moving(false)]).Text);
        Assert.Equal("Syncing 3 items…", Overall.Of(true, false, [new TargetStatus.Syncing(3)], []).Text);
        Assert.Equal("Your files are up to date", Overall.Of(true, false, [new TargetStatus.UpToDate()], []).Text);
        Assert.Equal("Syncing 1 item…", new TargetStatus.Syncing(1).Text);
    }

    [Fact]
    public void ActivityReadsAsASentence()
    {
        var item = new ActivityItem(Guid.NewGuid(), DateTimeOffset.UtcNow, "updated",
            new("user", You: true), new(Guid.NewGuid(), "file", "plan.md", true), new(Guid.NewGuid(), "Docs"), 3);
        Assert.Equal("You edited (3×) in Docs", ActivityText.Sentence(item));
        var shared = item with { Action = "shared", Actor = new("user", Name: "Alice"), Parent = null, Count = 1 };
        Assert.Equal("Alice shared", ActivityText.Sentence(shared));

        var now = new DateTimeOffset(2026, 11, 22, 12, 0, 0, TimeSpan.Zero);
        Assert.Equal("just now", ActivityText.Ago(now.AddSeconds(-20), now));
        Assert.Equal("5 minutes ago", ActivityText.Ago(now.AddMinutes(-5), now));
        Assert.Equal("yesterday", ActivityText.Ago(now.AddHours(-30), now));
        Assert.Equal("4.2 MB", ActivityText.Size(4_200_000));
        Assert.Equal("1 byte", ActivityText.Size(1));
    }

    [Fact]
    public void TheBoardShowsWhatsMovingAndWhatJustFinished()
    {
        var clock = new FakeTimeProvider();
        var board = new TransferBoard(clock);
        var told = 0;
        board.Changed += () => told++;
        board.Start("1", "video.mov", false, 1000);
        board.Start("2", "plan.md", true, null);
        Assert.Equal(["video.mov", "plan.md"], board.Active.Select(t => t.Name));
        Assert.Equal("Downloading · 1 KB", board.Active[0].Detail);
        Assert.Equal("Uploading…", board.Active[1].Detail);

        // Progress many times a second: listeners hear a few.
        told = 0;
        for (var i = 1; i <= 100; i++) board.Progress("1", i * 5);
        Assert.True(told <= 2, $"told {told} times");
        Assert.Equal(0.5, board.Active[0].Fraction);
        clock.Advance(TimeSpan.FromSeconds(1));
        board.Progress("1", 600);
        Assert.Equal("Downloading · 600 bytes of 1 KB", board.Active[0].Detail);

        board.Finish("1", null);
        board.Finish("2", new IOException("locked"));
        Assert.Empty(board.Active);
        Assert.Equal(["plan.md", "video.mov"], board.RecentlyFinished.Select(t => t.Name));
        Assert.Equal("locked", board.RecentlyFinished[0].Error);
    }
}
