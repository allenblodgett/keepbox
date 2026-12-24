using System.Net.Http.Json;
using Keepbox.Core;
using Keepbox.Sync;

namespace Keepbox.Sync.Tests;

/// <summary>
/// Two "PCs" syncing one folder through the local dev server (scripts/test.sh makes
/// a throwaway user), with plain folders. Returns early without KEEPBOX_TEST_SERVER.
/// </summary>
public class EngineTests
{
    static readonly string? Server = Environment.GetEnvironmentVariable("KEEPBOX_TEST_SERVER");

    sealed class Pc
    {
        public readonly string Folder;
        public readonly string Bin;
        public readonly Engine Engine;

        public Pc(string name, KeepboxClient client, Guid spaceId, Guid? rootId)
        {
            var root = Path.Combine(Path.GetTempPath(), $"keepbox-win-test-{Guid.NewGuid():N}");
            Folder = Path.Combine(root, "Synced");
            Bin = Path.Combine(root, "Bin");
            Directory.CreateDirectory(Bin);
            var bin = Bin;
            var local = new PlainFolder(Folder, full =>
            {
                var target = Path.Combine(bin, $"{Guid.NewGuid():N}-{Path.GetFileName(full)}");
                if (Directory.Exists(full)) Directory.Move(full, target); else File.Move(full, target);
            });
            Engine = new Engine(local, spaceId, rootId, client, new SyncStore(Path.Combine(root, "state.sqlite")), name, settleSeconds: 0);
        }

        public async Task<PassResult> SyncAsync()
        {
            var result = await Engine.PassAsync();
            // A conflicted copy uploads on the following pass.
            if (result.Again)
            {
                var next = await Engine.PassAsync();
                result.Done += next.Done;
                result.Conflicts += next.Conflicts;
                result.Failures.Clear();
                result.Failures.AddRange(next.Failures);
            }
            Assert.Empty(result.Failures);
            return result;
        }

        public void Write(string path, string text)
        {
            var full = Path.Combine(Folder, path);
            Directory.CreateDirectory(Path.GetDirectoryName(full)!);
            File.WriteAllText(full, text);
            // A different time than the last sync, as a real edit a moment later would have.
            File.SetLastWriteTimeUtc(full, DateTime.UtcNow.AddSeconds(-5));
        }

        public string? Read(string path) => File.Exists(Path.Combine(Folder, path)) ? File.ReadAllText(Path.Combine(Folder, path)) : null;

        public string[] Names(string folder = "") =>
            Directory.EnumerateFileSystemEntries(Path.Combine(Folder, folder)).Select(Path.GetFileName).Order().ToArray()!;
    }

    sealed record LoginAnswer(string Token);

    static async Task<KeepboxClient> SignInAsync()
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
        return new KeepboxClient(discovery.ApiBaseUrl, (await response.Content.ReadFromJsonAsync<LoginAnswer>(Json.Options))!.Token);
    }

    [Fact]
    public async Task TwoPcsStayInStep()
    {
        if (Server is null) return; // needs the dev server (scripts/test.sh)
        var client = await SignInAsync();
        var space = (await client.SpacesAsync()).Single(s => s.IsPersonal);
        // A folder of its own on the server, so test runs don't meet.
        var top = await client.CreateFolderAsync($"Sync test {Guid.NewGuid():N}"[..19], space.Id, null);
        var docs = await client.CreateFolderAsync("Docs", space.Id, top.Id);
        var tmp = Path.GetTempFileName();
        await File.WriteAllTextAsync(tmp, "Hello from the server");
        await new Uploader(client).UploadAsync(tmp, "hello.txt", new(space.Id, docs.Id));

        var a = new Pc("PC A", client, space.Id, top.Id);
        var b = new Pc("PC B", client, space.Id, top.Id);

        // 1. First sync brings the server's files down.
        await a.SyncAsync();
        Assert.Equal("Hello from the server", a.Read("Docs/hello.txt"));

        // 2. New, edited and renamed on PC A reach PC B.
        a.Write("Notes/idea.md", "# An idea");
        a.Write("Docs/hello.txt", "Hello, edited on A");
        await a.SyncAsync();
        File.Move(Path.Combine(a.Folder, "Notes/idea.md"), Path.Combine(a.Folder, "Notes/plan.md"));
        await a.SyncAsync();
        await b.SyncAsync();
        Assert.Equal("# An idea", b.Read("Notes/plan.md"));
        Assert.Equal("Hello, edited on A", b.Read("Docs/hello.txt"));
        Assert.Equal(["plan.md"], b.Names("Notes"));

        // 3. Both edit the same file: nothing is lost (a conflicted copy keeps PC A's).
        b.Write("Docs/hello.txt", "B's version");
        await b.SyncAsync();
        a.Write("Docs/hello.txt", "A's version");
        var result = await a.SyncAsync();
        Assert.Equal(1, result.Conflicts);
        Assert.Equal("B's version", a.Read("Docs/hello.txt"));
        var copy = Assert.Single(a.Names("Docs"), n => n.Contains("conflicted copy from PC A"));
        Assert.Equal("A's version", a.Read($"Docs/{copy}"));
        await b.SyncAsync();
        Assert.Contains(copy, b.Names("Docs"));

        // 4. Deleted on PC A: to Keepbox's trash, and to PC B's bin.
        Directory.Delete(Path.Combine(a.Folder, "Notes"), recursive: true);
        await a.SyncAsync();
        await b.SyncAsync();
        Assert.DoesNotContain("Notes", b.Names());
        Assert.Contains(Directory.EnumerateFileSystemEntries(b.Bin), e => e.EndsWith("Notes"));

        // 5. Renamed on the server (the web): the folder is renamed here, not copied.
        await client.RenameAsync(docs.Id, "Papers");
        await a.SyncAsync();
        Assert.Equal(["Papers"], a.Names());
        Assert.Equal("B's version", a.Read("Papers/hello.txt"));

        // 6. Nothing left to do.
        Assert.Equal(0, (await a.Engine.PassAsync()).Done);

        await client.TrashAsync(top.Id);
    }
}
