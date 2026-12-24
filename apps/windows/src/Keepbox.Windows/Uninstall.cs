using Keepbox.CloudFiles;
using Keepbox.Core;
using Keepbox.Sync;

namespace Keepbox.Windows;

/// <summary>
/// "Keepbox.exe --uninstall", which the uninstaller runs before removing the app:
/// every synced folder stops being a sync root (cloud-only files go, downloaded
/// ones stay as ordinary files) and leaves File Explorer; each account is signed
/// out on its server (briefly, best effort); the start-at-sign-in entry and
/// Keepbox's data folder go. Nothing is deleted on the server.
/// </summary>
public static class Uninstall
{
    public const string Argument = "--uninstall";

    public static int Run()
    {
        var data = AppModel.DataFolder;
        try
        {
            var targets = new TargetStore(Path.Combine(data, "targets.json"));
            foreach (var target in targets.Targets)
            {
                try { CloudFilesFolder.Release(target.LocalPath); } catch (Exception) { }
            }
        }
        catch (Exception) { }
        // Any left over (a target removed while the app was killed, say).
        foreach (var (id, path) in CloudFilesFolder.RegisteredRoots())
        {
            try
            {
                if (path.Length > 0) CloudFilesFolder.Release(path); else CloudFilesFolder.UnregisterId(id);
            }
            catch (Exception) { }
        }

        try
        {
            var accounts = new AccountStore(Path.Combine(data, "accounts.json"), new DpapiTokenStore(Path.Combine(data, "tokens")));
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            foreach (var account in accounts.Accounts.ToList())
            {
                try { accounts.RemoveAsync(account, cts.Token).GetAwaiter().GetResult(); } catch (Exception) { }
            }
        }
        catch (Exception) { }

        try { StartAtSignIn.Enabled = false; } catch (Exception) { }
        try { Directory.Delete(data, recursive: true); } catch (Exception) { }
        return 0;
    }
}
