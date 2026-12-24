using System.Runtime.InteropServices;
using Windows.Win32;
using Windows.Win32.Foundation;
using Windows.Win32.Storage.CloudFilters;

namespace Keepbox.CloudFiles;

/// <summary>One fetch-data request, copied out of the callback (its pointers die when it returns).</summary>
sealed record FetchRequest(
    CF_CONNECTION_KEY Connection, long Transfer, long Request, long FileSize, byte[] Identity,
    long RequiredOffset, long RequiredLength, string Path)
{
    const int STATUS_SUCCESS = 0;
    const int STATUS_UNSUCCESSFUL = unchecked((int)0xC0000001);

    /// <summary>Hands bytes at <paramref name="offset"/> to the platform (offset 4 KiB-aligned; length too, unless it ends the file).</summary>
    public unsafe HRESULT Send(ReadOnlySpan<byte> data, long offset)
    {
        fixed (byte* buffer = data)
            return Execute(buffer, offset, data.Length, STATUS_SUCCESS);
    }

    /// <summary>Tells the platform the required range can't be had (the app opening it gets an error).</summary>
    public unsafe void Fail() => Execute(null, RequiredOffset, RequiredLength, STATUS_UNSUCCESSFUL);

    unsafe HRESULT Execute(byte* buffer, long offset, long length, int status)
    {
        var info = new CF_OPERATION_INFO
        {
            StructSize = (uint)sizeof(CF_OPERATION_INFO),
            Type = CF_OPERATION_TYPE.CF_OPERATION_TYPE_TRANSFER_DATA,
            ConnectionKey = Connection,
            TransferKey = Transfer,
            RequestKey = Request,
        };
        var parameters = new CF_OPERATION_PARAMETERS
        {
            ParamSize = (uint)(Marshal.OffsetOf<CF_OPERATION_PARAMETERS>(nameof(CF_OPERATION_PARAMETERS.Anonymous))
                + sizeof(CF_OPERATION_PARAMETERS._Anonymous_e__Union._TransferData_e__Struct)),
        };
        parameters.TransferData.CompletionStatus = new NTSTATUS(status);
        parameters.TransferData.Buffer = buffer;
        parameters.TransferData.Offset = offset;
        parameters.TransferData.Length = length;
        return PInvoke.CfExecute(info, ref parameters);
    }
}

/// <summary>
/// The span Windows asked for, as it arrives, into the placeholder: from the
/// required range's start rounded down to 4 KiB to its end rounded up (or the
/// end of the file), in 4 MiB pieces. Written to from <see cref="Start"/> on.
/// </summary>
sealed class TransferStream(FetchRequest request) : Stream
{
    const int Chunk = 4 << 20;
    const long Page = 4096;
    public long Start { get; } = request.RequiredOffset & ~(Page - 1);
    public long End { get; } = request.RequiredLength <= 0 || request.RequiredOffset + request.RequiredLength >= request.FileSize
        ? request.FileSize
        : Math.Min(request.FileSize, (request.RequiredOffset + request.RequiredLength + Page - 1) & ~(Page - 1));
    readonly byte[] buffer = new byte[Chunk];
    int filled;
    long received;   // bytes written so far (the file offset is Start + received)
    long sent;       // bytes handed to Windows so far
    bool failed;

    public override bool CanRead => false;
    public override bool CanSeek => false;
    public override bool CanWrite => true;
    public override long Length => received;
    public override long Position { get => received; set => throw new NotSupportedException(); }

    public override void Write(byte[] data, int offset, int count) => Write(data.AsSpan(offset, count));

    public override void Write(ReadOnlySpan<byte> data)
    {
        if (failed) throw new IOException("The file's download was stopped");
        // Anything past the span isn't wanted (a server that sent more).
        if (received + data.Length > End - Start) data = data[..(int)Math.Max(0, End - Start - received)];
        while (data.Length > 0)
        {
            var n = Math.Min(data.Length, Chunk - filled);
            data[..n].CopyTo(buffer.AsSpan(filled));
            filled += n;
            received += n;
            data = data[n..];
            if (filled == Chunk) Flush();
        }
        Progress?.Invoke(received);
    }

    /// <summary>Bytes received so far, for "Syncing now".</summary>
    public Action<long>? Progress { get; init; }

    public override Task WriteAsync(byte[] data, int offset, int count, CancellationToken ct)
    {
        Write(data.AsSpan(offset, count));
        return Task.CompletedTask;
    }

    public override ValueTask WriteAsync(ReadOnlyMemory<byte> data, CancellationToken ct = default)
    {
        Write(data.Span);
        return ValueTask.CompletedTask;
    }

    /// <summary>Sends a full piece (pieces stay aligned; a short one only at the end).</summary>
    public override void Flush()
    {
        if (filled != Chunk) return;
        SendFilled();
    }

    void SendFilled()
    {
        if (filled == 0) return;
        var hr = request.Send(buffer.AsSpan(0, filled), Start + sent);
        if (hr.Failed)
        {
            failed = true;
            throw new IOException($"Windows refused the file's data: {Marshal.GetExceptionForHR(hr.Value)?.Message}", hr.Value);
        }
        sent += filled;
        filled = 0;
    }

    /// <summary>The last piece, after the download ends. A short download fails the request.</summary>
    public void Complete()
    {
        if (received < End - Start)
        {
            Fail();
            return;
        }
        SendFilled();
    }

    public void Fail()
    {
        if (failed) return;
        failed = true;
        request.Fail();
    }

    public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
}

/// <summary>The Recycle Bin, quietly (no dialogs: the sync runs unattended).</summary>
static class RecycleBin
{
    public static void Send(string full)
    {
        if (Directory.Exists(full))
            Microsoft.VisualBasic.FileIO.FileSystem.DeleteDirectory(full,
                Microsoft.VisualBasic.FileIO.UIOption.OnlyErrorDialogs, Microsoft.VisualBasic.FileIO.RecycleOption.SendToRecycleBin);
        else if (File.Exists(full))
            Microsoft.VisualBasic.FileIO.FileSystem.DeleteFile(full,
                Microsoft.VisualBasic.FileIO.UIOption.OnlyErrorDialogs, Microsoft.VisualBasic.FileIO.RecycleOption.SendToRecycleBin);
    }
}
