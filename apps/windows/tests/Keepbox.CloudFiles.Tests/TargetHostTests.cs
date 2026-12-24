using System.Net.Http.Json;
using Keepbox.CloudFiles;
using Keepbox.Core;
using Keepbox.Sync;

namespace Keepbox.CloudFiles.Tests;

/// <summary>
/// The whole host against the dev server (never production): a target runs as a
/// sync root, hears about server changes through the realtime stream (its poll
/// is set too slow to matter), and stopping it leaves an ordinary folder.
/// </summary>
public class TargetHostTests
{
    static readonly string? Server = Environment.GetEnvironmentVariable("KEEPBOX_TEST_SERVER");

    sealed record LoginAnswer(string Token);

    [Fact]
    public async Task AServerChangeArrivesWithinSecondsThroughTheRealtimeStream()
    {
        if (Server is null) return; // needs the dev server
        var discovery = await ServerDiscovery.DiscoverAsync(Server);
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(discovery.ApiBaseUrl + "/auth/login"));
        request.Headers.Add("Origin", discovery.PublicUrl.GetLeftPart(UriPartial.Authority));
        request.Content = JsonContent.Create(new
        {
            email = Environment.GetEnvironmentVariable("KEEPBOX_TEST_EMAIL"),
            password = Environment.GetEnvironmentVariable("KEEPBOX_TEST_PASSWORD"),
        });
        using var response = await KeepboxClient.DefaultHttp.SendAsync(request);
        response.EnsureSuccessStatusCode();
        var token = (await response.Content.ReadFromJsonAsync<LoginAnswer>(Json.Options))!.Token;

        var top = Path.Combine(Path.GetTempPath(), $"keepbox-host-{Guid.NewGuid():N}"[..30]);
        var accounts = new AccountStore(Path.Combine(top, "accounts.json"), new MemoryTokenStore());
        var account = await accounts.AddAsync(discovery, token);
        var client = accounts.Client(account)!;
        var space = (await client.SpacesAsync()).Single(s => s.IsPersonal);
        var folder = await client.CreateFolderAsync($"Host test {Guid.NewGuid():N}"[..18], space.Id, null);

        var targets = new TargetStore(Path.Combine(top, "targets.json"));
        var local = Path.Combine(top, "Synced");
        var target = new SyncTarget(Guid.NewGuid(), account.Id, space.Id, space.Name, folder.Id, folder.Name, SyncMode.OnDemand, local);
        targets.Add(target);
        var slowPoll = SyncLoop.Timing.Default with { Poll = TimeSpan.FromMinutes(10), Settle = TimeSpan.FromMilliseconds(300), MinGap = TimeSpan.FromSeconds(1) };
        var host = new TargetHost(targets, accounts, Path.Combine(top, "state"), new TransferBoard(), slowPoll);
        try
        {
            await host.Reconcile(paused: false);
            Assert.True(host.IsRunning(target.Id));
            await Until(() => targets.Status(target) is TargetStatus.UpToDate, "the first pass");
            await Until(() => host.Listening(account.Id), "the realtime stream");
            await Task.Delay(1000); // the topics PUT lands

            // Added on the server (as from the web): here within seconds, not at the next poll.
            var tmp = Path.GetTempFileName();
            await File.WriteAllTextAsync(tmp, "from the web");
            await new Uploader(client).UploadAsync(tmp, "web.txt", new(space.Id, folder.Id));
            File.Delete(tmp);
            await Until(() => File.Exists(Path.Combine(local, "web.txt")), "web.txt to arrive", seconds: 20);
            Assert.True(CloudFilesFolder.IsPlaceholder(Path.Combine(local, "web.txt")));
            Assert.Equal("from the web", await File.ReadAllTextAsync(Path.Combine(local, "web.txt")));

            // Stopping: the folder stays, as ordinary files.
            targets.Remove(target);
            await host.Reconcile(paused: false);
            Assert.False(host.IsRunning(target.Id));
            Assert.Equal("from the web", await File.ReadAllTextAsync(Path.Combine(local, "web.txt")));
        }
        finally
        {
            await host.DisposeAsync();
            try { CloudFilesFolder.Unregister(local); } catch (IOException) { }
            await client.TrashAsync(folder.Id);
            try { Directory.Delete(top, recursive: true); } catch (IOException) { }
        }
    }

    static async Task Until(Func<bool> condition, string what, int seconds = 15)
    {
        for (var i = 0; i < seconds * 10; i++)
        {
            if (condition()) return;
            await Task.Delay(100);
        }
        Assert.Fail($"Timed out waiting for {what}");
    }
}
