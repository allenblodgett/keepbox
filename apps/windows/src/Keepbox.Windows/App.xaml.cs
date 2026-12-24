using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Keepbox.Sync;

namespace Keepbox.Windows;

/// <summary>
/// Keepbox in the tray (ADR-0043): one instance per person, starting in the
/// background at sign-in, with the popover on a click and the window on demand.
/// </summary>
public partial class App : Application
{
    SingleInstance? instance;
    AppModel? model;
    TrayIcon? tray;
    PopoverWindow? popover;
    MainWindow? main;
    DispatcherQueue? ui;

    public App()
    {
        InitializeComponent();
        Log.Watch(this);
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        ui = DispatcherQueue.GetForCurrentThread();
        if (Environment.GetCommandLineArgs().Contains(Uninstall.Argument))
        {
            // Off the UI thread: signing out awaits, and blocking this thread on it would deadlock.
            Task.Run(Uninstall.Run).GetAwaiter().GetResult();
            Exit();
            return;
        }
        instance = new SingleInstance(() => ui.TryEnqueue(ShowMain));
        if (!instance.IsFirst)
        {
            instance.Dispose();
            Exit();
            return;
        }

        model = new AppModel(ui);
        main = new MainWindow(model);
        popover = new PopoverWindow(model, ShowMain, Quit);
        tray = new TrayIcon(IconFile(model.Overall), "Keepbox");
        tray.Clicked += () => popover.Toggle();
        tray.Menu = TrayMenu;
        model.Changed += UpdateTray;
        UpdateTray();

        StartAtSignIn.Refresh();
        model.Start();

        var background = Environment.GetCommandLineArgs().Contains(StartAtSignIn.BackgroundArgument);
        if (!background || model.Accounts.Accounts.Count == 0) ShowMain();
    }

    void ShowMain() => main?.ShowAndFocus();

    IReadOnlyList<TrayIcon.MenuItem> TrayMenu()
    {
        if (model is null) return [];
        return
        [
            new("Open Keepbox", ShowMain),
            new("", null, Separator: true),
            model.Paused
                ? new("Resume syncing", model.Resume)
                : new("Pause syncing for 1 hour", () => model.Pause(TimeSpan.FromHours(1))),
            new("", null, Separator: true),
            new("Quit Keepbox", Quit),
        ];
    }

    void UpdateTray()
    {
        if (model is null || tray is null) return;
        var overall = model.Overall;
        tray.Update(IconFile(overall), $"Keepbox: {overall.Text}");
    }

    static string IconFile(Overall overall) => Path.Combine(AppContext.BaseDirectory, "Assets", overall switch
    {
        Overall.Syncing or Overall.Transferring => "TraySyncing.ico",
        Overall.Paused => "TrayPaused.ico",
        Overall.Problem => "TrayError.ico",
        _ => "Keepbox.ico",
    });

    async void Quit()
    {
        tray?.Dispose();
        tray = null;
        popover?.AppWindow.Hide();
        main?.AppWindow.Hide();
        if (model is not null) await model.DisposeAsync();
        instance?.Dispose();
        Exit();
    }
}
