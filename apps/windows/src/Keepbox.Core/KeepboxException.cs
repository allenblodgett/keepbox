namespace Keepbox.Core;

/// <summary>Why a Keepbox call failed, in words a person can read (the server's own, when it gave some).</summary>
public enum KeepboxErrorKind
{
    InvalidServerAddress,
    InsecureServer,
    NotAKeepboxServer,
    UntrustedServer,
    UnsupportedServer,
    ServerChanged,
    Unauthorized,
    Http,
    Offline,
    Network,
    Decoding,
    SignInDenied,
    SignInExpired,
    Cancelled,
}

public sealed class KeepboxException : Exception
{
    public KeepboxErrorKind Kind { get; }
    /// <summary>The HTTP status, for <see cref="KeepboxErrorKind.Http"/>.</summary>
    public int Status { get; }

    public KeepboxException(KeepboxErrorKind kind, string? detail = null, int status = 0, Exception? inner = null)
        : base(Describe(kind, detail), inner)
    {
        Kind = kind;
        Status = status;
    }

    public static KeepboxException Http(int status, string title) => new(KeepboxErrorKind.Http, title, status);

    public bool IsHttp(int status) => Kind == KeepboxErrorKind.Http && Status == status;

    static string Describe(KeepboxErrorKind kind, string? detail) => kind switch
    {
        KeepboxErrorKind.InvalidServerAddress => "That doesn’t look like a server address.",
        KeepboxErrorKind.InsecureServer => "Use https:// for this server. Plain http:// is only for this PC or your own network.",
        KeepboxErrorKind.NotAKeepboxServer => "No Keepbox server answered at that address.",
        KeepboxErrorKind.UntrustedServer => $"This server asks to send your sign-in to another address ({detail}). Keepbox won’t.",
        KeepboxErrorKind.UnsupportedServer => $"This server ({detail}) is too old or too new for this app.",
        KeepboxErrorKind.ServerChanged => "This address now points to a different Keepbox installation. Sign in again.",
        KeepboxErrorKind.Unauthorized => "You’ve been signed out. Sign in again.",
        KeepboxErrorKind.Http => detail ?? "The server refused.",
        KeepboxErrorKind.Offline => "You’re offline.",
        KeepboxErrorKind.Network => detail ?? "The network failed.",
        KeepboxErrorKind.Decoding => $"The server sent something unexpected ({detail}).",
        KeepboxErrorKind.SignInDenied => "Signing in wasn’t allowed.",
        KeepboxErrorKind.SignInExpired => "Signing in took too long. Try again.",
        KeepboxErrorKind.Cancelled => "Cancelled.",
        _ => detail ?? kind.ToString(),
    };
}
