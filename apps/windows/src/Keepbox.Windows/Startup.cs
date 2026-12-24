using Microsoft.Win32;

namespace Keepbox.Windows;

/// <summary>"Open Keepbox when you sign in": the per-user Run key, starting in the tray.</summary>
public static class StartAtSignIn
{
    const string Key = @"Software\Microsoft\Windows\CurrentVersion\Run";
    const string Name = "Keepbox";
    public const string BackgroundArgument = "--background";

    static string Command => $"\"{Environment.ProcessPath}\" {BackgroundArgument}";

    public static bool Enabled
    {
        get
        {
            using var key = Registry.CurrentUser.OpenSubKey(Key);
            return key?.GetValue(Name) is string;
        }
        set
        {
            using var key = Registry.CurrentUser.CreateSubKey(Key, writable: true);
            if (value) key.SetValue(Name, Command);
            else key.DeleteValue(Name, throwOnMissingValue: false);
        }
    }

    /// <summary>On every start: keeps the entry pointing at this copy of the app (it may have moved).</summary>
    public static void Refresh()
    {
        if (Enabled) Enabled = true;
    }
}

/// <summary>
/// One Keepbox per Windows session: a second start asks the first to show its
/// window, then leaves.
/// </summary>
public sealed class SingleInstance : IDisposable
{
    readonly Mutex mutex;
    readonly EventWaitHandle show;
    readonly RegisteredWaitHandle? waiting;

    public bool IsFirst { get; }

    public SingleInstance(Action onShow)
    {
        // Local\ is already one per Windows session (so per signed-in person). A debug run with
        // its own data folder is its own instance, beside an installed Keepbox.
        var name = "Keepbox";
#if DEBUG
        if (Environment.GetEnvironmentVariable("KEEPBOX_DATA_FOLDER") is { Length: > 0 } folder)
            name += "-" + Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(folder.ToLowerInvariant())))[..12];
#endif
        mutex = new Mutex(true, $@"Local\{name}-app", out var created);
        IsFirst = created;
        show = new EventWaitHandle(false, EventResetMode.AutoReset, $@"Local\{name}-show");
        if (IsFirst)
            waiting = ThreadPool.RegisterWaitForSingleObject(show, (_, _) => onShow(), null, Timeout.Infinite, executeOnlyOnce: false);
        else
            show.Set();
    }

    public void Dispose()
    {
        waiting?.Unregister(null);
        show.Dispose();
        if (IsFirst) mutex.ReleaseMutex();
        mutex.Dispose();
    }
}
