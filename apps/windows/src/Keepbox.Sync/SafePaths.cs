namespace Keepbox.Sync;

/// <summary>
/// Names from the server and the paths built from them, checked before they touch
/// this PC. The server accepts names Windows can't represent (":", trailing dots,
/// "CON"), and a name like "C:" would otherwise turn a path inside the folder into
/// one anywhere on the drive. Such items are skipped, never renamed.
/// </summary>
public static class SafePaths
{
    internal static readonly char[] Forbidden = [':', '*', '?', '"', '<', '>', '|', '/', '\\'];

    static readonly HashSet<string> Reserved = new(StringComparer.OrdinalIgnoreCase)
    {
        "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "COM¹", "COM²", "COM³",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9", "LPT¹", "LPT²", "LPT³",
    };

    /// <summary>Why Windows can't hold a file or folder with this name; null when it can.</summary>
    public static string? Unsyncable(string name)
    {
        if (string.IsNullOrEmpty(name) || name is "." or "..") return "isn’t a name Windows allows";
        if (name.IndexOfAny(Forbidden) >= 0) return "has a character Windows doesn’t allow in names (\\ / : * ? \" < > |)";
        if (name.Any(char.IsControl)) return "has a control character";
        if (name[^1] is '.' or ' ') return "ends with a dot or a space, which Windows doesn’t allow";
        var stem = name.Split('.')[0].TrimEnd(' ');
        if (Reserved.Contains(stem)) return $"is a name Windows reserves for a device ({stem.ToUpperInvariant()})";
        return null;
    }

    /// <summary>
    /// <paramref name="relative"/> ("Docs/a.txt") under <paramref name="root"/>, refusing anything
    /// that would land outside it or go through a link (symlink or junction) inside it.
    /// </summary>
    public static string Inside(string root, string relative)
    {
        var segments = relative.Split('/');
        foreach (var segment in segments)
        {
            if (segment.Length == 0 || segment is "." or ".." || segment.IndexOfAny(['\\', '\0']) >= 0
                || (OperatingSystem.IsWindows() && segment.Contains(':')))
                throw new InvalidOperationException($"“{relative}” isn’t a safe path in the synced folder");
        }
        var top = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        var full = Path.GetFullPath(Path.Join(top, relative.Replace('/', Path.DirectorySeparatorChar)));
        if (!full.StartsWith(top + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
            || full.Length == top.Length + 1)
            throw new InvalidOperationException($"“{relative}” is outside the synced folder");

        // Nothing between the root and the item may be a link: writing through one lands elsewhere.
        var current = top;
        for (var i = 0; i < segments.Length - 1; i++)
        {
            current = Path.Join(current, segments[i]);
            if (IsLink(current)) throw new InvalidOperationException($"“{relative}” is inside a link to another place, which doesn’t sync");
        }
        return full;
    }

    static bool IsLink(string path)
    {
        try
        {
            return new DirectoryInfo(path).LinkTarget is not null;
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return true; }
    }
}
