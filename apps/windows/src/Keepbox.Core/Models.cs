using System.Text.Json;
using System.Text.Json.Serialization;

namespace Keepbox.Core;

/// <summary>What a Keepbox installation says about itself (<c>/.well-known/cloud-configuration</c>).</summary>
public sealed record Discovery(
    Guid InstanceId,
    string Name,
    Uri PublicUrl,
    Uri ApiBaseUrl,
    IReadOnlyList<string> ApiVersions,
    string ServerVersion,
    IReadOnlyList<string> AuthMethods,
    Uri? ClientLoginUrl = null,
    Uri? RealtimeUrl = null);

public sealed record User(Guid Id, string Email, string DisplayName, bool IsAdmin);

public sealed record Space(Guid Id, string Name, string Kind, string Role)
{
    public bool IsPersonal => Kind == "personal";
    public bool CanEdit => Role is "owner" or "editor";
}

/// <summary>A file or folder as listings describe it.</summary>
public sealed record FileNode(
    Guid Id,
    Guid SpaceId,
    Guid? ParentId,
    string Kind,
    string Name,
    long? Size,
    string? MimeType,
    Guid? CurrentVersionId,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    DateTimeOffset? TrashedAt = null)
{
    public bool IsFolder => Kind == "folder";
}

public sealed record NodeInfo(FileNode Node, IReadOnlyList<NodeInfo.Ancestor> Ancestors)
{
    public sealed record Ancestor(Guid Id, string Name);
}

/// <summary>A node as the sync feed reports it (ADR-0042): the listing plus the content's SHA-256.</summary>
public sealed record SyncNode(
    Guid Id,
    Guid SpaceId,
    Guid? ParentId,
    string Kind,
    string Name,
    long? Size,
    string? MimeType,
    Guid? CurrentVersionId,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    DateTimeOffset ModifiedAt,
    string? Sha256)
{
    public bool IsFolder => Kind == "folder";
}

/// <summary>One change: a node's current state, or that it's gone (deleted, trashed, moved out, or no longer visible).</summary>
public sealed record SyncChange(SyncNode? Node, Guid? Id, bool Deleted)
{
    public Guid NodeId => Node?.Id ?? Id ?? Guid.Empty;
}

public sealed record SyncTreePage(IReadOnlyList<SyncNode> Items, Guid? Next, string Cursor);

public sealed record SyncChangesPage(IReadOnlyList<SyncChange> Items, string Cursor, bool More);

/// <summary>Something that happened in your files or in what's shared with you.</summary>
public sealed record ActivityItem(
    Guid Id,
    DateTimeOffset At,
    string Action,
    ActivityItem.ActorInfo Actor,
    ActivityItem.ItemInfo Item,
    ActivityItem.ParentInfo? Parent,
    int Count)
{
    public sealed record ActorInfo(string Kind, Guid? Id = null, string? Name = null, bool? You = null);
    public sealed record ItemInfo(Guid Id, string Kind, string Name, bool Available);
    public sealed record ParentInfo(Guid Id, string Name);
}

public sealed record ActivityPage(IReadOnlyList<ActivityItem> Items, string? NextCursor);

public sealed record AppNotification(
    Guid Id,
    string Type,
    string Text,
    string? Excerpt,
    string Link,
    AppNotification.ActorInfo? Actor,
    int Count,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    bool Read)
{
    public sealed record ActorInfo(Guid Id, string Name);
}

public sealed record NotificationsPage(IReadOnlyList<AppNotification> Items, int Unread);

/// <summary>The API's JSON: camelCase, ISO 8601 dates.</summary>
public static class Json
{
    public static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };
}
