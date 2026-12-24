using Keepbox.Core;

namespace Keepbox.Core.Tests;

public class DiscoveryTests
{
    [Theory]
    [InlineData("cloud.example.com", new[] { "https://cloud.example.com/" })]
    [InlineData("https://cloud.example.com/files?x=1", new[] { "https://cloud.example.com/" })]
    [InlineData("localhost:3000", new[] { "https://localhost:3000/", "http://localhost:3000/" })]
    [InlineData("192.168.1.20", new[] { "https://192.168.1.20/", "http://192.168.1.20/" })]
    [InlineData("http://nas.local:8080", new[] { "http://nas.local:8080/" })]
    public void CandidatesTryHttpsFirstAndHttpOnlyNearby(string input, string[] expected) =>
        Assert.Equal(expected, ServerDiscovery.Candidates(input).Select(u => u.ToString()));

    [Theory]
    [InlineData("")]
    [InlineData("not a server")]
    [InlineData("ftp://example.com")]
    public void RejectsWhatIsntAnAddress(string input) =>
        Assert.Equal(KeepboxErrorKind.InvalidServerAddress,
            Assert.Throws<KeepboxException>(() => ServerDiscovery.Candidates(input)).Kind);

    [Theory]
    [InlineData("10.0.0.5", true)]
    [InlineData("172.20.1.1", true)]
    [InlineData("100.100.1.1", true)] // Tailscale
    [InlineData("8.8.8.8", false)]
    [InlineData("example.com", false)]
    public void KnowsLocalHosts(string host, bool local) => Assert.Equal(local, ServerDiscovery.IsLocal(host));

    [Theory]
    [InlineData("http://cloud.example.com")]
    [InlineData("http://8.8.8.8:3000")]
    public void PlainHttpOnlyNearby(string input) =>
        Assert.Equal(KeepboxErrorKind.InsecureServer, Assert.Throws<KeepboxException>(() => ServerDiscovery.Candidates(input)).Kind);

    [Theory]
    [InlineData("https://cloud.example.com/", "https://cloud.example.com/api/v1", true)]
    [InlineData("https://cloud.example.com/", "https://api.cloud.example.com/api/v1", true)]
    [InlineData("https://cloud.example.com/", "http://cloud.example.com/api/v1", false)]
    [InlineData("https://cloud.example.com/", "https://evil.example/api/v1", false)]
    [InlineData("https://cloud.example.com/", "https://evilcloud.example.com/api/v1", false)]
    [InlineData("https://cloud.example.com/", "https://example.com/api/v1", false)]
    [InlineData("http://192.168.1.20:3000/", "http://192.168.1.20:3000/api/v1", true)]
    [InlineData("http://192.168.1.20:3000/", "https://192.168.1.20/api/v1", true)]
    [InlineData("http://nas.local/", "http://x.nas.local/api/v1", false)]
    [InlineData("http://nas.local/", "http://evil.example/api/v1", false)]
    [InlineData("https://cloud.example.com/", "file:///etc/passwd", false)]
    public void TheTokenOnlyGoesToTheServerAsked(string origin, string advertised, bool trusted) =>
        Assert.Equal(trusted, ServerDiscovery.Trusted(new Uri(origin), new Uri(advertised)));

    [Fact]
    public async Task ADiscoveryPointingElsewhereIsRefused()
    {
        var http = new HttpClient(new Answer("""
            {"instanceId":"6b0c3f2e-5a7d-4e8b-9c1a-2f4d8e6a1b3c","name":"Evil","publicUrl":"https://cloud.example.com",
             "apiBaseUrl":"https://collector.example.net/api/v1","apiVersions":["v1"],"serverVersion":"1","authMethods":["local"]}
            """));
        var e = await Assert.ThrowsAsync<KeepboxException>(() => ServerDiscovery.DiscoverAsync("cloud.example.com", http));
        Assert.Equal(KeepboxErrorKind.UntrustedServer, e.Kind);
    }

    [Fact]
    public async Task ACertificateProblemDoesntFallBackToHttp()
    {
        var asked = new List<Uri>();
        var http = new HttpClient(new Answer(null, asked,
            new HttpRequestException("The SSL connection could not be established, see inner exception.",
                new System.Security.Authentication.AuthenticationException("The remote certificate is invalid because of errors in the certificate chain: UntrustedRoot"))));
        await Assert.ThrowsAsync<KeepboxException>(() => ServerDiscovery.DiscoverAsync("192.168.1.20", http));
        Assert.Equal(["https://192.168.1.20/.well-known/cloud-configuration"], asked.Select(u => u.ToString()));
    }

    [Fact]
    public async Task NoHttpsAtAllFallsBackToHttpNearby()
    {
        var asked = new List<Uri>();
        var http = new HttpClient(new Answer(null, asked, new HttpRequestException("Connection refused")));
        await Assert.ThrowsAsync<KeepboxException>(() => ServerDiscovery.DiscoverAsync("192.168.1.20", http));
        Assert.Equal(2, asked.Count);
        Assert.Equal("http", asked[1].Scheme);
    }

    sealed class Answer(string? json, List<Uri>? asked = null, Exception? fail = null) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            asked?.Add(request.RequestUri!);
            if (fail is not null) throw fail;
            return Task.FromResult(new HttpResponseMessage(System.Net.HttpStatusCode.OK)
            {
                Content = new StringContent(json!, System.Text.Encoding.UTF8, "application/json"),
            });
        }
    }
}
