using System;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.Buffers.Binary;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace ChonkyFish;

// One in-process coordinator per product root. Templates never enter ordinary files.
internal sealed class SpeakerProfile : IDisposable
{
    private const string ModelId = "ecapa-700b63064ee98981";
    private const int Dimensions = 192;
    private static readonly object RegistryLock = new();
    private static readonly Dictionary<string, SpeakerProfile> Registry = new(StringComparer.OrdinalIgnoreCase);
    private readonly string home;
    private readonly string target;
    private readonly object sync = new();
    private string? enrollmentId;
    private int expectedPosition;
    private bool recordInProgress;
    private SpeakerWorker? enrollmentWorker;
    private CancellationTokenSource? enrollmentCancellation;
    private CancellationTokenSource? callCancellation;
    private bool disposed;
    public event Action? ProfileChanged;
    public event Action? ActiveCallInvalidated;

    private SpeakerProfile(string productHome)
    {
        home = Path.GetFullPath(productHome);
        var normalized = home.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).ToUpperInvariant();
        target = "ChonkyFish.SpeakerProfile.v1." + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(normalized))).ToLowerInvariant();
    }

    public static SpeakerProfile ForHome(string productHome)
    {
        var key = Path.GetFullPath(productHome).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        lock (RegistryLock)
        {
            if (!Registry.TryGetValue(key, out var value)) Registry[key] = value = new SpeakerProfile(key);
            return value;
        }
    }

    private bool ModelAvailable
    {
        get
        {
            try { var model = new FileInfo(Path.Join(AppContext.BaseDirectory, "resources", "app", "shared", "audio", "speaker", "ecapa-any-length.onnx")); return model.Exists && model.Length > 0; }
            catch (Exception) { return false; }
        }
    }

    private bool TryReadTemplate(out string? template)
    {
        template = null;
        byte[]? bytes = null;
        try
        {
            if (!CredentialRead(target, out bytes)) return false;
            if (bytes.Length < 2 + Dimensions * 8) return false;
            int nameLength = bytes[0] | bytes[1] << 8;
            if (nameLength is < 1 or > 128 || bytes.Length != 2 + nameLength + Dimensions * 8) return false;
            var model = new UTF8Encoding(false, true).GetString(bytes, 2, nameLength);
            if (!string.Equals(model, ModelId, StringComparison.Ordinal)) return false;
            var vector = new double[Dimensions];
            bool nonZero = false;
            for (int i = 0; i < vector.Length; i++)
            {
                long bits = BinaryPrimitives.ReadInt64LittleEndian(bytes.AsSpan(2 + nameLength + i * 8, 8));
                double number = BitConverter.Int64BitsToDouble(bits);
                if (!double.IsFinite(number)) return false;
                nonZero |= number != 0;
                vector[i] = number;
            }
            if (!nonZero) return false;
            template = JsonSerializer.Serialize(new { modelId = model, embedding = vector });
            return true;
        }
        catch (Exception) { if (CredentialLastError == 0) CredentialLastError = 13; return false; }
        finally { if (bytes != null) CryptographicOperations.ZeroMemory(bytes); }
    }

    private bool SaveTemplate(string template)
    {
        try
        {
            using var doc = JsonDocument.Parse(template);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object || root.EnumerateObject().Count() != 2 ||
                !root.TryGetProperty("modelId", out var model) || model.GetString() != ModelId ||
                !root.TryGetProperty("embedding", out var embedding) || embedding.ValueKind != JsonValueKind.Array || embedding.GetArrayLength() != Dimensions) return false;
            var modelBytes = Encoding.UTF8.GetBytes(ModelId);
            var bytes = new byte[2 + modelBytes.Length + Dimensions * 8];
            try
            {
                bytes[0] = (byte)modelBytes.Length;
                bytes[1] = (byte)(modelBytes.Length >> 8);
                modelBytes.CopyTo(bytes, 2);
                int index = 0;
                bool nonZero = false;
                foreach (var item in embedding.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.Number || !item.TryGetDouble(out double number) || !double.IsFinite(number)) return false;
                    nonZero |= number != 0;
                    BinaryPrimitives.WriteInt64LittleEndian(bytes.AsSpan(2 + modelBytes.Length + index++ * 8, 8), BitConverter.DoubleToInt64Bits(number));
                }
                return nonZero && CredentialWrite(target, bytes);
            }
            finally { CryptographicOperations.ZeroMemory(bytes); CryptographicOperations.ZeroMemory(modelBytes); }
        }
        catch (Exception) { return false; }
    }

    public object Inspect()
    {
        lock (sync)
        {
            bool valid = TryReadTemplate(out _);
            bool missing = CredentialLastError == 1168;
            return new { status = valid || missing ? "ready" : "error", enrolled = valid, available = ModelAvailable,
                code = valid || missing ? null : "storage" };
        }
    }

    public async Task<object> HandleSettingsAsync(JsonElement request, bool allowed)
    {
        if (!ValidSettingsRequest(request, out string? op, out string? sessionId, out int position))
            return Result("error", false, ModelAvailable, "invalid");
        // A cancellation is an invalidation signal and remains accepted after focus changes.
        if (!allowed && op != "cancel") return Result("error", false, ModelAvailable, "invalid");
        if (op == "inspect") return Inspect();
        if (op == "cancel")
        {
            lock (sync)
            {
                if (enrollmentId == sessionId) StopEnrollmentLocked();
                bool enrolled = TryReadTemplate(out _);
                return Result("cancelled", enrolled, ModelAvailable);
            }
        }
        if (op == "delete")
        {
            lock (sync)
            {
                StopEnrollmentLocked();
                bool hadCall = callCancellation != null;
                callCancellation?.Cancel();
                if (hadCall) ActiveCallInvalidated?.Invoke();
                bool enrolledBeforeDelete = TryReadTemplate(out _);
                int status = CredentialDelete(target);
                if (status is 0 or 1168) ProfileChanged?.Invoke();
                return status is 0 or 1168 ? Result("deleted", false, ModelAvailable) : Result("error", enrolledBeforeDelete, ModelAvailable, "storage");
            }
        }
        return await RecordAsync(sessionId!, position).ConfigureAwait(false);
    }

    private Task<object> RecordAsync(string sessionId, int position)
    {
        CancellationToken token;
        lock (sync)
        {
            bool enrolled = TryReadTemplate(out _);
            if (!enrolled && CredentialLastError != 1168) return Task.FromResult(Result("error", false, ModelAvailable, "storage"));
            if (callCancellation != null || recordInProgress) return Task.FromResult(Result("error", enrolled, ModelAvailable, "busy"));
            if (!ModelAvailable) return Task.FromResult(Result("error", enrolled, false, "model"));
            if (enrollmentId == null)
            {
                if (position != 1) return Task.FromResult(Result("error", enrolled, true, "invalid"));
                enrollmentId = sessionId;
                expectedPosition = 1;
                enrollmentCancellation = new CancellationTokenSource();
            }
            if (!string.Equals(enrollmentId, sessionId, StringComparison.Ordinal) || position != expectedPosition)
                return Task.FromResult(Result("error", enrolled, true, enrollmentId == sessionId ? "invalid" : "busy"));
            // Reserve synchronously before yielding. Cancel/hide can invalidate this token before any microphone opens.
            recordInProgress = true;
            token = enrollmentCancellation!.Token;
        }
        return Task.Run(() => RecordOnBackgroundAsync(sessionId, position, token));
    }

    private async Task<object> RecordOnBackgroundAsync(string sessionId, int position, CancellationToken token)
    {
        SpeakerWorker? worker = null;
        MemoryStream? pcm = null;
        try
        {
            token.ThrowIfCancellationRequested();
            lock (sync) if (enrollmentId != sessionId || !recordInProgress) return Result("cancelled", TryReadTemplate(out _), ModelAvailable);
            lock (sync) worker = enrollmentWorker;
            if (worker == null)
            {
                var created = new SpeakerWorker(home);
                lock (sync)
                {
                    if (enrollmentId != sessionId || !recordInProgress || token.IsCancellationRequested)
                    { created.Dispose(); return Result("cancelled", TryReadTemplate(out _), ModelAvailable); }
                    enrollmentWorker ??= created;
                    worker = enrollmentWorker;
                }
                if (!ReferenceEquals(worker, created)) created.Dispose();
            }
            if (!await worker!.EnsureAsync("enroll", null, 1200, token).ConfigureAwait(false)) return FailEnrollment(sessionId, "model");
            token.ThrowIfCancellationRequested();
            lock (sync) if (enrollmentId != sessionId || !recordInProgress) return Result("cancelled", TryReadTemplate(out _), ModelAvailable);

            pcm = new MemoryStream(160_000);
            using (var capture = new WaveInput())
            {
                token.ThrowIfCancellationRequested();
                lock (sync) if (enrollmentId != sessionId || !recordInProgress) return Result("cancelled", TryReadTemplate(out _), ModelAvailable);
                capture.Start();
                for (int i = 0; i < 50; i++)
                {
                    var chunk = capture.ReadChunk(token);
                    try { await pcm.WriteAsync(chunk, token).ConfigureAwait(false); }
                    finally { CryptographicOperations.ZeroMemory(chunk); }
                }
            }
            token.ThrowIfCancellationRequested();
            byte[] data = pcm.ToArray();
            try
            {
                using var response = await worker.SendAsync(new { op = "enroll", position, pcm = Convert.ToBase64String(data) }, token).ConfigureAwait(false);
                token.ThrowIfCancellationRequested();
                string status = response.RootElement.TryGetProperty("status", out var s) && s.ValueKind == JsonValueKind.String ? s.GetString()! : "error";
                lock (sync)
                {
                    if (enrollmentId != sessionId || !recordInProgress || token.IsCancellationRequested)
                        return Result("cancelled", TryReadTemplate(out _), ModelAvailable);
                    bool oldTemplateReadable = TryReadTemplate(out _);
                    if (!oldTemplateReadable && CredentialLastError != 1168) return FailEnrollmentLocked("storage");
                    if (status == "next" && response.RootElement.TryGetProperty("position", out var next) && next.TryGetInt32(out int nextPosition) && nextPosition is >= 1 and <= 3)
                    { expectedPosition = nextPosition; return Result("next", oldTemplateReadable, true, null, nextPosition); }
                    if (status == "retake" && response.RootElement.TryGetProperty("positions", out var positions) && positions.ValueKind == JsonValueKind.Array)
                    {
                        var list = new List<int>();
                        foreach (var item in positions.EnumerateArray()) if (item.TryGetInt32(out int p) && p is >= 1 and <= 3) list.Add(p);
                        if (list.Count == 0) return FailEnrollmentLocked("model");
                        expectedPosition = list[0];
                        return new { status = "retake", enrolled = oldTemplateReadable, available = true, positions = list.ToArray() };
                    }
                    if (status == "enrolled" && response.RootElement.TryGetProperty("template", out var templateEl) && templateEl.ValueKind == JsonValueKind.String && SaveTemplate(templateEl.GetString()!))
                    {
                        StopEnrollmentLocked();
                        ProfileChanged?.Invoke();
                        return Result("enrolled", true, true);
                    }
                    return FailEnrollmentLocked(status == "enrolled" ? "storage" : "model");
                }
            }
            finally { CryptographicOperations.ZeroMemory(data); }
        }
        catch (UnauthorizedAccessException) { return FailEnrollment(sessionId, "permission"); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return Result("cancelled", HasTemplate(out _), ModelAvailable); }
        catch (OperationCanceledException) { return FailEnrollment(sessionId, "model"); }
        catch (Exception error) when (error is IOException or InvalidOperationException or TimeoutException or DllNotFoundException or EntryPointNotFoundException or ArgumentException)
        { return FailEnrollment(sessionId, "capture"); }
        finally
        {
            if (pcm != null)
            {
                if (pcm.TryGetBuffer(out var segment) && segment.Array != null) CryptographicOperations.ZeroMemory(segment.Array.AsSpan());
                pcm.Dispose();
            }
            lock (sync) if (enrollmentId == sessionId) recordInProgress = false;
        }
    }

    private object FailEnrollment(string sessionId, string code)
    {
        lock (sync) return enrollmentId == sessionId ? FailEnrollmentLocked(code) : Result("error", TryReadTemplate(out _), ModelAvailable, code);
    }
    private object FailEnrollmentLocked(string code)
    {
        bool enrolled = TryReadTemplate(out _);
        StopEnrollmentLocked();
        return Result("error", enrolled, ModelAvailable, code);
    }
    private void StopEnrollmentLocked()
    {
        enrollmentCancellation?.Cancel(); enrollmentCancellation?.Dispose(); enrollmentCancellation = null;
        enrollmentId = null; expectedPosition = 0;
        recordInProgress = false;
        enrollmentWorker?.Dispose(); enrollmentWorker = null;
    }

    public bool TryStartCall(bool requireSpeaker, string callId, Func<string, CancellationToken, Task<string>> transcribe, Action<string, string> post, int endSilenceMs)
    {
        string? template;
        lock (sync)
        {
            bool valid = TryReadTemplate(out template);
            bool missing = CredentialLastError == 1168;
            if (!valid && (requireSpeaker || !missing)) return false;
            if (!valid) return false;
            if (enrollmentId != null || callCancellation != null) return false;
            callCancellation = new CancellationTokenSource();
            var token = callCancellation.Token;
            _ = Task.Run(() => VerifyLoopAsync(template!, callId, transcribe, post, endSilenceMs, token));
            return true;
        }
    }

    public bool TryStartUnprotectedCall()
    {
        lock (sync)
        {
            bool enrolled = TryReadTemplate(out _);
            if (enrolled || CredentialLastError != 1168 || enrollmentId != null || callCancellation != null) return false;
            callCancellation = new CancellationTokenSource();
            return true;
        }
    }

    public bool HasTemplate(out bool storageError)
    {
        lock (sync)
        {
            bool valid = TryReadTemplate(out _);
            storageError = !valid && CredentialLastError != 1168;
            return valid;
        }
    }
    public void StopCall() { lock (sync) { callCancellation?.Cancel(); callCancellation?.Dispose(); callCancellation = null; } }
    private bool IsCallCurrent(string callId, CancellationToken token)
    {
        lock (sync) return !token.IsCancellationRequested && callCancellation != null && callCancellation.Token == token;
    }
    public void CancelEnrollment()
    {
        lock (sync) StopEnrollmentLocked();
    }

    private async Task VerifyLoopAsync(string template, string callId, Func<string, CancellationToken, Task<string>> transcribe, Action<string, string> post, int endSilenceMs, CancellationToken token)
    {
        SpeakerWorker? worker = null;
        try
        {
            worker = new SpeakerWorker(home);
            if (!await worker.EnsureAsync("verify", template, endSilenceMs, token).ConfigureAwait(false)) throw new InvalidDataException();
            token.ThrowIfCancellationRequested();
            if (!IsCallCurrent(callId, token)) return;
            using var capture = new WaveInput();
            token.ThrowIfCancellationRequested();
            if (!IsCallCurrent(callId, token)) return;
            capture.Start();
            var prefix = new StringBuilder();
            bool incomplete = false;
            while (!token.IsCancellationRequested)
            {
                var pcm = capture.ReadChunk(token);
                try
                {
                    using var response = await worker.SendAsync(new { op = "chunk", pcm = Convert.ToBase64String(pcm) }, token).ConfigureAwait(false);
                    var root = response.RootElement;
                    if (!root.TryGetProperty("status", out var status) || status.ValueKind != JsonValueKind.String)
                        throw new InvalidDataException("Worker response missing status.");
                    string state = status.GetString()!;
                    if (state == "listening") continue;
                    if (state is "reject" or "uncertain") { prefix.Clear(); incomplete = false; continue; }
                    if (state is not ("part" or "match") || !root.TryGetProperty("pcm", out var matched) || matched.ValueKind != JsonValueKind.String)
                        throw new InvalidDataException("Worker returned an invalid protected result.");
                    if (!IsCallCurrent(callId, token)) return;
                    string part = await transcribe(matched.GetString()!, token).ConfigureAwait(false);
                    if (string.IsNullOrWhiteSpace(part)) incomplete = true;
                    if (prefix.Length != 0 && CultureInfo.CurrentUICulture.TwoLetterISOLanguageName != "zh") prefix.Append(' ');
                    prefix.Append(part);
                    if (state == "part") continue;
                    if (!IsCallCurrent(callId, token)) return;
                    if (!incomplete) post(callId, prefix.ToString());
                    prefix.Clear();
                    incomplete = false;
                }
                finally { CryptographicOperations.ZeroMemory(pcm); }
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception) { if (IsCallCurrent(callId, token)) post(callId, ""); }
        finally
        {
            worker?.Dispose();
            lock (sync) { if (callCancellation?.Token == token) { callCancellation.Dispose(); callCancellation = null; } }
        }
    }

    private static object Result(string status, bool enrolled, bool available, string? code = null, int? position = null) =>
        position is int value
            ? new { status, enrolled, available, code, position = (int?)value }
            : new { status, enrolled, available, code };

    private static bool ValidSettingsRequest(JsonElement request, out string? op, out string? sessionId, out int position)
    {
        op = null; sessionId = null; position = 0;
        if (request.ValueKind != JsonValueKind.Object || !request.TryGetProperty("action", out var action) || action.ValueKind != JsonValueKind.String || action.GetString() != "speakerProfile" ||
            !request.TryGetProperty("op", out var opEl) || opEl.ValueKind != JsonValueKind.String) return false;
        op = opEl.GetString();
        bool HasExactKeys(params string[] expected)
        {
            var keys = request.EnumerateObject().Select(property => property.Name).ToArray();
            return keys.Length == expected.Length && keys.Distinct(StringComparer.Ordinal).Count() == keys.Length &&
                new HashSet<string>(keys, StringComparer.Ordinal).SetEquals(expected);
        }
        if (op is "inspect" or "delete") return HasExactKeys("action", "op");
        if (op == "cancel" || op == "record")
        {
            if (!request.TryGetProperty("sessionId", out var id) || id.ValueKind != JsonValueKind.String || !Guid.TryParseExact(id.GetString(), "D", out var parsed) || parsed.ToString("D") != id.GetString()) return false;
            sessionId = id.GetString();
            if (op == "cancel") return HasExactKeys("action", "op", "sessionId");
            if (!request.TryGetProperty("position", out var p) || p.ValueKind != JsonValueKind.Number || !p.TryGetInt32(out position) || position is < 1 or > 3) return false;
            return HasExactKeys("action", "op", "sessionId", "position");
        }
        return false;
    }

    [ThreadStatic] private static int CredentialLastError;
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] private struct NativeCredential
    {
        public uint Flags, Type; public string TargetName; public string? Comment; public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize; public IntPtr CredentialBlob; public uint Persist, AttributeCount; public IntPtr Attributes; public string? TargetAlias; public string UserName;
    }
    [DllImport("advapi32.dll", EntryPoint = "CredReadW", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);
    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool CredWrite(ref NativeCredential credential, uint flags);
    [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool CredDelete(string target, uint type, uint flags);
    [DllImport("advapi32.dll")] private static extern void CredFree(IntPtr buffer);
    private static bool CredentialRead(string key, out byte[] bytes)
    {
        bytes = Array.Empty<byte>();
        if (!CredRead(key, 1, 0, out var ptr)) { CredentialLastError = Marshal.GetLastWin32Error(); return false; }
        try
        {
            var credential = Marshal.PtrToStructure<NativeCredential>(ptr);
            if (credential.CredentialBlobSize > 4096) { CredentialLastError = 13; return false; }
            bytes = new byte[credential.CredentialBlobSize]; Marshal.Copy(credential.CredentialBlob, bytes, 0, bytes.Length); CredentialLastError = 0; return true;
        }
        finally { CredFree(ptr); }
    }
    private bool CredentialWrite(string key, byte[] bytes)
    {
        if (bytes.Length > 4096) return false;
        var pinned = GCHandle.Alloc(bytes, GCHandleType.Pinned);
        try
        {
            var credential = new NativeCredential { Type = 1, TargetName = key, CredentialBlobSize = (uint)bytes.Length,
                CredentialBlob = pinned.AddrOfPinnedObject(), Persist = 2, UserName = "ChonkyFish" };
            return CredWrite(ref credential, 0);
        }
        finally { pinned.Free(); }
    }
    private static int CredentialDelete(string key) { if (CredDelete(key, 1, 0)) return 0; return Marshal.GetLastWin32Error(); }

    public void Dispose()
    {
        lock (sync) { if (disposed) return; disposed = true; StopEnrollmentLocked(); callCancellation?.Cancel(); callCancellation?.Dispose(); callCancellation = null; }
    }
}

internal sealed class SpeakerWorker : IDisposable
{
    private readonly NativeProcess child;
    private readonly SemaphoreSlim gate = new(1, 1);
    private int id;
    private bool initialized;
    public SpeakerWorker(string home) => child = new NativeProcess(home, "app/desktop/speaker/speaker-worker.ts");
    public async Task<bool> EnsureAsync(string mode, string? template, int endSilenceMs, CancellationToken token)
    {
        if (initialized) return true;
        using var result = await SendAsync(template == null ? new { op = "init", mode } : (object)new { op = "init", mode, template, endSilenceMs }, token).ConfigureAwait(false);
        initialized = result.RootElement.TryGetProperty("status", out var status) && status.GetString() == "ready";
        return initialized;
    }
    public async Task<JsonDocument> SendAsync(object request, CancellationToken token)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(30));
        await gate.WaitAsync(timeout.Token).ConfigureAwait(false);
        try
        {
            int next = Interlocked.Increment(ref id);
            if (next <= 0) throw new InvalidOperationException();
            var node = JsonSerializer.SerializeToNode(request)!.AsObject(); node["id"] = next;
            var line = node.ToJsonString();
            if (Encoding.UTF8.GetByteCount(line) > 700_000) throw new InvalidDataException();
            await child.Process.StandardInput.WriteLineAsync(line.AsMemory(), timeout.Token).ConfigureAwait(false);
            await child.Process.StandardInput.FlushAsync(timeout.Token).ConfigureAwait(false);
            string? response = await ReadBoundedLineAsync(child.Process.StandardOutput, timeout.Token).ConfigureAwait(false);
            if (response == null || Encoding.UTF8.GetByteCount(response) > 700_000) throw new InvalidDataException();
            var result = JsonDocument.Parse(response);
            if (!result.RootElement.TryGetProperty("id", out var received) || received.GetInt32() != next) { result.Dispose(); throw new InvalidDataException(); }
            return result;
        }
        finally { gate.Release(); }
    }
    private static async Task<string?> ReadBoundedLineAsync(StreamReader reader, CancellationToken token)
    {
        var chars = new char[4096];
        var line = new StringBuilder(4096);
        while (true)
        {
            int count = await reader.ReadAsync(chars.AsMemory(), token).ConfigureAwait(false);
            if (count == 0) return line.Length == 0 ? null : line.ToString();
            for (int i = 0; i < count; i++)
            {
                char value = chars[i];
                if (value == '\n') return line.ToString().TrimEnd('\r');
                if (line.Length >= 700_000) throw new InvalidDataException("Worker response exceeds limit.");
                line.Append(value);
            }
        }
    }
    public void Dispose() { try { child.Process.Kill(entireProcessTree: true); } catch { } child.Dispose(); gate.Dispose(); }
}

// WinMM capture is private to an explicitly requested enrollment or active call.
internal sealed class WaveInput : IDisposable
{
    private const uint CallbackFunction = 0x00030000, DataMessage = 0x03C0, WaveMapper = 0xFFFFFFFF;
    private const int BufferCount = 80, QueueLimit = 79;
    private const uint HeaderDone = 0x00000001;
    [StructLayout(LayoutKind.Sequential)] private struct WaveFormat { public ushort Tag, Channels; public uint SamplesPerSec, AvgBytesPerSec; public ushort BlockAlign, BitsPerSample, ExtraSize; }
    [StructLayout(LayoutKind.Sequential)] private struct WaveHeader { public IntPtr Data; public uint BufferLength, BytesRecorded; public UIntPtr User; public uint Flags, Loops; public IntPtr Next; public UIntPtr Reserved; }
    private delegate void WaveCallback(IntPtr wave, uint message, IntPtr instance, IntPtr param1, IntPtr param2);
    [DllImport("winmm.dll", EntryPoint = "waveInOpen", SetLastError = true)] private static extern uint WaveInOpen(out IntPtr handle, uint device, ref WaveFormat format, WaveCallback callback, IntPtr instance, uint flags);
    [DllImport("winmm.dll", EntryPoint = "waveInPrepareHeader")] private static extern uint Prepare(IntPtr handle, IntPtr header, uint size);
    [DllImport("winmm.dll", EntryPoint = "waveInUnprepareHeader")] private static extern uint Unprepare(IntPtr handle, IntPtr header, uint size);
    [DllImport("winmm.dll", EntryPoint = "waveInAddBuffer")] private static extern uint AddBuffer(IntPtr handle, IntPtr header, uint size);
    [DllImport("winmm.dll", EntryPoint = "waveInStart")] private static extern uint StartInput(IntPtr handle);
    [DllImport("winmm.dll", EntryPoint = "waveInReset")] private static extern uint Reset(IntPtr handle);
    [DllImport("winmm.dll", EntryPoint = "waveInClose")] private static extern uint CloseInput(IntPtr handle);
    private readonly AutoResetEvent ready = new(false);
    private readonly ConcurrentQueue<int> completed = new();
    private readonly byte[][] buffers = Enumerable.Range(0, BufferCount).Select(_ => new byte[3200]).ToArray();
    private readonly GCHandle[] pinned = new GCHandle[BufferCount];
    private readonly IntPtr[] headers = new IntPtr[BufferCount];
    private readonly WaveCallback callback;
    private IntPtr handle;
    private int queued;
    private int overflow;
    private bool closing;
    private bool[] prepared = new bool[BufferCount];
    public WaveInput()
    {
        for (int i = 0; i < BufferCount; i++)
        {
            pinned[i] = GCHandle.Alloc(buffers[i], GCHandleType.Pinned);
            headers[i] = Marshal.AllocHGlobal(Marshal.SizeOf<WaveHeader>());
            Marshal.StructureToPtr(new WaveHeader { Data = pinned[i].AddrOfPinnedObject(), BufferLength = (uint)buffers[i].Length }, headers[i], false);
        }
        callback = (_, message, _, param1, _) =>
        {
            if (message != DataMessage || closing) return;
            int index = Array.IndexOf(headers, param1);
            if (index < 0) return;
            if (Interlocked.Increment(ref queued) > QueueLimit) { Interlocked.Exchange(ref overflow, 1); ready.Set(); return; }
            completed.Enqueue(index);
            ready.Set();
        };
    }
    public void Start()
    {
        var format = new WaveFormat { Tag = 1, Channels = 1, SamplesPerSec = 16000, AvgBytesPerSec = 32000, BlockAlign = 2, BitsPerSample = 16 };
        if (WaveInOpen(out handle, WaveMapper, ref format, callback, IntPtr.Zero, CallbackFunction) != 0) throw new UnauthorizedAccessException();
        for (int i = 0; i < BufferCount; i++)
        {
            if (Prepare(handle, headers[i], (uint)Marshal.SizeOf<WaveHeader>()) != 0) throw new IOException();
            prepared[i] = true;
            if (AddBuffer(handle, headers[i], (uint)Marshal.SizeOf<WaveHeader>()) != 0) throw new IOException();
        }
        if (StartInput(handle) != 0) throw new IOException();
    }
    public byte[] ReadChunk(CancellationToken token)
    {
        while (!completed.TryDequeue(out int index))
        {
            token.ThrowIfCancellationRequested();
            if (Volatile.Read(ref overflow) != 0) throw new IOException("Audio capture queue overflow.");
            ready.WaitOne(50);
        }
        Interlocked.Decrement(ref queued);
        token.ThrowIfCancellationRequested();
        if (Volatile.Read(ref overflow) != 0) throw new IOException("Audio capture queue overflow.");
        IntPtr headerPtr = headers[index];
        var header = Marshal.PtrToStructure<WaveHeader>(headerPtr);
        int count = checked((int)Math.Min(header.BytesRecorded, (uint)buffers[index].Length));
        if (count < 2000) throw new IOException("Audio capture underrun.");
        var data = new byte[count]; Buffer.BlockCopy(buffers[index], 0, data, 0, count);
        header.BytesRecorded = 0;
        header.Flags &= ~HeaderDone; // Preserve WHDR_PREPARED; AddBuffer owns the queue transition.
        Marshal.StructureToPtr(header, headerPtr, false);
        if (AddBuffer(handle, headerPtr, (uint)Marshal.SizeOf<WaveHeader>()) != 0) throw new IOException();
        return data;
    }
    public void Dispose()
    {
        closing = true;
        if (handle != IntPtr.Zero)
        {
            Reset(handle);
            for (int i = 0; i < BufferCount; i++) if (prepared[i]) Unprepare(handle, headers[i], (uint)Marshal.SizeOf<WaveHeader>());
            CloseInput(handle); handle = IntPtr.Zero;
        }
        ready.Dispose();
        for (int i = 0; i < BufferCount; i++)
        {
            if (headers[i] != IntPtr.Zero) Marshal.FreeHGlobal(headers[i]);
            if (pinned[i].IsAllocated) pinned[i].Free();
            Array.Clear(buffers[i]);
        }
    }
}
