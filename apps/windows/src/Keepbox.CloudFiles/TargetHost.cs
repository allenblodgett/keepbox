using Keepbox.Core;
using Keepbox.Sync;

namespace Keepbox.CloudFiles;

/// <summary>
/// Runs every target on this PC (ADR-0043): each is a sync root with its
/// engine, a watcher that nudges its <see cref="SyncLoop"/>, and its status in
/// the <see cref="TargetStore"/>. <see cref="Reconcile"/> after any change to
/// targets, accounts or pausing brings the running set in line.
/// </summary>
public sealed class TargetHost : IAsyncDisposable
{
    readonly TargetStore targets;
    readonly AccountStore accounts;
    readonly string stateFolder;
    readonly TransferBoard transfers;
    readonly SyncLoop.Timing timing;
    /// <summary>The icon File Explorer shows for each target in its navigation pane.</summary>
    readonly string? icon;
    readonly Dictionary<Guid, Runner> running = [];
    readonly SemaphoreSlim gate = new(1, 1);
    /// <summary>One realtime stream per account with something running (the server limits streams per person).</summary>
    readonly Dictionary<string, RealtimeStream> streams = [];

    /// <summary>The server refused an account's token: the app asks for a sign-in.</summary>
    public event Action<Account>? SignedOut;

    public TargetHost(TargetStore targets, AccountStore accounts, string stateFolder, TransferBoard transfers, SyncLoop.Timing? timing = null, string? icon = null)
    {
        this.targets = targets;
        this.accounts = accounts;
        this.stateFolder = stateFolder;
        this.transfers = transfers;
        this.timing = timing ?? SyncLoop.Timing.Default;
        this.icon = icon;
    }

    /// <summary>The usual place: %LOCALAPPDATA%\Keepbox\state.</summary>
    public static string DefaultStateFolder => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Keepbox", "state");

    public bool IsRunning(Guid targetId)
    {
        lock (running) return running.TryGetValue(targetId, out var r) && r.Loop is not null;
    }

    /// <summary>Starts, stops and updates runners to match the targets, the accounts and <paramref name="paused"/>.</summary>
    public async Task Reconcile(bool paused)
    {
        await gate.WaitAsync();
        try
        {
            var wanted = targets.Targets.ToDictionary(t => t.Id);
            List<Runner> current;
            lock (running) current = [.. running.Values];

            // Gone: stop syncing (files only in the cloud go; downloaded ones stay).
            foreach (var r in current.Where(r => !wanted.ContainsKey(r.Target.Id)))
            {
                await r.DisposeAsync();
                lock (running) running.Remove(r.Target.Id);
                await Task.Run(() => Detach(r.Target));
            }

            foreach (var target in wanted.Values)
            {
                Runner? runner;
                lock (running) running.TryGetValue(target.Id, out runner);
                var account = accounts.Accounts.FirstOrDefault(a => a.Id == target.AccountId);
                var client = account is null ? null : accounts.Client(account);
                if (client is null)
                {
                    if (runner is not null) { await runner.DisposeAsync(); lock (running) running.Remove(target.Id); }
                    targets.SetStatus(target.Id, new TargetStatus.SignedOut());
                    continue;
                }
                if (runner is not null && (runner.Target.LocalPath != target.LocalPath || runner.Target.RootId != target.RootId))
                {
                    await runner.DisposeAsync();
                    lock (running) running.Remove(target.Id);
                    runner = null;
                }
                if (runner is null)
                {
                    try
                    {
                        runner = await Task.Run(() => Attach(target, account!, client));
                    }
                    catch (Exception e)
                    {
                        targets.SetStatus(target.Id, new TargetStatus.Error(e.Message));
                        continue;
                    }
                    lock (running) running[target.Id] = runner;
                }
                runner.Target = target;
                await runner.Apply(paused || target.Paused);
            }
            await ReconcileStreams();
        }
        finally { gate.Release(); }
    }

    /// <summary>
    /// Each account with a running target listens for activity in those targets'
    /// spaces: a change there nudges them (debounced by their loops). The loops'
    /// 5-minute poll stays as the backstop.
    /// </summary>
    async Task ReconcileStreams()
    {
        Dictionary<string, HashSet<Guid>> wanted = [];
        lock (running)
        {
            foreach (var r in running.Values.Where(r => r.Loop is not null))
            {
                if (!wanted.TryGetValue(r.Target.AccountId, out var spaces)) wanted[r.Target.AccountId] = spaces = [];
                spaces.Add(r.Target.SpaceId);
            }
        }
        foreach (var accountId in streams.Keys.Where(id => !wanted.ContainsKey(id)).ToList())
        {
            await streams[accountId].DisposeAsync();
            streams.Remove(accountId);
        }
        foreach (var (accountId, spaces) in wanted)
        {
            if (!streams.TryGetValue(accountId, out var stream))
            {
                var account = accounts.Accounts.FirstOrDefault(a => a.Id == accountId);
                if (account is null || accounts.Client(account) is not { } client) continue;
                stream = new RealtimeStream(client);
                stream.Changed += topics => Nudge(accountId, topics);
                stream.Revoked += _ => Nudge(accountId, null);
                stream.Resync += () => Nudge(accountId, null);
                stream.Unauthorized += () => SignedOut?.Invoke(account);
                streams[accountId] = stream;
                stream.Start();
            }
            stream.SetTopics(spaces.Select(Topic));
        }
    }

    static string Topic(Guid spaceId) => "activity:" + spaceId.ToString("D").ToLowerInvariant();

    /// <summary>A pass soon for an account's targets in these topics' spaces (null: all of its targets).</summary>
    void Nudge(string accountId, IReadOnlyList<string>? topics)
    {
        lock (running)
        {
            foreach (var r in running.Values.Where(r => r.Target.AccountId == accountId))
                if (topics is null || topics.Contains(Topic(r.Target.SpaceId))) r.Loop?.Nudge();
        }
    }

    /// <summary>Whether an account's realtime stream is connected (for tests and status).</summary>
    public bool Listening(string accountId) => streams.TryGetValue(accountId, out var s) && s.Connected;

    /// <summary>Asks every running target for a pass soon (the server said something changed).</summary>
    public void NudgeAll()
    {
        lock (running) foreach (var r in running.Values) r.Loop?.Nudge();
    }

    Runner Attach(SyncTarget target, Account account, KeepboxClient client)
    {
        if (CloudFilesFolder.Unsupported(target.LocalPath) is { } why) throw new NotSupportedException(why);
        CloudFilesFolder.Register(target.LocalPath, $"Keepbox - {target.Name}", "1.0", target.Id.ToString("N"), icon);
        var folder = new CloudFilesFolder(target.LocalPath,
            (id, version, offset, length, stream, ct) => client.DownloadRangeAsync(id, version, offset, length, stream, ct),
            transfers: transfers);
        folder.Connect();
        Directory.CreateDirectory(stateFolder);
        var store = new SyncStore(Path.Combine(stateFolder, target.Id.ToString("N") + ".sqlite"));
        var engine = new Engine(folder, target.SpaceId, target.RootId, client, store, Environment.MachineName, transfers);
        return new Runner(this, target, account, folder, engine);
    }

    void Detach(SyncTarget target)
    {
        try { CloudFilesFolder.Release(target.LocalPath); } catch (IOException) { }
        foreach (var suffix in new[] { ".sqlite", ".sqlite-wal", ".sqlite-shm" })
        {
            try { File.Delete(Path.Combine(stateFolder, target.Id.ToString("N") + suffix)); } catch (IOException) { }
        }
    }

    public async ValueTask DisposeAsync()
    {
        List<Runner> all;
        lock (running) { all = [.. running.Values]; running.Clear(); }
        foreach (var s in streams.Values) await s.DisposeAsync();
        streams.Clear();
        foreach (var r in all) await r.DisposeAsync();
    }

    /// <summary>One target while it runs.</summary>
    sealed class Runner(TargetHost host, SyncTarget target, Account account, CloudFilesFolder folder, Engine engine) : IAsyncDisposable
    {
        public SyncTarget Target { get; set; } = target;
        public SyncLoop? Loop { get; private set; }
        LocalWatcher? watcher;
        bool? pinned;
        CancellationTokenSource? hydrating;

        /// <summary>Running or paused, with the pin state for its mode. Opening files works either way.</summary>
        public async Task Apply(bool paused)
        {
            var offline = Target.Mode == SyncMode.Offline;
            if (pinned != offline)
            {
                folder.KeepOffline = offline;
                pinned = offline;
                hydrating?.Cancel();
                if (offline)
                {
                    var cts = hydrating = new CancellationTokenSource();
                    _ = Task.Run(async () =>
                    {
                        try { await folder.HydrateAllAsync(cts.Token); } catch (Exception) { }
                    });
                }
            }

            if (paused)
            {
                await StopLoop();
                host.targets.SetStatus(Target.Id, new TargetStatus.Paused());
                return;
            }
            if (Loop is not null) return;
            engine.Status += OnStatus;
            Loop = new SyncLoop(engine.PassAsync, host.timing);
            Loop.Passed += OnPassed;
            watcher = new LocalWatcher(folder.Root, Loop.Nudge, CloudFilesFolder.IsInSync);
            host.targets.SetStatus(Target.Id, new TargetStatus.Starting());
            Loop.Start();
        }

        void OnStatus(IReadOnlySet<string> pending, IReadOnlyDictionary<string, string> failed)
        {
            if (pending.Count > 0) host.targets.SetStatus(Target.Id, new TargetStatus.Syncing(pending.Count));
        }

        void OnPassed(PassResult? result, Exception? error)
        {
            if (error is KeepboxException { Kind: KeepboxErrorKind.Unauthorized })
            {
                host.targets.SetStatus(Target.Id, new TargetStatus.SignedOut());
                host.SignedOut?.Invoke(account);
                return;
            }
            host.targets.SetStatus(Target.Id, error is not null
                ? new TargetStatus.Error(Describe(error))
                : result!.Failures.Count switch
                {
                    0 when result.Again => new TargetStatus.Syncing(0),
                    0 => result.Skipped.Count switch
                    {
                        0 => new TargetStatus.UpToDate(),
                        1 => new TargetStatus.Error("1 item can’t sync to this PC: " + result.Skipped[0]),
                        var n => new TargetStatus.Error($"{n} items can’t sync to this PC (names Windows doesn’t allow), e.g. {result.Skipped[0]}"),
                    },
                    1 => new TargetStatus.Error("1 item couldn’t sync: " + result.Failures[0]),
                    var n => new TargetStatus.Error($"{n} items couldn’t sync"),
                });
        }

        static string Describe(Exception e) => e switch
        {
            KeepboxException { Kind: KeepboxErrorKind.Offline } => "Offline: syncing resumes when you’re connected",
            KeepboxException { Kind: KeepboxErrorKind.Network } => "Can’t reach the server",
            _ => e.Message,
        };

        async Task StopLoop()
        {
            watcher?.Dispose();
            watcher = null;
            if (Loop is { } loop)
            {
                Loop = null;
                engine.Status -= OnStatus;
                await loop.DisposeAsync();
            }
        }

        public async ValueTask DisposeAsync()
        {
            hydrating?.Cancel();
            await StopLoop();
            folder.Dispose();
        }
    }
}
