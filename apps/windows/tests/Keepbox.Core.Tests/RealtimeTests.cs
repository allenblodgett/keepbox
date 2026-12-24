using Keepbox.Core;

namespace Keepbox.Core.Tests;

public class RealtimeTests
{
    [Fact]
    public void ParsesTheServersEvents()
    {
        var p = new EventStreamParser();
        var lines = new[]
        {
            "event: hello", "data: {\"connectionId\":\"abc\"}", "",
            ": ping", "",
            "event: change", "data: {\"topics\":", "data: [\"activity:1\"]}", "",
            "data: plain", "",
            "", "",
        };
        var events = lines.Select(p.Line).Where(e => e is not null).ToList();
        Assert.Equal(["hello", "ping", "change", "message"], events.Select(e => e!.Name));
        Assert.Equal("{\"connectionId\":\"abc\"}", events[0]!.Data);
        Assert.Equal("{\"topics\":\n[\"activity:1\"]}", events[2]!.Data);
        Assert.Equal("plain", events[3]!.Data);
    }

    [Fact]
    public async Task HearsAboutChangesInASpace()
    {
        if (Environment.GetEnvironmentVariable("KEEPBOX_TEST_SERVER") is null) return; // needs the dev server
        var (_, client) = await ServerTests.SignInAsync();
        var space = (await client.SpacesAsync()).Single(s => s.IsPersonal);
        var topic = "activity:" + KeepboxClient.Lower(space.Id);

        await using var stream = new RealtimeStream(client);
        var heard = new TaskCompletionSource<IReadOnlyList<string>>(TaskCreationOptions.RunContinuationsAsynchronously);
        var connected = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        stream.Changed += topics => heard.TrySetResult(topics);
        stream.Connection += up => { if (up) connected.TrySetResult(); };
        stream.SetTopics([topic]);
        stream.Start();
        await connected.Task.WaitAsync(TimeSpan.FromSeconds(15));
        await Task.Delay(1000); // the topics PUT lands

        var folder = await client.CreateFolderAsync($"Realtime {Guid.NewGuid():N}"[..17], space.Id, null);
        try
        {
            var topics = await heard.Task.WaitAsync(TimeSpan.FromSeconds(15));
            Assert.Contains(topic, topics);
        }
        finally
        {
            await client.TrashAsync(folder.Id);
        }
    }
}
