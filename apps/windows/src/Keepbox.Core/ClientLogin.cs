using System.Net;
using System.Net.Http.Json;
using System.Text.Json;

namespace Keepbox.Core;

/// <summary>
/// Signing an app in through the browser (ADR-0033): the app never sees a
/// password, and whatever the server uses (password, two-step, single sign-on,
/// a directory) just works. On Windows the system browser opens the page; the
/// app polls until the person approves.
/// </summary>
public sealed class ClientLogin(Discovery discovery, HttpClient? http = null)
{
    public sealed record Started(Uri LoginUrl, string Code, string PollToken, Uri PollUrl, DateTimeOffset ExpiresAt);

    readonly KeepboxClient client = new(discovery.ApiBaseUrl, null, http);

    /// <summary><paramref name="returnUrl"/>: where the browser goes after the person answers (optional on Windows).</summary>
    public Task<Started> StartAsync(string clientName, Uri? returnUrl = null, CancellationToken ct = default) =>
        client.SendAsync<Started>(HttpMethod.Post, "/auth/client-login",
            body: new Dictionary<string, string?>
            {
                ["clientName"] = clientName.Length > 100 ? clientName[..100] : clientName,
                ["returnUrl"] = returnUrl?.ToString(),
            }, ct: ct);

    sealed record Approved(string Token, Guid InstanceId);
    sealed record Ended(string Status);

    /// <summary>One look: null while waiting; the token once approved (handed over once).</summary>
    public async Task<string?> PollAsync(Started started, CancellationToken ct = default)
    {
        using var request = client.Request(HttpMethod.Post, "/auth/client-login/poll");
        request.Content = JsonContent.Create(new { pollToken = started.PollToken }, options: Json.Options);
        var (response, data) = await client.SendRawAsync(request, check: false, ct);
        using (response)
        {
            switch (response.StatusCode)
            {
                case HttpStatusCode.Accepted:
                    return null;
                case HttpStatusCode.OK:
                    var approved = KeepboxClient.Decode<Approved>(data);
                    // The token must come from the installation we discovered (ADR-0002).
                    if (approved.InstanceId != discovery.InstanceId) throw new KeepboxException(KeepboxErrorKind.ServerChanged);
                    return approved.Token;
                case HttpStatusCode.Gone:
                    Ended? ended = null;
                    try { ended = JsonSerializer.Deserialize<Ended>(data, Json.Options); } catch (JsonException) { }
                    throw new KeepboxException(ended?.Status == "denied" ? KeepboxErrorKind.SignInDenied : KeepboxErrorKind.SignInExpired);
                default:
                    KeepboxClient.Check(response, data);
                    throw new KeepboxException(KeepboxErrorKind.Network, $"Unexpected answer {(int)response.StatusCode}");
            }
        }
    }

    /// <summary>Polls until the person answers, the code expires, or it's cancelled.</summary>
    public async Task<string> WaitForAnswerAsync(Started started, TimeSpan? every = null, CancellationToken ct = default)
    {
        while (DateTimeOffset.UtcNow < started.ExpiresAt)
        {
            ct.ThrowIfCancellationRequested();
            if (await PollAsync(started, ct) is { } token) return token;
            await Task.Delay(every ?? TimeSpan.FromSeconds(2), ct);
        }
        throw new KeepboxException(KeepboxErrorKind.SignInExpired);
    }
}
