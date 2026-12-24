using System.Security.Cryptography;
using Keepbox.CloudFiles;
using Keepbox.Sync;

namespace Keepbox.CloudFiles.Tests;

/// <summary>
/// A real sync root in a temp folder (NTFS), with a fake server: what Windows
/// does with the placeholders, hydration and pin states. No network.
/// </summary>
public sealed class CloudFilesFolderTests : IDisposable
{
    readonly string root = Path.Combine(Path.GetTempPath(), "keepbox-cf-" + Guid.NewGuid().ToString("N")[..8]);
    readonly Dictionary<Guid, byte[]> server = [];          // by version id
    readonly List<(Guid Node, Guid? Version, long Offset, long Length)> fetched = [];
    readonly CloudFilesFolder folder;
    bool failFetch;

    public CloudFilesFolderTests()
    {
        CloudFilesFolder.Register(root, "Keepbox (test)", "1.0", "test-" + Path.GetFileName(root));
        folder = new CloudFilesFolder(root, async (id, version, offset, length, stream, ct) =>
        {
            lock (fetched) fetched.Add((id, version, offset, length));
            if (failFetch) throw new IOException("the server is away");
            var data = server[version!.Value].AsMemory((int)offset, (int)length);
            // In uneven pieces, as from the network.
            for (var at = 0; at < data.Length; at += 100_003)
                await stream.WriteAsync(data.Slice(at, Math.Min(100_003, data.Length - at)), ct);
        });
        folder.Connect();
    }

    public void Dispose()
    {
        folder.Dispose();
        try { CloudFilesFolder.Unregister(root); } catch (IOException) { }
        try { Directory.Delete(root, recursive: true); } catch (IOException) { }
    }

    RemoteItem OnServer(string name, int size, DateTimeOffset? modified = null)
    {
        var version = Guid.NewGuid();
        server[version] = RandomNumberGenerator.GetBytes(size);
        return new RemoteItem(Guid.NewGuid(), null, name, false, version, null, size, modified ?? DateTimeOffset.UtcNow.AddDays(-3));
    }

    [Fact]
    public async Task AFilePlacedIsAPlaceholderThatDownloadsWhenOpened()
    {
        var remote = OnServer("photo.jpg", 300_000, new DateTimeOffset(2026, 5, 1, 12, 0, 0, TimeSpan.Zero));
        await folder.PlaceFileAsync("photo.jpg", remote, (_, _) => throw new InvalidOperationException("not used"), default);

        var full = folder.FullPath("photo.jpg");
        Assert.True(CloudFilesFolder.IsPlaceholder(full));
        Assert.True(CloudFilesFolder.IsInSync(full));
        Assert.False(CloudFilesFolder.IsHydrated(full));
        Assert.Empty(fetched);

        // Listing it doesn't download it, and it looks like the server's file.
        var item = Assert.Single(folder.Scan());
        Assert.Equal(300_000, item.Size);
        Assert.Equal(new DateTimeOffset(2026, 5, 1, 12, 0, 0, TimeSpan.Zero).ToUnixTimeSeconds(), (long)item.Mtime);
        Assert.NotEqual(0UL, item.FileId);
        Assert.Empty(fetched);

        Assert.Equal(server[remote.VersionId!.Value], await File.ReadAllBytesAsync(full));
        Assert.Equal([(remote.Id, remote.VersionId, 0L, 300_000L)], fetched);
        Assert.True(CloudFilesFolder.IsHydrated(full));
        Assert.True(CloudFilesFolder.IsInSync(full));
    }

    [Fact]
    public async Task ABigFileArrivesWholeInPieces()
    {
        var remote = OnServer("video.mov", 11 * 1024 * 1024 + 123);
        await folder.PlaceFileAsync("clips/video.mov", remote, (_, _) => Task.CompletedTask, default);
        Assert.Equal(server[remote.VersionId!.Value], await File.ReadAllBytesAsync(folder.FullPath("clips/video.mov")));
    }

    [Fact]
    public async Task ReadingTheMiddleFirstStillGetsTheRightBytes()
    {
        var remote = OnServer("archive.bin", 9 * 1024 * 1024);
        await folder.PlaceFileAsync("archive.bin", remote, (_, _) => Task.CompletedTask, default);
        await using var stream = new FileStream(folder.FullPath("archive.bin"), FileMode.Open, FileAccess.Read, FileShare.Read, 1, FileOptions.RandomAccess);
        stream.Seek(6 * 1024 * 1024 + 17, SeekOrigin.Begin);
        var middle = new byte[5000];
        await stream.ReadExactlyAsync(middle);
        Assert.Equal(server[remote.VersionId!.Value].AsSpan(6 * 1024 * 1024 + 17, 5000).ToArray(), middle);
        // Every fetch was a 4 KiB-aligned span inside the file, together covering what was read.
        Assert.All(fetched, f => Assert.True(f.Offset % 4096 == 0 && f.Offset + f.Length <= 9 * 1024 * 1024, $"{f.Offset}+{f.Length}"));
        Assert.Contains(fetched, f => f.Offset <= 6 * 1024 * 1024 + 17 && f.Offset + f.Length >= 6 * 1024 * 1024 + 17 + 5000);
    }

    [Fact]
    public async Task WhenTheServerFailsOpeningFailsAndTheFileStaysInTheCloud()
    {
        var remote = OnServer("notes.txt", 2000);
        await folder.PlaceFileAsync("notes.txt", remote, (_, _) => Task.CompletedTask, default);
        failFetch = true;
        await Assert.ThrowsAnyAsync<IOException>(() => File.ReadAllBytesAsync(folder.FullPath("notes.txt")));
        Assert.False(CloudFilesFolder.IsHydrated(folder.FullPath("notes.txt")));

        failFetch = false;
        Assert.Equal(server[remote.VersionId!.Value], await File.ReadAllBytesAsync(folder.FullPath("notes.txt")));
    }

    [Fact]
    public async Task ANewVersionFromTheServerReplacesTheBytes()
    {
        var first = OnServer("plan.md", 4000);
        await folder.PlaceFileAsync("plan.md", first, (_, _) => Task.CompletedTask, default);
        Assert.Equal(server[first.VersionId!.Value], await File.ReadAllBytesAsync(folder.FullPath("plan.md")));

        var second = first with { VersionId = Guid.NewGuid(), Size = 6000, ModifiedAt = DateTimeOffset.UtcNow.AddHours(-1) };
        server[second.VersionId!.Value] = RandomNumberGenerator.GetBytes(6000);
        await folder.PlaceFileAsync("plan.md", second, (_, _) => Task.CompletedTask, default);

        Assert.False(CloudFilesFolder.IsHydrated(folder.FullPath("plan.md")));
        Assert.Equal(6000, folder.Stat("plan.md")!.Size);
        // The placeholder asks for the version it was made for.
        Assert.Equal(server[second.VersionId!.Value], await File.ReadAllBytesAsync(folder.FullPath("plan.md")));
        Assert.Equal(second.VersionId, fetched[^1].Version);
    }

    [Fact]
    public async Task AFileMadeHereBecomesAnInSyncPlaceholderAfterUpload()
    {
        Directory.CreateDirectory(folder.FullPath("docs"));
        await File.WriteAllTextAsync(folder.FullPath("docs/mine.txt"), "made on this PC");
        Assert.False(CloudFilesFolder.IsPlaceholder(folder.FullPath("docs/mine.txt")));

        folder.MarkInSync("docs", Guid.NewGuid(), null);
        folder.MarkInSync("docs/mine.txt", Guid.NewGuid(), Guid.NewGuid());

        Assert.True(CloudFilesFolder.IsPlaceholder(folder.FullPath("docs")));
        Assert.True(CloudFilesFolder.IsInSync(folder.FullPath("docs")));
        Assert.True(CloudFilesFolder.IsPlaceholder(folder.FullPath("docs/mine.txt")));
        Assert.True(CloudFilesFolder.IsInSync(folder.FullPath("docs/mine.txt")));
        Assert.True(CloudFilesFolder.IsHydrated(folder.FullPath("docs/mine.txt")));
        Assert.Equal("made on this PC", await File.ReadAllTextAsync(folder.FullPath("docs/mine.txt")));

        // Editing it here takes it out of sync, for the next pass to upload.
        await File.AppendAllTextAsync(folder.FullPath("docs/mine.txt"), ", and changed");
        Assert.False(CloudFilesFolder.IsInSync(folder.FullPath("docs/mine.txt")));
    }

    [Fact]
    public async Task KeptOnThisDeviceFilesDownloadAsTheyArrive()
    {
        var before = OnServer("before.txt", 1000);
        await folder.PlaceFileAsync("before.txt", before, (_, _) => Task.CompletedTask, default);
        Assert.False(folder.KeepOffline);

        folder.KeepOffline = true;
        Assert.True(folder.KeepOffline);
        await folder.HydrateAllAsync(default);
        Assert.True(CloudFilesFolder.IsHydrated(folder.FullPath("before.txt")));

        var after = OnServer("after.txt", 1000);
        await folder.PlaceFileAsync("after.txt", after, (_, _) => Task.CompletedTask, default);
        Assert.True(CloudFilesFolder.IsHydrated(folder.FullPath("after.txt")));
        Assert.True(CloudFilesFolder.IsPinned(folder.FullPath("after.txt")));

        folder.KeepOffline = false;
        Assert.False(CloudFilesFolder.IsPinned(folder.FullPath("after.txt")));
    }

    [Fact]
    public async Task TrashingSomethingNeverDownloadedDeletesItAndKeepsWhatsHere()
    {
        var cloudOnly = OnServer("cloud.txt", 1000);
        await folder.PlaceFileAsync("cloud.txt", cloudOnly, (_, _) => Task.CompletedTask, default);
        folder.Trash("cloud.txt");
        Assert.False(File.Exists(folder.FullPath("cloud.txt")));
        Assert.Empty(fetched);
    }

    [Fact]
    public async Task OpeningOrPinningAFileDoesntWakeTheWatcher()
    {
        var remote = OnServer("quiet.bin", 200_000);
        await folder.PlaceFileAsync("quiet.bin", remote, (_, _) => Task.CompletedTask, default);
        var woke = 0;
        using var watcher = new LocalWatcher(root, () => Interlocked.Increment(ref woke), CloudFilesFolder.IsInSync);
        await Task.Delay(200);

        // Downloading on open, and keeping on this device: not changes to sync.
        _ = await File.ReadAllBytesAsync(folder.FullPath("quiet.bin"));
        await Task.Delay(500);
        Assert.True(woke == 0, $"opening woke it {woke} times");
        folder.KeepOffline = true;
        folder.KeepOffline = false;
        await Task.Delay(500);
        Assert.Equal(0, woke);

        // An edit is.
        await File.AppendAllTextAsync(folder.FullPath("quiet.bin"), "edit");
        for (var i = 0; i < 100 && woke == 0; i++) await Task.Delay(10);
        Assert.True(woke > 0);
    }

    [Fact]
    public async Task StoppingSyncingKeepsWhatsDownloadedAndDropsWhatIsnt()
    {
        var kept = OnServer("kept.txt", 5000);
        var cloudOnly = OnServer("cloud-only.txt", 5000);
        await folder.PlaceFileAsync("docs/kept.txt", kept, (_, _) => Task.CompletedTask, default);
        await folder.PlaceFileAsync("docs/cloud-only.txt", cloudOnly, (_, _) => Task.CompletedTask, default);
        var expected = await File.ReadAllBytesAsync(folder.FullPath("docs/kept.txt"));
        await File.WriteAllTextAsync(folder.FullPath("docs/mine.txt"), "made here");

        folder.Dispose();
        CloudFilesFolder.Release(root);

        Assert.False(File.Exists(folder.FullPath("docs/cloud-only.txt")));
        Assert.Equal(expected, await File.ReadAllBytesAsync(folder.FullPath("docs/kept.txt")));
        Assert.Equal("made here", await File.ReadAllTextAsync(folder.FullPath("docs/mine.txt")));
        // And it can be edited and deleted like any file.
        await File.AppendAllTextAsync(folder.FullPath("docs/kept.txt"), "more");
        File.Delete(folder.FullPath("docs/kept.txt"));
    }

    [Fact]
    public async Task OpeningAFileShowsInSyncingNow()
    {
        var board = new TransferBoard();
        // The test's own folder, reporting to a board this time.
        folder.Dispose();
        using var reporting = new CloudFilesFolder(root, async (id, version, offset, length, stream, ct) =>
            await stream.WriteAsync(server[version!.Value].AsMemory((int)offset, (int)length), ct), transfers: board);
        reporting.Connect();
        var remote = OnServer("movie.mov", 2_000_000);
        await reporting.PlaceFileAsync("movie.mov", remote, (_, _) => Task.CompletedTask, default);

        _ = await File.ReadAllBytesAsync(reporting.FullPath("movie.mov"));
        var done = Assert.Single(board.RecentlyFinished);
        Assert.Equal("movie.mov", done.Name);
        Assert.False(done.Upload);
        Assert.Equal(2_000_000, done.Done);
        Assert.Null(done.Error);
        Assert.Empty(board.Active);
    }

    [Fact]
    public void OnlyNtfsFoldersOnThisPcCanBeSyncRoots()
    {
        Assert.Null(CloudFilesFolder.Unsupported(root));
        Assert.Contains("network share", CloudFilesFolder.Unsupported(@"\\nas\archive")!);
    }
}
