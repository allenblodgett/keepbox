using System.Collections.Concurrent;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
using Keepbox.Sync;
using Windows.Win32;
using Windows.Win32.Foundation;
using Windows.Win32.Storage.CloudFilters;
using Windows.Win32.Storage.FileSystem;

namespace Keepbox.CloudFiles;

/// <summary>
/// A target's folder as a Cloud Files sync root (ADR-0043): server files are
/// placeholders, listed but not downloaded until opened, with Explorer's own
/// status icons. Each placeholder's identity is its node id, so opening one
/// fetches that node. Keeping the folder on this device is a pin state on the
/// root, not a second engine.
/// </summary>
public sealed class CloudFilesFolder : ILocalSide, IDisposable
{
    /// <summary>Keepbox's provider id for every sync root it registers.</summary>
    public static readonly Guid ProviderId = new("6b0c3f2e-5a7d-4e8b-9c1a-2f4d8e6a1b3c");

    /// <summary>
    /// Downloads <paramref name="length"/> bytes from <paramref name="offset"/> of a node's
    /// version (null: current) into a stream: the fetch-data callback's source
    /// (<see cref="Keepbox.Core.KeepboxClient.DownloadRangeAsync"/>).
    /// </summary>
    public delegate Task Fetch(Guid nodeId, Guid? versionId, long offset, long length, Stream destination, CancellationToken ct);

    /// <summary>A placeholder's identity: the node id, then its version's when known (32 bytes).</summary>
    internal static byte[] Identity(Guid nodeId, Guid? versionId) =>
        versionId is { } v ? [.. nodeId.ToByteArray(), .. v.ToByteArray()] : nodeId.ToByteArray();

    internal static (Guid NodeId, Guid? VersionId)? ReadIdentity(byte[] identity) => identity.Length switch
    {
        16 => (new Guid(identity), null),
        32 => (new Guid(identity.AsSpan(0, 16)), new Guid(identity.AsSpan(16, 16))),
        _ => null,
    };

    readonly PlainFolder plain;
    readonly Fetch fetch;
    readonly ITransferReporter? transfers;
    CF_CONNECTION_KEY connection;
    bool connected;

    /// <param name="trash">Where trashed items go: the Recycle Bin unless given (tests).</param>
    /// <param name="transfers">Told about downloads on open (Windows asking for a file's bytes).</param>
    public CloudFilesFolder(string root, Fetch fetch, Action<string>? trash = null, ITransferReporter? transfers = null)
    {
        plain = new PlainFolder(root, trash ?? RecycleBin.Send);
        this.fetch = fetch;
        this.transfers = transfers;
    }

    public string Root => plain.Root;

    // ---- registering and connecting

    /// <summary>Why a folder can't be a sync root, in words for the window; null when it can.</summary>
    public static string? Unsupported(string folder)
    {
        var root = Path.GetPathRoot(Path.GetFullPath(folder));
        if (string.IsNullOrEmpty(root)) return "That isn't a folder on this PC.";
        if (root.StartsWith(@"\\")) return "Choose a folder on a drive in this PC, not a network share.";
        DriveInfo drive;
        try { drive = new DriveInfo(root); } catch (ArgumentException) { return "That isn't a folder on this PC."; }
        if (!drive.IsReady) return $"The drive {root} isn't ready.";
        return drive.DriveFormat switch
        {
            "NTFS" => null,
            "ReFS" => $"{root} is formatted ReFS. Windows can only keep files on demand on NTFS drives: choose a folder on an NTFS drive.",
            "FAT" or "FAT32" or "exFAT" => $"{root} is formatted {drive.DriveFormat}. Windows can only keep files on demand on NTFS drives: choose a folder on an NTFS drive, or reformat this one as NTFS.",
            var other => $"{root} is formatted {other}. Windows can only keep files on demand on NTFS drives.",
        };
    }

    /// <summary>
    /// Makes <paramref name="root"/> a sync root (once per target; again is harmless),
    /// registered with the shell so it shows in File Explorer's navigation pane as
    /// <paramref name="displayName"/> with <paramref name="icon"/> ("file.ico" or
    /// "file.dll,-id"). <paramref name="identity"/> names the target (letters, digits
    /// and dashes): the root's id is Keepbox!&lt;user's SID&gt;!&lt;identity&gt;.
    /// Without the shell's API (older Windows), a plain Cloud Files root.
    /// </summary>
    public static void Register(string root, string displayName, string version, string identity, string? icon = null)
    {
        if (Unsupported(root) is { } why) throw new NotSupportedException(why);
        Directory.CreateDirectory(root);
        try
        {
            RegisterWithShell(root, displayName, version, identity, icon);
        }
        catch (Exception e) when (e is TypeLoadException or NotSupportedException or COMException { HResult: unchecked((int)0x80040154) })
        {
            RegisterPlain(root, displayName, version, identity);
        }
    }

    static void RegisterWithShell(string root, string displayName, string version, string identity, string? icon)
    {
        var sid = System.Security.Principal.WindowsIdentity.GetCurrent().User!.Value;
        var info = new global::Windows.Storage.Provider.StorageProviderSyncRootInfo
        {
            Id = $"Keepbox!{sid}!{identity}",
            Path = global::Windows.Storage.StorageFolder.GetFolderFromPathAsync(Path.GetFullPath(root)).AsTask().GetAwaiter().GetResult(),
            DisplayNameResource = displayName,
            IconResource = icon ?? @"%SystemRoot%\System32\imageres.dll,-1043",
            HydrationPolicy = global::Windows.Storage.Provider.StorageProviderHydrationPolicy.Full,
            PopulationPolicy = global::Windows.Storage.Provider.StorageProviderPopulationPolicy.AlwaysFull,
            // As CF_INSYNC_POLICY_TRACK_ALL: any change here takes an item out of sync.
            InSyncPolicy = (global::Windows.Storage.Provider.StorageProviderInSyncPolicy)0x00FFFFFF & ~global::Windows.Storage.Provider.StorageProviderInSyncPolicy.PreserveInsyncForSyncEngine,
            HardlinkPolicy = global::Windows.Storage.Provider.StorageProviderHardlinkPolicy.None,
            ShowSiblingsAsGroup = false,
            Version = version,
            Context = System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions.AsBuffer(
                System.Text.Encoding.UTF8.GetBytes(identity)),
        };
        global::Windows.Storage.Provider.StorageProviderSyncRootManager.Register(info);
    }

    static unsafe void RegisterPlain(string root, string displayName, string version, string identity)
    {
        var id = System.Text.Encoding.UTF8.GetBytes(identity);
        fixed (char* name = displayName)
        fixed (char* ver = version)
        fixed (byte* idp = id)
        {
            var registration = new CF_SYNC_REGISTRATION
            {
                StructSize = (uint)sizeof(CF_SYNC_REGISTRATION),
                ProviderName = new PCWSTR(name),
                ProviderVersion = new PCWSTR(ver),
                SyncRootIdentity = idp,
                SyncRootIdentityLength = (uint)id.Length,
                ProviderId = ProviderId,
            };
            var policies = new CF_SYNC_POLICIES
            {
                StructSize = (uint)sizeof(CF_SYNC_POLICIES),
                Hydration = new CF_HYDRATION_POLICY { Primary = CF_HYDRATION_POLICY_PRIMARY.CF_HYDRATION_POLICY_FULL },
                // Every placeholder is made by the engine, never on request.
                Population = new CF_POPULATION_POLICY { Primary = CF_POPULATION_POLICY_PRIMARY.CF_POPULATION_POLICY_ALWAYS_FULL },
                InSync = CF_INSYNC_POLICY.CF_INSYNC_POLICY_TRACK_ALL,
                HardLink = CF_HARDLINK_POLICY.CF_HARDLINK_POLICY_NONE,
            };
            Check(PInvoke.CfRegisterSyncRoot(root, registration, policies,
                CF_REGISTER_FLAGS.CF_REGISTER_FLAG_UPDATE | CF_REGISTER_FLAGS.CF_REGISTER_FLAG_DISABLE_ON_DEMAND_POPULATION_ON_ROOT),
                $"Couldn't set up {root} for files on demand");
        }
    }

    /// <summary>
    /// Stops <paramref name="root"/> being a sync root (and leaves File Explorer's
    /// navigation pane). Use <see cref="Release"/> when removing a target.
    /// </summary>
    public static void Unregister(string root)
    {
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        var ids = RegisteredRoots().Where(r => string.Equals(r.Path, full, StringComparison.OrdinalIgnoreCase)).Select(r => r.Id).ToList();
        foreach (var id in ids) UnregisterId(id);
        if (ids.Count == 0) Check(PInvoke.CfUnregisterSyncRoot(root), $"Couldn't stop syncing {root}");
    }

    /// <summary>Keepbox's sync roots registered with the shell for this user: id and folder.</summary>
    /// <remarks>
    /// From the registry, where the shell keeps them (HKLM\…\SyncRootManager\&lt;id&gt;\UserSyncRoots,
    /// one value per user SID): the shell's own list leaves out roots whose folder is gone.
    /// </remarks>
    public static IReadOnlyList<(string Id, string Path)> RegisteredRoots()
    {
        var sid = System.Security.Principal.WindowsIdentity.GetCurrent().User!.Value;
        var roots = new List<(string, string)>();
        using var manager = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager");
        if (manager is null) return roots;
        foreach (var id in manager.GetSubKeyNames().Where(n => n.StartsWith($"Keepbox!{sid}!", StringComparison.Ordinal)))
        {
            using var users = manager.OpenSubKey($@"{id}\UserSyncRoots");
            var path = users?.GetValue(sid) as string ?? "";
            roots.Add((id, path.Length > 0 ? Path.TrimEndingDirectorySeparator(path) : ""));
        }
        return roots;
    }

    /// <summary>Removes one shell registration by its id (cleaning up after a crash or a test run).</summary>
    public static void UnregisterId(string id) =>
        global::Windows.Storage.Provider.StorageProviderSyncRootManager.Unregister(id);

    /// <summary>
    /// Stopping syncing a folder (disconnected first): files only in the cloud go
    /// (they'd be unopenable), downloaded ones stay as ordinary files, and the
    /// folder stops being a sync root.
    /// </summary>
    public static void Release(string root)
    {
        if (Directory.Exists(root))
        {
            foreach (var file in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
            {
                try
                {
                    if (IsPlaceholder(file) && !IsHydrated(file)) File.Delete(file);
                }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
        }
        Unregister(root);
    }

    // The platform calls these from its own threads: one table for every connection.
    static readonly ConcurrentDictionary<long, CloudFilesFolder> Connections = new();
    static readonly ConcurrentDictionary<long, CancellationTokenSource> Fetches = new();
    static readonly unsafe CF_CALLBACK FetchDataCallback = OnFetchData;
    static readonly unsafe CF_CALLBACK CancelFetchDataCallback = OnCancelFetchData;

    /// <summary>Starts answering for the root's placeholders (hydration). Register it first.</summary>
    public unsafe void Connect()
    {
        if (connected) return;
        CF_CALLBACK_REGISTRATION[] table =
        [
            new() { Type = CF_CALLBACK_TYPE.CF_CALLBACK_TYPE_FETCH_DATA, Callback = FetchDataCallback },
            new() { Type = CF_CALLBACK_TYPE.CF_CALLBACK_TYPE_CANCEL_FETCH_DATA, Callback = CancelFetchDataCallback },
            new() { Type = CF_CALLBACK_TYPE.CF_CALLBACK_TYPE_NONE },
        ];
        Check(PInvoke.CfConnectSyncRoot(Root, table, null,
            CF_CONNECT_FLAGS.CF_CONNECT_FLAG_REQUIRE_PROCESS_INFO | CF_CONNECT_FLAGS.CF_CONNECT_FLAG_REQUIRE_FULL_FILE_PATH,
            out connection), $"Couldn't connect to {Root}");
        Connections[connection.Value] = this;
        connected = true;
    }

    public void Dispose()
    {
        if (!connected) return;
        connected = false;
        Connections.TryRemove(connection.Value, out _);
        PInvoke.CfDisconnectSyncRoot(connection);
    }

    // ---- hydration

    static unsafe void OnFetchData(CF_CALLBACK_INFO* info, CF_CALLBACK_PARAMETERS* parameters)
    {
        var request = new FetchRequest(
            info->ConnectionKey, info->TransferKey, info->RequestKey, info->FileSize,
            new ReadOnlySpan<byte>(info->FileIdentity, (int)info->FileIdentityLength).ToArray(),
            parameters->FetchData.RequiredFileOffset, parameters->FetchData.RequiredLength,
            info->NormalizedPath.ToString() ?? "");
        if (!Connections.TryGetValue(request.Connection.Value, out var folder))
        {
            request.Fail();
            return;
        }
        // Answered from a worker: the platform's thread goes straight back.
        _ = Task.Run(() => folder.AnswerAsync(request));
    }

    async Task AnswerAsync(FetchRequest request)
    {
        var cts = new CancellationTokenSource();
        Fetches[request.Transfer] = cts;
        try { await HydrateAsync(request, cts.Token); }
        finally
        {
            Fetches.TryRemove(request.Transfer, out _);
            cts.Dispose();
        }
    }

    static unsafe void OnCancelFetchData(CF_CALLBACK_INFO* info, CF_CALLBACK_PARAMETERS* parameters)
    {
        if (Fetches.TryGetValue(info->TransferKey, out var cts))
        {
            try { cts.Cancel(); } catch (ObjectDisposedException) { }
        }
    }

    async Task HydrateAsync(FetchRequest request, CancellationToken ct)
    {
        if (ReadIdentity(request.Identity) is not var (nodeId, versionId))
        {
            request.Fail();
            return;
        }
        // Shown in "Syncing now" like any download.
        var id = $"open-{request.Transfer:x}";
        var name = request.Path.Length > 0 ? System.IO.Path.GetFileName(request.Path) : "File";
        await using var stream = new TransferStream(request) { Progress = done => transfers?.Progress(id, done) };
        transfers?.Start(id, name, false, stream.End - stream.Start);
        try
        {
            await fetch(nodeId, versionId, stream.Start, stream.End - stream.Start, stream, ct);
            stream.Complete();
            transfers?.Finish(id, null);
        }
        catch (Exception e)
        {
            stream.Fail();
            transfers?.Finish(id, e);
        }
    }

    // ---- the engine's side

    public IReadOnlyList<LocalItem> Scan() => plain.Scan();

    public LocalItem? Stat(string path) => plain.Stat(path);

    public void CreateFolder(string path) => plain.CreateFolder(path);

    public async Task PlaceFileAsync(string path, RemoteItem remote, Func<Stream, CancellationToken, Task> download, CancellationToken ct)
    {
        var full = FullPath(path);
        var parent = Path.GetDirectoryName(full)!;
        Directory.CreateDirectory(parent);
        var metadata = Metadata(remote);
        var identity = Identity(remote.Id, remote.VersionId);

        if (File.Exists(full) && IsPlaceholder(full))
        {
            // The server's new version: the old bytes go, the next open fetches the new.
            using var handle = Open(full, write: true);
            CheckFile(PInvoke.CfUpdatePlaceholder(handle, metadata, identity, default,
                CF_UPDATE_FLAGS.CF_UPDATE_FLAG_DEHYDRATE | CF_UPDATE_FLAGS.CF_UPDATE_FLAG_MARK_IN_SYNC),
                path);
        }
        else
        {
            // Nothing there, or a plain file the plan has decided to replace.
            if (File.Exists(full)) File.Delete(full);
            CreatePlaceholder(parent, Path.GetFileName(full), metadata, identity, path);
        }

        if (IsPinned(full)) await HydrateAsync(full, ct);
    }

    public void Move(string from, string to) => plain.Move(from, to);

    public void Trash(string path)
    {
        var full = FullPath(path);
        // A placeholder with nothing downloaded has nothing to keep: the server's bin has it.
        if (File.Exists(full) && IsPlaceholder(full) && !IsHydrated(full)) File.Delete(full);
        else plain.Trash(path);
    }

    public string FullPath(string path) => plain.FullPath(path);

    public void MarkInSync(string path, Guid nodeId, Guid? versionId)
    {
        var full = FullPath(path);
        if (!File.Exists(full) && !Directory.Exists(full)) return;
        var identity = Identity(nodeId, versionId);
        using var handle = Open(full, write: true);
        if (IsPlaceholder(full))
            CheckFile(PInvoke.CfUpdatePlaceholder(handle, null, identity, default, CF_UPDATE_FLAGS.CF_UPDATE_FLAG_MARK_IN_SYNC), path);
        else
            CheckFile(PInvoke.CfConvertToPlaceholder(handle, identity, CF_CONVERT_FLAGS.CF_CONVERT_FLAG_MARK_IN_SYNC), path);
    }

    // ---- keeping on this device

    /// <summary>
    /// Full offline (pinned: Windows keeps every file, "Always keep on this device")
    /// or on demand (unspecified: files download when opened, and "Free up space" works).
    /// </summary>
    public bool KeepOffline
    {
        get => IsPinned(Root);
        set
        {
            using var handle = Open(Root, write: true);
            CheckFile(PInvoke.CfSetPinState(handle,
                value ? CF_PIN_STATE.CF_PIN_STATE_PINNED : CF_PIN_STATE.CF_PIN_STATE_UNSPECIFIED,
                CF_SET_PIN_FLAGS.CF_SET_PIN_FLAG_RECURSE), "the folder");
        }
    }

    /// <summary>Downloads every placeholder not yet here (after switching to full offline).</summary>
    public async Task HydrateAllAsync(CancellationToken ct)
    {
        foreach (var file in Directory.EnumerateFiles(Root, "*", SearchOption.AllDirectories))
        {
            ct.ThrowIfCancellationRequested();
            if (PlainFolder.Ignored(Path.GetFileName(file)) || !IsPlaceholder(file) || IsHydrated(file)) continue;
            await HydrateAsync(file, ct);
        }
    }

    static Task HydrateAsync(string full, CancellationToken ct) => Task.Run(() =>
    {
        using var handle = Open(full, write: false);
        CheckFile(PInvoke.CfHydratePlaceholder(handle, 0, -1, CF_HYDRATE_FLAGS.CF_HYDRATE_FLAG_NONE), Path.GetFileName(full));
    }, ct);

    // ---- placeholder state

    /// <summary>The placeholder state, from the attributes and reparse tag (opening nothing).</summary>
    internal static CF_PLACEHOLDER_STATE State(string full)
    {
        using var find = PInvoke.FindFirstFile(full, out var data);
        if (find.IsInvalid) return CF_PLACEHOLDER_STATE.CF_PLACEHOLDER_STATE_INVALID;
        return PInvoke.CfGetPlaceholderStateFromAttributeTag(data.dwFileAttributes, data.dwReserved0);
    }

    public static bool IsPlaceholder(string full) =>
        State(full) is var s && s != CF_PLACEHOLDER_STATE.CF_PLACEHOLDER_STATE_INVALID
        && s.HasFlag(CF_PLACEHOLDER_STATE.CF_PLACEHOLDER_STATE_PLACEHOLDER);

    public static bool IsInSync(string full) => State(full).HasFlag(CF_PLACEHOLDER_STATE.CF_PLACEHOLDER_STATE_IN_SYNC);

    /// <summary>Whether the bytes are on this PC (a placeholder that isn't partial).</summary>
    public static bool IsHydrated(string full) =>
        !State(full).HasFlag(CF_PLACEHOLDER_STATE.CF_PLACEHOLDER_STATE_PARTIAL)
        && (File.GetAttributes(full) & (FileAttributes)0x00400000 /* recall on data access */) == 0;

    public static bool IsPinned(string full) =>
        (File.GetAttributes(full) & (FileAttributes)0x00080000 /* FILE_ATTRIBUTE_PINNED */) != 0;

    // ---- helpers

    static CF_FS_METADATA Metadata(RemoteItem remote)
    {
        var time = (remote.ModifiedAt == default ? DateTimeOffset.UtcNow : remote.ModifiedAt).UtcDateTime.ToFileTimeUtc();
        return new CF_FS_METADATA
        {
            BasicInfo = new FILE_BASIC_INFO
            {
                CreationTime = time,
                LastWriteTime = time,
                LastAccessTime = time,
                ChangeTime = time,
                FileAttributes = (uint)FILE_FLAGS_AND_ATTRIBUTES.FILE_ATTRIBUTE_NORMAL,
            },
            FileSize = remote.Size ?? 0,
        };
    }

    static unsafe void CreatePlaceholder(string parent, string name, CF_FS_METADATA metadata, byte[] identity, string path)
    {
        fixed (char* n = name)
        fixed (byte* id = identity)
        {
            var info = new CF_PLACEHOLDER_CREATE_INFO
            {
                RelativeFileName = new PCWSTR(n),
                FsMetadata = metadata,
                FileIdentity = id,
                FileIdentityLength = (uint)identity.Length,
                Flags = CF_PLACEHOLDER_CREATE_FLAGS.CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC
                    | CF_PLACEHOLDER_CREATE_FLAGS.CF_PLACEHOLDER_CREATE_FLAG_SUPERSEDE,
            };
            fixed (char* p = parent)
            {
                uint done;
                CheckFile(PInvoke.CfCreatePlaceholders(new PCWSTR(p), &info, 1, CF_CREATE_FLAGS.CF_CREATE_FLAG_NONE, &done), path);
            }
            CheckFile(info.Result, path);
        }
    }

    /// <summary>A handle for the Cf* calls: never reads the data, so a placeholder stays in the cloud.</summary>
    static SafeFileHandle Open(string full, bool write)
    {
        const uint FILE_READ_ATTRIBUTES = 0x80, FILE_WRITE_ATTRIBUTES = 0x100, WRITE_DAC = 0x40000, FILE_READ_DATA = 0x1;
        var access = write ? FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | WRITE_DAC : FILE_READ_ATTRIBUTES | FILE_READ_DATA;
        var handle = CreateFileW(full, access, 7 /* share all */, IntPtr.Zero, 3 /* open existing */,
            0x02000000 /* backup semantics: folders too */, IntPtr.Zero);
        if (handle.IsInvalid) throw new IOException($"Couldn't open “{full}”: {new Win32Exception(Marshal.GetLastWin32Error()).Message}");
        return handle;
    }

    [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

    static void Check(HRESULT hr, string what)
    {
        if (hr.Failed) throw new IOException($"{what}: {Marshal.GetExceptionForHR(hr.Value)?.Message}", hr.Value);
    }

    static void CheckFile(HRESULT hr, string path) => Check(hr, $"“{path}”");
}
