using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Keepbox.CloudFiles;
using Keepbox.Core;
using Keepbox.Sync;

namespace Keepbox.Windows;

/// <summary>
/// Adding something to sync (as on the Mac): pick a space or a folder in it (or
/// one shared with you), then how (on demand or full offline) and where on this
/// PC (any folder on an NTFS drive).
/// </summary>
public sealed class AddTargetDialog
{
    /// <summary>A place on the server: a space, maybe a folder in it.</summary>
    sealed record Place(Guid SpaceId, string SpaceName, bool? Editable, IReadOnlyList<FileNode> Trail, bool Shared = false)
    {
        public Guid? FolderId => Trail.Count > 0 ? Trail[^1].Id : null;
        public string? Path => Trail.Count == 0 ? null : string.Join("/", Trail.Select(f => f.Name));
        public string Name => Trail.Count > 0 ? Trail[^1].Name : SpaceName;
    }

    readonly AppModel model;
    readonly Account account;
    readonly MainWindow window;
    readonly ContentDialog dialog;
    readonly StackPanel body = new() { Spacing = 14, Width = 560, MinHeight = 380 };
    Place? place;
    bool choosingHow;
    SyncMode mode = SyncMode.OnDemand;
    string? folder;
    string? error;
    bool loading;
    IReadOnlyList<Space> spaces = [];
    IReadOnlyList<FileNode> shared = [];
    IReadOnlyList<FileNode> folders = [];
    int loadId;

    public AddTargetDialog(AppModel model, Account account, MainWindow window)
    {
        this.model = model;
        this.account = account;
        this.window = window;
        dialog = new ContentDialog
        {
            Content = new ScrollViewer { Content = body, MaxHeight = 560 },
            CloseButtonText = "Cancel",
            DefaultButton = ContentDialogButton.Primary,
            XamlRoot = window.Content.XamlRoot,
            Style = Ui.Res<Style>("DefaultContentDialogStyle"),
        };
        dialog.Resources["ContentDialogMaxWidth"] = 720.0;
        dialog.PrimaryButtonClick += OnPrimary;
        dialog.SecondaryButtonClick += (_, e) =>
        {
            e.Cancel = true;
            choosingHow = false;
            error = null;
            Render();
        };
    }

    public async Task ShowAsync()
    {
        Render();
        _ = LoadAsync();
        await dialog.ShowAsync();
    }

    void OnPrimary(ContentDialog sender, ContentDialogButtonClickEventArgs e)
    {
        if (place is null) { e.Cancel = true; return; }
        if (!choosingHow)
        {
            e.Cancel = true;
            if (model.Targets.Overlapping(account.Id, place.SpaceId, place.FolderId) is { } taken)
            {
                error = $"{taken.Title} already syncs this.";
                Render();
                return;
            }
            error = null;
            choosingHow = true;
            folder ??= SyncTarget.DefaultFolder(place.Name);
            Render();
            return;
        }
        // Start syncing: check the folder first.
        var path = System.IO.Path.GetFullPath(folder ?? SyncTarget.DefaultFolder(place.Name));
        if (CloudFilesFolder.Unsupported(path) is { } why) { e.Cancel = true; error = why; Render(); return; }
        if (model.Targets.FolderClash(path) is { } clash) { e.Cancel = true; error = $"That folder overlaps {clash.Title}."; Render(); return; }
        try { Directory.CreateDirectory(path); }
        catch (Exception ex) { e.Cancel = true; error = ex.Message; Render(); return; }
        model.Targets.Add(new SyncTarget(Guid.NewGuid(), account.Id, place.SpaceId, place.Shared ? "Shared with you" : place.SpaceName,
            place.FolderId, place.Path, mode, path, place.Editable));
    }

    void Render()
    {
        body.Children.Clear();
        if (choosingHow && place is not null) RenderHow(place); else RenderWhat();
        if (error is not null)
            body.Children.Add(new InfoBar { IsOpen = true, IsClosable = false, Severity = InfoBarSeverity.Error, Message = error });
        dialog.PrimaryButtonText = choosingHow ? "Start syncing" : "Next: where on this PC…";
        dialog.SecondaryButtonText = choosingHow ? "Back" : "";
        dialog.IsPrimaryButtonEnabled = place is not null;
    }

    // ---- step 1: what

    void RenderWhat()
    {
        body.Children.Add(Ui.Text("What should sync to this PC?", "SubtitleTextBlockStyle"));
        body.Children.Add(Ui.Text("Pick a space or a folder here; next, choose where it goes on this PC.", null, Ui.Secondary, wrap: true));

        var crumbs = Ui.Row(2);
        var all = Ui.Link("All spaces", (_, _) => Go(null));
        all.IsEnabled = place is not null;
        crumbs.Children.Add(all);
        if (place is not null)
        {
            crumbs.Children.Add(Ui.Glyph(Ui.Chevron, 10, Ui.Tertiary));
            var top = Ui.Link(place.Shared ? "Shared with you" : place.SpaceName, (_, _) => Go(place with { Trail = [] }));
            top.IsEnabled = place.Trail.Count > 0 && !place.Shared;
            crumbs.Children.Add(top);
            for (var i = 0; i < place.Trail.Count; i++)
            {
                var upTo = place.Trail.Take(i + 1).ToList();
                if (place.Shared && i == 0) continue;
                crumbs.Children.Add(Ui.Glyph(Ui.Chevron, 10, Ui.Tertiary));
                var link = Ui.Link(place.Trail[i].Name, (_, _) => Go(place with { Trail = upTo }));
                link.IsEnabled = i < place.Trail.Count - 1;
                crumbs.Children.Add(link);
            }
            if (place.Shared && place.Trail.Count > 0)
            {
                // "Shared with you › Folder" names the shared folder itself.
                crumbs.Children.Insert(3, Ui.Glyph(Ui.Chevron, 10, Ui.Tertiary));
                var first = Ui.Link(place.Trail[0].Name, (_, _) => Go(place with { Trail = [place.Trail[0]] }));
                first.IsEnabled = place.Trail.Count > 1;
                crumbs.Children.Insert(4, first);
            }
        }
        foreach (var c in crumbs.Children) if (c is FrameworkElement f) f.VerticalAlignment = VerticalAlignment.Center;
        body.Children.Add(new ScrollViewer { Content = crumbs, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalScrollBarVisibility = ScrollBarVisibility.Disabled });

        var list = new StackPanel();
        if (loading)
        {
            list.Children.Add(new ProgressRing { IsActive = true, Width = 28, Height = 28, Margin = new Thickness(20) });
        }
        else if (place is null)
        {
            list.Children.Add(Header("Spaces"));
            foreach (var s in spaces)
            {
                var space = s;
                list.Children.Add(Choice(s.IsPersonal ? Ui.Person : Ui.People, s.IsPersonal ? $"{s.Name} (personal)" : s.Name,
                    () => Go(new Place(space.Id, space.Name, space.CanEdit, []))));
            }
            var sharedFolders = shared.Where(n => n.IsFolder).ToList();
            if (sharedFolders.Count > 0)
            {
                list.Children.Add(Header("Shared with you"));
                foreach (var f in sharedFolders)
                {
                    var node = f;
                    list.Children.Add(Choice(Ui.Folder, f.Name, () => Go(new Place(node.SpaceId, "Shared with you", null, [node], Shared: true))));
                }
            }
        }
        else
        {
            if (folders.Count == 0)
                list.Children.Add(Ui.Text($"No folders in here. You can sync “{place.Name}” itself.", null, Ui.Secondary, wrap: true));
            foreach (var f in folders)
            {
                var node = f;
                list.Children.Add(Choice(Ui.Folder, f.Name, () => Go(place with { Trail = [.. place.Trail, node] })));
            }
        }
        body.Children.Add(Ui.Card(list, 4));
    }

    static TextBlock Header(string text)
    {
        var t = Ui.Text(text, "CaptionTextBlockStyle", Ui.Secondary);
        t.FontWeight = Ui.Semibold;
        t.Margin = new Thickness(12, 10, 12, 4);
        return t;
    }

    static Button Choice(string glyph, string title, Action go)
    {
        var g = new Grid { ColumnSpacing = 10, Padding = new Thickness(8, 6, 8, 6) };
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(24) });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        g.Children.Add(Ui.Glyph(glyph, 18, Ui.AccentText));
        var t = Ui.Text(title);
        Grid.SetColumn(t, 1);
        g.Children.Add(t);
        var chevron = Ui.Glyph(Ui.Chevron, 12, Ui.Tertiary);
        Grid.SetColumn(chevron, 2);
        g.Children.Add(chevron);
        var b = new Button
        {
            Content = g,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Style = Ui.Res<Style>("SubtleButtonStyle"),
            Padding = new Thickness(0),
        };
        b.Click += (_, _) => go();
        return b;
    }

    void Go(Place? to)
    {
        place = to;
        error = null;
        folder = null;
        Render();
        _ = LoadAsync();
    }

    async Task LoadAsync()
    {
        if (model.Accounts.Client(account) is not { } client) return;
        var id = ++loadId;
        loading = true;
        Render();
        try
        {
            if (place is { } p)
            {
                var list = (await client.ListAsync(p.SpaceId, p.FolderId)).Where(n => n.IsFolder).OrderBy(n => n.Name, StringComparer.CurrentCultureIgnoreCase).ToList();
                if (id == loadId) folders = list;
            }
            else
            {
                var s = client.SpacesAsync();
                var w = client.SharedWithMeAsync();
                await Task.WhenAll(s, w);
                if (id == loadId)
                {
                    spaces = [.. s.Result.OrderByDescending(x => x.IsPersonal).ThenBy(x => x.Name)];
                    shared = w.Result;
                }
            }
            if (id == loadId) error = null;
        }
        catch (Exception e)
        {
            if (id == loadId) error = e is KeepboxException { Kind: KeepboxErrorKind.Network or KeepboxErrorKind.Offline } ? "Can’t reach the server." : e.Message;
        }
        if (id != loadId) return;
        loading = false;
        Render();
    }

    // ---- step 2: how and where

    void RenderHow(Place p)
    {
        body.Children.Add(Ui.Text($"How should “{p.Name}” sync?", "SubtitleTextBlockStyle"));
        body.Children.Add(Ui.Text(p.Path is null ? p.SpaceName : $"{p.SpaceName} › {p.Path}", null, Ui.Secondary));

        var cards = new Grid { ColumnSpacing = 12 };
        cards.ColumnDefinitions.Add(new ColumnDefinition());
        cards.ColumnDefinitions.Add(new ColumnDefinition());
        var onDemand = ModeCard(SyncMode.OnDemand, Ui.Cloud);
        var offline = ModeCard(SyncMode.Offline, Ui.Drive);
        Grid.SetColumn(offline, 1);
        cards.Children.Add(onDemand);
        cards.Children.Add(offline);
        body.Children.Add(cards);

        body.Children.Add(Ui.Text("Where on this PC", "BodyStrongTextBlockStyle"));
        var pathText = Ui.Text(folder ?? SyncTarget.DefaultFolder(p.Name));
        pathText.TextTrimming = TextTrimming.CharacterEllipsis;
        pathText.VerticalAlignment = VerticalAlignment.Center;
        var choose = Ui.Plain("Choose folder…", async (_, _) => await ChooseFolderAsync(p));
        body.Children.Add(Ui.Card(Ui.Spread(Ui.Row(10, Ui.Glyph(Ui.Folder, 18, Ui.AccentText), pathText), choose), 10));
        body.Children.Add(Ui.Text(mode == SyncMode.Offline
            ? "Every file is kept in this folder, on this PC or an external NTFS drive, with File Explorer’s status icons. Anything already in it is uploaded; if a file differs on both sides, both copies are kept."
            : "Files show in this folder but download when you open them; right-click anything and choose “Always keep on this device” to have it offline, or “Free up space” to send it back to the cloud.",
            "CaptionTextBlockStyle", Ui.Secondary, wrap: true));
    }

    Button ModeCard(SyncMode which, string glyph)
    {
        var selected = mode == which;
        var content = Ui.Column(8,
            Ui.Spread(Ui.Glyph(glyph, 26, Ui.AccentText), Ui.Glyph(selected ? "" : "", 18, selected ? Ui.AccentText : Ui.Tertiary)),
            Ui.Text(which.Title(), "BodyStrongTextBlockStyle"),
            Ui.Text(which.Summary(), "CaptionTextBlockStyle", Ui.Secondary, wrap: true));
        var b = new Button
        {
            Content = content,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            VerticalAlignment = VerticalAlignment.Stretch,
            VerticalContentAlignment = VerticalAlignment.Top,
            Padding = new Thickness(14),
            MinHeight = 140,
            BorderThickness = new Thickness(selected ? 2 : 1),
            BorderBrush = selected ? Ui.Res<Brush>("AccentFillColorDefaultBrush") : Ui.CardStroke,
            Background = Ui.CardBackground,
            CornerRadius = new CornerRadius(8),
        };
        b.Click += (_, _) => { mode = which; Render(); };
        return b;
    }

    async Task ChooseFolderAsync(Place p)
    {
        var picker = new global::Windows.Storage.Pickers.FolderPicker
        {
            SuggestedStartLocation = global::Windows.Storage.Pickers.PickerLocationId.ComputerFolder,
        };
        picker.FileTypeFilter.Add("*");
        WinRT.Interop.InitializeWithWindow.Initialize(picker, WinRT.Interop.WindowNative.GetWindowHandle(window));
        // The dialog hides while the picker is up.
        dialog.Hide();
        var chosen = await picker.PickSingleFolderAsync();
        if (chosen is not null)
        {
            folder = chosen.Path;
            error = CloudFilesFolder.Unsupported(folder) ?? (model.Targets.FolderClash(folder) is { } clash ? $"That folder overlaps {clash.Title}." : null);
        }
        Render();
        await dialog.ShowAsync();
    }
}
