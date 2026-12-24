using System.Net.Http.Headers;
using System.Security.Cryptography;

namespace Keepbox.Core;

/// <summary>
/// Uploads (CLOUD-19): small files in one request; larger ones in resumable
/// 8 MiB parts with checksums, so an interrupted upload continues where it stopped.
/// </summary>
public sealed class Uploader(KeepboxClient client)
{
    public enum OnConflict { Version, Rename, Fail }

    public sealed record Destination(Guid SpaceId, Guid? ParentId, string Target = "files");

    /// <summary>One-request uploads up to this size.</summary>
    public const long SingleRequestLimit = 8L * 1024 * 1024;

    sealed record Put(FileNode Node);
    sealed record Completed(Guid? NodeId, Guid? AssetId);
    sealed record SessionStatus(Guid Id, long Size, long ChunkSize, int PartCount, long ReceivedBytes, int? NextPart);

    /// <summary>Uploads a file; <paramref name="progress"/> gets the fraction sent (0…1). Returns the node's id.</summary>
    public async Task<Guid?> UploadAsync(string file, string name, Destination destination, string? contentType = null,
        OnConflict onConflict = OnConflict.Rename, Action<double>? progress = null, CancellationToken ct = default)
    {
        var info = new FileInfo(file);
        var size = info.Length;
        var conflict = onConflict.ToString().ToLowerInvariant();
        if (size <= SingleRequestLimit && destination.Target == "files")
        {
            using var request = client.Request(HttpMethod.Put, "/files/content", new Dictionary<string, string?>
            {
                ["name"] = name,
                ["spaceId"] = KeepboxClient.Lower(destination.SpaceId),
                ["parentId"] = KeepboxClient.Lower(destination.ParentId),
                ["onConflict"] = conflict,
            });
            await using var stream = File.OpenRead(file);
            request.Content = new StreamContent(stream);
            request.Content.Headers.ContentType = new MediaTypeHeaderValue(contentType ?? "application/octet-stream");
            var (response, data) = await client.SendRawAsync(request, ct: ct);
            response.Dispose();
            progress?.Invoke(1);
            return KeepboxClient.Decode<Put>(data).Node.Id;
        }

        var session = await client.SendAsync<SessionStatus>(HttpMethod.Post, "/uploads", body: new Dictionary<string, object?>
        {
            ["spaceId"] = KeepboxClient.Lower(destination.SpaceId),
            ["parentId"] = KeepboxClient.Lower(destination.ParentId),
            ["name"] = name,
            ["size"] = size,
            ["sha256"] = await Sha256Async(file, ct),
            ["contentType"] = contentType,
            ["onConflict"] = conflict,
            ["target"] = destination.Target,
            ["fileModifiedAt"] = new DateTimeOffset(info.LastWriteTimeUtc).ToUnixTimeMilliseconds(),
        }, ct: ct);
        var done = await FinishAsync(session, file, progress, ct);
        return done.NodeId ?? done.AssetId;
    }

    async Task<Completed> FinishAsync(SessionStatus status, string file, Action<double>? progress, CancellationToken ct)
    {
        await using var stream = File.OpenRead(file);
        while (status.NextPart is { } part)
        {
            ct.ThrowIfCancellationRequested();
            stream.Seek((part - 1) * status.ChunkSize, SeekOrigin.Begin);
            var chunk = new byte[Math.Min(status.ChunkSize, status.Size - (part - 1) * status.ChunkSize)];
            await stream.ReadExactlyAsync(chunk, ct);
            using var request = client.Request(HttpMethod.Put, $"/uploads/{KeepboxClient.Lower(status.Id)}/parts/{part}");
            request.Content = new ByteArrayContent(chunk);
            request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            request.Headers.Add("x-content-sha256", Convert.ToHexStringLower(SHA256.HashData(chunk)));
            var (response, data) = await client.SendRawAsync(request, ct: ct);
            response.Dispose();
            status = KeepboxClient.Decode<SessionStatus>(data);
            progress?.Invoke(status.Size == 0 ? 1 : (double)status.ReceivedBytes / status.Size);
        }
        var done = await client.SendAsync<Completed>(HttpMethod.Post, $"/uploads/{KeepboxClient.Lower(status.Id)}/complete", ct: ct);
        progress?.Invoke(1);
        return done;
    }

    public static async Task<string> Sha256Async(string file, CancellationToken ct = default)
    {
        await using var stream = File.OpenRead(file);
        return Convert.ToHexStringLower(await SHA256.HashDataAsync(stream, ct));
    }
}
