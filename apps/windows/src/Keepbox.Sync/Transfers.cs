namespace Keepbox.Sync;

/// <summary>A file uploading or downloading, for "Syncing now".</summary>
public sealed record Transfer(string Id, string Name, bool Upload, long? Total, long Done, DateTimeOffset Started, DateTimeOffset? Finished, string? Error)
{
    public double? Fraction => Total is > 0 ? Math.Clamp((double)Done / Total.Value, 0, 1) : null;

    public string Detail
    {
        get
        {
            var verb = Upload ? "Uploading" : "Downloading";
            if (Total is not { } total) return $"{verb}…";
            return Done > 0 ? $"{verb} · {ActivityText.Size(Done)} of {ActivityText.Size(total)}" : $"{verb} · {ActivityText.Size(total)}";
        }
    }
}

/// <summary>
/// What every target's engine is moving, in one place: the active ones, then
/// the last few finished. Progress is reported many times a second; listeners
/// hear about it at most a few times a second.
/// </summary>
public sealed class TransferBoard : ITransferReporter
{
    readonly object gate = new();
    readonly Dictionary<string, Transfer> active = [];
    readonly LinkedList<Transfer> finished = new();
    readonly TimeProvider time;
    DateTimeOffset lastProgressNotice;

    public TransferBoard(TimeProvider? time = null) => this.time = time ?? TimeProvider.System;

    public event Action? Changed;

    public IReadOnlyList<Transfer> Active { get { lock (gate) return active.Values.OrderBy(t => t.Started).ToList(); } }

    public IReadOnlyList<Transfer> RecentlyFinished { get { lock (gate) return [.. finished]; } }

    public void Start(string id, string name, bool upload, long? total)
    {
        lock (gate) active[id] = new Transfer(id, name, upload, total, 0, time.GetUtcNow(), null, null);
        Changed?.Invoke();
    }

    public void Progress(string id, long done)
    {
        var now = time.GetUtcNow();
        bool tell;
        lock (gate)
        {
            if (!active.TryGetValue(id, out var t)) return;
            active[id] = t with { Done = done };
            tell = now - lastProgressNotice >= TimeSpan.FromMilliseconds(250);
            if (tell) lastProgressNotice = now;
        }
        if (tell) Changed?.Invoke();
    }

    public void Finish(string id, Exception? error)
    {
        lock (gate)
        {
            if (!active.Remove(id, out var t)) return;
            finished.AddFirst(t with { Finished = time.GetUtcNow(), Error = error?.Message, Done = error is null ? t.Total ?? t.Done : t.Done });
            while (finished.Count > 10) finished.RemoveLast();
        }
        Changed?.Invoke();
    }
}
