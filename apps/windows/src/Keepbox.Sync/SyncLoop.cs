namespace Keepbox.Sync;

/// <summary>
/// When a target syncs: soon after a change (here or on the server), otherwise
/// every so often, and never in a tight loop. Changes are gathered for a quiet
/// moment, passes are spaced out, and failures back off (doubling to a ceiling)
/// so a server that's down or refusing isn't asked again and again.
/// </summary>
public sealed class SyncLoop : IAsyncDisposable
{
    public sealed record Timing(
        TimeSpan Settle,      // after a change, wait until it's this quiet...
        TimeSpan MaxSettle,   // ...but no longer than this from the first change
        TimeSpan MinGap,      // between the starts of two passes
        TimeSpan Poll,        // with no news, a pass this often
        TimeSpan FirstBackoff,
        TimeSpan MaxBackoff)
    {
        public static readonly Timing Default = new(
            TimeSpan.FromSeconds(2), TimeSpan.FromSeconds(10), TimeSpan.FromSeconds(5),
            TimeSpan.FromMinutes(5), TimeSpan.FromSeconds(30), TimeSpan.FromMinutes(15));
    }

    readonly Func<CancellationToken, Task<PassResult>> pass;
    readonly Timing timing;
    readonly TimeProvider time;
    readonly CancellationTokenSource stop = new();
    readonly SemaphoreSlim signal = new(0);
    readonly object gate = new();
    DateTimeOffset? firstChange, lastChange;
    Task? loop;

    /// <summary>After each pass (or failure), for status.</summary>
    public event Action<PassResult?, Exception?>? Passed;

    /// <summary>How long the loop will wait after the current failure streak (zero when fine).</summary>
    public TimeSpan Backoff { get; private set; }

    public SyncLoop(Func<CancellationToken, Task<PassResult>> pass, Timing? timing = null, TimeProvider? time = null)
    {
        this.pass = pass;
        this.timing = timing ?? Timing.Default;
        this.time = time ?? TimeProvider.System;
    }

    /// <summary>Starts with a pass straight away.</summary>
    public void Start()
    {
        lock (gate)
        {
            if (loop is not null) return;
            firstChange = lastChange = time.GetUtcNow() - timing.Settle;
            loop = Task.Run(() => RunAsync(stop.Token));
        }
    }

    /// <summary>Something changed (a file here, the server's feed): a pass once things are quiet.</summary>
    public void Nudge()
    {
        lock (gate)
        {
            var now = time.GetUtcNow();
            firstChange ??= now;
            lastChange = now;
        }
        if (signal.CurrentCount == 0) signal.Release();
    }

    async Task RunAsync(CancellationToken ct)
    {
        DateTimeOffset? lastStart = null;
        var failures = 0;
        while (!ct.IsCancellationRequested)
        {
            var wait = NextWait(lastStart, failures);
            if (wait > TimeSpan.Zero)
            {
                // Woken early by a nudge: work out the wait again.
                using (var waiting = CancellationTokenSource.CreateLinkedTokenSource(ct))
                {
                    var delay = Task.Delay(wait, time, waiting.Token);
                    var woken = signal.WaitAsync(waiting.Token);
                    await Task.WhenAny(delay, woken);
                    waiting.Cancel();
                    try { await Task.WhenAll(delay, woken); } catch (OperationCanceledException) { }
                }
                if (ct.IsCancellationRequested) return;
                continue;
            }
            lock (gate) firstChange = lastChange = null;
            lastStart = time.GetUtcNow();
            PassResult? result = null;
            Exception? error = null;
            try { result = await pass(ct); }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
            catch (Exception e) { error = e; }

            // Failing steps and failed passes both back off; a clean pass resets.
            if (error is not null || result!.Failures.Count > 0) failures++;
            else failures = 0;
            Backoff = failures == 0 ? TimeSpan.Zero : BackoffFor(failures);
            // Something left for the next pass (conflicted copies, retries): go again.
            if (result is { Again: true }) Nudge();
            Passed?.Invoke(result, error);
        }
    }

    TimeSpan BackoffFor(int failures)
    {
        var ticks = timing.FirstBackoff.Ticks * Math.Pow(2, Math.Min(failures - 1, 20));
        return TimeSpan.FromTicks((long)Math.Min(ticks, timing.MaxBackoff.Ticks));
    }

    /// <summary>How long until the next pass may start (zero: now).</summary>
    TimeSpan NextWait(DateTimeOffset? lastStart, int failures)
    {
        var now = time.GetUtcNow();
        DateTimeOffset due;
        lock (gate)
        {
            if (firstChange is { } first && lastChange is { } last)
            {
                var quiet = last + timing.Settle;
                var cap = first + timing.MaxSettle;
                due = quiet < cap ? quiet : cap;
            }
            else due = (lastStart ?? now) + timing.Poll;
        }
        if (lastStart is { } started)
        {
            var gap = started + timing.MinGap;
            if (due < gap) due = gap;
            if (failures > 0 && due < started + BackoffFor(failures)) due = started + BackoffFor(failures);
        }
        return due - now;
    }

    public async ValueTask DisposeAsync()
    {
        stop.Cancel();
        if (loop is not null)
        {
            try { await loop; } catch (OperationCanceledException) { }
        }
        stop.Dispose();
        signal.Dispose();
    }
}
