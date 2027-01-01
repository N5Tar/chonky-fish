using System;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Speech.AudioFormat;
using System.Speech.Recognition;
using System.Text.Json;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;

namespace ChonkyFish;

/// <summary>
/// 桌宠持续语音通话的原生识别桥（与工作台 WorkDictation 独立）。
/// 使用 System.Speech.Recognition.SpeechRecognitionEngine(RecognizeMode.Multiple)，
/// 避免依赖 Windows WebView2 不支持的 window.SpeechRecognition。
/// </summary>
internal sealed class CompanionVoice : IDisposable
{
    private readonly Dispatcher dispatcher;
    private readonly Func<CoreWebView2?> getBrowser;
    private readonly Func<bool> isChatAllowed;
    private readonly SpeakerProfile speakerProfile;
    private SpeechRecognitionEngine? recognizer;
    private string? activeCallId;
    private bool stopping;
    private bool disposed;
    private long lastLevelAt;
    private long utteranceSeq;

    public CompanionVoice(Dispatcher dispatcher, Func<CoreWebView2?> getBrowser, Func<bool> isChatAllowed, SpeakerProfile speakerProfile)
    {
        this.dispatcher = dispatcher;
        this.getBrowser = getBrowser;
        this.isChatAllowed = isChatAllowed;
        this.speakerProfile = speakerProfile;
        speakerProfile.ProfileChanged += OnSpeakerProfileChanged;
        speakerProfile.ActiveCallInvalidated += OnSpeakerCallInvalidated;
    }

    public void Handle(JsonElement input)
    {
        if (disposed) return;
        string? requestId = input.TryGetProperty("requestId", out var reqEl) && reqEl.ValueKind == JsonValueKind.String
            ? reqEl.GetString()
            : null;
        string? action = input.TryGetProperty("action", out var actEl) && actEl.ValueKind == JsonValueKind.String
            ? actEl.GetString()
            : null;

        switch (action)
        {
            case "inspect":
                HandleInspect(requestId);
                break;
            case "start":
                HandleStart(requestId, input);
                break;
            case "stop":
                HandleStop(requestId, input);
                break;
            default:
                PostError(requestId, activeCallId, "INVALID_ARGUMENT", "不支持的语音桥操作");
                break;
        }
    }

    private void HandleInspect(string? requestId)
    {
        try
        {
            var installed = SpeechRecognitionEngine.InstalledRecognizers();
            if (installed.Count == 0)
            {
                Post(new
                {
                    type = "companion.voice",
                    @event = "status",
                    requestId,
                    available = false,
                    reason = "VOICE_RECOGNITION_UNAVAILABLE",
                    message = "未检测到 Windows 系统语音识别语言包，请在系统设置中安装语音识别语言包。",
                    backend = "windows-system-speech",
                    recognizers = Array.Empty<string>(),
                });
                return;
            }
            var selected = SelectRecognizer(installed);
            Post(new
            {
                type = "companion.voice",
                @event = "status",
                requestId,
                available = true,
                language = selected.Culture.Name,
                backend = "windows-system-speech",
                recognizers = installed.Select(r => r.Culture.Name).Distinct().ToArray(),
            });
        }
        catch (Exception ex)
        {
            Post(new
            {
                type = "companion.voice",
                @event = "status",
                requestId,
                available = false,
                reason = MapErrorCode(ex),
                message = MapErrorMessage(ex),
                backend = "windows-system-speech",
                recognizers = Array.Empty<string>(),
            });
        }
    }

    private void HandleStart(string? requestId, JsonElement input)
    {
        if (!isChatAllowed())
        {
            PostError(requestId, null, "VOICE_TARGET_NOT_CANONICAL", "仅在悄悄话聊天页且已启用语音插件时可用。");
            return;
        }
        string? callId = input.TryGetProperty("callId", out var callEl) && callEl.ValueKind == JsonValueKind.String
            ? callEl.GetString()
            : null;
        if (string.IsNullOrWhiteSpace(callId) || callId.Length > 128)
        {
            PostError(requestId, null, "INVALID_ARGUMENT", "语音通话标识无效。");
            return;
        }
        if (input.TryGetProperty("requireSpeaker", out var requireSpeakerInput) &&
            requireSpeakerInput.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            PostError(requestId, callId, "INVALID_ARGUMENT", "语音通话参数无效。");
            return;
        }
        int endSilenceMs = 1200;
        if (input.TryGetProperty("endSilenceMs", out var silEl) && silEl.ValueKind == JsonValueKind.Number && silEl.TryGetInt32(out var parsed))
        {
            if (parsed is not (800 or 1200 or 1800))
            {
                PostError(requestId, callId, "INVALID_ARGUMENT", "语音通话参数无效。");
                return;
            }
            endSilenceMs = parsed;
        }

        bool requireSpeaker = input.TryGetProperty("requireSpeaker", out var required) && required.ValueKind == JsonValueKind.True;
        bool enrolled = speakerProfile.HasTemplate(out bool storageError);
        if (storageError || (requireSpeaker && !enrolled))
        {
            PostError(requestId, callId, storageError ? "VOICE_SPEAKER_STORAGE" : "VOICE_SPEAKER_REQUIRED", "无法启动受保护语音通话：主人声纹不可用或尚未登记。");
            return;
        }
        if (enrolled)
        {
            ReleaseEngine(notifyStopped: false);
            stopping = false;
            lastLevelAt = 0;
            activeCallId = callId;
            utteranceSeq = 0;
            if (!speakerProfile.TryStartCall(requireSpeaker, callId, TranscribeVerifiedAsync, HandleVerifiedText, endSilenceMs))
            {
                activeCallId = null;
                PostError(requestId, callId, "VOICE_SPEAKER_BUSY", "主人声纹验证当前不可用，请稍后重试。");
                return;
            }
            Post(new { type = "companion.voice", @event = "started", requestId, callId, ok = true,
                backend = "windows-system-speech", speakerProtected = true });
            return;
        }

        ReleaseEngine(notifyStopped: false);
        stopping = false;
        lastLevelAt = 0;

        try
        {
            var installed = SpeechRecognitionEngine.InstalledRecognizers();
            if (installed.Count == 0)
            {
                PostError(requestId, callId, "VOICE_RECOGNITION_UNAVAILABLE", "未检测到 Windows 系统语音识别语言包。");
                return;
            }
            var selected = SelectRecognizer(installed);
            if (!speakerProfile.TryStartUnprotectedCall())
            {
                PostError(requestId, callId, "VOICE_SPEAKER_BUSY", "语音通话或声纹登记正在进行，请稍后重试。");
                return;
            }
            var engine = new SpeechRecognitionEngine(selected);
            recognizer = engine;
            engine.LoadGrammar(new DictationGrammar());
            engine.EndSilenceTimeout = TimeSpan.FromMilliseconds(endSilenceMs);
            engine.EndSilenceTimeoutAmbiguous = TimeSpan.FromMilliseconds(Math.Min(endSilenceMs + 300, 2200));
            engine.InitialSilenceTimeout = TimeSpan.Zero;
            engine.SetInputToDefaultAudioDevice();

            activeCallId = callId;
            utteranceSeq = 0;

            engine.SpeechDetected += (_, _) => dispatcher.InvokeAsync(() =>
            {
                if (disposed || stopping || activeCallId != callId) return;
                Post(new { type = "companion.voice", @event = "speech-start", callId, at = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() });
            });
            engine.SpeechHypothesized += (_, e) => dispatcher.InvokeAsync(() =>
            {
                if (disposed || stopping || activeCallId != callId) return;
                var text = e.Result?.Text ?? string.Empty;
                if (!string.IsNullOrWhiteSpace(text))
                    Post(new { type = "companion.voice", @event = "partial", callId, text });
            });
            engine.AudioLevelUpdated += (_, e) =>
            {
                long now = Environment.TickCount64;
                if (now - lastLevelAt < 120) return;
                lastLevelAt = now;
                double level = Math.Clamp(e.AudioLevel / 100.0, 0.0, 1.0);
                dispatcher.InvokeAsync(() =>
                {
                    if (disposed || stopping || activeCallId != callId) return;
                    Post(new { type = "companion.voice", @event = "level", callId, level });
                });
            };
            engine.SpeechRecognized += (_, e) => dispatcher.InvokeAsync(() =>
            {
                if (disposed || stopping || activeCallId != callId) return;
                var text = e.Result?.Text?.Trim();
                if (!string.IsNullOrEmpty(text))
                {
                    var sequence = ++utteranceSeq;
                    Post(new { type = "companion.voice", @event = "utterance", callId, utteranceSeq = sequence, text });
                }
                else
                    Post(new { type = "companion.voice", @event = "speech-end", callId });
            });
            engine.SpeechRecognitionRejected += (_, _) => dispatcher.InvokeAsync(() =>
            {
                if (disposed || stopping || activeCallId != callId) return;
                Post(new { type = "companion.voice", @event = "speech-end", callId });
            });
            engine.RecognizeCompleted += (_, e) => dispatcher.InvokeAsync(() =>
            {
                if (activeCallId != callId) return;
                var wasStopping = stopping || disposed;
                ReleaseEngine(notifyStopped: false);
                if (wasStopping) return;
                if (e.Error != null)
                {
                    PostError(null, callId, MapErrorCode(e.Error), MapErrorMessage(e.Error));
                }
                else
                {
                    Post(new { type = "companion.voice", @event = "stopped", callId });
                }
            });

            engine.RecognizeAsync(RecognizeMode.Multiple);
            Post(new
            {
                type = "companion.voice",
                @event = "started",
                requestId,
                callId,
                ok = true,
                language = selected.Culture.Name,
                backend = "windows-system-speech",
                speakerProtected = false,
            });
        }
        catch (Exception ex)
        {
            ReleaseEngine(notifyStopped: false);
            PostError(requestId, callId, MapErrorCode(ex), MapErrorMessage(ex));
        }
    }

    private void HandleStop(string? requestId, JsonElement input)
    {
        string? callId = input.TryGetProperty("callId", out var callEl) && callEl.ValueKind == JsonValueKind.String
            ? callEl.GetString()
            : activeCallId;
        if (callId == null || activeCallId == null || callId == activeCallId)
        {
            var stoppedId = activeCallId ?? callId;
            ReleaseEngine(notifyStopped: false);
            Post(new { type = "companion.voice", @event = "stopped", requestId, callId = stoppedId, ok = true });
        }
        else
        {
            Post(new { type = "companion.voice", @event = "stopped", requestId, callId, ok = true });
        }
    }

    public void Stop()
    {
        ReleaseEngine(notifyStopped: true);
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        speakerProfile.ProfileChanged -= OnSpeakerProfileChanged;
        speakerProfile.ActiveCallInvalidated -= OnSpeakerCallInvalidated;
        ReleaseEngine(notifyStopped: false);
    }

    private void ReleaseEngine(bool notifyStopped)
    {
        var oldCallId = activeCallId;
        var old = recognizer;
        stopping = true;
        activeCallId = null;
        speakerProfile.StopCall();
        recognizer = null;
        if (old != null)
        {
            try { old.RecognizeAsyncCancel(); }
            catch (InvalidOperationException) { }
            finally
            {
                try { old.Dispose(); }
                catch { }
            }
        }
        if (notifyStopped && oldCallId != null && !disposed)
        {
            Post(new { type = "companion.voice", @event = "stopped", callId = oldCallId });
        }
    }

    private void OnSpeakerProfileChanged() => dispatcher.InvokeAsync(() =>
    {
        if (activeCallId != null) ReleaseEngine(notifyStopped: true);
        Post(new { type = "companion.voice", @event = "speaker-profile-changed" });
    });

    private void OnSpeakerCallInvalidated() => dispatcher.InvokeAsync(() =>
    {
        if (activeCallId != null) ReleaseEngine(notifyStopped: true);
    });

    private static async Task<string> TranscribeVerifiedAsync(string pcmBase64, CancellationToken token)
    {
        var pcm = Convert.FromBase64String(pcmBase64);
        try
        {
            if (pcm.Length == 0 || pcm.Length > 16_000 * 15 * 2 || pcm.Length % 2 != 0) throw new InvalidDataException();
            using var stream = new MemoryStream(pcm, writable: false);
            var installed = SpeechRecognitionEngine.InstalledRecognizers();
            if (installed.Count == 0) throw new PlatformNotSupportedException();
            var selected = SelectRecognizer(installed);
            using var engine = new SpeechRecognitionEngine(selected);
            engine.LoadGrammar(new DictationGrammar());
            engine.SetInputToAudioStream(stream, new SpeechAudioFormatInfo(16_000, AudioBitsPerSample.Sixteen, AudioChannel.Mono));
            // A verified block can still contain several system recognition results.
            var done = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            var text = new StringBuilder();
            engine.SpeechRecognized += (_, e) =>
            {
                if (text.Length != 0 && selected.Culture.TwoLetterISOLanguageName != "zh") text.Append(' ');
                text.Append(e.Result.Text);
            };
            engine.RecognizeCompleted += (_, e) =>
            {
                if (e.Error != null) done.TrySetException(e.Error);
                else if (e.Cancelled) done.TrySetCanceled();
                else done.TrySetResult(text.ToString().Trim());
            };
            token.ThrowIfCancellationRequested();
            engine.RecognizeAsync(RecognizeMode.Multiple);
            return await done.Task.WaitAsync(TimeSpan.FromSeconds(30), token).ConfigureAwait(false);
        }
        finally { CryptographicOperations.ZeroMemory(pcm); }
    }

    private void HandleVerifiedText(string callId, string recognized)
    {
        dispatcher.InvokeAsync(() =>
        {
            if (disposed || stopping || activeCallId != callId) return;
            if (string.IsNullOrWhiteSpace(recognized))
            {
                ReleaseEngine(notifyStopped: false);
                PostError(null, callId, "VOICE_SPEAKER_VERIFY_FAILED", "声纹验证或语音转写失败，通话已停止。");
                return;
            }
            var sequence = ++utteranceSeq;
            Post(new { type = "companion.voice", @event = "utterance", callId, utteranceSeq = sequence, text = recognized, speakerVerified = true });
        });
    }

    private static RecognizerInfo SelectRecognizer(System.Collections.ObjectModel.ReadOnlyCollection<RecognizerInfo> installed)
    {
        var language = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName;
        return installed.FirstOrDefault(r => r.Culture.TwoLetterISOLanguageName == language)
            ?? installed.FirstOrDefault(r => r.Culture.TwoLetterISOLanguageName == "zh")
            ?? installed.First();
    }

    private static string MapErrorCode(Exception ex) => ex switch
    {
        UnauthorizedAccessException => "VOICE_MIC_PERMISSION",
        PlatformNotSupportedException => "VOICE_RECOGNITION_UNAVAILABLE",
        InvalidOperationException => "VOICE_MIC_UNAVAILABLE",
        _ => "VOICE_CAPTURE_START_FAILED",
    };

    private static string MapErrorMessage(Exception ex) => ex switch
    {
        UnauthorizedAccessException => "麦克风未获授权，请在 Windows 设置中允许访问麦克风。",
        PlatformNotSupportedException => "当前系统不支持 Windows 语音识别。",
        InvalidOperationException => "无法打开麦克风或语音识别语言包不可用，请检查设备与语言包设置。",
        _ => "无法启动语音识别，请检查麦克风权限和语音语言包。",
    };

    private void PostError(string? requestId, string? callId, string code, string message)
    {
        Post(new { type = "companion.voice", @event = "error", requestId, callId, ok = false, code, message });
    }

    private void Post(object payload)
    {
        if (disposed) return;
        var browser = getBrowser();
        if (browser == null) return;
        try
        {
            browser.PostWebMessageAsJson(JsonSerializer.Serialize(payload));
        }
        catch (InvalidOperationException) { }
    }
}
