using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Keepbox.Core;

namespace Keepbox.Windows;

/// <summary>
/// Adding an account (ADR-0033): the server's address, then signing in on its
/// own page in the browser. The app never sees a password; two-step and single
/// sign-on just work.
/// </summary>
public sealed class SignInPage
{
    readonly AppModel model;
    readonly Action<Account> done;
    readonly StackPanel view = new() { Spacing = 20, Padding = new Thickness(40), MaxWidth = 460 };
    readonly TextBox address = new() { PlaceholderText = "cloud.example.com", Header = "Server address" };
    Discovery? discovery;
    string? code;
    bool busy;
    string? error;
    CancellationTokenSource? waiting;
    Button? go;
    StackPanel? addressSection;

    public UIElement View { get; }

    public SignInPage(AppModel model, Action<Account> done)
    {
        this.model = model;
        this.done = done;
        address.KeyDown += (_, e) =>
        {
            if (e.Key == global::Windows.System.VirtualKey.Enter) _ = FindServerAsync();
        };
        address.TextChanged += (_, _) => { if (go is not null) go.IsEnabled = !busy && address.Text.Trim().Length > 0; };
        var outer = new Grid();
        view.HorizontalAlignment = HorizontalAlignment.Center;
        view.VerticalAlignment = VerticalAlignment.Center;
        outer.Children.Add(view);
        outer.MinHeight = 560;
        View = outer;
        Render();
    }

    void Render()
    {
        // The address box keeps its focus and text across redraws.
        view.Children.Clear();
        var icon = Ui.Glyph(Ui.Cloud, 64, Ui.AccentText);
        view.Children.Add(Center(icon));
        view.Children.Add(Center(Ui.Text(discovery?.Name ?? "Add an account", "TitleTextBlockStyle")));
        view.Children.Add(Center(Ui.Text(discovery is null
            ? "Sync your files from your own Keepbox server."
            : $"Sign in with your account on {discovery.PublicUrl.Host}.", null, Ui.Secondary, wrap: true)));
        if (discovery is not null && ServerDiscovery.IsUnencrypted(discovery))
            view.Children.Add(Center(Ui.Text(
                "This connection isn’t encrypted (http). Anyone on this network could see your files and sign-in. Continue only on a network you trust.",
                "CaptionTextBlockStyle", Ui.Secondary, wrap: true)));

        if (discovery is null)
        {
            // Built once: the box can only ever have one parent, and keeps its text and focus.
            addressSection ??= Ui.Column(6, address, Ui.Text("The address you use for Keepbox in a browser.", "CaptionTextBlockStyle", Ui.Secondary));
            view.Children.Add(addressSection);
            go = Ui.Accent("Continue", (_, _) => _ = FindServerAsync());
            go.IsEnabled = !busy && address.Text.Trim().Length > 0;
            go.MinWidth = 120;
            view.Children.Add(Center(go));
        }
        else
        {
            var signIn = Ui.Accent("Sign in with browser", (_, _) => _ = SignInAsync());
            signIn.IsEnabled = !busy || code is not null;
            signIn.MinWidth = 220;
            view.Children.Add(Center(signIn));
            if (code is not null)
            {
                var hint = new TextBlock { TextWrapping = TextWrapping.Wrap, TextAlignment = TextAlignment.Center, Foreground = Ui.Secondary };
                hint.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = "Finish in your browser. If asked, check that the page shows the code " });
                hint.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = code, FontWeight = Ui.Semibold });
                hint.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = "." });
                view.Children.Add(hint);
            }
            var other = Ui.Link("Use another server", (_, _) =>
            {
                waiting?.Cancel();
                discovery = null;
                code = null;
                error = null;
                busy = false;
                Render();
            });
            view.Children.Add(Center(other));
        }
        if (busy) view.Children.Add(Center(new ProgressRing { IsActive = true, Width = 24, Height = 24 }));
        if (error is not null)
            view.Children.Add(new InfoBar { IsOpen = true, IsClosable = false, Severity = InfoBarSeverity.Error, Message = error });
    }

    static FrameworkElement Center(FrameworkElement e)
    {
        e.HorizontalAlignment = HorizontalAlignment.Center;
        if (e is TextBlock t) t.TextAlignment = TextAlignment.Center;
        return e;
    }

    async Task FindServerAsync()
    {
        if (busy || address.Text.Trim().Length == 0) return;
        busy = true;
        error = null;
        Render();
        try
        {
            discovery = await ServerDiscovery.DiscoverAsync(address.Text.Trim());
        }
        catch (Exception e)
        {
            error = Describe(e);
        }
        busy = false;
        Render();
    }

    async Task SignInAsync()
    {
        if (discovery is not { } server) return;
        waiting?.Cancel();
        var cts = waiting = new CancellationTokenSource();
        busy = true;
        error = null;
        Render();
        try
        {
            var login = new ClientLogin(server);
            var started = await login.StartAsync($"Keepbox for Windows on {Environment.MachineName}", ct: cts.Token);
            code = started.Code;
            Render();
            AppModel.Open(started.LoginUrl);
            var token = await login.WaitForAnswerAsync(started, TimeSpan.FromSeconds(2), cts.Token);
            var account = await model.Accounts.AddAsync(server, token, cts.Token);
            discovery = null;
            code = null;
            address.Text = "";
            busy = false;
            done(account);
            return;
        }
        catch (OperationCanceledException) { return; }
        catch (KeepboxException e) when (e.Kind == KeepboxErrorKind.Cancelled) { return; }
        catch (Exception e)
        {
            error = Describe(e);
        }
        code = null;
        busy = false;
        Render();
    }

    static string Describe(Exception e) => e switch
    {
        KeepboxException { Kind: KeepboxErrorKind.SignInDenied } => "Signing in was refused in the browser.",
        KeepboxException { Kind: KeepboxErrorKind.SignInExpired } => "Signing in wasn’t finished in time. Try again.",
        KeepboxException { Kind: KeepboxErrorKind.NotAKeepboxServer } => "That address isn’t a Keepbox server.",
        KeepboxException { Kind: KeepboxErrorKind.InvalidServerAddress } => "That doesn’t look like a server address.",
        KeepboxException { Kind: KeepboxErrorKind.Network or KeepboxErrorKind.Offline } => "Can’t reach that server. Check the address and your connection.",
        _ => e.Message,
    };
}
