using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Keepbox.Core;
using Keepbox.Sync;

namespace Keepbox.Windows;

/// <summary>
/// The app's window (as on the Mac): accounts down the side, each with what it
/// syncs to this PC; adding an account; general settings. Closing it hides it:
/// Keepbox keeps running in the tray.
/// </summary>
public sealed class MainWindow : Window
{
    readonly AppModel model;
    readonly NavigationView nav = new()
    {
        PaneDisplayMode = NavigationViewPaneDisplayMode.Left,
        IsBackButtonVisible = NavigationViewBackButtonVisible.Collapsed,
        IsSettingsVisible = false,
        OpenPaneLength = 260,
    };
    readonly ScrollViewer page = new() { Padding = new Thickness(0) };
    string? selected; // an account id, "add" or "general"
    SignInPage? signIn;

    public MainWindow(AppModel model)
    {
        this.model = model;
        Title = "Keepbox";
        SystemBackdrop = new MicaBackdrop();
        ExtendsContentIntoTitleBar = true;
        AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "Keepbox.ico"));
        AppWindow.Resize(new global::Windows.Graphics.SizeInt32(1040, 720));

        var titleBar = Ui.Row(10, Ui.Glyph(Ui.Cloud, 16, Ui.AccentText), Ui.Text("Keepbox", "CaptionTextBlockStyle"));
        titleBar.Height = 32;
        titleBar.Padding = new Thickness(16, 0, 0, 0);
        titleBar.VerticalAlignment = VerticalAlignment.Top;
        foreach (var c in titleBar.Children) if (c is FrameworkElement f) f.VerticalAlignment = VerticalAlignment.Center;
        SetTitleBar(titleBar);

        var root = new Grid();
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(32) });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        root.Children.Add(titleBar);
        Grid.SetRow(nav, 1);
        root.Children.Add(nav);
        nav.Content = page;
        Content = root;

        nav.SelectionChanged += (_, e) =>
        {
            if (e.SelectedItem is NavigationViewItem { Tag: string tag } && tag != selected)
            {
                selected = tag;
                Render();
            }
        };
        AppWindow.Closing += (_, e) => { e.Cancel = true; AppWindow.Hide(); };
        model.Changed += () => { if (AppWindow.IsVisible) Render(); };
    }

    public void ShowAndFocus()
    {
        if (selected is null || (selected is not ("add" or "general") && model.Accounts.Accounts.All(a => a.Id != selected)))
            selected = model.Accounts.Current?.Id ?? "add";
        Render();
        AppWindow.Show();
        Activate();
    }

    /// <summary>Opens straight at adding a folder for the current account.</summary>
    public void ShowAddTarget()
    {
        ShowAndFocus();
        if (model.Accounts.Current is { } account && Content.XamlRoot is not null)
            _ = new AddTargetDialog(model, account, this).ShowAsync();
    }

    string? navShown, pageShown;

    /// <summary>Redraws what changed: the sidebar when the accounts do, the page when what it shows does.</summary>
    void Render()
    {
        var navNow = string.Join("|", model.Accounts.Accounts.Select(a => a.Id + a.DisplayName)) + "#" + selected;
        if (navNow != navShown)
        {
            navShown = navNow;
            RenderNav();
        }
        var pageNow = selected + "#" + string.Join("|", model.Accounts.Accounts.Select(a => a.Id))
            + "#" + string.Join("|", model.Targets.Targets.Select(t => $"{t.Id}{t.Mode}{t.Paused}{t.LocalPath}{model.Targets.Status(t).Text}"));
        if (pageNow != pageShown)
        {
            pageShown = pageNow;
            RenderPage();
        }
    }

    void RenderNav()
    {
        nav.MenuItems.Clear();
        nav.FooterMenuItems.Clear();
        nav.MenuItems.Add(new NavigationViewItemHeader { Content = "Accounts" });
        foreach (var account in model.Accounts.Accounts)
        {
            nav.MenuItems.Add(new NavigationViewItem
            {
                Content = Ui.Column(0, Ui.Text(account.DisplayName), Ui.Text(account.PublicUrl.Host, "CaptionTextBlockStyle", Ui.Secondary)),
                Icon = new FontIcon { Glyph = Ui.Person },
                Tag = account.Id,
            });
        }
        nav.MenuItems.Add(new NavigationViewItem { Content = "Add account", Icon = new FontIcon { Glyph = Ui.Add }, Tag = "add" });
        nav.FooterMenuItems.Add(new NavigationViewItem { Content = "General", Icon = new FontIcon { Glyph = Ui.Settings }, Tag = "general" });
        var current = nav.MenuItems.Concat(nav.FooterMenuItems).OfType<NavigationViewItem>().FirstOrDefault(i => (string)i.Tag == selected);
        nav.SelectedItem = current;
    }

    void RenderPage()
    {
        if (selected == "general") { page.Content = GeneralPage(); return; }
        if (selected == "add" || model.Accounts.Accounts.Count == 0)
        {
            signIn ??= new SignInPage(model, account =>
            {
                signIn = null;
                selected = account.Id;
                Render();
            });
            page.Content = signIn.View;
            return;
        }
        var account = model.Accounts.Accounts.FirstOrDefault(a => a.Id == selected);
        page.Content = account is null ? Ui.Quiet("Choose an account.") : AccountPage(account);
    }

    // ---- an account

    UIElement AccountPage(Account account)
    {
        var p = Ui.Column(24);
        p.Padding = new Thickness(32, 24, 32, 32);
        p.MaxWidth = 900;
        p.HorizontalAlignment = HorizontalAlignment.Left;

        var who = Ui.Row(16,
            Ui.Avatar(account.DisplayName, 56),
            Ui.Column(2,
                Ui.Text(account.DisplayName, "SubtitleTextBlockStyle"),
                Ui.Text(account.Email, null, Ui.Secondary),
                Ui.Text($"{account.ServerName} · {account.PublicUrl.Host}", "CaptionTextBlockStyle", Ui.Secondary)));
        ((FrameworkElement)who.Children[1]).VerticalAlignment = VerticalAlignment.Center;
        var actions = Ui.Row(8,
            Ui.Plain("Open on the web", (_, _) => AppModel.Open(account.PublicUrl)),
            Ui.Plain("Sign out…", async (_, _) =>
            {
                if (await Confirm($"Sign out of {account.ServerName}?",
                    $"This PC stops syncing {account.Email}. Files only in the cloud leave its folders; downloaded ones stay. Nothing is deleted on the server.",
                    "Sign out"))
                {
                    await model.SignOutAsync(account);
                    selected = null;
                    ShowAndFocus();
                }
            }));
        p.Children.Add(Ui.Spread(who, actions));

        var add = Ui.Accent("Add…", (_, _) => _ = new AddTargetDialog(model, account, this).ShowAsync());
        p.Children.Add(Ui.Spread(
            Ui.Column(4,
                Ui.Text("Synced to this PC", "SubtitleTextBlockStyle"),
                Ui.Text("A whole space or one folder in it, on demand or fully offline, in a folder on any NTFS drive.", null, Ui.Secondary, wrap: true)),
            add));

        var targets = model.Targets.For(account.Id);
        if (targets.Count == 0)
        {
            var addFirst = Ui.Plain("Add a folder to sync…", (_, _) => _ = new AddTargetDialog(model, account, this).ShowAsync());
            var empty = Ui.Column(10,
                Ui.Glyph(Ui.Folder, 40, Ui.AccentText),
                Ui.Text("Nothing syncs to this PC yet", "BodyStrongTextBlockStyle"),
                Ui.Text("Add your personal space, a team space or one folder.", null, Ui.Secondary),
                addFirst);
            foreach (var c in empty.Children) if (c is FrameworkElement f) f.HorizontalAlignment = HorizontalAlignment.Center;
            var card = Ui.Card(empty, 40);
            p.Children.Add(card);
        }
        else
        {
            foreach (var target in targets) p.Children.Add(TargetCard(target));
        }
        return p;
    }

    UIElement TargetCard(SyncTarget target)
    {
        var status = model.Targets.Status(target);
        var icon = Ui.Glyph(target.RootId is null ? Ui.Space : Ui.Folder, 28, Ui.AccentText);
        var details = Ui.Column(4,
            Ui.Text(target.Title, "BodyStrongTextBlockStyle"),
            Ui.Text($"{target.Mode.Title()} · {target.LocalPath}", "CaptionTextBlockStyle", Ui.Secondary));

        var menu = new MenuFlyout();
        void Item(string text, string glyph, Action action)
        {
            var i = new MenuFlyoutItem { Text = text, Icon = new FontIcon { Glyph = glyph } };
            i.Click += (_, _) => action();
            menu.Items.Add(i);
        }
        Item(target.Paused ? "Resume" : "Pause", target.Paused ? Ui.Sync : Ui.Pause, () => model.Targets.Update(target with { Paused = !target.Paused }));
        Item("Show in File Explorer", Ui.OpenInNew, () => AppModel.Reveal(target));
        Item(target.Mode == SyncMode.OnDemand ? "Keep every file on this PC" : "Download files only when opened",
            target.Mode == SyncMode.OnDemand ? Ui.Drive : Ui.Cloud,
            () => model.Targets.Update(target with { Mode = target.Mode == SyncMode.OnDemand ? SyncMode.Offline : SyncMode.OnDemand }));
        menu.Items.Add(new MenuFlyoutSeparator());
        Item("Stop syncing…", Ui.SignOut, async () =>
        {
            if (await Confirm($"Stop syncing {target.Name}?",
                "Files only in the cloud leave this folder; files already on this PC stay as ordinary files. Nothing is deleted on the server.",
                "Stop syncing"))
                model.Targets.Remove(target);
        });
        var more = Ui.IconButton(Ui.More, "More", (_, _) => { });
        more.Flyout = menu;

        var statusText = Ui.Text(status.Text, null, status is TargetStatus.Error or TargetStatus.SignedOut ? Ui.Critical : Ui.Secondary);
        statusText.MaxWidth = 280;
        var right = Ui.Row(8, statusText, more);
        statusText.VerticalAlignment = VerticalAlignment.Center;

        var left = Ui.Row(14, icon, details);
        icon.VerticalAlignment = VerticalAlignment.Center;
        return Ui.Card(Ui.Spread(left, right), 14);
    }

    UIElement GeneralPage()
    {
        var toggle = new ToggleSwitch { Header = "Open Keepbox when you sign in to Windows", IsOn = StartAtSignIn.Enabled };
        toggle.Toggled += (_, _) =>
        {
            try { StartAtSignIn.Enabled = toggle.IsOn; } catch (Exception) { toggle.IsOn = StartAtSignIn.Enabled; }
        };
        var version = typeof(MainWindow).Assembly.GetName().Version?.ToString(3) ?? "";
        var p = Ui.Column(20,
            Ui.Text("General", "SubtitleTextBlockStyle"),
            Ui.Card(toggle),
            Ui.Card(Ui.Spread(Ui.Text("Version"), Ui.Text(version, null, Ui.Secondary))));
        p.Padding = new Thickness(32, 24, 32, 32);
        p.MaxWidth = 700;
        p.HorizontalAlignment = HorizontalAlignment.Left;
        return p;
    }

    public async Task<bool> Confirm(string title, string message, string action)
    {
        var dialog = new ContentDialog
        {
            Title = title,
            Content = Ui.Text(message, null, null, wrap: true),
            PrimaryButtonText = action,
            CloseButtonText = "Cancel",
            DefaultButton = ContentDialogButton.Close,
            XamlRoot = Content.XamlRoot,
        };
        return await dialog.ShowAsync() == ContentDialogResult.Primary;
    }
}
