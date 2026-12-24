using Keepbox.CloudFiles;

namespace Keepbox.CloudFiles.Tests;

/// <summary>
/// Test sync roots are registered with the shell (they show in File Explorer's
/// navigation pane while a test runs). This removes any a killed run left behind;
/// run on its own with KEEPBOX_CLEAN_TEST_ROOTS=1.
/// </summary>
public class LeftoverRoots
{
    [Fact]
    public void RemoveLeftoverTestRoots()
    {
        if (Environment.GetEnvironmentVariable("KEEPBOX_CLEAN_TEST_ROOTS") is null) return;
        foreach (var (id, _) in CloudFilesFolder.RegisteredRoots().Where(r => r.Id.Contains("!test-")))
            CloudFilesFolder.UnregisterId(id);
        Assert.DoesNotContain(CloudFilesFolder.RegisteredRoots(), r => r.Id.Contains("!test-"));
    }
}
