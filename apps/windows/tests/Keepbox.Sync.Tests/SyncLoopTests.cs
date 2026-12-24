using Microsoft.Extensions.Time.Testing;
using Keepbox.Sync;

namespace Keepbox.Sync.Tests;

/// <summary>When passes run, on a fake clock: soon after changes, spaced out, backing off on failure.</summary>
public sealed class SyncLoopTests : IAsyncDisposable
{
    readonly FakeTimeProvider clock = new(new DateTimeOffset(2026, 11, 22, 9, 0, 0, TimeSpan.Zero));
    readonly List<DateTimeOffset> passes = [];
    readonly Queue<Func<PassResult>> outcomes = new();
    readonly SyncLoop loop;

    public SyncLoopTests()
    {
        loop = new SyncLoop(_ =>
        {
            lock (passes) passes.Add(clock.GetUtcNow());
            return Task.FromResult(outcomes.TryDequeue(out var next) ? next() : new PassResult());
        }, SyncLoop.Timing.Default, clock);
    }

    public ValueTask DisposeAsync() => loop.DisposeAsync();

    int Count { get { lock (passes) return passes.Count; } }

    /// <summary>Lets the loop catch up (real time, briefly) and checks the count.</summary>
    async Task Expect(int count)
    {
        for (var i = 0; i < 200 && Count < count; i++) await Task.Delay(5);
        await Task.Delay(30); // and nothing more arrives
        Assert.Equal(count, Count);
    }

    async Task Advance(double seconds)
    {
        // In steps, so each timer the loop sets meanwhile can fire.
        for (var left = seconds; left > 0; left -= 0.5)
        {
            clock.Advance(TimeSpan.FromSeconds(Math.Min(0.5, left)));
            await Task.Delay(2);
        }
    }

    [Fact]
    public async Task StartsWithAPassThenPollsEveryFiveMinutes()
    {
        loop.Start();
        await Expect(1);
        await Advance(299);
        await Expect(1);
        await Advance(2);
        await Expect(2);
    }

    [Fact]
    public async Task ABurstOfChangesIsOnePassOnceQuiet()
    {
        loop.Start();
        await Expect(1);
        await Advance(10);
        for (var i = 0; i < 5; i++)
        {
            loop.Nudge();
            await Advance(0.5);
        }
        await Expect(1);
        await Advance(2);
        await Expect(2);
    }

    [Fact]
    public async Task ChangesThatNeverStopStillSyncWithinTenSeconds()
    {
        loop.Start();
        await Expect(1);
        await Advance(10);
        for (var i = 0; i < 11; i++)
        {
            loop.Nudge();
            await Advance(1);
        }
        await Expect(2);
        Assert.True(passes[1] - passes[0] <= TimeSpan.FromSeconds(21));
    }

    [Fact]
    public async Task PassesAreAtLeastFiveSecondsApart()
    {
        loop.Start();
        await Expect(1);
        loop.Nudge();
        await Advance(3); // quiet for 2 s, but only 3 s since the last pass
        await Expect(1);
        await Advance(2.5);
        await Expect(2);
        Assert.True(passes[1] - passes[0] >= TimeSpan.FromSeconds(5));
    }

    [Fact]
    public async Task FailuresBackOffDoublingAndASuccessResets()
    {
        outcomes.Enqueue(() => throw new HttpRequestException("server down"));
        outcomes.Enqueue(() => throw new HttpRequestException("server down"));
        loop.Start();
        await Expect(1);
        Assert.Equal(TimeSpan.FromSeconds(30), loop.Backoff);

        // Changes don't hurry a failing server.
        loop.Nudge();
        await Advance(29);
        await Expect(1);
        await Advance(1.5);
        await Expect(2);
        Assert.Equal(TimeSpan.FromSeconds(60), loop.Backoff);

        loop.Nudge();
        await Advance(59);
        await Expect(2);
        await Advance(1.5);
        await Expect(3);
        Assert.Equal(TimeSpan.Zero, loop.Backoff);

        // Back to normal: a change syncs within seconds.
        loop.Nudge();
        await Advance(5.5);
        await Expect(4);
    }

    [Fact]
    public async Task FailedStepsBackOffToo()
    {
        outcomes.Enqueue(() => { var r = new PassResult(); r.Failures.Add("a.txt: locked"); return r; });
        loop.Start();
        await Expect(1);
        Assert.Equal(TimeSpan.FromSeconds(30), loop.Backoff);
        await Advance(29);
        await Expect(1);
        await Advance(1.5);
        await Expect(2); // the retry Again asked for, once the backoff is over
    }

    [Fact]
    public async Task SomethingLeftForTheNextPassRunsSoon()
    {
        outcomes.Enqueue(() => new PassResult { Conflicts = 1 });
        loop.Start();
        await Expect(1);
        await Advance(5.5);
        await Expect(2);
        await Advance(60);
        await Expect(2);
    }

    [Fact]
    public async Task ReportsEachPass()
    {
        var reported = 0;
        loop.Passed += (_, _) => Interlocked.Increment(ref reported);
        loop.Start();
        await Expect(1);
        for (var i = 0; i < 100 && reported < 1; i++) await Task.Delay(5);
        Assert.Equal(1, reported);
    }
}
