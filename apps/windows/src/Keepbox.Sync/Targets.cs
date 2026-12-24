using System.Text.Json;
using Keepbox.Core;

namespace Keepbox.Sync;

/// <summary>On demand (files download when opened) or full offline (every file kept): pin states on one sync root (ADR-0043).</summary>
public enum SyncMode { OnDemand, Offline }

public static class SyncModes
{
    public static string Title(this SyncMode mode) => mode switch
    {
        SyncMode.OnDemand => "On demand",
        _ => "Full offline",
    };

    public static string Summary(this SyncMode mode) => mode switch
    {
        SyncMode.OnDemand => "Everything shows in File Explorer; files download when you open them. Saves space.",
        _ => "Every file kept on this PC, in sync both ways, with File Explorer’s status icons.",
    };
}

/// <summary>
/// Something synced to this PC: a whole space, or a folder in one, into a
/// folder on any NTFS drive.
/// </summary>
public sealed record SyncTarget(
    Guid Id,
    string AccountId,
    Guid SpaceId,
    string SpaceName,
    Guid? RootId,
    string? RootPath,
    SyncMode Mode,
    string LocalPath,
    bool? Editable = null,
    bool Paused = false,
    DateTimeOffset AddedAt = default)
{
    /// <summary>"Personal" or "Personal › Projects/2026".</summary>
    public string Title => string.IsNullOrEmpty(RootPath) ? SpaceName : $"{SpaceName} › {RootPath}";

    /// <summary>The last part: what the folder on this PC is called by default.</summary>
    public string Name => string.IsNullOrEmpty(RootPath) ? SpaceName : RootPath.Split('/')[^1];

    /// <summary>%USERPROFILE%\Keepbox\&lt;name&gt;, the suggestion before a folder is chosen.</summary>
    public static string DefaultFolder(string name) =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Keepbox", SafeName(name));

    /// <summary>A name Windows accepts for a folder.</summary>
    public static string SafeName(string name)
    {
        var clean = new string(name.Select(c => SafePaths.Forbidden.Contains(c) || char.IsControl(c) || Path.GetInvalidFileNameChars().Contains(c) ? '-' : c).ToArray())
            .Trim().TrimEnd('.', ' ');
        if (clean.Length == 0) return "Keepbox";
        return SafePaths.Unsyncable(clean) is null ? clean : clean + "-";
    }
}

/// <summary>Where a target is right now (not saved).</summary>
public abstract record TargetStatus
{
    public sealed record Starting : TargetStatus;
    public sealed record UpToDate : TargetStatus;
    public sealed record Syncing(int Remaining) : TargetStatus;
    public sealed record Paused : TargetStatus;
    public sealed record SignedOut : TargetStatus;
    public sealed record Error(string Message) : TargetStatus;

    public string Text => this switch
    {
        Starting => "Starting…",
        UpToDate => "Up to date",
        Syncing { Remaining: 0 } => "Syncing…",
        Syncing { Remaining: 1 } => "Syncing 1 item…",
        Syncing s => $"Syncing {s.Remaining} items…",
        Paused => "Paused",
        SignedOut => "Sign in again to sync",
        Error e => e.Message,
        _ => "",
    };
}

/// <summary>The saved targets (a JSON file), and their status as the host reports it.</summary>
public sealed class TargetStore
{
    readonly string file;
    readonly object gate = new();
    List<SyncTarget> targets;
    readonly Dictionary<Guid, TargetStatus> status = [];

    /// <summary>After any change to the list or a status (on whatever thread made it).</summary>
    public event Action? Changed;

    public TargetStore(string file)
    {
        this.file = file;
        targets = Load(file);
    }

    public IReadOnlyList<SyncTarget> Targets { get { lock (gate) return [.. targets]; } }

    public IReadOnlyList<SyncTarget> For(string accountId) => Targets.Where(t => t.AccountId == accountId).ToList();

    public TargetStatus Status(SyncTarget target)
    {
        if (target.Paused) return new TargetStatus.Paused();
        lock (gate) return status.GetValueOrDefault(target.Id) ?? new TargetStatus.Starting();
    }

    public void SetStatus(Guid id, TargetStatus value)
    {
        lock (gate)
        {
            if (status.GetValueOrDefault(id) == value) return;
            status[id] = value;
        }
        Changed?.Invoke();
    }

    public void Add(SyncTarget target)
    {
        lock (gate) targets.Add(target with { AddedAt = target.AddedAt == default ? DateTimeOffset.UtcNow : target.AddedAt });
        Save();
    }

    public void Update(SyncTarget target)
    {
        lock (gate)
        {
            var i = targets.FindIndex(t => t.Id == target.Id);
            if (i < 0) return;
            targets[i] = target;
        }
        Save();
    }

    public void Remove(SyncTarget target)
    {
        lock (gate)
        {
            targets.RemoveAll(t => t.Id == target.Id);
            status.Remove(target.Id);
        }
        Save();
    }

    public void RemoveAll(string accountId)
    {
        lock (gate)
        {
            foreach (var t in targets.Where(t => t.AccountId == accountId)) status.Remove(t.Id);
            targets.RemoveAll(t => t.AccountId == accountId);
        }
        Save();
    }

    /// <summary>A target already covering this place (no syncing the same folder twice).</summary>
    public SyncTarget? Overlapping(string accountId, Guid spaceId, Guid? rootId) =>
        Targets.FirstOrDefault(t => t.AccountId == accountId && t.SpaceId == spaceId && (t.RootId is null || t.RootId == rootId));

    /// <summary>A target whose folder on this PC is this one, inside it, or around it.</summary>
    public SyncTarget? FolderClash(string localPath)
    {
        var path = Normalize(localPath);
        return Targets.FirstOrDefault(t =>
        {
            var other = Normalize(t.LocalPath);
            return path.Equals(other, StringComparison.OrdinalIgnoreCase)
                || path.StartsWith(other + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
                || other.StartsWith(path + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
        });
    }

    static string Normalize(string path) => Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));

    static List<SyncTarget> Load(string file)
    {
        try { return JsonSerializer.Deserialize<List<SyncTarget>>(File.ReadAllText(file), Json.Options) ?? []; }
        catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException) { return []; }
    }

    void Save()
    {
        string json;
        lock (gate) json = JsonSerializer.Serialize(targets, Json.Options);
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        var temp = file + ".tmp";
        File.WriteAllText(temp, json);
        File.Move(temp, file, overwrite: true);
        Changed?.Invoke();
    }
}

/// <summary>One line for the whole app: the tray's tooltip and the popover's footer.</summary>
public abstract record Overall
{
    public sealed record SignedOut : Overall;
    public sealed record UpToDate : Overall;
    public sealed record Syncing(int Items) : Overall;
    public sealed record Transferring(int Up, int Down) : Overall;
    public sealed record Paused : Overall;
    public sealed record Problem(string Message) : Overall;

    public string Text => this switch
    {
        SignedOut => "Not signed in",
        UpToDate => "Your files are up to date",
        Syncing { Items: 1 } => "Syncing 1 item…",
        Syncing s => $"Syncing {s.Items} items…",
        Transferring t => Capitalize(string.Join(", ", new[]
        {
            t.Up > 0 ? (t.Up == 1 ? "uploading 1 file" : $"uploading {t.Up} files") : null,
            t.Down > 0 ? (t.Down == 1 ? "downloading 1 file" : $"downloading {t.Down} files") : null,
        }.Where(s => s is not null))) + "…",
        Paused => "Syncing is paused",
        Problem p => p.Message,
        _ => "",
    };

    static string Capitalize(string s) => s.Length == 0 ? s : char.ToUpperInvariant(s[0]) + s[1..];

    /// <summary>From the accounts, whether everything's paused, the targets' statuses, and what's moving.</summary>
    public static Overall Of(bool signedIn, bool paused, IEnumerable<TargetStatus> statuses, IReadOnlyCollection<Transfer> active)
    {
        if (!signedIn) return new SignedOut();
        if (paused) return new Paused();
        var syncing = 0;
        foreach (var s in statuses)
        {
            if (s is TargetStatus.Error e) return new Problem(e.Message);
            if (s is TargetStatus.SignedOut) return new Problem("Sign in again to keep syncing");
            if (s is TargetStatus.Syncing n) syncing += Math.Max(1, n.Remaining);
        }
        if (active.Count > 0) return new Transferring(active.Count(t => t.Upload), active.Count(t => !t.Upload));
        return syncing > 0 ? new Syncing(syncing) : new UpToDate();
    }
}

/// <summary>"You edited", "Alice shared"… for the activity lists (as on the Mac).</summary>
public static class ActivityText
{
    public static string Sentence(ActivityItem item)
    {
        var who = item.Actor.Kind switch
        {
            "user" => item.Actor.You == true ? "You" : item.Actor.Name ?? "Someone",
            "link" => "Someone with a link",
            _ => "Keepbox",
        };
        var verb = item.Action switch
        {
            "created" => "added",
            "updated" => "edited",
            "renamed" => "renamed",
            "moved" => "moved",
            "trashed" => "deleted",
            "restored" => "restored",
            "deleted" => "permanently deleted",
            "shared" => "shared",
            "unshared" => "stopped sharing",
            "link_created" => "made a link to",
            "commented" => "commented on",
            var other => other,
        };
        var count = item.Count > 1 ? $" ({item.Count}×)" : "";
        var place = item.Parent is { } p ? $" in {p.Name}" : "";
        return $"{who} {verb}{count}{place}";
    }

    /// <summary>"just now", "5 minutes ago", "yesterday", "3 Nov".</summary>
    public static string Ago(DateTimeOffset at, DateTimeOffset? now = null)
    {
        var span = (now ?? DateTimeOffset.UtcNow) - at;
        if (span < TimeSpan.FromMinutes(1)) return "just now";
        if (span < TimeSpan.FromHours(1)) return span.Minutes == 1 ? "1 minute ago" : $"{(int)span.TotalMinutes} minutes ago";
        if (span < TimeSpan.FromDays(1)) return (int)span.TotalHours == 1 ? "1 hour ago" : $"{(int)span.TotalHours} hours ago";
        if (span < TimeSpan.FromDays(2)) return "yesterday";
        if (span < TimeSpan.FromDays(7)) return $"{(int)span.TotalDays} days ago";
        return at.ToLocalTime().ToString(at.Year == (now ?? DateTimeOffset.UtcNow).Year ? "d MMM" : "d MMM yyyy");
    }

    /// <summary>"4.2 MB".</summary>
    public static string Size(long bytes)
    {
        string[] units = ["bytes", "KB", "MB", "GB", "TB"];
        double n = bytes;
        var u = 0;
        while (n >= 1000 && u < units.Length - 1) { n /= 1000; u++; }
        return u == 0 ? $"{bytes} {(bytes == 1 ? "byte" : "bytes")}" : $"{n:0.#} {units[u]}";
    }
}
