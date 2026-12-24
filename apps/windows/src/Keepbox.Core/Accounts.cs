using System.Text.Json;

namespace Keepbox.Core;

/// <summary>
/// One person on one installation. Accounts are keyed by the installation's
/// id, so two servers (or one server under two addresses) never mix.
/// </summary>
public sealed record Account(
    Guid InstanceId,
    string ServerName,
    Uri PublicUrl,
    Uri ApiBaseUrl,
    Guid UserId,
    string Email,
    string DisplayName,
    DateTimeOffset AddedAt)
{
    public string Id => $"{KeepboxClient.Lower(InstanceId)}|{KeepboxClient.Lower(UserId)}";

    public static Account From(Discovery discovery, User user) =>
        new(discovery.InstanceId, discovery.Name, discovery.PublicUrl, discovery.ApiBaseUrl,
            user.Id, user.Email, user.DisplayName, DateTimeOffset.UtcNow);
}

/// <summary>Where session tokens live: DPAPI on Windows, memory in tests. Never in plain files.</summary>
public interface ITokenStore
{
    string? Get(string accountId);
    void Set(string accountId, string token);
    void Remove(string accountId);
}

public sealed class MemoryTokenStore : ITokenStore
{
    readonly Dictionary<string, string> tokens = new();
    public string? Get(string accountId) => tokens.GetValueOrDefault(accountId);
    public void Set(string accountId, string token) => tokens[accountId] = token;
    public void Remove(string accountId) => tokens.Remove(accountId);
}

/// <summary>
/// The accounts on this computer and which one is in use. Non-secret details in
/// a JSON file; tokens in the token store. An account whose token is unreadable
/// for a moment is kept (not forgotten) and simply has no client until it is.
/// </summary>
public sealed class AccountStore
{
    readonly string file;
    readonly ITokenStore tokens;
    readonly HttpClient? http;
    State state;

    sealed record State(List<Account> Accounts, string? CurrentId);

    public event Action? Changed;

    public AccountStore(string file, ITokenStore tokens, HttpClient? http = null)
    {
        this.file = file;
        this.tokens = tokens;
        this.http = http;
        state = Load(file);
    }

    public IReadOnlyList<Account> Accounts => state.Accounts;

    public Account? Current => state.Accounts.FirstOrDefault(a => a.Id == state.CurrentId) ?? state.Accounts.FirstOrDefault();

    public void SetCurrent(Account account)
    {
        state = state with { CurrentId = account.Id };
        Save();
    }

    /// <summary>An API client for an account (null when its token can't be read).</summary>
    public KeepboxClient? Client(Account account) =>
        tokens.Get(account.Id) is { } token ? new KeepboxClient(account.ApiBaseUrl, token, http) : null;

    /// <summary>Finishes signing in: checks the token, learns who it is, stores it.</summary>
    public async Task<Account> AddAsync(Discovery discovery, string token, CancellationToken ct = default)
    {
        var me = await new KeepboxClient(discovery.ApiBaseUrl, token, http).MeAsync(ct);
        var account = Account.From(discovery, me);
        // Signing in again as the same person replaces the old token (and ends that session),
        // unless it is the very same token.
        if (state.Accounts.FirstOrDefault(a => a.Id == account.Id) is { } old && tokens.Get(old.Id) is { } oldToken && oldToken != token)
        {
            try { await new KeepboxClient(old.ApiBaseUrl, oldToken, http).SendAsync(HttpMethod.Post, "/auth/logout", ct: ct); }
            catch (KeepboxException) { }
        }
        tokens.Set(account.Id, token);
        var list = state.Accounts.Where(a => a.Id != account.Id).Append(account).ToList();
        state = new State(list, account.Id);
        Save();
        return account;
    }

    /// <summary>Signs out on the server (best effort) and forgets the account here.</summary>
    public async Task RemoveAsync(Account account, CancellationToken ct = default)
    {
        if (Client(account) is { } client)
        {
            try { await client.SendAsync(HttpMethod.Post, "/auth/logout", ct: ct); } catch (KeepboxException) { }
        }
        Forget(account);
    }

    /// <summary>The server said the token is no longer valid.</summary>
    public void Forget(Account account)
    {
        tokens.Remove(account.Id);
        var list = state.Accounts.Where(a => a.Id != account.Id).ToList();
        state = new State(list, state.CurrentId == account.Id ? list.FirstOrDefault()?.Id : state.CurrentId);
        Save();
    }

    static State Load(string file)
    {
        try
        {
            return JsonSerializer.Deserialize<State>(File.ReadAllText(file), Json.Options) ?? new State([], null);
        }
        catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException)
        {
            return new State([], null);
        }
    }

    void Save()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        var temp = file + ".tmp";
        File.WriteAllText(temp, JsonSerializer.Serialize(state, Json.Options));
        File.Move(temp, file, overwrite: true);
        Changed?.Invoke();
    }
}
