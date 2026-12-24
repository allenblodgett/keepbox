using System.Net.Http.Json;
using System.Text;
using Keepbox.Core;

namespace Keepbox.Core.Tests;

/// <summary>
/// Against the local dev server (scripts/test.sh makes a throwaway user).
/// Skipped unless KEEPBOX_TEST_SERVER is set.
/// </summary>
public class ServerTests
{
    static readonly string? Server = Environment.GetEnvironmentVariable("KEEPBOX_TEST_SERVER");

    public static async Task<(Discovery Discovery, KeepboxClient Client)> SignInAsync()
    {
        var discovery = await ServerDiscovery.DiscoverAsync(Server!);
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(discovery.ApiBaseUrl + "/auth/login"));
        request.Headers.Add("Origin", discovery.PublicUrl.GetLeftPart(UriPartial.Authority));
        request.Content = JsonContent.Create(new
        {
            email = Environment.GetEnvironmentVariable("KEEPBOX_TEST_EMAIL"),
            password = Environment.GetEnvironmentVariable("KEEPBOX_TEST_PASSWORD"),
        });
        using var response = await KeepboxClient.DefaultHttp.SendAsync(request);
        response.EnsureSuccessStatusCode();
        var login = await response.Content.ReadFromJsonAsync<LoginAnswer>(Json.Options);
        return (discovery, new KeepboxClient(discovery.ApiBaseUrl, login!.Token));
    }

    sealed record LoginAnswer(string Token);

    [Fact]
    public async Task FilesUploadsAndTheSyncFeed()
    {
        if (Server is null) return; // needs the dev server (scripts/test.sh)
        var (discovery, client) = await SignInAsync();
        Assert.Contains("v1", discovery.ApiVersions);

        var me = await client.MeAsync();
        Assert.EndsWith("@cloud.test", me.Email);
        var space = (await client.SpacesAsync()).Single(s => s.IsPersonal);

        var top = await client.CreateFolderAsync($"Windows test {Guid.NewGuid():N}"[..22], space.Id, null);
        var start = await client.SyncTreeAsync(space.Id, top.Id);
        Assert.Empty(start.Items);

        // A small file in one request, a 9 MB one in resumable parts.
        var small = Path.GetTempFileName();
        await File.WriteAllTextAsync(small, "Hello from Windows");
        var big = Path.GetTempFileName();
        await File.WriteAllBytesAsync(big, Enumerable.Range(0, 9 * 1024 * 1024).Select(i => (byte)(i * 7)).ToArray());
        var uploader = new Uploader(client);
        var smallId = await uploader.UploadAsync(small, "hello.txt", new(space.Id, top.Id));
        double last = 0;
        var bigId = await uploader.UploadAsync(big, "big.bin", new(space.Id, top.Id), progress: f => last = f);
        Assert.NotNull(smallId);
        Assert.NotNull(bigId);
        Assert.Equal(1, last);

        // The feed reports both, with hashes.
        var changes = await client.SyncChangesAsync(space.Id, top.Id, start.Cursor);
        var nodes = changes.Items.Where(c => c.Node is not null).Select(c => c.Node!).ToList();
        Assert.Equal(["big.bin", "hello.txt"], nodes.Select(n => n.Name).Order());
        Assert.Equal(await Uploader.Sha256Async(big), nodes.Single(n => n.Name == "big.bin").Sha256);

        // Part of a file, of one version (how a placeholder hydrates a span).
        var bigBytes = await File.ReadAllBytesAsync(big);
        var bigVersion = nodes.Single(n => n.Name == "big.bin").CurrentVersionId;
        using (var part = new MemoryStream())
        {
            await client.DownloadRangeAsync(bigId!.Value, bigVersion, 5 * 1024 * 1024 + 4096, 70_000, part);
            Assert.Equal(bigBytes.AsSpan(5 * 1024 * 1024 + 4096, 70_000).ToArray(), part.ToArray());
        }
        using (var tail = new MemoryStream())
        {
            await client.DownloadRangeAsync(bigId!.Value, null, bigBytes.Length - 100, 100, tail);
            Assert.Equal(bigBytes.AsSpan(bigBytes.Length - 100).ToArray(), tail.ToArray());
        }

        // Download, rename, trash.
        using var copy = new MemoryStream();
        await client.DownloadAsync(smallId!.Value, copy);
        Assert.Equal("Hello from Windows", Encoding.UTF8.GetString(copy.ToArray()));
        await client.RenameAsync(smallId.Value, "renamed.txt");
        await client.TrashAsync(bigId!.Value);
        var after = await client.SyncChangesAsync(space.Id, top.Id, changes.Cursor);
        Assert.Contains(after.Items, c => c.Node?.Name == "renamed.txt");
        Assert.Contains(after.Items, c => c.Deleted && c.Id == bigId);

        // Errors read as the server wrote them.
        var missing = await Assert.ThrowsAsync<KeepboxException>(() => client.InfoAsync(Guid.NewGuid()));
        Assert.True(missing.IsHttp(404));

        await client.TrashAsync(top.Id);
    }

    [Fact]
    public async Task BrowserSignInStartsAndWaits()
    {
        if (Server is null) return; // needs the dev server (scripts/test.sh)
        var discovery = await ServerDiscovery.DiscoverAsync(Server!);
        var login = new ClientLogin(discovery);
        var started = await login.StartAsync("Keepbox tests on Windows");
        Assert.Contains("/", started.LoginUrl.AbsolutePath);
        Assert.Null(await login.PollAsync(started)); // nobody has approved yet
    }

    [Fact]
    public async Task AccountsKeepTokensOutOfTheFile()
    {
        if (Server is null) return; // needs the dev server (scripts/test.sh)
        var (discovery, client) = await SignInAsync();
        var token = client.GetType().GetField("token", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!
            .GetValue(client) as string;
        var file = Path.Combine(Path.GetTempPath(), $"keepbox-accounts-{Guid.NewGuid():N}.json");
        var tokens = new MemoryTokenStore();
        var store = new AccountStore(file, tokens);
        var account = await store.AddAsync(discovery, token!);
        Assert.Equal(account, store.Current);
        Assert.DoesNotContain(token!, await File.ReadAllTextAsync(file));
        Assert.NotNull(store.Client(account));
        // Adding the same token again keeps the session (no logout of itself).
        await store.AddAsync(discovery, token!);
        Assert.NotNull(await store.Client(account)!.MeAsync());
        Assert.Single(new AccountStore(file, tokens).Accounts);
    }
}
