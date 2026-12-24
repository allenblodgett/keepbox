using System.Net.Http.Json;
using Keepbox.Core;
using Keepbox.Sync;

namespace Keepbox.CloudFiles.Tests;

/// <summary>
/// The engine over a real sync root, against the dev server: PC A is a plain
/// folder, PC B a Cloud Files root, so B's files are placeholders until opened.
/// Returns early without KEEPBOX_TEST_SERVER (dev server only, never production).
/// </summary>
public class EngineOnSyncRootTests
{
    static readonly string? Server = Environment.GetEnvironmentVariable("KEEPBOX_TEST_SERVER");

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

    sealed class Pc : IDisposable
    {
        public readonly string Top = Path.Combine(Path.GetTempPath(), $"keepbox-cf-engine-{Guid.NewGuid():N}"[..36]);
        public readonly string Folder;
        public readonly string Bin;
        public readonly Engine Engine;
        readonly CloudFilesFolder? cloud;
        public CloudFilesFolder? Cloud => cloud;

        public Pc(string name, KeepboxClient client, Guid spaceId, Guid? rootId, bool syncRoot)
        {
            Folder = Path.Combine(Top, "Synced");
            Bin = Path.Combine(Top, "Bin");
            Directory.CreateDirectory(Bin);
            var bin = Bin;
            void Trash(string full)
            {
                var target = Path.Combine(bin, $"{Guid.NewGuid():N}-{Path.GetFileName(full)}");
                if (Directory.Exists(full)) Directory.Move(full, target); else File.Move(full, target);
            }
            ILocalSide local;
            if (syncRoot)
            {
                CloudFilesFolder.Register(Folder, "Keepbox (test)", "1.0", "test-" + Path.GetFileName(Top));
                cloud = new CloudFilesFolder(Folder, (id, version, offset, length, stream, ct) => client.DownloadRangeAsync(id, version, offset, length, stream, ct), Trash);
                cloud.Connect();
                local = cloud;
            }
            else local = new PlainFolder(Folder, Trash);
            Engine = new Engine(local, spaceId, rootId, client, new SyncStore(Path.Combine(Top, "state.sqlite")), name, settleSeconds: 0);
        }

        public async Task<PassResult> SyncAsync()
        {
            var result = await Engine.PassAsync();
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

        public string Full(string path) => Path.Combine(Folder, path.Replace('/', '\\'));

        public void Write(string path, string text)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(Full(path))!);
            File.WriteAllText(Full(path), text);
            File.SetLastWriteTimeUtc(Full(path), DateTime.UtcNow.AddSeconds(-5));
        }

        public string? Read(string path) => File.Exists(Full(path)) ? File.ReadAllText(Full(path)) : null;

        public string[] Names(string folder = "") =>
            Directory.EnumerateFileSystemEntries(Full(folder)).Select(Path.GetFileName).Order().ToArray()!;

        public void Dispose()
        {
            if (cloud is not null)
            {
                cloud.Dispose();
                try { CloudFilesFolder.Unregister(Folder); } catch (IOException) { }
            }
            try { Directory.Delete(Top, recursive: true); } catch (IOException) { }
        }
    }

    [Fact]
    public async Task APlainFolderAndASyncRootStayInStep()
    {
        if (Server is null) return; // needs the dev server
        var client = await SignInAsync();
        var space = (await client.SpacesAsync()).Single(s => s.IsPersonal);
        var top = await client.CreateFolderAsync($"CF test {Guid.NewGuid():N}"[..16], space.Id, null);
        var docs = await client.CreateFolderAsync("Docs", space.Id, top.Id);
        var tmp = Path.GetTempFileName();
        await File.WriteAllTextAsync(tmp, "Hello from the server");
        await new Uploader(client).UploadAsync(tmp, "hello.txt", new(space.Id, docs.Id));
        File.Delete(tmp);

        using var a = new Pc("PC A", client, space.Id, top.Id, syncRoot: false);
        using var b = new Pc("PC B", client, space.Id, top.Id, syncRoot: true);
        try
        {
            // 1. On the sync root the server's file arrives as a placeholder, in sync, not downloaded.
            await b.SyncAsync();
            Assert.True(CloudFilesFolder.IsPlaceholder(b.Full("Docs")));
            Assert.True(CloudFilesFolder.IsPlaceholder(b.Full("Docs/hello.txt")));
            Assert.True(CloudFilesFolder.IsInSync(b.Full("Docs/hello.txt")));
            Assert.False(CloudFilesFolder.IsHydrated(b.Full("Docs/hello.txt")));
            Assert.Equal("Hello from the server", b.Read("Docs/hello.txt")); // opening downloads it
            Assert.True(CloudFilesFolder.IsHydrated(b.Full("Docs/hello.txt")));
            Assert.Equal(0, (await b.Engine.PassAsync()).Done); // opening it changed nothing to sync

            // 2. Made on B: uploads, and becomes an in-sync placeholder.
            b.Write("Notes/idea.md", "# An idea from B");
            await b.SyncAsync();
            Assert.True(CloudFilesFolder.IsInSync(b.Full("Notes/idea.md")));
            Assert.True(CloudFilesFolder.IsInSync(b.Full("Notes")));
            Assert.Equal(0, (await b.Engine.PassAsync()).Done);
            await a.SyncAsync();
            Assert.Equal("# An idea from B", a.Read("Notes/idea.md"));

            // 3. Edited and renamed on A: B's placeholder gets the new bytes, and moves.
            a.Write("Docs/hello.txt", "Hello, edited on A");
            File.Move(a.Full("Notes/idea.md"), a.Full("Notes/plan.md"));
            await a.SyncAsync();
            await b.SyncAsync();
            Assert.False(CloudFilesFolder.IsHydrated(b.Full("Docs/hello.txt")));
            Assert.Equal("Hello, edited on A", b.Read("Docs/hello.txt"));
            Assert.Equal(["plan.md"], b.Names("Notes"));
            Assert.Equal("# An idea from B", b.Read("Notes/plan.md"));

            // 4. Edited on B: out of sync, then up, then in sync again.
            b.Write("Docs/hello.txt", "B's version");
            Assert.False(CloudFilesFolder.IsInSync(b.Full("Docs/hello.txt")));
            await b.SyncAsync();
            Assert.True(CloudFilesFolder.IsInSync(b.Full("Docs/hello.txt")));
            await a.SyncAsync();
            Assert.Equal("B's version", a.Read("Docs/hello.txt"));

            // 5. Both edit: nothing lost, on the sync root too.
            a.Write("Docs/hello.txt", "A's again");
            await a.SyncAsync();
            b.Write("Docs/hello.txt", "B's again");
            var result = await b.SyncAsync();
            Assert.Equal(1, result.Conflicts);
            Assert.Equal("A's again", b.Read("Docs/hello.txt"));
            var copy = Assert.Single(b.Names("Docs"), n => n.Contains("conflicted copy from PC B"));
            Assert.Equal("B's again", b.Read($"Docs/{copy}"));

            // 6. Deleted on A: gone from B (to its bin).
            Directory.Delete(a.Full("Notes"), recursive: true);
            await a.SyncAsync();
            await b.SyncAsync();
            Assert.DoesNotContain("Notes", b.Names());

            // 7. Kept on this device: what's there downloads, and so does what arrives.
            b.Cloud!.KeepOffline = true;
            await b.Cloud.HydrateAllAsync(default);
            Assert.True(CloudFilesFolder.IsHydrated(b.Full($"Docs/{copy}")));
            a.Write("Docs/new.txt", "new while kept on this device");
            await a.SyncAsync();
            await b.SyncAsync();
            Assert.True(CloudFilesFolder.IsHydrated(b.Full("Docs/new.txt")));
            Assert.True(CloudFilesFolder.IsPinned(b.Full("Docs/new.txt")));

            // 8. Nothing left to do on either.
            Assert.Equal(0, (await a.Engine.PassAsync()).Done);
            Assert.Equal(0, (await b.Engine.PassAsync()).Done);
        }
        finally
        {
            await client.TrashAsync(top.Id);
        }
    }
}
