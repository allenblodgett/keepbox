namespace Keepbox.Sync;

/// <summary>A file or folder on the server, as the sync feed last described it.</summary>
public sealed record RemoteItem(
    Guid Id,
    Guid? ParentId,
    string Name,
    bool IsFolder,
    Guid? VersionId = null,
    string? Sha256 = null,
    long? Size = null,
    DateTimeOffset ModifiedAt = default);

/// <summary>
/// A file or folder in the local folder now. <see cref="Path"/> is relative, with
/// "/" ("Projects/plan.md"). <see cref="FileId"/> survives renames and moves within
/// the folder (the NTFS file id, or the inode): how a local move is recognized.
/// </summary>
public sealed record LocalItem(string Path, bool IsFolder, long Size = 0, double Mtime = 0, ulong FileId = 0);

/// <summary>What both sides agreed on after the last sync of this item.</summary>
public sealed record BaseItem(
    string Path,
    Guid NodeId,
    bool IsFolder,
    Guid? VersionId = null,
    long Size = 0,
    double Mtime = 0,
    ulong FileId = 0)
{
    /// <summary>Whether the local item is still the one that was synced.</summary>
    public bool Unchanged(LocalItem local) =>
        IsFolder ? local.IsFolder : !local.IsFolder && local.Size == Size && Math.Abs(local.Mtime - Mtime) < 0.001;
}

/// <summary>One step to bring the two sides together.</summary>
public abstract record SyncAction(string Path)
{
    // The server changed: bring it here.
    public sealed record CreateLocalFolder(string Path, Guid NodeId) : SyncAction(Path);
    public sealed record Download(string Path, Guid NodeId) : SyncAction(Path);
    public sealed record MoveLocal(string From, string To, Guid NodeId) : SyncAction(To);
    /// <summary>To the Recycle Bin (or the Mac's Trash), never deleted outright.</summary>
    public sealed record TrashLocal(string Path) : SyncAction(Path);
    // This computer changed: take it to the server.
    public sealed record CreateRemoteFolder(string Path) : SyncAction(Path);
    /// <summary>A new file (NodeId null) or a new version.</summary>
    public sealed record Upload(string Path, Guid? NodeId) : SyncAction(Path);
    public sealed record MoveRemote(Guid NodeId, string To) : SyncAction(To);
    /// <summary>To Keepbox's trash, restorable on the web.</summary>
    public sealed record TrashRemote(Guid NodeId, string Path) : SyncAction(Path);
    // Both sides.
    /// <summary>Both have a file here: the same bytes are linked; different bytes keep the local copy as a "conflicted copy".</summary>
    public sealed record Compare(string Path, Guid NodeId) : SyncAction(Path);
    /// <summary>Both sides have this folder: remember they're the same.</summary>
    public sealed record LinkFolder(string Path, Guid NodeId) : SyncAction(Path);
    /// <summary>Gone on both sides, or now only local (it uploads as new): forget the old link.</summary>
    public sealed record Forget(string Path) : SyncAction(Path);

    /// <summary>Moves before anything uses the new places, folders before their contents, deletions last.</summary>
    public int Rank => this switch
    {
        Forget => 0,
        MoveLocal or MoveRemote => 1,
        CreateLocalFolder or CreateRemoteFolder or LinkFolder => 2,
        Compare or Download or Upload => 3,
        _ => 4, // TrashLocal, TrashRemote
    };
}

/// <summary>
/// Decides what to do (ADR-0042, ADR-0043), from three pictures: the server now,
/// the folder now, and what both agreed on last time. Pure, so every case is
/// tested. A line-for-line port of the Mac's planner.
/// </summary>
public static class Planner
{
    /// <summary>Paths compare without case, as on Windows and the server.</summary>
    public static string Key(string path) => path.ToLowerInvariant();

    public static int Depth(string path) => path.Split('/', StringSplitOptions.RemoveEmptyEntries).Length;

    public static bool IsInside(string path, string folder) => Key(path).StartsWith(Key(folder) + "/", StringComparison.Ordinal);

    /// <summary>
    /// Server paths for the items in scope (under the synced folder, or the space's top level).
    /// Items whose names Windows can't hold (<see cref="SafePaths.Unsyncable"/>) are left out, with
    /// everything inside them, and listed in <paramref name="skipped"/> (path as on the server, and why).
    /// </summary>
    public static Dictionary<Guid, string> RemotePaths(IReadOnlyDictionary<Guid, RemoteItem> remote, Guid? rootId,
        IDictionary<Guid, (string Path, string Reason)>? skipped = null)
    {
        var paths = new Dictionary<Guid, string>();
        string? PathOf(Guid id, int seen)
        {
            if (paths.TryGetValue(id, out var known)) return known;
            if (seen >= 256 || !remote.TryGetValue(id, out var item)) return null;
            string? parentPath = item.ParentId == rootId ? ""
                : item.ParentId is { } parent && PathOf(parent, seen + 1) is { } p ? p + "/"
                : null; // its folder isn't in scope (or isn't known yet)
            if (parentPath is null) return null;
            if (SafePaths.Unsyncable(item.Name) is { } why)
            {
                skipped?.TryAdd(id, (parentPath + item.Name, why));
                return null;
            }
            return paths[id] = parentPath + item.Name;
        }
        foreach (var id in remote.Keys) PathOf(id, 0);
        return paths;
    }

    /// <summary>The server's items that can't sync to Windows because of their names, and why.</summary>
    public static List<(string Path, string Reason)> Unsyncable(IReadOnlyDictionary<Guid, RemoteItem> remote, Guid? rootId)
    {
        var skipped = new Dictionary<Guid, (string Path, string Reason)>();
        RemotePaths(remote, rootId, skipped);
        return [.. skipped.Values.OrderBy(s => s.Path, StringComparer.Ordinal)];
    }

    public static List<SyncAction> Plan(IReadOnlyDictionary<Guid, RemoteItem> remote, Guid? rootId,
        IReadOnlyList<LocalItem> local, IReadOnlyList<BaseItem> @base)
    {
        var remotePath = RemotePaths(remote, rootId);
        var localByKey = new Dictionary<string, LocalItem>();
        foreach (var l in local) localByKey.TryAdd(Key(l.Path), l);
        var baseKeys = @base.Select(b => Key(b.Path)).ToHashSet();
        var baseByNode = new Dictionary<Guid, BaseItem>();
        foreach (var b in @base) baseByNode.TryAdd(b.NodeId, b);
        var baseByKey = new Dictionary<string, BaseItem>();
        foreach (var b in @base) baseByKey.TryAdd(Key(b.Path), b);
        // Local items not where the last sync left anything: new, or moved here.
        var unbasedById = new Dictionary<ulong, LocalItem>();
        foreach (var l in local.Where(l => !baseKeys.Contains(Key(l.Path)) && l.FileId != 0)) unbasedById.TryAdd(l.FileId, l);

        var actions = new List<SyncAction>();
        var handled = new HashSet<string>(); // local keys accounted for

        // Locally changed or new anywhere under a folder (so it isn't thrown away).
        bool HasLocalWork(string folder) => local.Any(item =>
            IsInside(item.Path, folder) && (!baseByKey.TryGetValue(Key(item.Path), out var b) || !b.Unchanged(item)));

        // Folders moved or renamed as a whole, on each side: what's inside moves with
        // them, so their contents' new places aren't moves of their own.
        var remoteFolderMoves = new List<(string From, string To)>();
        var localFolderMoves = new List<(string From, string To)>();
        foreach (var b in @base.Where(b => b.IsFolder))
        {
            if (remotePath.TryGetValue(b.NodeId, out var rp) && Key(rp) != Key(b.Path)) remoteFolderMoves.Add((b.Path, rp));
            if (!localByKey.ContainsKey(Key(b.Path)) && b.FileId != 0 && unbasedById.TryGetValue(b.FileId, out var moved) && moved.IsFolder)
                localFolderMoves.Add((b.Path, moved.Path));
        }
        // Where a path ends up once the enclosing folder's move (deepest first) is applied.
        static string Carried(string path, List<(string From, string To)> moves)
        {
            var move = moves.Where(m => IsInside(path, m.From)).OrderByDescending(m => Depth(m.From)).FirstOrDefault();
            return move.From is null ? path : move.To + path[move.From.Length..];
        }

        // 1. Everything that was in sync last time.
        foreach (var b in @base)
        {
            remote.TryGetValue(b.NodeId, out var r);
            string? rPath = r is not null && remotePath.TryGetValue(b.NodeId, out var p) ? p : null;
            // Here, at its old place or carried along by its folder's local move.
            var localPath = localByKey.ContainsKey(Key(b.Path)) ? b.Path : Carried(b.Path, localFolderMoves);
            localByKey.TryGetValue(Key(localPath), out var l);

            if (r is null || rPath is null)
            {
                // Gone from the server (deleted, trashed, moved out of scope, or access lost).
                if (l is not null)
                {
                    handled.Add(Key(l.Path));
                    if (b.IsFolder ? HasLocalWork(b.Path) : !b.Unchanged(l))
                        actions.Add(new SyncAction.Forget(b.Path)); // changed here since: keep it, it uploads as new
                    else if (!@base.Any(o => o.NodeId != b.NodeId && IsInside(b.Path, o.Path) && !remote.ContainsKey(o.NodeId)))
                        actions.Add(new SyncAction.TrashLocal(b.Path)); // (a folder going takes its contents)
                    else
                        actions.Add(new SyncAction.Forget(b.Path));
                }
                else
                {
                    actions.Add(new SyncAction.Forget(b.Path));
                }
                continue;
            }

            var remoteChanged = !b.IsFolder && r.VersionId != b.VersionId;
            // Its own move on the server, beyond its folder's.
            var remoteMoved = Key(rPath) != Key(Carried(b.Path, remoteFolderMoves));
            // Where it is here once folder moves from the server are done.
            var herePath = Carried(localPath, remoteFolderMoves);

            if (l is null)
            {
                // Not where it was here: moved locally (same file id elsewhere), or deleted.
                if (b.FileId != 0 && unbasedById.TryGetValue(b.FileId, out var moved) && moved.IsFolder == b.IsFolder)
                {
                    handled.Add(Key(moved.Path));
                    if (remoteMoved)
                        actions.Add(new SyncAction.MoveLocal(moved.Path, rPath, b.NodeId)); // moved on both sides: the server's place wins
                    else
                        actions.Add(new SyncAction.MoveRemote(b.NodeId, moved.Path));
                    var finalPath = remoteMoved ? rPath : moved.Path;
                    if (!b.IsFolder)
                    {
                        var localChanged = moved.Size != b.Size || Math.Abs(moved.Mtime - b.Mtime) >= 0.001;
                        if (remoteChanged && localChanged) actions.Add(new SyncAction.Compare(finalPath, b.NodeId));
                        else if (remoteChanged) actions.Add(new SyncAction.Download(finalPath, b.NodeId));
                        else if (localChanged) actions.Add(new SyncAction.Upload(finalPath, b.NodeId));
                    }
                }
                else if (remoteChanged)
                {
                    actions.Add(new SyncAction.Download(rPath, b.NodeId)); // deleted here, edited there: the edit comes back
                }
                else if (!@base.Any(o => o.NodeId != b.NodeId && IsInside(b.Path, o.Path) && !localByKey.ContainsKey(Key(o.Path))))
                {
                    // Deleted here (a deleted folder's contents go with it, so only the top is trashed).
                    actions.Add(new SyncAction.TrashRemote(b.NodeId, b.Path));
                }
                else
                {
                    actions.Add(new SyncAction.Forget(b.Path));
                }
                continue;
            }

            handled.Add(Key(l.Path));
            if (l.IsFolder != b.IsFolder)
            {
                actions.Add(new SyncAction.Compare(rPath, b.NodeId)); // a file became a folder (or the reverse) here: keep both
                continue;
            }
            if (remoteMoved) actions.Add(new SyncAction.MoveLocal(herePath, rPath, b.NodeId));
            if (!b.IsFolder)
            {
                var localChanged = !b.Unchanged(l);
                if (remoteChanged && localChanged) actions.Add(new SyncAction.Compare(rPath, b.NodeId));
                else if (remoteChanged) actions.Add(new SyncAction.Download(rPath, b.NodeId));
                else if (localChanged) actions.Add(new SyncAction.Upload(rPath, b.NodeId));
            }
        }

        // 2. New on the server.
        foreach (var (id, r) in remote)
        {
            if (baseByNode.ContainsKey(id) || !remotePath.TryGetValue(id, out var rPath)) continue;
            if (localByKey.TryGetValue(Key(rPath), out var l) && !handled.Contains(Key(rPath)))
            {
                handled.Add(Key(l.Path));
                actions.Add(r.IsFolder && l.IsFolder ? new SyncAction.LinkFolder(rPath, id) : new SyncAction.Compare(rPath, id));
            }
            else if (!handled.Contains(Key(rPath)))
            {
                handled.Add(Key(rPath));
                actions.Add(r.IsFolder ? new SyncAction.CreateLocalFolder(rPath, id) : new SyncAction.Download(rPath, id));
            }
        }

        // 3. New on this computer.
        foreach (var l in local.Where(l => !handled.Contains(Key(l.Path)) && !baseKeys.Contains(Key(l.Path))))
            actions.Add(l.IsFolder ? new SyncAction.CreateRemoteFolder(l.Path) : new SyncAction.Upload(l.Path, null));
        // Linked last time, gone from the server, still here (changed, or inside a folder
        // kept for its changes): it goes up again as new.
        var trashedHere = actions.OfType<SyncAction.TrashLocal>().Select(a => a.Path).ToList();
        foreach (var path in actions.OfType<SyncAction.Forget>().Select(a => a.Path).ToList())
        {
            if (baseByKey.TryGetValue(Key(path), out var b) && remote.ContainsKey(b.NodeId)) continue;
            if (!localByKey.TryGetValue(Key(path), out var l) || trashedHere.Any(t => IsInside(path, t))) continue;
            actions.Add(l.IsFolder ? new SyncAction.CreateRemoteFolder(l.Path) : new SyncAction.Upload(l.Path, null));
        }

        return Order(actions);
    }

    /// <summary>Runs in rank order; within a rank, shallow first, except deletions (deep first).</summary>
    public static List<SyncAction> Order(IEnumerable<SyncAction> actions)
    {
        var seen = new HashSet<SyncAction>();
        return actions.Where(seen.Add).OrderBy(a => a.Rank)
            .ThenBy(a => a.Rank == 4 ? -Depth(a.Path) : Depth(a.Path))
            .ThenBy(a => a.Path, StringComparer.Ordinal)
            .ToList();
    }
}
