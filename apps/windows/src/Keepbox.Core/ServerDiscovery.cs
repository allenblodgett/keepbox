using System.Net.Http.Headers;
using System.Text.Json;

namespace Keepbox.Core;

/// <summary>Finding an installation from what a person types (as on the Mac and iPhone).</summary>
public static class ServerDiscovery
{
    /// <summary>
    /// "cloud.example.com", "https://cloud.example.com/files", "localhost:3000" → candidate origins.
    /// https first; plain http only for this computer's own network (local development, a LAN box).
    /// </summary>
    public static IReadOnlyList<Uri> Candidates(string input)
    {
        var trimmed = input.Trim();
        if (trimmed.Length == 0 || trimmed.Contains(' ')) throw new KeepboxException(KeepboxErrorKind.InvalidServerAddress);
        var explicitScheme = trimmed.Contains("://");
        var withScheme = explicitScheme ? trimmed : "https://" + trimmed;
        if (!Uri.TryCreate(withScheme, UriKind.Absolute, out var parsed)
            || (parsed.Scheme != Uri.UriSchemeHttp && parsed.Scheme != Uri.UriSchemeHttps)
            || string.IsNullOrEmpty(parsed.Host))
            throw new KeepboxException(KeepboxErrorKind.InvalidServerAddress);
        var origin = new UriBuilder(parsed.Scheme, parsed.Host, parsed.IsDefaultPort ? -1 : parsed.Port).Uri;
        // Plain http carries the password and token in the clear: only on this PC or its own network.
        if (parsed.Scheme == Uri.UriSchemeHttp && !IsLocal(parsed.Host)) throw new KeepboxException(KeepboxErrorKind.InsecureServer);
        if (explicitScheme || !IsLocal(parsed.Host)) return [origin];
        return [origin, new UriBuilder("http", parsed.Host, parsed.IsDefaultPort ? -1 : parsed.Port).Uri];
    }

    /// <summary>Hosts where plain http is reasonable to try.</summary>
    public static bool IsLocal(string host)
    {
        var h = host.ToLowerInvariant().Trim('[', ']');
        if (h is "localhost" or "::1" || h.EndsWith(".local") || h.EndsWith(".localhost")) return true;
        var parts = h.Split('.');
        if (parts.Length != 4 || !parts.All(p => int.TryParse(p, out _))) return false;
        var n = parts.Select(int.Parse).ToArray();
        return n[0] == 10 || n[0] == 127 || (n[0] == 192 && n[1] == 168)
            || (n[0] == 172 && n[1] is >= 16 and <= 31) || (n[0] == 100 && n[1] is >= 64 and <= 127);
    }

    /// <summary>Whether the connection to this server is unencrypted (allowed only nearby; the window says so).</summary>
    public static bool IsUnencrypted(Discovery discovery) => discovery.ApiBaseUrl.Scheme != Uri.UriSchemeHttps;

    /// <summary>
    /// Where a discovery document may send the token and the sign-in: the server asked, or https on a
    /// subdomain of it. Never from https down to http, never another host (a document fetched in the
    /// clear could otherwise point the token anywhere).
    /// </summary>
    public static bool Trusted(Uri origin, Uri? advertised)
    {
        if (advertised is null) return true;
        if (!advertised.IsAbsoluteUri) return false;
        var scheme = advertised.Scheme.ToLowerInvariant();
        var secure = scheme is "https" or "wss";
        if (!secure && scheme is not ("http" or "ws")) return false;
        if (origin.Scheme == Uri.UriSchemeHttps && !secure) return false;
        var host = advertised.IdnHost.ToLowerInvariant();
        var asked = origin.IdnHost.ToLowerInvariant();
        return host == asked || (secure && host.EndsWith("." + asked, StringComparison.Ordinal));
    }

    static bool Trusted(Uri origin, Discovery d) =>
        Trusted(origin, d.ApiBaseUrl) && Trusted(origin, d.PublicUrl) && Trusted(origin, d.ClientLoginUrl) && Trusted(origin, d.RealtimeUrl);

    /// <summary>
    /// A certificate the system doesn't trust, as opposed to a port that doesn't speak https at all
    /// (a dev server on localhost:3000). .NET reports both as an AuthenticationException; only the
    /// first is about the certificate ("The remote certificate is invalid…"). The runtime's own
    /// messages are English in this self-contained app.
    /// </summary>
    public static bool IsCertificateProblem(Exception? e)
    {
        for (; e is not null; e = e.InnerException)
            if (e is System.Security.Authentication.AuthenticationException && e.Message.Contains("certificate", StringComparison.OrdinalIgnoreCase))
                return true;
        return false;
    }

    /// <summary>
    /// Asks each candidate for its discovery document; the first Keepbox server wins. Plain http is
    /// tried only when https couldn't connect at all: never after a certificate problem, and never
    /// after a server answered.
    /// </summary>
    public static async Task<Discovery> DiscoverAsync(string input, HttpClient? http = null, CancellationToken ct = default)
    {
        http ??= KeepboxClient.DefaultHttp;
        KeepboxException last = new(KeepboxErrorKind.NotAKeepboxServer);
        foreach (var origin in Candidates(input))
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(origin, ".well-known/cloud-configuration"));
            request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(15));
            try
            {
                using var response = await KeepboxClient.TransportAsync(() => http.SendAsync(request, timeout.Token), ct);
                if (!response.IsSuccessStatusCode) throw new KeepboxException(KeepboxErrorKind.NotAKeepboxServer);
                Discovery? discovery;
                try { discovery = await response.Content.ReadFromJsonAsync(timeout.Token); }
                catch (JsonException) { throw new KeepboxException(KeepboxErrorKind.NotAKeepboxServer); }
                if (discovery is null) throw new KeepboxException(KeepboxErrorKind.NotAKeepboxServer);
                if (!discovery.ApiVersions.Contains("v1"))
                    throw new KeepboxException(KeepboxErrorKind.UnsupportedServer, discovery.ServerVersion);
                if (!Trusted(origin, discovery))
                    throw new KeepboxException(KeepboxErrorKind.UntrustedServer, discovery.ApiBaseUrl.Host);
                return discovery;
            }
            catch (KeepboxException e) when (e.Kind is KeepboxErrorKind.Network or KeepboxErrorKind.Offline && !IsCertificateProblem(e))
            {
                last = e; // couldn't connect: the next candidate (http, nearby only)
            }
        }
        throw last;
    }

    static async Task<Discovery?> ReadFromJsonAsync(this HttpContent content, CancellationToken ct) =>
        await JsonSerializer.DeserializeAsync<Discovery>(await content.ReadAsStreamAsync(ct), Json.Options, ct);
}
