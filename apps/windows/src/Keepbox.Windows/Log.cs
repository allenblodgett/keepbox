namespace Keepbox.Windows;

/// <summary>
/// %LOCALAPPDATA%\Keepbox\keepbox.log: errors that would otherwise vanish (an exception in
/// a UI event or a background task). Kept small: it starts over past 1 MB.
/// </summary>
static class Log
{
    static readonly object Gate = new();
    static string File => Path.Combine(AppModel.DataFolder, "keepbox.log");

    public static void Error(string what, Exception e) => Write($"{what}: {e}");

    public static void Write(string line)
    {
        try
        {
            lock (Gate)
            {
                Directory.CreateDirectory(AppModel.DataFolder);
                var info = new FileInfo(File);
                if (info.Exists && info.Length > 1_000_000) info.Delete();
                System.IO.File.AppendAllText(File, $"{DateTimeOffset.Now:yyyy-MM-dd HH:mm:ss zzz} {line}{Environment.NewLine}");
            }
        }
        catch (Exception) { }
    }

    /// <summary>Catches what nothing else does, for the log.</summary>
    public static void Watch(Microsoft.UI.Xaml.Application app)
    {
        app.UnhandledException += (_, e) =>
        {
            Error("Unhandled", e.Exception);
            e.Handled = true; // keep running in the tray; the log has it
        };
        TaskScheduler.UnobservedTaskException += (_, e) =>
        {
            Error("Background task", e.Exception);
            e.SetObserved();
        };
        AppDomain.CurrentDomain.UnhandledException += (_, e) =>
        {
            if (e.ExceptionObject is Exception ex) Error("Fatal", ex);
        };
    }
}
