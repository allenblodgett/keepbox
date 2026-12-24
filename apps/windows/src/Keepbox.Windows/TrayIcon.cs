using System.Runtime.InteropServices;

namespace Keepbox.Windows;

/// <summary>
/// The notification-area icon (WinUI has none): Shell_NotifyIcon with a hidden
/// window for its messages. Left click opens the popover; right click, a short
/// menu. Comes back by itself when Explorer restarts.
/// </summary>
public sealed class TrayIcon : IDisposable
{
    public sealed record MenuItem(string Text, Action? Action, bool Checked = false, bool Separator = false);

    const int WM_APP_TRAY = 0x8000 + 1;
    const int WM_LBUTTONUP = 0x0202, WM_RBUTTONUP = 0x0205, WM_CONTEXTMENU = 0x007B, WM_COMMAND = 0x0111;
    const uint NIM_ADD = 0, NIM_MODIFY = 1, NIM_DELETE = 2;
    const uint NIF_MESSAGE = 1, NIF_ICON = 2, NIF_TIP = 4;

    static readonly WndProc Proc = WindowProc;
    static readonly Dictionary<IntPtr, TrayIcon> Icons = [];
    static readonly uint TaskbarCreated = RegisterWindowMessageW("TaskbarCreated");

    readonly IntPtr window;
    readonly Dictionary<string, IntPtr> icons = [];
    string iconFile;
    string tip;
    List<MenuItem> menu = [];

    public event Action? Clicked;
    /// <summary>Asked for just before the right-click menu shows.</summary>
    public Func<IReadOnlyList<MenuItem>>? Menu { get; set; }

    public TrayIcon(string iconFile, string tip)
    {
        this.iconFile = iconFile;
        this.tip = tip;
        var hInstance = GetModuleHandleW(null);
        var cls = new WNDCLASSEXW
        {
            cbSize = (uint)Marshal.SizeOf<WNDCLASSEXW>(),
            lpfnWndProc = Marshal.GetFunctionPointerForDelegate(Proc),
            hInstance = hInstance,
            lpszClassName = "KeepboxTray",
        };
        RegisterClassExW(ref cls);
        window = CreateWindowExW(0, "KeepboxTray", "Keepbox", 0, 0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, hInstance, IntPtr.Zero);
        Icons[window] = this;
        Add();
    }

    /// <summary>Changes the picture (one of the Assets .ico files) and the hover text.</summary>
    public void Update(string iconFile, string tip)
    {
        if (iconFile == this.iconFile && tip == this.tip) return;
        this.iconFile = iconFile;
        this.tip = tip;
        var data = Data(NIF_ICON | NIF_TIP);
        Shell_NotifyIconW(NIM_MODIFY, ref data);
    }

    void Add()
    {
        var data = Data(NIF_MESSAGE | NIF_ICON | NIF_TIP);
        Shell_NotifyIconW(NIM_ADD, ref data);
    }

    NOTIFYICONDATAW Data(uint flags) => new()
    {
        cbSize = (uint)Marshal.SizeOf<NOTIFYICONDATAW>(),
        hWnd = window,
        uID = 1,
        uFlags = flags,
        uCallbackMessage = WM_APP_TRAY,
        hIcon = Icon(iconFile),
        szTip = tip.Length > 127 ? tip[..127] : tip,
    };

    /// <summary>The small icon at this screen's size (16 px at 100%).</summary>
    IntPtr Icon(string file)
    {
        if (icons.TryGetValue(file, out var h)) return h;
        var size = GetSystemMetrics(49 /* SM_CXSMICON */);
        h = LoadImageW(IntPtr.Zero, file, 1 /* IMAGE_ICON */, size, size, 0x10 /* LR_LOADFROMFILE */);
        icons[file] = h;
        return h;
    }

    void ShowMenu()
    {
        menu = [.. Menu?.Invoke() ?? []];
        if (menu.Count == 0) return;
        var popup = CreatePopupMenu();
        for (var i = 0; i < menu.Count; i++)
        {
            var item = menu[i];
            if (item.Separator) AppendMenuW(popup, 0x800 /* MF_SEPARATOR */, IntPtr.Zero, null);
            else AppendMenuW(popup, (item.Checked ? 0x8u : 0) | (item.Action is null ? 0x1u /* MF_GRAYED */ : 0), i + 1, item.Text);
        }
        GetCursorPos(out var pt);
        SetForegroundWindow(window); // so the menu closes when you click elsewhere
        var chosen = TrackPopupMenuEx(popup, 0x100 /* TPM_RETURNCMD */ | 0x20 /* TPM_RIGHTBUTTON */, pt.X, pt.Y, window, IntPtr.Zero);
        DestroyMenu(popup);
        if (chosen > 0 && chosen <= menu.Count) menu[chosen - 1].Action?.Invoke();
    }

    static IntPtr WindowProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam)
    {
        if (Icons.TryGetValue(hWnd, out var tray))
        {
            if (msg == WM_APP_TRAY)
            {
                switch ((int)lParam & 0xFFFF)
                {
                    case WM_LBUTTONUP: tray.Clicked?.Invoke(); break;
                    case WM_RBUTTONUP or WM_CONTEXTMENU: tray.ShowMenu(); break;
                }
                return IntPtr.Zero;
            }
            if (msg == TaskbarCreated && TaskbarCreated != 0)
            {
                tray.Add(); // Explorer restarted
                return IntPtr.Zero;
            }
        }
        return DefWindowProcW(hWnd, msg, wParam, lParam);
    }

    public void Dispose()
    {
        var data = Data(0);
        Shell_NotifyIconW(NIM_DELETE, ref data);
        foreach (var h in icons.Values) DestroyIcon(h);
        Icons.Remove(window);
        DestroyWindow(window);
    }

    // ---- Win32

    delegate IntPtr WndProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct WNDCLASSEXW
    {
        public uint cbSize, style;
        public IntPtr lpfnWndProc;
        public int cbClsExtra, cbWndExtra;
        public IntPtr hInstance, hIcon, hCursor, hbrBackground;
        public string? lpszMenuName;
        public string lpszClassName;
        public IntPtr hIconSm;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct NOTIFYICONDATAW
    {
        public uint cbSize;
        public IntPtr hWnd;
        public uint uID, uFlags, uCallbackMessage;
        public IntPtr hIcon;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string szTip;
        public uint dwState, dwStateMask;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string szInfo;
        public uint uVersion;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string szInfoTitle;
        public uint dwInfoFlags;
        public Guid guidItem;
        public IntPtr hBalloonIcon;
    }

    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }

    [DllImport("shell32", CharSet = CharSet.Unicode)] static extern bool Shell_NotifyIconW(uint message, ref NOTIFYICONDATAW data);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern ushort RegisterClassExW(ref WNDCLASSEXW cls);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowExW(uint exStyle, string cls, string name, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
    [DllImport("user32")] static extern bool DestroyWindow(IntPtr hWnd);
    [DllImport("user32")] static extern IntPtr DefWindowProcW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern uint RegisterWindowMessageW(string name);
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern IntPtr LoadImageW(IntPtr instance, string name, uint type, int cx, int cy, uint flags);
    [DllImport("user32")] static extern bool DestroyIcon(IntPtr icon);
    [DllImport("user32")] static extern int GetSystemMetrics(int index);
    [DllImport("user32")] static extern IntPtr CreatePopupMenu();
    [DllImport("user32", CharSet = CharSet.Unicode)] static extern bool AppendMenuW(IntPtr menu, uint flags, IntPtr id, string? text);
    static bool AppendMenuW(IntPtr menu, uint flags, int id, string text) => AppendMenuW(menu, flags, (IntPtr)id, text);
    [DllImport("user32")] static extern int TrackPopupMenuEx(IntPtr menu, uint flags, int x, int y, IntPtr hWnd, IntPtr tpm);
    [DllImport("user32")] static extern bool DestroyMenu(IntPtr menu);
    [DllImport("user32")] static extern bool GetCursorPos(out POINT point);
    [DllImport("user32")] static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("kernel32", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandleW(string? name);
}
