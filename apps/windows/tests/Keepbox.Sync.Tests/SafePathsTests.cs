using Keepbox.Sync;

namespace Keepbox.Sync.Tests;

/// <summary>Every path the engine touches stays inside the folder and off links.</summary>
public sealed class SafePathsTests : IDisposable
{
    readonly string root = Path.Combine(Path.GetTempPath(), $"keepbox-safe-{Guid.NewGuid():N}");
    readonly string outside = Path.Combine(Path.GetTempPath(), $"keepbox-outside-{Guid.NewGuid():N}");

    public SafePathsTests()
    {
        Directory.CreateDirectory(root);
        Directory.CreateDirectory(outside);
    }

    public void Dispose()
    {
        Directory.Delete(root, true);
        Directory.Delete(outside, true);
    }

    [Theory]
    [InlineData("..")]
    [InlineData(".")]
    [InlineData("")]
    [InlineData("a/../../x")]
    [InlineData("../x")]
    [InlineData("a//b")]
    [InlineData("a\\..\\..\\x")]
    [InlineData("/etc/passwd")]
    public void PathsLeavingTheFolderAreRefused(string path) =>
        Assert.Throws<InvalidOperationException>(() => new PlainFolder(root).FullPath(path));

    [Fact]
    public void ADriveNameIsRefusedOnWindows()
    {
        var folder = new PlainFolder(root);
        if (OperatingSystem.IsWindows())
        {
            Assert.Throws<InvalidOperationException>(() => folder.FullPath("C:/Users/me/thesis.docx"));
            Assert.Throws<InvalidOperationException>(() => folder.FullPath("x:stream"));
        }
        else
        {
            // Elsewhere "C:" is an ordinary folder name, still inside.
            Assert.StartsWith(folder.Root, folder.FullPath("C:/Users/me/thesis.docx"));
        }
    }

    [Fact]
    public void OrdinaryPathsResolveInside()
    {
        var folder = new PlainFolder(root);
        Assert.Equal(Path.Combine(folder.Root, "Docs", "a.txt"), folder.FullPath("Docs/a.txt"));
    }

    [Fact]
    public void NothingIsWrittenThroughALinkInTheFolder()
    {
        Directory.CreateSymbolicLink(Path.Combine(root, "Projects"), outside);
        var folder = new PlainFolder(root);
        Assert.Throws<InvalidOperationException>(() => folder.FullPath("Projects/plan.md"));
        Assert.Throws<InvalidOperationException>(() => folder.CreateFolder("Projects/sub"));
        Assert.ThrowsAsync<InvalidOperationException>(() => folder.PlaceFileAsync("Projects/plan.md",
            new RemoteItem(Guid.NewGuid(), null, "plan.md", false), (_, _) => Task.CompletedTask, default)).Wait();
        Assert.Empty(Directory.EnumerateFileSystemEntries(outside));
        // The link itself can still be named (to trash or skip it), just not gone through.
        Assert.Equal(Path.Combine(folder.Root, "Projects"), folder.FullPath("Projects"));
    }

    [Fact]
    public void MovesCantLeaveTheFolder()
    {
        var folder = new PlainFolder(root);
        File.WriteAllText(Path.Combine(root, "run.bat"), "x");
        Assert.Throws<InvalidOperationException>(() => folder.Move("run.bat", "../run.bat"));
        Assert.True(File.Exists(Path.Combine(root, "run.bat")));
    }

    [Theory]
    [InlineData("Q1: plans", "Q1- plans")]
    [InlineData("..", "Keepbox")]
    [InlineData("CON", "CON-")]
    [InlineData("a.", "a")]
    [InlineData("../../Startup", "..-..-Startup")]
    public void FolderNamesForTargetsAreSafe(string name, string expected) =>
        Assert.Equal(expected, SyncTarget.SafeName(name));
}
