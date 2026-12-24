namespace Keepbox.Sync;

/// <summary>
/// Changes in a target's folder, as they happen (ReadDirectoryChangesW on
/// Windows, through FileSystemWatcher): names, contents and sizes, not the
/// attribute churn that placeholders and pin states make. Each change, or a
/// lost batch (the buffer overflowed), calls <paramref name="changed"/>; the
/// <see cref="SyncLoop"/> gathers them into one pass.
/// </summary>
public sealed class LocalWatcher : IDisposable
{
    readonly FileSystemWatcher watcher;
    readonly string root;
    readonly Action changed;
    readonly Func<string, bool>? inSync;

    /// <param name="inSync">
    /// Whether a file still matches the server (Cloud Files: an in-sync placeholder).
    /// A "changed" event for one is Windows downloading it, not an edit: an edit
    /// takes it out of sync first.
    /// </param>
    public LocalWatcher(string root, Action changed, Func<string, bool>? inSync = null)
    {
        this.root = Path.GetFullPath(root);
        this.changed = changed;
        this.inSync = inSync;
        Directory.CreateDirectory(this.root);
        watcher = new FileSystemWatcher(this.root)
        {
            IncludeSubdirectories = true,
            NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite | NotifyFilters.Size,
            InternalBufferSize = 64 * 1024,
        };
        watcher.Created += OnEvent;
        watcher.Changed += OnEvent;
        watcher.Deleted += OnEvent;
        watcher.Renamed += OnEvent;
        watcher.Error += (_, _) => changed(); // missed some: a pass looks at everything anyway
        watcher.EnableRaisingEvents = true;
    }

    void OnEvent(object sender, FileSystemEventArgs e)
    {
        if (e.ChangeType == WatcherChangeTypes.Changed && inSync is not null)
        {
            try
            {
                if (inSync(e.FullPath)) return;
            }
            catch (IOException) { } // gone meanwhile: let the pass look
            catch (UnauthorizedAccessException) { }
        }
        if (Matters(e.FullPath) || (e is RenamedEventArgs r && Matters(r.OldFullPath))) changed();
    }

    /// <summary>Whether a change to this path is the sync's business (not ignored names, not our own temp files).</summary>
    bool Matters(string full)
    {
        if (!full.StartsWith(root, StringComparison.OrdinalIgnoreCase)) return false;
        var relative = full[root.Length..].TrimStart(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (relative.Length == 0) return false;
        foreach (var part in relative.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar))
            if (PlainFolder.Ignored(part)) return false;
        return true;
    }

    public void Dispose() => watcher.Dispose();
}
