using Keepbox.Sync;

namespace Keepbox.Sync.Tests;

/// <summary>The folder watcher on a real folder: what wakes the sync, and what doesn't.</summary>
public sealed class LocalWatcherTests : IDisposable
{
    readonly string root = Path.Combine(Path.GetTempPath(), "keepbox-watch-" + Guid.NewGuid().ToString("N")[..8]);
    int changes;
    readonly LocalWatcher watcher;

    public LocalWatcherTests()
    {
        Directory.CreateDirectory(root);
        watcher = new LocalWatcher(root, () => Interlocked.Increment(ref changes));
    }

    public void Dispose()
    {
        watcher.Dispose();
        try { Directory.Delete(root, recursive: true); } catch (IOException) { }
    }

    async Task<bool> Woke()
    {
        for (var i = 0; i < 100 && Volatile.Read(ref changes) == 0; i++) await Task.Delay(10);
        await Task.Delay(100);
        return Interlocked.Exchange(ref changes, 0) > 0;
    }

    [Fact]
    public async Task NewEditedRenamedAndDeletedFilesWakeIt()
    {
        var file = Path.Combine(root, "plan.md");
        await File.WriteAllTextAsync(file, "one");
        Assert.True(await Woke());

        await File.AppendAllTextAsync(file, " two");
        Assert.True(await Woke());

        File.Move(file, Path.Combine(root, "renamed.md"));
        Assert.True(await Woke());

        Directory.CreateDirectory(Path.Combine(root, "deep", "er"));
        Assert.True(await Woke());
        await File.WriteAllTextAsync(Path.Combine(root, "deep", "er", "x.txt"), "x");
        Assert.True(await Woke());

        File.Delete(Path.Combine(root, "renamed.md"));
        Assert.True(await Woke());
    }

    [Fact]
    public async Task IgnoredNamesDoNot()
    {
        await File.WriteAllTextAsync(Path.Combine(root, "Thumbs.db"), "x");
        await File.WriteAllTextAsync(Path.Combine(root, "~$report.docx"), "x");
        await File.WriteAllTextAsync(Path.Combine(root, $".keepbox-{Guid.NewGuid():N}.part"), "x");
        Directory.CreateDirectory(Path.Combine(root, "$RECYCLE.BIN"));
        await File.WriteAllTextAsync(Path.Combine(root, "$RECYCLE.BIN", "inside.txt"), "x");
        Assert.False(await Woke());
    }

    [Fact]
    public async Task AttributeChangesDoNot()
    {
        var file = Path.Combine(root, "a.txt");
        await File.WriteAllTextAsync(file, "a");
        await Woke();
        File.SetAttributes(file, FileAttributes.ReadOnly);
        File.SetAttributes(file, FileAttributes.Normal);
        Assert.False(await Woke());
    }
}
