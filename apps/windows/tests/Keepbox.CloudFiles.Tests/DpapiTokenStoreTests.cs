using System.Text;
using Keepbox.CloudFiles;

namespace Keepbox.CloudFiles.Tests;

public sealed class DpapiTokenStoreTests : IDisposable
{
    readonly string folder = Path.Combine(Path.GetTempPath(), "keepbox-tokens-" + Guid.NewGuid().ToString("N")[..8]);

    public void Dispose()
    {
        try { Directory.Delete(folder, recursive: true); } catch (IOException) { }
    }

    [Fact]
    public void KeepsTokensEncryptedAndPerAccount()
    {
        var store = new DpapiTokenStore(folder);
        Assert.Null(store.Get("a|1"));
        store.Set("a|1", "token-for-one-xyz");
        store.Set("b|2", "token-for-two-xyz");

        Assert.Equal("token-for-one-xyz", store.Get("a|1"));
        Assert.Equal("token-for-two-xyz", new DpapiTokenStore(folder).Get("b|2")); // after a restart

        // On disk: neither the token nor whose it is.
        foreach (var file in Directory.GetFiles(folder))
        {
            var bytes = File.ReadAllBytes(file);
            Assert.DoesNotContain("token-for", Encoding.UTF8.GetString(bytes));
            Assert.DoesNotContain("token-for", Encoding.Unicode.GetString(bytes));
            Assert.DoesNotContain("a|1", Path.GetFileName(file));
        }

        store.Set("a|1", "replaced");
        Assert.Equal("replaced", store.Get("a|1"));
        store.Remove("a|1");
        Assert.Null(store.Get("a|1"));
        Assert.Equal("token-for-two-xyz", store.Get("b|2"));
        store.Remove("never-there");
    }

    [Fact]
    public void ADamagedTokenReadsAsNoneRatherThanFailing()
    {
        var store = new DpapiTokenStore(folder);
        store.Set("a|1", "secret");
        var file = Assert.Single(Directory.GetFiles(folder));
        File.WriteAllBytes(file, [1, 2, 3]);
        Assert.Null(store.Get("a|1"));
    }
}
