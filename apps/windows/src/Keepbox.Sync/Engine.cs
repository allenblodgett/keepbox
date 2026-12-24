using Keepbox.Core;

namespace Keepbox.Sync;

/// <summary>Tells the app what's moving, for the tray's "Syncing now".</summary>
public interface ITransferReporter
{
    void Start(string id, string name, bool upload, long? total);
    void Progress(string id, long done);
    void Finish(string id, Exception? error);
}

/// <summary>How a pass went.</summary>
public sealed class PassResult
{
    /// <summary>Steps carried out.</summary>
    public int Done { get; set; }
    /// <summary>Steps that failed (retried next pass), with why.</summary>
    public List<string> Failures { get; } = [];
    /// <summary>Conflicted copies made (they upload on the next pass).</summary>
    public int Conflicts { get; set; }
    /// <summary>Server items left alone because Windows can't hold their names ("path: why"): not retried, the server has to rename them.</summary>
    public List<string> Skipped { get; } = [];
    /// <summary>Worth another pass soon (something was left for it).</summary>
    public bool Again => Conflicts > 0 || Failures.Count > 0;
}

/// <summary>
/// One target's sync (ADR-0043): a folder kept in step with a space or a folder in
/// it, both ways. One pass at a time: pull the server's changes, look at the
/// folder, plan, carry it out. A port of the Mac engine over <see cref="ILocalSide"/>.
/// </summary>
public sealed class Engine(
    ILocalSide local,
    Guid spaceId,
    Guid? rootId,
    KeepboxClient client,
    SyncStore store,
    string deviceName,
    ITransferReporter? transfers = null,
    double settleSeconds = 2)
{
    Dictionary<Guid, RemoteItem> remote = [];
    Dictionary<string, BaseItem> @base = [];
    readonly SemaphoreSlim gate = new(1, 1);

    /// <summary>What's waiting and what failed (relative paths), for status: on every change during a pass.</summary>
    public event Action<IReadOnlySet<string>, IReadOnlyDictionary<string, string>>? Status;

    public async Task<PassResult> PassAsync(CancellationToken ct = default)
    {
        await gate.WaitAsync(ct);
        try { return await RunAsync(ct); }
        finally { gate.Release(); }
    }

    async Task<PassResult> RunAsync(CancellationToken ct)
    {
        await PullAsync(ct);
        @base = ByKey(store.LoadBase());
        // Files written a moment ago may still be being written: next pass.
        var settled = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() / 1000.0 - settleSeconds;
        var scanned = local.Scan();
        var busy = scanned.Where(l => !l.IsFolder && l.Mtime >= settled).Select(l => Planner.Key(l.Path)).ToHashSet();
        var current = scanned.Where(l => l.IsFolder || l.Mtime < settled).ToList();
        var actions = Planner.Plan(remote, rootId, current, [.. @base.Values])
            .Where(a => !busy.Contains(Planner.Key(a.Path))).ToList();

        var result = new PassResult();
        var pending = actions.Select(a => a.Path).Concat(scanned.Where(l => busy.Contains(Planner.Key(l.Path))).Select(l => l.Path)).ToHashSet();
        var failed = new Dictionary<string, string>();
        foreach (var (path, reason) in Planner.Unsyncable(remote, rootId))
        {
            result.Skipped.Add($"“{path}” {reason}");
            failed.TryAdd(path, "Can’t sync to this PC: the name " + reason);
        }
        Status?.Invoke(pending, failed);
        foreach (var action in actions)
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                if (await PerformAsync(action, ct)) result.Conflicts++;
                result.Done++;
            }
            catch (OperationCanceledException) { throw; }
            catch (KeepboxException e) when (e.Kind == KeepboxErrorKind.Cancelled) { throw; }
            catch (Exception e)
            {
                result.Failures.Add($"{action.Path}: {e.Message}");
                failed[action.Path] = e.Message;
            }
            pending.Remove(action.Path);
            Status?.Invoke(pending, failed);
        }
        return result;
    }

    static Dictionary<string, BaseItem> ByKey(IEnumerable<BaseItem> items)
    {
        var map = new Dictionary<string, BaseItem>();
        foreach (var b in items) map.TryAdd(Planner.Key(b.Path), b);
        return map;
    }

    // ---- the server's side

    /// <summary>The server's tree, brought up to date through the feed (listed in full the first time or after a gap).</summary>
    async Task PullAsync(CancellationToken ct)
    {
        if (remote.Count == 0) remote = store.LoadRemote();
        if (store.Meta("cursor") is { } cursor)
        {
            try
            {
                while (true)
                {
                    var page = await client.SyncChangesAsync(spaceId, rootId, cursor, ct: ct);
                    var upserts = page.Items.Where(c => c.Node is not null).Select(c => Item(c.Node!)).ToList();
                    var deletes = page.Items.Where(c => c.Deleted && c.Id is not null).Select(c => c.Id!.Value).ToList();
                    store.UpsertRemote(upserts);
                    store.DeleteRemote(deletes);
                    foreach (var r in upserts) remote[r.Id] = r;
                    foreach (var id in deletes) remote.Remove(id);
                    cursor = page.Cursor;
                    store.SetMeta("cursor", cursor);
                    if (!page.More) return;
                }
            }
            catch (KeepboxException e) when (e.IsHttp(410))
            {
                store.SetMeta("cursor", null); // too far behind: list again
            }
        }
        var all = new List<RemoteItem>();
        Guid? after = null;
        string? first = null;
        do
        {
            var page = await client.SyncTreeAsync(spaceId, rootId, after, 2000, ct);
            first ??= page.Cursor;
            all.AddRange(page.Items.Select(Item));
            after = page.Next;
        } while (after is not null);
        store.ClearRemote();
        store.UpsertRemote(all);
        remote = all.ToDictionary(r => r.Id);
        store.SetMeta("cursor", first);
    }

    static RemoteItem Item(SyncNode n) =>
        new(n.Id, n.ParentId, n.Name, n.IsFolder, n.CurrentVersionId, n.Sha256, n.Size, n.ModifiedAt);

    // ---- carrying out a plan

    /// <summary>The server folder a path goes in: the synced folder (or space top), or a linked folder.</summary>
    Guid? ParentId(string path)
    {
        var slash = path.LastIndexOf('/');
        if (slash < 0) return rootId;
        var parent = path[..slash];
        if (@base.TryGetValue(Planner.Key(parent), out var b) && b.IsFolder) return b.NodeId;
        throw new InvalidOperationException($"Waiting for the folder “{parent}” to sync first");
    }

    static string Name(string path) => path[(path.LastIndexOf('/') + 1)..];

    void Link(string path, Guid nodeId, Guid? versionId)
    {
        if (local.Stat(path) is not { } now) return;
        var b = new BaseItem(path, nodeId, now.IsFolder, versionId, now.Size, now.Mtime, now.FileId);
        store.UpsertBase(b);
        foreach (var key in @base.Where(kv => kv.Value.NodeId == nodeId).Select(kv => kv.Key).ToList()) @base.Remove(key);
        @base[Planner.Key(path)] = b;
        local.MarkInSync(path, nodeId, versionId);
    }

    void Forget(string path)
    {
        store.DeleteBase(path);
        foreach (var key in @base.Keys.Where(k => k == Planner.Key(path) || Planner.IsInside(@base[k].Path, path)).ToList())
            @base.Remove(key);
    }

    void Moved(string from, string to)
    {
        store.MoveBase(from, to);
        @base = ByKey(store.LoadBase());
    }

    /// <summary>Returns whether a conflicted copy was made.</summary>
    async Task<bool> PerformAsync(SyncAction action, CancellationToken ct)
    {
        switch (action)
        {
            case SyncAction.Forget a:
                Forget(a.Path);
                break;
            case SyncAction.LinkFolder a:
                Link(a.Path, a.NodeId, null);
                break;
            case SyncAction.CreateLocalFolder a:
                local.CreateFolder(a.Path);
                Link(a.Path, a.NodeId, null);
                break;
            case SyncAction.Download a:
                await DownloadAsync(a.Path, a.NodeId, ct);
                break;
            case SyncAction.MoveLocal a:
                if (Planner.Key(a.From) != Planner.Key(a.To) && local.Stat(a.To) is not null)
                    KeepAside(a.To); // something unsynced is in the way: keep it, renamed
                local.Move(a.From, a.To);
                if (@base.ContainsKey(Planner.Key(a.From))) Moved(a.From, a.To);
                else Link(a.To, a.NodeId, remote.GetValueOrDefault(a.NodeId)?.VersionId);
                break;
            case SyncAction.TrashLocal a:
                local.Trash(a.Path);
                Forget(a.Path);
                break;
            case SyncAction.CreateRemoteFolder a:
            {
                var name = Name(a.Path);
                var parent = ParentId(a.Path);
                FileNode folder;
                try
                {
                    folder = await client.CreateFolderAsync(name, spaceId, parent, ct);
                }
                catch (KeepboxException e) when (e.IsHttp(409))
                {
                    // Already there (made elsewhere meanwhile): use it.
                    folder = (await client.ListAsync(spaceId, parent, ct))
                        .FirstOrDefault(n => n.IsFolder && string.Equals(n.Name, name, StringComparison.OrdinalIgnoreCase))
                        ?? throw KeepboxException.Http(409, $"A file named {name} is in the way");
                }
                Link(a.Path, folder.Id, null);
                break;
            }
            case SyncAction.Upload a:
                await UploadAsync(a.Path, a.NodeId, ct);
                break;
            case SyncAction.MoveRemote a:
            {
                var from = @base.Values.FirstOrDefault(b => b.NodeId == a.NodeId)?.Path;
                if (from is null) break;
                var fromParent = from.Contains('/') ? from[..from.LastIndexOf('/')] : "";
                var toParent = a.To.Contains('/') ? a.To[..a.To.LastIndexOf('/')] : "";
                if (Planner.Key(fromParent) != Planner.Key(toParent)) await client.MoveAsync(a.NodeId, ParentId(a.To), ct);
                if (Name(from) != Name(a.To)) await client.RenameAsync(a.NodeId, Name(a.To), ct);
                Moved(from, a.To);
                break;
            }
            case SyncAction.TrashRemote a:
                try { await client.TrashAsync(a.NodeId, ct); }
                catch (KeepboxException e) when (e.IsHttp(404)) { } // already gone
                Forget(a.Path);
                break;
            case SyncAction.Compare a:
            {
                if (!remote.TryGetValue(a.NodeId, out var r)) return false;
                var here = local.Stat(a.Path);
                if (here is { IsFolder: false } && !r.IsFolder && r.Sha256 is { } sha
                    && await Uploader.Sha256Async(local.FullPath(a.Path), ct) == sha)
                {
                    Link(a.Path, a.NodeId, r.VersionId); // the same bytes: nothing to move
                    return false;
                }
                if (here is not null) KeepAside(a.Path);
                if (r.IsFolder)
                {
                    local.CreateFolder(a.Path);
                    Link(a.Path, a.NodeId, null);
                }
                else
                {
                    await DownloadAsync(a.Path, a.NodeId, ct);
                }
                return here is not null;
            }
        }
        return false;
    }

    /// <summary>The server's file into place (replacing what's there), with its time.</summary>
    async Task DownloadAsync(string path, Guid nodeId, CancellationToken ct)
    {
        if (!remote.TryGetValue(nodeId, out var r)) throw new InvalidOperationException($"“{path}” is no longer on the server");
        var id = $"down-{nodeId:N}";
        transfers?.Start(id, Name(path), false, r.Size);
        try
        {
            await local.PlaceFileAsync(path, r, (stream, token) => client.DownloadAsync(nodeId, stream, n => transfers?.Progress(id, n), token), ct);
            Link(path, nodeId, r.VersionId);
            transfers?.Finish(id, null);
        }
        catch (Exception e)
        {
            transfers?.Finish(id, e);
            throw;
        }
    }

    /// <summary>A local file up: new (nodeId null) or a new version of a linked one.</summary>
    async Task UploadAsync(string path, Guid? nodeId, CancellationToken ct)
    {
        if (local.Stat(path) is not { IsFolder: false } before) return;
        var id = $"up-{path}";
        transfers?.Start(id, Name(path), true, before.Size);
        try
        {
            var uploaded = await new Uploader(client).UploadAsync(local.FullPath(path), Name(path), new(spaceId, ParentId(path)),
                onConflict: nodeId is null ? Uploader.OnConflict.Fail : Uploader.OnConflict.Version,
                progress: f => transfers?.Progress(id, (long)(before.Size * f)), ct: ct)
                ?? throw new InvalidOperationException($"“{path}” didn’t arrive");
            var node = (await client.InfoAsync(uploaded, ct)).Node;
            // Linked as it was when it went up: if it changed meanwhile, the next pass sends that too.
            var b = new BaseItem(path, node.Id, false, node.CurrentVersionId, before.Size, before.Mtime, before.FileId);
            store.UpsertBase(b);
            foreach (var key in @base.Where(kv => kv.Value.NodeId == node.Id).Select(kv => kv.Key).ToList()) @base.Remove(key);
            @base[Planner.Key(path)] = b;
            local.MarkInSync(path, node.Id, node.CurrentVersionId);
            transfers?.Finish(id, null);
        }
        catch (KeepboxException e) when (e.IsHttp(409) && nodeId is null)
        {
            transfers?.Finish(id, null); // one with that name arrived meanwhile: the next pass compares them
        }
        catch (Exception e)
        {
            transfers?.Finish(id, e);
            throw;
        }
    }

    /// <summary>Renames a local item out of the way: "plan (conflicted copy from PC 2026-11-21).md". It uploads as its own file next pass.</summary>
    void KeepAside(string path)
    {
        var name = Name(path);
        var dot = name.LastIndexOf('.');
        var (stem, ext) = dot > 0 ? (name[..dot], name[dot..]) : (name, "");
        var folder = path.Contains('/') ? path[..(path.LastIndexOf('/') + 1)] : "";
        var day = DateTime.Now.ToString("yyyy-MM-dd");
        string candidate;
        var n = 1;
        do
        {
            candidate = $"{folder}{stem} (conflicted copy from {deviceName} {day}{(n == 1 ? "" : $" {n}")}){ext}";
            n++;
        } while (local.Stat(candidate) is not null);
        local.Move(path, candidate);
        Forget(path);
    }
}
