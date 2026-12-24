using System.Runtime.InteropServices;
using Microsoft.UI;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Keepbox.Core;
using Keepbox.Sync;

namespace Keepbox.Windows;

/// <summary>
/// The tray popover, as on the Mac: quick buttons, search, what's syncing now,
/// your activity and others', and one line saying whether everything's synced.
/// Opens above the tray icon and hides when you click elsewhere.
/// </summary>
public sealed class PopoverWindow : Window
{
    enum Tab { Yours, Sharing, Notifications }

    readonly AppModel model;
    readonly Action showMain;
    readonly Action quit;
    readonly Grid root = new();
    readonly StackPanel header = new() { Padding = new Thickness(14, 14, 14, 12), Spacing = 12 };
    readonly Grid body = new();
    readonly Grid footer = new() { Padding = new Thickness(10, 8, 14, 10) };
    readonly TextBox search = new() { PlaceholderText = "Search for anything" };
    Tab tab = Tab.Yours;
    IReadOnlyList<FileNode> results = [];
    bool searching;
    CancellationTokenSource? searchCts;
    DateTimeOffset hiddenAt;

    public PopoverWindow(AppModel model, Action showMain, Action quit)
    {
        this.model = model;
        this.showMain = showMain;
        this.quit = quit;
        Title = "Keepbox";
        SystemBackdrop = new DesktopAcrylicBackdrop();

        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        Add(header, 0);
        Add(Ui.Rule(), 1);
        Add(body, 2);
        Add(Ui.Rule(), 3);
        Add(footer, 4);
        Content = root;

        search.TextChanged += (_, _) => _ = SearchAsync();

        var presenter = OverlappedPresenter.CreateForDialog();
        presenter.IsResizable = false;
        presenter.IsMaximizable = false;
        presenter.IsMinimizable = false;
        presenter.IsAlwaysOnTop = true;
        presenter.SetBorderAndTitleBar(true, false);
        AppWindow.SetPresenter(presenter);
        AppWindow.IsShownInSwitchers = false;
        AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "Keepbox.ico"));

        Activated += (_, e) =>
        {
            if (e.WindowActivationState == WindowActivationState.Deactivated) HideNow();
        };
        AppWindow.Closing += (_, e) => { e.Cancel = true; HideNow(); };
        model.Changed += () => { if (AppWindow.IsVisible) Render(); };
    }

    void Add(FrameworkElement element, int row)
    {
        Grid.SetRow(element, row);
        root.Children.Add(element);
    }

    /// <summary>Shows it above the tray (or hides it, when it's open: a second click on the icon).</summary>
    public void Toggle()
    {
        if (AppWindow.IsVisible) { HideNow(); return; }
        // The click that closed it by stealing focus is the same click on the icon: don't reopen.
        if (DateTimeOffset.UtcNow - hiddenAt < TimeSpan.FromMilliseconds(300)) return;
        Place();
        Render();
        AppWindow.Show();
        Activate();
        SetForegroundWindow(WinRT.Interop.WindowNative.GetWindowHandle(this));
        search.Focus(FocusState.Programmatic);
        _ = model.RefreshAsync();
    }

    void HideNow()
    {
        if (!AppWindow.IsVisible) return;
        hiddenAt = DateTimeOffset.UtcNow;
        AppWindow.Hide();
    }

    /// <summary>Above the taskbar, near the pointer (where the tray icon was clicked).</summary>
    void Place()
    {
        GetCursorPos(out var cursor);
        var area = DisplayArea.GetFromPoint(new global::Windows.Graphics.PointInt32(cursor.X, cursor.Y), DisplayAreaFallback.Nearest).WorkArea;
        var scale = GetDpiForWindow(WinRT.Interop.WindowNative.GetWindowHandle(this)) / 96.0;
        int w = (int)(380 * scale), h = (int)(560 * scale), gap = (int)(12 * scale);
        var x = Math.Clamp(cursor.X - w / 2, area.X + gap, area.X + area.Width - w - gap);
        // The taskbar is below the work area (usually), or above it.
        var y = cursor.Y < area.Y ? area.Y + gap : area.Y + area.Height - h - gap;
        AppWindow.MoveAndResize(new global::Windows.Graphics.RectInt32(x, y, w, h));
    }

    // ---- drawing

    void Render()
    {
        RenderHeader();
        RenderBody();
        RenderFooter();
    }

    void RenderHeader()
    {
        header.Children.Clear();
        var account = model.Accounts.Current;
        var title = Ui.Row(10, Ui.Glyph(Ui.Cloud, 22, Ui.AccentText), Ui.Text("Keepbox", "SubtitleTextBlockStyle"));
        var buttons = Ui.Row(2);
        if (account is not null)
        {
            buttons.Children.Add(FoldersButton(account));
            buttons.Children.Add(Ui.IconButton(Ui.Globe, "Open Keepbox on the web", (_, _) => { AppModel.Open(model.WebUrl("/files")); HideNow(); }));
            var bell = Ui.IconButton(Ui.Bell, model.Unread > 0 ? $"{model.Unread} unread notifications" : "Notifications", (_, _) =>
            {
                tab = Tab.Notifications;
                _ = model.MarkNotificationsReadAsync();
                Render();
            });
            if (model.Unread > 0)
            {
                var badgeHost = new Grid();
                badgeHost.Children.Add(bell);
                badgeHost.Children.Add(new InfoBadge
                {
                    Value = model.Unread,
                    HorizontalAlignment = HorizontalAlignment.Right,
                    VerticalAlignment = VerticalAlignment.Top,
                    IsHitTestVisible = false,
                });
                buttons.Children.Add(badgeHost);
            }
            else buttons.Children.Add(bell);
        }
        buttons.Children.Add(AccountButton(account));
        header.Children.Add(Ui.Spread(title, buttons));
        if (account is not null) header.Children.Add(search);
    }

    Button FoldersButton(Account account)
    {
        var flyout = new MenuFlyout();
        foreach (var target in model.Targets.For(account.Id))
        {
            var item = new MenuFlyoutItem { Text = target.Title, Icon = new FontIcon { Glyph = Ui.Folder } };
            var t = target;
            item.Click += (_, _) => { AppModel.Reveal(t); HideNow(); };
            flyout.Items.Add(item);
        }
        if (flyout.Items.Count > 0) flyout.Items.Add(new MenuFlyoutSeparator());
        var add = new MenuFlyoutItem { Text = "Add a folder to sync…", Icon = new FontIcon { Glyph = Ui.Add } };
        add.Click += (_, _) => { showMain(); HideNow(); };
        flyout.Items.Add(add);
        var b = Ui.IconButton(Ui.Folder, "Your synced folders", (_, _) => { });
        b.Flyout = flyout;
        return b;
    }

    Button AccountButton(Account? current)
    {
        var flyout = new MenuFlyout();
        foreach (var account in model.Accounts.Accounts)
        {
            var item = new ToggleMenuFlyoutItem
            {
                Text = $"{account.DisplayName} — {account.PublicUrl.Host}",
                IsChecked = current?.Id == account.Id,
            };
            var a = account;
            item.Click += (_, _) => { model.Accounts.SetCurrent(a); _ = model.RefreshAsync(); };
            flyout.Items.Add(item);
        }
        var add = new MenuFlyoutItem { Text = model.Accounts.Accounts.Count == 0 ? "Sign in…" : "Add account…" };
        add.Click += (_, _) => { showMain(); HideNow(); };
        flyout.Items.Add(add);
        flyout.Items.Add(new MenuFlyoutSeparator());
        var open = new MenuFlyoutItem { Text = "Open Keepbox…" };
        open.Click += (_, _) => { showMain(); HideNow(); };
        flyout.Items.Add(open);
        var quitItem = new MenuFlyoutItem { Text = "Quit Keepbox" };
        quitItem.Click += (_, _) => quit();
        flyout.Items.Add(quitItem);

        var b = new Button
        {
            Content = current is null ? Ui.Glyph(Ui.Person) : Ui.Avatar(current.DisplayName, 26),
            Style = Ui.Res<Style>("SubtleButtonStyle"),
            Padding = new Thickness(4),
            Flyout = flyout,
        };
        ToolTipService.SetToolTip(b, current is null ? "Accounts" : $"{current.DisplayName} ({current.Email})");
        return b;
    }

    void RenderBody()
    {
        body.Children.Clear();
        if (model.Accounts.Current is null)
        {
            var signIn = Ui.Accent("Sign in…", (_, _) => { showMain(); HideNow(); });
            signIn.HorizontalAlignment = HorizontalAlignment.Center;
            var p = Ui.Column(14, Ui.Glyph(Ui.Cloud, 44, Ui.AccentText), Ui.Text("Sign in to start syncing", "SubtitleTextBlockStyle"), signIn);
            p.HorizontalAlignment = HorizontalAlignment.Center;
            p.VerticalAlignment = VerticalAlignment.Center;
            foreach (var c in p.Children) if (c is FrameworkElement f) f.HorizontalAlignment = HorizontalAlignment.Center;
            body.Children.Add(p);
            return;
        }

        var stack = new Grid();
        stack.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        stack.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        stack.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        body.Children.Add(stack);

        if (!string.IsNullOrWhiteSpace(search.Text))
        {
            var list = Scroll(results.Select(n => Ui.ListRow(Ui.FileGlyph(n.Name, n.IsFolder), n.Name,
                n.IsFolder ? "Folder" : n.Size is { } s ? ActivityText.Size(s) : "File",
                () => OpenNode(n.Id))));
            SetRow(list ?? Ui.Quiet(searching ? "Searching…" : $"Nothing called “{search.Text.Trim()}”."), 2, stack);
            return;
        }

        var active = model.Transfers.Active;
        if (active.Count > 0)
        {
            var now = Ui.Column(0, SectionTitle("Syncing now"));
            var rows = new StackPanel();
            foreach (var t in active) rows.Children.Add(TransferRow(t));
            now.Children.Add(new ScrollViewer { Content = rows, MaxHeight = 170 });
            now.Children.Add(Ui.Rule());
            SetRow(now, 0, stack);
        }

        var tabs = Ui.Row(8);
        tabs.Padding = new Thickness(14, 10, 14, 10);
        foreach (var t in new[] { Tab.Yours, Tab.Sharing, Tab.Notifications })
        {
            if (t == Tab.Notifications && tab != Tab.Notifications) continue;
            tabs.Children.Add(Pill(t switch { Tab.Yours => "Your activity", Tab.Sharing => "Sharing activity", _ => "Notifications" }, t));
        }
        SetRow(tabs, 1, stack);

        UIElement content = tab switch
        {
            Tab.Yours => Scroll(model.YourActivity.Select(ActivityRow)) ?? Ui.Quiet(model.LoadError ?? "Files you add or change anywhere show up here."),
            Tab.Sharing => Scroll(model.SharingActivity.Select(ActivityRow)) ?? Ui.Quiet(model.LoadError ?? "When someone shares with you or changes a shared file, it shows up here."),
            _ => Scroll(model.Notifications.Select(n => Ui.ListRow(
                n.Type.Contains("comment") || n.Type.Contains("mention") ? Ui.Comment : n.Type.Contains("share") ? Ui.People : Ui.Bell,
                n.Text,
                string.Join(" · ", new[] { n.Excerpt, ActivityText.Ago(n.UpdatedAt) }.Where(s => !string.IsNullOrEmpty(s))),
                () => { AppModel.Open(model.WebUrl(n.Link)); HideNow(); }))) ?? Ui.Quiet("No notifications."),
        };
        SetRow(content, 2, stack);
    }

    static void SetRow(UIElement e, int row, Grid g)
    {
        Grid.SetRow((FrameworkElement)e, row);
        g.Children.Add(e);
    }

    UIElement ActivityRow(ActivityItem item) => Ui.ListRow(
        Ui.FileGlyph(item.Item.Name, item.Item.Kind == "folder"),
        item.Item.Name,
        $"{ActivityText.Sentence(item)} · {ActivityText.Ago(item.At)}",
        item.Item.Available ? () => OpenNode(item.Item.Id) : null,
        dimmed: !item.Item.Available);

    void OpenNode(Guid id)
    {
        AppModel.Open(model.WebUrl($"/files?open={KeepboxClient.Lower(id)}"));
        HideNow();
    }

    static ScrollViewer? Scroll(IEnumerable<UIElement> rows)
    {
        var panel = new StackPanel();
        foreach (var r in rows) panel.Children.Add(r);
        return panel.Children.Count == 0 ? null : new ScrollViewer { Content = panel };
    }

    static TextBlock SectionTitle(string text)
    {
        var t = Ui.Text(text.ToUpperInvariant(), "CaptionTextBlockStyle", Ui.Secondary);
        t.FontWeight = Ui.Semibold;
        t.Margin = new Thickness(14, 10, 14, 2);
        return t;
    }

    static UIElement TransferRow(Transfer t)
    {
        var bar = new ProgressBar { IsIndeterminate = t.Fraction is null, Value = (t.Fraction ?? 0) * 100, Maximum = 100 };
        var text = Ui.Column(4, Ui.Text(t.Name, "BodyStrongTextBlockStyle"), bar, Ui.Text(t.Detail, "CaptionTextBlockStyle", Ui.Secondary));
        var icon = Ui.Glyph(t.Upload ? Ui.Up : Ui.Down, 20, Ui.AccentText);
        var g = new Grid { ColumnSpacing = 12, Padding = new Thickness(14, 6, 14, 6) };
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(30) });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        g.Children.Add(icon);
        Grid.SetColumn(text, 1);
        g.Children.Add(text);
        return g;
    }

    ToggleButton Pill(string text, Tab which)
    {
        var b = new ToggleButton { Content = text, IsChecked = tab == which, CornerRadius = new CornerRadius(14), Padding = new Thickness(12, 5, 12, 5) };
        b.Click += (_, _) => { tab = which; Render(); };
        return b;
    }

    void RenderFooter()
    {
        footer.Children.Clear();
        var overall = model.Overall;
        var glyph = overall switch
        {
            Overall.UpToDate => Ui.Check,
            Overall.Syncing or Overall.Transferring => Ui.Sync,
            Overall.Paused => Ui.Pause,
            Overall.Problem => Ui.Warning,
            _ => Ui.Person,
        };
        var flyout = new MenuFlyout();
        void Item(string text, Action action)
        {
            var i = new MenuFlyoutItem { Text = text };
            i.Click += (_, _) => action();
            flyout.Items.Add(i);
        }
        if (model.Paused)
        {
            Item("Resume syncing", model.Resume);
        }
        else
        {
            Item("Pause for 1 hour", () => model.Pause(TimeSpan.FromHours(1)));
            Item("Pause until tomorrow", () => model.Pause(DateTime.Today.AddDays(1).AddHours(8) - DateTime.Now));
            Item("Pause until resumed", () => model.Pause(null));
        }
        flyout.Items.Add(new MenuFlyoutSeparator());
        Item("Open Keepbox…", () => { showMain(); HideNow(); });
        Item("Quit Keepbox", quit);

        var label = Ui.Row(8, Ui.Glyph(glyph, 14, overall is Overall.Problem ? Ui.Critical : null), Ui.Text(overall.Text), Ui.Glyph(Ui.ChevronDown, 10));
        var b = new Button { Content = label, Style = Ui.Res<Style>("SubtleButtonStyle"), Flyout = flyout };
        footer.Children.Add(b);
    }

    async Task SearchAsync()
    {
        searchCts?.Cancel();
        var cts = searchCts = new CancellationTokenSource();
        var q = search.Text.Trim();
        if (q.Length == 0 || model.Client is not { } client)
        {
            results = [];
            RenderBody();
            return;
        }
        try
        {
            await Task.Delay(300, cts.Token); // typing: wait for a pause
            searching = true;
            RenderBody();
            results = await client.SearchAsync(q, 30, cts.Token);
        }
        catch (OperationCanceledException) { return; }
        catch (KeepboxException e) when (e.Kind == KeepboxErrorKind.Cancelled) { return; }
        catch (Exception) { results = []; }
        searching = false;
        if (!cts.IsCancellationRequested) RenderBody();
    }

    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
    [DllImport("user32")] static extern bool GetCursorPos(out POINT point);
    [DllImport("user32")] static extern uint GetDpiForWindow(IntPtr hWnd);
    [DllImport("user32")] static extern bool SetForegroundWindow(IntPtr hWnd);
}
