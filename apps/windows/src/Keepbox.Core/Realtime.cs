using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace Keepbox.Core;

/// <summary>One server-sent event: its name and data (JSON, or empty).</summary>
public sealed record ServerEvent(string Name, string Data);

/// <summary>
/// Reads text/event-stream (the parts the server sends): "event:" and "data:"
/// lines, a blank line ending each event, ":" comments as pings.
/// </summary>
public sealed class EventStreamParser
{
    string name = "message";
    readonly StringBuilder data = new();

    /// <summary>One line in (without its newline); an event out when a blank line ends one. Comments return a "ping".</summary>
    public ServerEvent? Line(string line)
    {
        if (line.Length == 0)
        {
            if (data.Length == 0 && name == "message") return null;
            var e = new ServerEvent(name, data.ToString());
            name = "message";
            data.Clear();
            return e;
        }
        if (line[0] == ':') return new ServerEvent("ping", "");
        var colon = line.IndexOf(':');
        var field = colon < 0 ? line : line[..colon];
        var value = colon < 0 ? "" : line[(colon + 1)..];
        if (value.StartsWith(' ')) value = value[1..];
        switch (field)
        {
            case "event": name = value; break;
            case "data":
                if (data.Length > 0) data.Append('\n');
                data.Append(value);
                break;
        }
        return null;
    }
}

/// <summary>
/// The server's realtime stream for one account (ADR-0026): subscribe to topics
/// (<c>activity:&lt;spaceId&gt;</c> for each synced space) and hear when they change.
/// Events say only that something changed, so they nudge the sync; the change
/// feed stays the truth. Reconnects by itself, backing off; one per account,
/// since the server limits open streams per person.
/// </summary>
public sealed class RealtimeStream : IAsyncDisposable
{
    readonly KeepboxClient client;
    readonly TimeSpan silence;
    readonly CancellationTokenSource stop = new();
    readonly object gate = new();
    string[] topics = [];
    string? connectionId;
    Task? loop;

    /// <summary>These topics changed.</summary>
    public event Action<IReadOnlyList<string>>? Changed;
    /// <summary>Access to these topics was lost (re-read the spaces).</summary>
    public event Action<IReadOnlyList<string>>? Revoked;
    /// <summary>The server may have missed telling us something: sync everything.</summary>
    public event Action? Resync;
    /// <summary>Connected (true) or not (false), for status.</summary>
    public event Action<bool>? Connection;
    /// <summary>The token was refused.</summary>
    public event Action? Unauthorized;

    /// <param name="silence">With no event or ping for this long, the stream is taken for dead (pings come every 25 s).</param>
    public RealtimeStream(KeepboxClient client, TimeSpan? silence = null)
    {
        this.client = client;
        this.silence = silence ?? TimeSpan.FromSeconds(60);
    }

    public bool Connected { get; private set; }

    /// <summary>What to hear about (at most 64). Sent now when connected, and on every reconnect.</summary>
    public void SetTopics(IEnumerable<string> wanted)
    {
        string[] now;
        string? id;
        lock (gate)
        {
            now = wanted.Distinct().Take(64).Order(StringComparer.Ordinal).ToArray();
            if (now.SequenceEqual(topics)) return;
            topics = now;
            id = connectionId;
        }
        if (id is not null) _ = SendTopicsAsync(id, now, stop.Token);
    }

    public void Start()
    {
        lock (gate) loop ??= Task.Run(() => RunAsync(stop.Token));
    }

    async Task RunAsync(CancellationToken ct)
    {
        var failures = 0;
        while (!ct.IsCancellationRequested)
        {
            var wait = TimeSpan.Zero;
            try
            {
                await ListenAsync(ct);
                failures = 0; // a clean "bye": reconnect soon
                wait = TimeSpan.FromSeconds(2);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
            catch (KeepboxException e) when (e.Kind == KeepboxErrorKind.Unauthorized)
            {
                SetConnected(false);
                Unauthorized?.Invoke();
                return;
            }
            catch (KeepboxException e) when (e.IsHttp(429))
            {
                wait = TimeSpan.FromMinutes(2); // too many streams open for this person
            }
            catch (Exception)
            {
                failures++;
                wait = TimeSpan.FromSeconds(Math.Min(300, 2 * Math.Pow(2, Math.Min(failures, 10))));
            }
            SetConnected(false);
            lock (gate) connectionId = null;
            try { await Task.Delay(wait, ct); } catch (OperationCanceledException) { return; }
        }
    }

    async Task ListenAsync(CancellationToken ct)
    {
        using var request = client.Request(HttpMethod.Get, "/realtime");
        request.Headers.Accept.Clear();
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
        using var response = await KeepboxClient.TransportAsync(
            () => client.Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct), ct);
        if (!response.IsSuccessStatusCode)
            KeepboxClient.Check(response, await response.Content.ReadAsByteArrayAsync(ct));
        await using var body = await response.Content.ReadAsStreamAsync(ct);
        using var reader = new StreamReader(body, Encoding.UTF8);
        var parser = new EventStreamParser();
        while (true)
        {
            // Pings every 25 s: a minute of nothing means the connection is gone.
            using var idle = CancellationTokenSource.CreateLinkedTokenSource(ct);
            idle.CancelAfter(silence);
            string? line;
            try { line = await reader.ReadLineAsync(idle.Token); }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested) { throw new IOException("The realtime stream went quiet"); }
            if (line is null) throw new IOException("The realtime stream ended");
            if (parser.Line(line) is not { } e) continue;
            if (Handle(e, ct)) return;
        }
    }

    /// <summary>Returns true when the server said goodbye.</summary>
    bool Handle(ServerEvent e, CancellationToken ct)
    {
        switch (e.Name)
        {
            case "hello":
                var id = Field(e.Data, "connectionId");
                if (id is null) return false;
                string[] now;
                lock (gate) { connectionId = id; now = topics; }
                SetConnected(true);
                if (now.Length > 0) _ = SendTopicsAsync(id, now, ct);
                // Anything that changed while we weren't listening.
                Resync?.Invoke();
                break;
            case "change":
                Changed?.Invoke(Topics(e.Data));
                break;
            case "revoked":
                Revoked?.Invoke(Topics(e.Data));
                break;
            case "resync":
                Resync?.Invoke();
                break;
            case "bye":
                return true;
        }
        return false;
    }

    async Task SendTopicsAsync(string id, string[] wanted, CancellationToken ct)
    {
        try
        {
            await client.SendAsync(HttpMethod.Put, $"/realtime/{Uri.EscapeDataString(id)}/topics",
                body: new Dictionary<string, object?> { ["topics"] = wanted }, ct: ct);
        }
        catch (Exception) { } // the stream's own failure handling reconnects; the poll is the backstop
    }

    void SetConnected(bool value)
    {
        if (Connected == value) return;
        Connected = value;
        Connection?.Invoke(value);
    }

    static string? Field(string json, string name)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            return doc.RootElement.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        }
        catch (JsonException) { return null; }
    }

    static IReadOnlyList<string> Topics(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.TryGetProperty("topics", out var t) && t.ValueKind == JsonValueKind.Array)
                return t.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()!).ToList();
        }
        catch (JsonException) { }
        return [];
    }

    public async ValueTask DisposeAsync()
    {
        stop.Cancel();
        if (loop is not null)
        {
            try { await loop; } catch (Exception) { }
        }
        stop.Dispose();
    }
}
