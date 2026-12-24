using System.Security.Cryptography;
using System.Text;
using Keepbox.Core;

namespace Keepbox.CloudFiles;

/// <summary>
/// Session tokens encrypted with DPAPI for this Windows user (ADR-0043): one
/// file per account, readable only when signed in to Windows as the same person
/// on the same PC. The file name is a hash, so it doesn't say whose it is.
/// </summary>
public sealed class DpapiTokenStore(string folder) : ITokenStore
{
    static readonly byte[] Entropy = "Keepbox session token v1"u8.ToArray();

    /// <summary>%LOCALAPPDATA%\Keepbox\tokens: this PC only (never roams with the profile).</summary>
    public static DpapiTokenStore ForThisUser() => new(Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Keepbox", "tokens"));

    string FileFor(string accountId) =>
        Path.Combine(folder, Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(accountId)))[..32] + ".token");

    /// <summary>Null when there's none, or it can't be read (another user's, or damaged): the account then waits for a sign-in.</summary>
    public string? Get(string accountId)
    {
        try
        {
            var sealedBytes = File.ReadAllBytes(FileFor(accountId));
            return Encoding.UTF8.GetString(ProtectedData.Unprotect(sealedBytes, Entropy, DataProtectionScope.CurrentUser));
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or CryptographicException)
        {
            return null;
        }
    }

    public void Set(string accountId, string token)
    {
        Directory.CreateDirectory(folder);
        var file = FileFor(accountId);
        var temp = file + "." + Guid.NewGuid().ToString("N")[..8] + ".tmp";
        File.WriteAllBytes(temp, ProtectedData.Protect(Encoding.UTF8.GetBytes(token), Entropy, DataProtectionScope.CurrentUser));
        File.Move(temp, file, overwrite: true);
    }

    public void Remove(string accountId)
    {
        try { File.Delete(FileFor(accountId)); }
        catch (DirectoryNotFoundException) { }
    }
}
