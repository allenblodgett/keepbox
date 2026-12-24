using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Text.Json;

namespace Keepbox.Core;

/// <summary>
/// The Keepbox API (<c>/api/v1</c>) as one signed-in account, or anonymously.
/// Bearer tokens only: no cookies (those are the web app's). Errors arrive as
/// <see cref="KeepboxException"/> with the server's own wording.
/// </summary>
public sealed class KeepboxClient
{
    public Uri ApiBaseUrl { get; }
    readonly string? token;
    readonly HttpClient http;

    /// <summary>
    /// One shared HttpClient: no cookies, and no redirects followed (the API never redirects; a
    /// redirect would take requests, and what they carry, somewhere discovery didn't vouch for).
    /// </summary>
    public static readonly HttpClient DefaultHttp = CreateHttp();

    public static HttpClient CreateHttp(HttpMessageHandler? handler = null)
    {
        var client = new HttpClient(handler ?? new SocketsHttpHandler
        {
            UseCookies = false,
            AllowAutoRedirect = false,
            PooledConnectionLifetime = TimeSpan.FromMinutes(5),
            ConnectTimeout = TimeSpan.FromSeconds(15),
        })
        {
            Timeout = Timeout.InfiniteTimeSpan, // large transfers; callers cancel
        };
        client.DefaultRequestHeaders.UserAgent.ParseAdd($"Keepbox-{Platform()}/1 (Keepbox.Core)");
        return client;
    }

    static string Platform() => OperatingSystem.IsWindows() ? "Windows" : OperatingSystem.IsMacOS() ? "macOS" : "Linux";

    public KeepboxClient(Uri apiBaseUrl, string? token, HttpClient? http = null)
    {
        ApiBaseUrl = apiBaseUrl;
        this.token = token;
        this.http = http ?? DefaultHttp;
    }

    /// <summary>A path like "/files" with its query, encoded (null values left out).</summary>
    public Uri Url(string path, IReadOnlyDictionary<string, string?>? query = null)
    {
        var basePath = ApiBaseUrl.AbsolutePath.TrimEnd('/');
        var builder = new UriBuilder(ApiBaseUrl) { Path = basePath + path, Query = "" };
        if (query is not null)
        {
            var parts = query.Where(kv => kv.Value is not null)
                .OrderBy(kv => kv.Key, StringComparer.Ordinal)
                .Select(kv => $"{Uri.EscapeDataString(kv.Key)}={Uri.EscapeDataString(kv.Value!)}");
            builder.Query = string.Join("&", parts);
        }
        return builder.Uri;
    }

    internal HttpClient Http => http;

    public HttpRequestMessage Request(HttpMethod method, string path, IReadOnlyDictionary<string, string?>? query = null)
    {
        var request = new HttpRequestMessage(method, Url(path, query));
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        if (token is not null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return request;
    }

    /// <summary>Sends JSON (if any) and decodes the JSON answer.</summary>
    public async Task<T> SendAsync<T>(HttpMethod method, string path, IReadOnlyDictionary<string, string?>? query = null,
        object? body = null, CancellationToken ct = default)
    {
        using var request = Request(method, path, query);
        if (body is not null) request.Content = Body(body);
        using var response = await TransportAsync(() => http.SendAsync(request, ct), ct);
        var data = await response.Content.ReadAsByteArrayAsync(ct);
        Check(response, data);
        return Decode<T>(data);
    }

    /// <summary>For answers without a body (204), or whose body doesn't matter.</summary>
    public async Task SendAsync(HttpMethod method, string path, IReadOnlyDictionary<string, string?>? query = null,
        object? body = null, CancellationToken ct = default)
    {
        using var request = Request(method, path, query);
        if (body is not null) request.Content = Body(body);
        using var response = await TransportAsync(() => http.SendAsync(request, ct), ct);
        Check(response, await response.Content.ReadAsByteArrayAsync(ct));
    }

    /// <summary>JSON for a request body. Absent values are left out, not sent as null (the API rejects nulls).</summary>
    static JsonContent Body(object body) => body switch
    {
        IDictionary<string, string?> d => JsonContent.Create(d.Where(kv => kv.Value is not null).ToDictionary(), options: Json.Options),
        IDictionary<string, object?> d => JsonContent.Create(d.Where(kv => kv.Value is not null).ToDictionary(), options: Json.Options),
        _ => JsonContent.Create(body, body.GetType(), options: Json.Options),
    };

    /// <summary>Sends a request built elsewhere (uploads, polls) and returns the response, checked.</summary>
    public async Task<(HttpResponseMessage Response, byte[] Data)> SendRawAsync(HttpRequestMessage request, bool check = true,
        CancellationToken ct = default)
    {
        var response = await TransportAsync(() => http.SendAsync(request, ct), ct);
        var data = await response.Content.ReadAsByteArrayAsync(ct);
        if (check) Check(response, data);
        return (response, data);
    }

    /// <summary>Downloads a stream (caller disposes the response).</summary>
    internal async Task<HttpResponseMessage> GetStreamAsync(string path, CancellationToken ct,
        IReadOnlyDictionary<string, string?>? query = null, (long From, long To)? range = null)
    {
        var request = Request(HttpMethod.Get, path, query);
        if (range is { } r) request.Headers.Range = new RangeHeaderValue(r.From, r.To);
        var response = await TransportAsync(() => http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct), ct);
        if (!response.IsSuccessStatusCode)
        {
            var data = await response.Content.ReadAsByteArrayAsync(ct);
            response.Dispose();
            Check(response, data);
        }
        return response;
    }

    internal static async Task<T> TransportAsync<T>(Func<Task<T>> work, CancellationToken ct)
    {
        try
        {
            return await work();
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw new KeepboxException(KeepboxErrorKind.Cancelled);
        }
        catch (TaskCanceledException e)
        {
            throw new KeepboxException(KeepboxErrorKind.Network, "The server took too long to answer.", inner: e);
        }
        catch (HttpRequestException e) when (e.InnerException is SocketException { SocketErrorCode: SocketError.NetworkUnreachable or SocketError.HostUnreachable })
        {
            throw new KeepboxException(KeepboxErrorKind.Offline, inner: e);
        }
        catch (HttpRequestException e)
        {
            throw new KeepboxException(KeepboxErrorKind.Network, e.Message, inner: e);
        }
    }

    internal static void Check(HttpResponseMessage response, byte[] data)
    {
        var status = (int)response.StatusCode;
        if (status is >= 200 and < 300) return;
        if (response.StatusCode == HttpStatusCode.Unauthorized) throw new KeepboxException(KeepboxErrorKind.Unauthorized);
        string? title = null;
        try
        {
            using var doc = JsonDocument.Parse(data);
            if (doc.RootElement.TryGetProperty("title", out var t)) title = t.GetString();
        }
        catch (JsonException) { }
        throw KeepboxException.Http(status, title ?? response.ReasonPhrase ?? $"Error {status}");
    }

    internal static T Decode<T>(byte[] data)
    {
        try
        {
            return JsonSerializer.Deserialize<T>(data, Json.Options)
                ?? throw new KeepboxException(KeepboxErrorKind.Decoding, "empty answer");
        }
        catch (JsonException e)
        {
            throw new KeepboxException(KeepboxErrorKind.Decoding, e.Message[..Math.Min(200, e.Message.Length)], inner: e);
        }
    }

    // ---- files (ADR-0015)

    public async Task<User> MeAsync(CancellationToken ct = default) =>
        (await SendAsync<SessionResponse>(HttpMethod.Get, "/auth/session", ct: ct)).User;

    sealed record SessionResponse(User User);

    public Task<List<Space>> SpacesAsync(CancellationToken ct = default) =>
        SendAsync<List<Space>>(HttpMethod.Get, "/spaces", ct: ct);

    /// <summary>A folder's contents (null: the top of the space).</summary>
    public Task<List<FileNode>> ListAsync(Guid spaceId, Guid? folderId, CancellationToken ct = default) =>
        SendAsync<List<FileNode>>(HttpMethod.Get, "/files", Q(("spaceId", Lower(spaceId)), ("parentId", Lower(folderId))), ct: ct);

    public Task<List<FileNode>> SharedWithMeAsync(CancellationToken ct = default) =>
        SendAsync<List<FileNode>>(HttpMethod.Get, "/files/shared", ct: ct);

    public Task<List<FileNode>> SearchAsync(string query, int limit = 50, CancellationToken ct = default) =>
        SendAsync<List<FileNode>>(HttpMethod.Get, "/files/search", Q(("q", query), ("limit", limit.ToString())), ct: ct);

    public Task<NodeInfo> InfoAsync(Guid id, CancellationToken ct = default) =>
        SendAsync<NodeInfo>(HttpMethod.Get, $"/files/{Lower(id)}", ct: ct);

    public Task<FileNode> CreateFolderAsync(string name, Guid spaceId, Guid? parentId, CancellationToken ct = default) =>
        SendAsync<FileNode>(HttpMethod.Post, "/files/folders",
            body: new Dictionary<string, string?> { ["name"] = name, ["spaceId"] = Lower(spaceId), ["parentId"] = Lower(parentId) }, ct: ct);

    public Task<FileNode> RenameAsync(Guid id, string name, CancellationToken ct = default) =>
        SendAsync<FileNode>(HttpMethod.Patch, $"/files/{Lower(id)}", body: new Dictionary<string, string> { ["name"] = name }, ct: ct);

    /// <summary>To another folder in the same space (null: the top).</summary>
    public Task<FileNode> MoveAsync(Guid id, Guid? parentId, CancellationToken ct = default) =>
        SendAsync<FileNode>(HttpMethod.Patch, $"/files/{Lower(id)}", body: new Dictionary<string, string?> { ["parentId"] = Lower(parentId) }, ct: ct);

    /// <summary>Recoverable from the trash.</summary>
    public Task TrashAsync(Guid id, CancellationToken ct = default) =>
        SendAsync(HttpMethod.Post, $"/files/{Lower(id)}/trash", ct: ct);

    /// <summary>The current version's bytes into <paramref name="destination"/>; <paramref name="progress"/> gets bytes so far.</summary>
    public async Task DownloadAsync(Guid id, Stream destination, Action<long>? progress = null, CancellationToken ct = default)
    {
        using var response = await GetStreamAsync($"/files/{Lower(id)}/content", ct);
        await using var source = await response.Content.ReadAsStreamAsync(ct);
        var buffer = new byte[1 << 20];
        long total = 0;
        int read;
        while ((read = await source.ReadAsync(buffer, ct)) > 0)
        {
            await destination.WriteAsync(buffer.AsMemory(0, read), ct);
            total += read;
            progress?.Invoke(total);
        }
    }

    /// <summary>
    /// <paramref name="length"/> bytes from <paramref name="offset"/> of one version
    /// (null: the current one), for hydrating part of a file. Pinning the version keeps
    /// a newer upload's bytes out of the middle of an older file.
    /// </summary>
    public async Task DownloadRangeAsync(Guid id, Guid? versionId, long offset, long length, Stream destination,
        CancellationToken ct = default)
    {
        if (length <= 0) return;
        using var response = await GetStreamAsync($"/files/{Lower(id)}/content", ct,
            versionId is null ? null : Q(("version", Lower(versionId))), (offset, offset + length - 1));
        await using var source = await response.Content.ReadAsStreamAsync(ct);
        // A server that ignores Range sends it all (200): skip to the part asked for.
        var skip = response.StatusCode == HttpStatusCode.PartialContent ? 0 : offset;
        var left = length;
        var buffer = new byte[1 << 20];
        while (left > 0)
        {
            var read = await source.ReadAsync(buffer, ct);
            if (read == 0) throw new KeepboxException(KeepboxErrorKind.Network, "The download ended early.");
            var from = 0;
            if (skip > 0)
            {
                var drop = (int)Math.Min(skip, read);
                skip -= drop;
                from = drop;
            }
            var take = (int)Math.Min(read - from, left);
            if (take <= 0) continue;
            await destination.WriteAsync(buffer.AsMemory(from, take), ct);
            left -= take;
        }
    }

    // ---- sync feed (ADR-0042)

    public Task<SyncTreePage> SyncTreeAsync(Guid spaceId, Guid? rootId = null, Guid? after = null, int limit = 1000,
        CancellationToken ct = default) =>
        SendAsync<SyncTreePage>(HttpMethod.Get, "/files/sync/tree",
            Q(("spaceId", Lower(spaceId)), ("rootId", Lower(rootId)), ("after", Lower(after)), ("limit", limit.ToString())), ct: ct);

    /// <summary>What changed since <paramref name="cursor"/>. A 410 means the cursor is too old: list the tree again.</summary>
    public Task<SyncChangesPage> SyncChangesAsync(Guid spaceId, Guid? rootId, string cursor, int limit = 1000,
        CancellationToken ct = default) =>
        SendAsync<SyncChangesPage>(HttpMethod.Get, "/files/sync/changes",
            Q(("spaceId", Lower(spaceId)), ("rootId", Lower(rootId)), ("cursor", cursor), ("limit", limit.ToString())), ct: ct);

    // ---- activity and notifications

    /// <summary><paramref name="who"/>: all, me or others. <paramref name="kind"/>: all, changes, sharing or comments.</summary>
    public Task<ActivityPage> ActivityAsync(string who = "all", string kind = "all", int limit = 30, CancellationToken ct = default) =>
        SendAsync<ActivityPage>(HttpMethod.Get, "/activity", Q(("who", who), ("kind", kind), ("limit", limit.ToString())), ct: ct);

    public Task<NotificationsPage> NotificationsAsync(int limit = 30, CancellationToken ct = default) =>
        SendAsync<NotificationsPage>(HttpMethod.Get, "/notifications", Q(("limit", limit.ToString())), ct: ct);

    public Task MarkNotificationsReadAsync(CancellationToken ct = default) =>
        SendAsync(HttpMethod.Post, "/notifications/read", body: new Dictionary<string, string>(), ct: ct);

    // ---- helpers

    public static string Lower(Guid id) => id.ToString("D").ToLowerInvariant();
    public static string? Lower(Guid? id) => id is { } g ? Lower(g) : null;

    static Dictionary<string, string?> Q(params (string Key, string? Value)[] pairs) =>
        pairs.ToDictionary(p => p.Key, p => p.Value);
}
