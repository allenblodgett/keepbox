using Microsoft.UI.Dispatching;
using Keepbox.CloudFiles;
using Keepbox.Core;
using Keepbox.Sync;

namespace Keepbox.Windows;

/// <summary>
/// The app's state: accounts, sync targets, pausing, and what the tray shows
/// (as DesktopModel on the Mac). <see cref="Changed"/> fires on the UI thread.
/// </summary>
public sealed class AppModel : IAsyncDisposable
{
    /// <summary>
    /// %LOCALAPPDATA%\Keepbox: accounts, targets, tokens (DPAPI) and sync state. Debug
    /// builds take KEEPBOX_DATA_FOLDER instead, so test runs never touch the real one.
    /// </summary>
    public static string DataFolder { get; } =
#if DEBUG
        Environment.GetEnvironmentVariable("KEEPBOX_DATA_FOLDER") is { Length: > 0 } test ? test :
#endif
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Keepbox");

    public AccountStore Accounts { get; }
    public TargetStore Targets { get; }
    public TransferBoard Transfers { get; } = new();
    readonly TargetHost host;
    readonly DispatcherQueue ui;
    readonly DispatcherQueueTimer changedSoon;
    CancellationTokenSource? pauseTimer;

    public bool Paused { get; private set; }
    public DateTimeOffset? PausedUntil { get; private set; }

    // The popover's lists, for the current account.
    public IReadOnlyList<ActivityItem> YourActivity { get; private set; } = [];
    public IReadOnlyList<ActivityItem> SharingActivity { get; private set; } = [];
    public IReadOnlyList<AppNotification> Notifications { get; private set; } = [];
    public int Unread { get; private set; }
    public string? LoadError { get; private set; }

    /// <summary>Something to show changed (a few times a second at most).</summary>
    public event Action? Changed;

    public AppModel(DispatcherQueue ui)
    {
        this.ui = ui;
        Directory.CreateDirectory(DataFolder);
        Accounts = new AccountStore(Path.Combine(DataFolder, "accounts.json"), new DpapiTokenStore(Path.Combine(DataFolder, "tokens")));
        Targets = new TargetStore(Path.Combine(DataFolder, "targets.json"));
        host = new TargetHost(Targets, Accounts, Path.Combine(DataFolder, "state"), Transfers,
            icon: Path.Combine(AppContext.BaseDirectory, "Assets", "Keepbox.ico"));

        changedSoon = ui.CreateTimer();
        changedSoon.Interval = TimeSpan.FromMilliseconds(150);
        changedSoon.IsRepeating = false;
        changedSoon.Tick += (_, _) => Changed?.Invoke();

        Accounts.Changed += () => { Reconcile(); Notify(); };
        Targets.Changed += Notify;
        Transfers.Changed += Notify;
        host.SignedOut += account => ui.TryEnqueue(() => Notify());
        targetIds = Targets.Targets.Select(t => (t.Id, t.Paused, t.Mode, t.LocalPath)).ToHashSet();
        Targets.Changed += () =>
        {
            // Only a change to the list (not a status) needs the host.
            var now = Targets.Targets.Select(t => (t.Id, t.Paused, t.Mode, t.LocalPath)).ToHashSet();
            if (now.SetEquals(targetIds)) return;
            targetIds = now;
            Reconcile();
        };
    }

    HashSet<(Guid, bool, SyncMode, string)> targetIds;

    public void Start()
    {
        Reconcile();
#if DEBUG
        _ = TestSignInAsync();
#endif
    }

#if DEBUG
    /// <summary>
    /// For automated runs against the dev server only (never production):
    /// KEEPBOX_TEST_SERVER, _EMAIL and _PASSWORD sign in without the browser;
    /// KEEPBOX_TEST_FOLDER adds the personal space, on demand, in that folder.
    /// </summary>
    async Task TestSignInAsync()
    {
        var env = Environment.GetEnvironmentVariables();
        if (env["KEEPBOX_TEST_SERVER"] is not string server || env["KEEPBOX_TEST_EMAIL"] is not string email
            || env["KEEPBOX_TEST_PASSWORD"] is not string password) return;
        try
        {
            var discovery = await ServerDiscovery.DiscoverAsync(server);
            if (Accounts.Accounts.FirstOrDefault(a => a.InstanceId == discovery.InstanceId) is not { } account || Accounts.Client(account) is null)
            {
                using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(discovery.ApiBaseUrl + "/auth/login"));
                request.Headers.Add("Origin", discovery.PublicUrl.GetLeftPart(UriPartial.Authority));
                request.Content = System.Net.Http.Json.JsonContent.Create(new { email, password });
                using var response = await KeepboxClient.DefaultHttp.SendAsync(request);
                response.EnsureSuccessStatusCode();
                var token = System.Text.Json.JsonDocument.Parse(await response.Content.ReadAsStringAsync()).RootElement.GetProperty("token").GetString()!;
                account = await Accounts.AddAsync(discovery, token);
            }
            if (env["KEEPBOX_TEST_FOLDER"] is string folder && Targets.For(account.Id).Count == 0
                && Accounts.Client(account) is { } client
                && (await client.SpacesAsync()).FirstOrDefault(s => s.IsPersonal) is { } personal)
            {
                Targets.Add(new SyncTarget(Guid.NewGuid(), account.Id, personal.Id, personal.Name, null, null, SyncMode.OnDemand, folder, personal.CanEdit));
            }
        }
        catch (Exception e)
        {
            LoadError = "Test sign-in failed: " + e.Message;
        }
    }
#endif

    void Reconcile() => _ = host.Reconcile(Paused);

    void Notify() => ui.TryEnqueue(() =>
    {
        if (!changedSoon.IsRunning) changedSoon.Start();
    });

    public KeepboxClient? Client => Accounts.Current is { } a ? Accounts.Client(a) : null;

    public Overall Overall => Overall.Of(
        Accounts.Accounts.Count > 0, Paused,
        Targets.Targets.Select(Targets.Status), Transfers.Active);

    /// <summary>Fresh activity and notifications for the current account (when the popover opens).</summary>
    public async Task RefreshAsync()
    {
        if (Accounts.Current is not { } account || Accounts.Client(account) is not { } client)
        {
            YourActivity = SharingActivity = [];
            Notifications = [];
            Unread = 0;
            Changed?.Invoke();
            return;
        }
        try
        {
            var mine = client.ActivityAsync("me", limit: 30);
            var others = client.ActivityAsync("others", limit: 30);
            var bell = client.NotificationsAsync(30);
            await Task.WhenAll(mine, others, bell);
            YourActivity = mine.Result.Items;
            SharingActivity = others.Result.Items;
            Notifications = bell.Result.Items;
            Unread = bell.Result.Unread;
            LoadError = null;
        }
        catch (KeepboxException e) when (e.Kind == KeepboxErrorKind.Unauthorized)
        {
            Accounts.Forget(account);
        }
        catch (Exception e)
        {
            LoadError = e is KeepboxException { Kind: KeepboxErrorKind.Network or KeepboxErrorKind.Offline }
                ? "Can’t reach the server right now."
                : e.Message;
        }
        Changed?.Invoke();
    }

    public async Task MarkNotificationsReadAsync()
    {
        if (Unread == 0 || Client is not { } client) return;
        try { await client.MarkNotificationsReadAsync(); } catch (KeepboxException) { }
        Unread = 0;
        Changed?.Invoke();
    }

    /// <summary>Every target, for a while (null: until resumed).</summary>
    public void Pause(TimeSpan? duration)
    {
        Paused = true;
        PausedUntil = duration is { } d ? DateTimeOffset.Now + d : null;
        pauseTimer?.Cancel();
        if (duration is { } wait)
        {
            var cts = pauseTimer = new CancellationTokenSource();
            _ = Task.Delay(wait, cts.Token).ContinueWith(t =>
            {
                if (!t.IsCanceled) ui.TryEnqueue(Resume);
            }, TaskScheduler.Default);
        }
        Reconcile();
        Changed?.Invoke();
    }

    public void Resume()
    {
        pauseTimer?.Cancel();
        Paused = false;
        PausedUntil = null;
        Reconcile();
        Changed?.Invoke();
    }

    /// <summary>Signs out on the server and stops this PC syncing that account (nothing is deleted on the server).</summary>
    public async Task SignOutAsync(Account account)
    {
        Targets.RemoveAll(account.Id);
        await Accounts.RemoveAsync(account);
    }

    /// <summary>
    /// A page on the account's server ("/files?open=…"). A link the server sent (a notification's)
    /// may only lead to the same server: an absolute link elsewhere gives null.
    /// </summary>
    public Uri? WebUrl(string path, Account? account = null)
    {
        if ((account ?? Accounts.Current) is not { } a || !Uri.TryCreate(a.PublicUrl, path, out var url)) return null;
        return string.Equals(url.Host, a.PublicUrl.Host, StringComparison.OrdinalIgnoreCase) ? url : null;
    }

    /// <summary>
    /// A web page in the browser. Only http(s): the server supplies these addresses, and the shell
    /// would otherwise run anything it's given (a file share, "file:", "search-ms:" and other handlers).
    /// </summary>
    public static void Open(Uri? url)
    {
        if (url is null) return;
        if (!IsWebAddress(url))
        {
            Log.Write($"Not opening {url}: only web addresses open from Keepbox");
            return;
        }
        Launch(new System.Diagnostics.ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true });
    }

    public static bool IsWebAddress(Uri url) =>
        url.IsAbsoluteUri && (url.Scheme == Uri.UriSchemeHttps || url.Scheme == Uri.UriSchemeHttp) && !string.IsNullOrEmpty(url.Host);

    static void Launch(System.Diagnostics.ProcessStartInfo start)
    {
        try { System.Diagnostics.Process.Start(start); }
        catch (Exception e) { Log.Error($"Opening {start.FileName} {start.Arguments}", e); }
    }

    /// <summary>The folder in File Explorer (explorer.exe itself, not whatever the shell maps the path to).</summary>
    public static void Reveal(SyncTarget target)
    {
        Directory.CreateDirectory(target.LocalPath);
        var explorer = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe");
        var start = new System.Diagnostics.ProcessStartInfo(explorer) { UseShellExecute = false };
        start.ArgumentList.Add(Path.GetFullPath(target.LocalPath));
        Launch(start);
    }

    public async ValueTask DisposeAsync()
    {
        pauseTimer?.Cancel();
        await host.DisposeAsync();
    }
}
