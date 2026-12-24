using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace Keepbox.Windows;

/// <summary>Small builders for the Fluent pieces the windows are made of.</summary>
static class Ui
{
    // Segoe Fluent Icons.
    public const string Cloud = "", Folder = "", Document = "", Globe = "", Bell = "",
        Search = "", Sync = "", Pause = "", Warning = "", Check = "", More = "",
        Add = "", Settings = "", Person = "", Up = "", Down = "", Chevron = "",
        ChevronDown = "", Comment = "", People = "", Space = "", Drive = "", Info = "",
        OpenInNew = "", SignOut = "", Back = "";

    public static T Res<T>(string key) => (T)Application.Current.Resources[key];

    public static Brush Secondary => Res<Brush>("TextFillColorSecondaryBrush");
    public static Brush Tertiary => Res<Brush>("TextFillColorTertiaryBrush");
    public static Brush AccentText => Res<Brush>("AccentTextFillColorPrimaryBrush");
    public static Brush CardBackground => Res<Brush>("CardBackgroundFillColorDefaultBrush");
    public static Brush CardStroke => Res<Brush>("CardStrokeColorDefaultBrush");
    public static Brush Divider => Res<Brush>("DividerStrokeColorDefaultBrush");
    public static Brush Critical => Res<Brush>("SystemFillColorCriticalBrush");
    public static Brush Subtle => Res<Brush>("SubtleFillColorSecondaryBrush");

    public static TextBlock Text(string text, string? style = null, Brush? color = null, bool wrap = false, int maxLines = 0)
    {
        var t = new TextBlock
        {
            Text = text,
            TextWrapping = wrap ? TextWrapping.Wrap : TextWrapping.NoWrap,
            TextTrimming = TextTrimming.CharacterEllipsis,
            MaxLines = maxLines,
        };
        if (style is not null) t.Style = Res<Style>(style);
        if (color is not null) t.Foreground = color;
        return t;
    }

    public static FontIcon Glyph(string glyph, double size = 16, Brush? color = null)
    {
        var icon = new FontIcon { Glyph = glyph, FontSize = size };
        if (color is not null) icon.Foreground = color;
        return icon;
    }

    public static Button IconButton(string glyph, string tip, RoutedEventHandler click, double size = 16)
    {
        var b = new Button
        {
            Content = Glyph(glyph, size),
            Style = Res<Style>("SubtleButtonStyle"),
            Padding = new Thickness(8),
        };
        ToolTipService.SetToolTip(b, tip);
        b.Click += click;
        return b;
    }

    public static Button Accent(string text, RoutedEventHandler click)
    {
        var b = new Button { Content = text, Style = Res<Style>("AccentButtonStyle") };
        b.Click += click;
        return b;
    }

    public static Button Plain(string text, RoutedEventHandler click)
    {
        var b = new Button { Content = text };
        b.Click += click;
        return b;
    }

    public static HyperlinkButton Link(string text, RoutedEventHandler click)
    {
        var b = new HyperlinkButton { Content = text, Padding = new Thickness(2, 0, 2, 0) };
        b.Click += click;
        return b;
    }

    public static Border Card(UIElement content, double padding = 16) => new()
    {
        Child = content,
        Padding = new Thickness(padding),
        CornerRadius = new CornerRadius(8),
        Background = CardBackground,
        BorderBrush = CardStroke,
        BorderThickness = new Thickness(1),
    };

    public static Border Rule() => new() { Height = 1, Background = Divider };

    public static StackPanel Row(double spacing, params UIElement[] children)
    {
        var p = new StackPanel { Orientation = Orientation.Horizontal, Spacing = spacing };
        foreach (var c in children) p.Children.Add(c);
        return p;
    }

    public static StackPanel Column(double spacing, params UIElement[] children)
    {
        var p = new StackPanel { Spacing = spacing };
        foreach (var c in children) p.Children.Add(c);
        return p;
    }

    /// <summary>Left part, then a right part pushed to the far side.</summary>
    public static Grid Spread(UIElement left, UIElement right, double gap = 12)
    {
        var g = new Grid { ColumnSpacing = gap };
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        g.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        g.Children.Add(left);
        Grid.SetColumn((FrameworkElement)right, 1);
        g.Children.Add(right);
        if (right is FrameworkElement fe) fe.VerticalAlignment = VerticalAlignment.Center;
        if (left is FrameworkElement le) le.VerticalAlignment = VerticalAlignment.Center;
        return g;
    }

    /// <summary>Initials in a circle.</summary>
    public static PersonPicture Avatar(string name, double size) => new()
    {
        DisplayName = name,
        Width = size,
        Height = size,
    };

    /// <summary>A list row: icon, bold title, grey detail; clickable when there's an action.</summary>
    public static UIElement ListRow(string glyph, string title, string detail, Action? action, bool dimmed = false, Brush? glyphColor = null)
    {
        var text = Column(2,
            Text(title, "BodyStrongTextBlockStyle"),
            Text(detail, "CaptionTextBlockStyle", Secondary, wrap: true, maxLines: 2));
        var row = new Grid { ColumnSpacing = 12, Padding = new Thickness(14, 8, 14, 8) };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(34) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        var icon = Glyph(glyph, 22, glyphColor ?? AccentText);
        icon.VerticalAlignment = VerticalAlignment.Center;
        row.Children.Add(icon);
        Grid.SetColumn(text, 1);
        row.Children.Add(text);
        row.Opacity = dimmed ? 0.55 : 1;
        if (action is null) return row;
        var b = new Button
        {
            Content = row,
            Padding = new Thickness(0),
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Style = Res<Style>("SubtleButtonStyle"),
            CornerRadius = new CornerRadius(0),
        };
        b.Click += (_, _) => action();
        return b;
    }

    /// <summary>The empty state.</summary>
    public static UIElement Quiet(string text)
    {
        var p = Column(10,
            Glyph(Cloud, 44, AccentText),
            Text("It’s quiet in here…", "BodyStrongTextBlockStyle", Secondary),
            Text(text, null, Secondary, wrap: true));
        p.HorizontalAlignment = HorizontalAlignment.Center;
        p.VerticalAlignment = VerticalAlignment.Center;
        p.MaxWidth = 260;
        foreach (var c in p.Children) if (c is FrameworkElement f) f.HorizontalAlignment = HorizontalAlignment.Center;
        ((TextBlock)p.Children[2]).TextAlignment = TextAlignment.Center;
        return p;
    }

    /// <summary>A Segoe glyph for a file by its name.</summary>
    public static string FileGlyph(string name, bool folder)
    {
        if (folder) return Folder;
        var ext = Path.GetExtension(name).ToLowerInvariant();
        return ext switch
        {
            ".jpg" or ".jpeg" or ".png" or ".heic" or ".gif" or ".webp" or ".tif" or ".tiff" or ".dng" or ".raw" or ".cr3" or ".arw" => "",
            ".mp4" or ".mov" or ".mkv" or ".avi" => "",
            ".mp3" or ".wav" or ".flac" or ".m4a" => "",
            ".zip" or ".7z" or ".rar" or ".tar" or ".gz" => "",
            ".pdf" => "",
            _ => Document,
        };
    }

    public static global::Windows.UI.Text.FontWeight Semibold => FontWeights.SemiBold;
}
