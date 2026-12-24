using System.Runtime.InteropServices;

namespace Keepbox.Sync;

/// <summary>
/// The computer's side of a target: the folder, as the engine sees it. On Windows
/// it's a Cloud Files sync root (placeholders, Explorer status icons); elsewhere,
/// and in tests, a plain folder.
/// </summary>
public interface ILocalSide
{
    /// <summary>The folder on this computer.</summary>
    string Root { get; }

    /// <summary>Everything in the folder now (relative paths with "/"), minus what never syncs.</summary>
    IReadOnlyList<LocalItem> Scan();

    /// <summary>One item, freshly (after placing it, before uploading it).</summary>
    LocalItem? Stat(string path);

    void CreateFolder(string path);

    /// <summary>
    /// The server's file at <paramref name="path"/> (new, or replacing what's there), with its time.
    /// A plain folder downloads it now; a Cloud Files root makes a placeholder that downloads
    /// when opened (or at once, when kept on this device).
    /// </summary>
    Task PlaceFileAsync(string path, RemoteItem remote, Func<Stream, CancellationToken, Task> download, CancellationToken ct);

    void Move(string from, string to);

    /// <summary>To the Recycle Bin / Trash, never deleted outright.</summary>
    void Trash(string path);

    /// <summary>The bytes, for hashing and uploading (a placeholder downloads first).</summary>
    string FullPath(string path);

    /// <summary>After an upload or a link: the item now matches the server (Cloud Files: "in sync", green check).</summary>
    void MarkInSync(string path, Guid nodeId, Guid? versionId);
}

/// <summary>A plain folder: files are downloaded as they come (non-Windows, and tests).</summary>
public sealed class PlainFolder(string root, Action<string>? trash = null) : ILocalSide
{
    public string Root { get; } = Path.GetFullPath(root);

    /// <summary>Names that are only the computer's (or an app's) business.</summary>
    public static bool Ignored(string name) =>
        name is ".DS_Store" or ".localized" or "Thumbs.db" or "desktop.ini" or "Icon\r" or ".Trash" or "$RECYCLE.BIN"
        || name.StartsWith("._") || name.StartsWith(".keepbox") || name.StartsWith("~$") || name.StartsWith(".~lock.")
        || name.EndsWith(".nosync") || name.EndsWith(".tmp");

    public IReadOnlyList<LocalItem> Scan()
    {
        var items = new List<LocalItem>();
        Directory.CreateDirectory(Root);
        void Walk(DirectoryInfo dir, string relative)
        {
            foreach (var entry in dir.EnumerateFileSystemInfos())
            {
                if (Ignored(entry.Name) || entry.LinkTarget is not null) continue; // links point at places on this computer
                var path = relative.Length == 0 ? entry.Name : relative + "/" + entry.Name;
                items.Add(Describe(entry, path));
                if (entry is DirectoryInfo sub) Walk(sub, path);
            }
        }
        Walk(new DirectoryInfo(Root), "");
        return items;
    }

    public LocalItem? Stat(string path)
    {
        var full = FullPath(path);
        FileSystemInfo info = Directory.Exists(full) ? new DirectoryInfo(full) : new FileInfo(full);
        return info.Exists ? Describe(info, path) : null;
    }

    static LocalItem Describe(FileSystemInfo entry, string path) => new(
        path,
        entry is DirectoryInfo,
        entry is FileInfo f ? f.Length : 0,
        new DateTimeOffset(entry.LastWriteTimeUtc).ToUnixTimeMilliseconds() / 1000.0,
        FileIds.Of(entry.FullName));

    public void CreateFolder(string path) => Directory.CreateDirectory(FullPath(path));

    public async Task PlaceFileAsync(string path, RemoteItem remote, Func<Stream, CancellationToken, Task> download, CancellationToken ct)
    {
        var dest = FullPath(path);
        Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
        var temp = Path.Combine(Path.GetDirectoryName(dest)!, $".keepbox-{Guid.NewGuid():N}.part");
        try
        {
            await using (var stream = File.Create(temp)) await download(stream, ct);
            File.Move(temp, dest, overwrite: true);
        }
        finally
        {
            if (File.Exists(temp)) File.Delete(temp);
        }
        if (remote.ModifiedAt != default) File.SetLastWriteTimeUtc(dest, remote.ModifiedAt.UtcDateTime);
    }

    public void Move(string from, string to)
    {
        var src = FullPath(from);
        var dst = FullPath(to);
        Directory.CreateDirectory(Path.GetDirectoryName(dst)!);
        if (Directory.Exists(src))
        {
            if (string.Equals(src, dst, StringComparison.OrdinalIgnoreCase))
            {
                // Only the case changed: a step in between.
                var step = src + ".keepbox-rename";
                Directory.Move(src, step);
                Directory.Move(step, dst);
            }
            else Directory.Move(src, dst);
        }
        else File.Move(src, dst, overwrite: false);
    }

    public void Trash(string path)
    {
        var full = FullPath(path);
        if (!File.Exists(full) && !Directory.Exists(full)) return;
        if (trash is not null) { trash(full); return; }
        if (Directory.Exists(full)) Directory.Delete(full, recursive: true); else File.Delete(full);
    }

    /// <summary>Always inside <see cref="Root"/>, never through a link: anything else throws (see <see cref="SafePaths.Inside"/>).</summary>
    public string FullPath(string path) => SafePaths.Inside(Root, path);

    public void MarkInSync(string path, Guid nodeId, Guid? versionId) { }
}

/// <summary>A file's identity that survives renames: the inode (macOS) or the NTFS file id (Windows, in Keepbox.Windows).</summary>
public static class FileIds
{
    public static ulong Of(string path)
    {
        if (OperatingSystem.IsMacOS())
        {
            // struct stat (64-bit inodes): st_dev (4), st_mode (2), st_nlink (2), st_ino (8) at offset 8.
            var buffer = new byte[256];
            return lstat(path, buffer) == 0 ? BitConverter.ToUInt64(buffer, 8) : 0;
        }
        if (OperatingSystem.IsWindows())
        {
            // The NTFS file index: stable across renames and moves on the same volume.
            using var handle = CreateFileW(path, 0, 7 /* share all */, IntPtr.Zero, 3 /* open existing */,
                0x02000000 /* backup semantics: folders too */ | 0x00200000 /* don't follow reparse points */, IntPtr.Zero);
            if (handle.IsInvalid || !GetFileInformationByHandle(handle, out var info)) return 0;
            return ((ulong)info.FileIndexHigh << 32) | info.FileIndexLow;
        }
        return 0;
    }

    [DllImport("libc", SetLastError = true)]
    static extern int lstat(string path, byte[] buffer);

    [StructLayout(LayoutKind.Sequential)]
    struct ByHandleFileInformation
    {
        public uint FileAttributes;
        public long CreationTime, LastAccessTime, LastWriteTime;
        public uint VolumeSerialNumber, FileSizeHigh, FileSizeLow, NumberOfLinks, FileIndexHigh, FileIndexLow;
    }

    [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32", SetLastError = true)]
    static extern bool GetFileInformationByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle handle, out ByHandleFileInformation info);
}
