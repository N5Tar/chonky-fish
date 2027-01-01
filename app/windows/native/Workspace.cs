using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Microsoft.Win32;

namespace ChonkyFish;

internal sealed partial class Workspace : Grid, IDisposable
{
    private const string Domain = "workspace.chonkyfish.invalid";
    private const string Page = "https://" + Domain + "/index.html";
    private readonly WebView2 view = new();
    private readonly string home;
    private readonly string[] grants;
    private readonly Action companion;
    private readonly Action? scheduledTasks;
    private readonly WorkbenchBrowser? browser;
    private readonly bool smoke;
    private readonly Appearance? appearance;
    private readonly Welcome? welcome;
    private Exception? pageError;
    private readonly HashSet<string> starting = new();
    private readonly Dictionary<string, Action<object>> scheduledReplies = new();
    private readonly Dictionary<string, TaskCompletionSource<(bool Ok, string? Reason)>> pendingScheduledJumps = new();
    private readonly Dictionary<string, (string Op, Action<string> Reply)> handoffReplies = new();
    private readonly Dictionary<string, Action<string>> reportReplies = new();
    public bool IsActive => !overlayMode && IsVisible && Window.GetWindow(this)?.IsActive == true;
    public bool IsOverlayMode => overlayMode;
    private readonly JsonElement limits;
    private readonly string webData;
    private readonly int timeout;
    private readonly TaskCompletionSource ready = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private TaskCompletionSource<bool>? flushed;
    private NativeProcess? worker;
    private Channel<string>? outgoing;
    private Task writer = Task.CompletedTask;
    private Task? shutdown;
    private bool stopped, disconnected, navigating, running, overlayMode;
    private bool dispatchingModuleTarget;
    private string? pendingModuleTarget;
    private int overlaySeq;
    private string locale = "zh-CN";
    private string? memoryResetRequest;
    public event Action<string>? Notice;
    public event Action<string>? ReportEvent;
    public event Action<string>? LocaleChanged;
    public event Action? PageReady;
    public event Action? PageFailed;
    private CoreWebView2 Browser => view.CoreWebView2;

    public void RefreshLocale()
    {
        if (stopped || disconnected) return;
        outgoing?.Writer.TryWrite(JsonSerializer.Serialize(new { type = "snapshot", requestId = "locale-" + Guid.NewGuid().ToString("N") }));
    }

    public Workspace(string home, ShellConfig config, string[] activated, string companionOrigin, Action companion, bool smoke, Appearance? appearance, Welcome? welcome = null, Func<object>? companionMeta = null, Action? closeSettingsOverlay = null, Action? scheduledTasks = null)
    {
        this.home = home;
        this.companion = companion;
        this.scheduledTasks = scheduledTasks;
        this.smoke = smoke;
        this.appearance = appearance;
        this.welcome = welcome;
        this.companionMeta = companionMeta;
        this.closeSettingsOverlay = closeSettingsOverlay;
        IsVisibleChanged += OnSpeechVisibilityChanged;
        // Program supplies active work plugins and the shared model grant.
        grants = activated.Distinct().ToArray();
        if (!new[] { "work.workspace", "work.visual", "work.inspector" }.All(grants.Contains))
            throw new InvalidOperationException("工作台尚未启用。");
        limits = config.Work;
        webData = Path.Join(home, config.WorkWebDataDir);
        timeout = config.ShutdownTimeoutMs;
        if (companionOrigin.Length > 0) connections = CreateSettingsClient(companionOrigin);
        Children.Add(view);
        if (grants.Contains("work.browser"))
            browser = new WorkbenchBrowser(this, home, config, companionOrigin, Reply, grants.Contains("work.browser.automation"));
        Loaded += OnLoaded;
    }

    public void FocusPage() => view.Focus();

    public async Task SetOverlayMode(bool active, string? section = null)
    {
        overlayMode = active;
        int seq = ++overlaySeq;
        if (view.CoreWebView2 == null) return;
        view.DefaultBackgroundColor = active ? System.Drawing.Color.Transparent : System.Drawing.Color.White;
        try
        {
            if (active)
            {
                var arg = JsonSerializer.Serialize(section ?? "");
                await Browser.ExecuteScriptAsync($"globalThis.openWorkSettingsOverlay?.({arg} || undefined)");
            }
            else if (seq == overlaySeq)
            {
                await Browser.ExecuteScriptAsync("globalThis.closeWorkSettingsOverlay?.()");
            }
        }
        catch (Exception error) when (error is InvalidOperationException or ObjectDisposedException or System.Runtime.InteropServices.COMException)
        {
            // Safe to ignore if the WebView is tearing down mid-transition.
        }
    }

    private static bool IsOverlaySettingsCommand(string? type) => type is
        "companionSettings" or "mcp" or "cua" or "quickDecision" or "storage" or
        "memories" or "agentRoles" or "spells" or "listWorktrees" or "cleanWorktrees" or
        "setFollowUpMode" or "setLocale" or "setNotice" or "setSettledRetentionDays" or
        "providerSettings" or "callMonitor" or "snapshot" or "saveDraft" or "saveSessionDraft";

    private async void OnLoaded(object sender, RoutedEventArgs args)
    {
        Loaded -= OnLoaded;
        try { await StartAsync(); }
        catch (Exception error) { Fail(error); }
    }

    public async Task<(bool Ok, string? Reason)> OpenScheduledWorkRunAsync(string projectId, string threadId, string turnId)
    {
        if (stopped || disconnected) return (false, "work_unavailable");
        try { await ready.Task.WaitAsync(TimeSpan.FromSeconds(5)); }
        catch { return (false, "work_unavailable"); }
        if (stopped || disconnected || view.CoreWebView2 == null) return (false, "work_unavailable");
        var requestId = "jump-" + Guid.NewGuid().ToString("N");
        var tcs = new TaskCompletionSource<(bool Ok, string? Reason)>(TaskCreationOptions.RunContinuationsAsynchronously);
        pendingScheduledJumps[requestId] = tcs;
        try
        {
            Browser.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "openScheduledWorkRun", requestId, projectId, threadId, turnId }));
            return await tcs.Task.WaitAsync(TimeSpan.FromSeconds(5));
        }
        catch { return (false, "work_unavailable"); }
        finally { pendingScheduledJumps.Remove(requestId); }
    }

    public async Task OpenModuleAsync(string target)
    {
        if (target is not ("monitor" or "sessions") || stopped || disconnected) return;
        pendingModuleTarget = target;
        if (dispatchingModuleTarget) return;
        dispatchingModuleTarget = true;
        try
        {
            await ready.Task.WaitAsync(TimeSpan.FromSeconds(5));
            while (pendingModuleTarget != null && !stopped && !disconnected &&
                view.CoreWebView2 != null && Browser.Source == Page)
            {
                var next = pendingModuleTarget;
                pendingModuleTarget = null;
                var arg = JsonSerializer.Serialize(next);
                await Browser.ExecuteScriptAsync($"if (window === top && location.href === {JsonSerializer.Serialize(Page)}) globalThis.openWorkModule?.({arg})");
            }
        }
        catch (Exception)
        {
            // A failed or timed-out first load drops this one-shot navigation request.
        }
        finally
        {
            pendingModuleTarget = null;
            dispatchingModuleTarget = false;
        }
    }

    private void CancelScheduledJumps()
    {
        foreach (var entry in pendingScheduledJumps.Values) entry.TrySetResult((false, "work_unavailable"));
        pendingScheduledJumps.Clear();
    }

    public void Dispose()
    {
        stopped = true;
        SpeakerProfile.ForHome(home).CancelEnrollment();
        CancelScheduledJumps();
        CancelBrowserRequests();
        FailAllHandoffs("工作台已关闭，未能完成请求。");
        FailAllReportReads("工作台已关闭，未能完成请求。");
        EndSpeech();
        CloseTerminals();
        visuals.Clear();
        connections?.Dispose();
        browser?.Dispose();
        outgoing?.Writer.TryComplete();
        worker?.Dispose();
        view.Dispose();
    }

    public bool ConfirmStop() => (!running && starting.Count == 0) || disconnected || smoke ||
        MessageBox.Show(Window.GetWindow(this), "还有工作任务正在运行。退出将停止任务，未发送的输入框内容不会保存，继续吗？",
            "大肥鱼", MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No) == MessageBoxResult.Yes;

    private async Task StartAsync()
    {
        if (new DirectoryInfo(webData).LinkTarget != null) throw new IOException("工作台浏览器目录不可用。");
        var env = await Appearance.Environment(webData, "https://" + Domain, appearance, VisualScheme);
        if (stopped) return;
        await view.EnsureCoreWebView2Async(env);
        if (smoke) Program.TrackBrowser(env);
        if (stopped) return;
        Browser.Settings.AreHostObjectsAllowed = false;
        Browser.Settings.AreDevToolsEnabled = false;
        Browser.Settings.AreBrowserAcceleratorKeysEnabled = false;
        Browser.Settings.AreDefaultContextMenusEnabled = false;
        Browser.Settings.IsPasswordAutosaveEnabled = false;
        Browser.Settings.IsGeneralAutofillEnabled = false;
        Browser.Settings.IsStatusBarEnabled = false;
        Browser.SetVirtualHostNameToFolderMapping(Domain, Path.Join(AppContext.BaseDirectory, "resources/app/windows/ui"),
            CoreWebView2HostResourceAccessKind.Deny);
        Browser.NavigationStarting += (_, e) =>
        {
            e.Cancel = navigating || e.Uri != Page;
            if (!e.Cancel) navigating = true;
        };
        RegisterVisuals(env);
        if (appearance != null) await appearance.Attach(view, env, new[] { Page });
        if (welcome != null) await welcome.Attach(view, new[] { Page }, "work");
        Browser.NewWindowRequested += (_, e) => e.Handled = true;
        Browser.PermissionRequested += (_, e) => e.State = CoreWebView2PermissionState.Deny;
        Browser.DownloadStarting += (_, e) => e.Cancel = true;
        Browser.NavigationCompleted += (_, e) =>
        {
            if (!e.IsSuccess && !stopped && Browser.Source != Page) Fail(new IOException("工作台资源加载失败。"));
            else if (e.IsSuccess && Browser.Source == Page) PageReady?.Invoke();
        };
        var setup = JsonSerializer.Serialize(new { grants, smoke });
        await Browser.AddScriptToExecuteOnDocumentCreatedAsync(
            $"if (window === top && location.href === '{Page}') window.windowsWorkbench = {setup};");
        if (stopped) return;
        Browser.WebMessageReceived += Receive;
        if (worker == null) StartWorker();
        Browser.Navigate(Page);
    }

    private void StartWorker()
    {
        var previous = worker;
        worker = null;
        outgoing?.Writer.TryComplete();
        previous?.Dispose();
        disconnected = false;
        CancelBrowserRequests();
        FailAllHandoffs("工作台连接已中断，请重试。");
        FailAllReportReads("工作台连接已中断，请重试。");
        starting.Clear();
        running = false;
        worker = new NativeProcess(home, "app/windows/work/host.ts",
            new()
            {
                ["CHONKYFISH_WORK_PLUGINS"] = string.Join(',', grants),
                ["CHONKYFISH_SYSTEM_LOCALE"] = Environment.GetEnvironmentVariable("CHONKYFISH_SYSTEM_LOCALE")
                    ?? System.Globalization.CultureInfo.CurrentUICulture.Name,
            });
        outgoing = Channel.CreateUnbounded<string>(new UnboundedChannelOptions
        {
            SingleReader = true, SingleWriter = true, AllowSynchronousContinuations = false
        });
        writer = WriteToWorkerAsync(worker, outgoing.Reader);
        _ = PumpAsync(worker);
    }

    private void Fail(Exception error)
    {
        if (stopped || disconnected) return;
        disconnected = true;
        CancelScheduledJumps();
        EndSpeech();
        CloseTerminals();
        CancelBrowserRequests();
        FailAllHandoffs("工作台连接已中断，请重试。");
        FailAllReportReads("工作台连接已中断，请重试。");
        ready.TrySetException(error);
        PageFailed?.Invoke();
        if (smoke && !ready.Task.IsCompletedSuccessfully) { Console.WriteLine("Workspace connection lost: " + error.GetType().Name); return; }
        if (view.CoreWebView2?.Source == Page)
            Browser.PostWebMessageAsJson("{\"type\":\"disconnected\"}");
        else
        {
            Dispatcher.InvokeAsync(companion);
            MessageBox.Show("工作台启动失败，请重新打开大肥鱼。", "大肥鱼");
        }
    }

    private async Task PumpAsync(NativeProcess child)
    {
        try
        {
            var output = child.Process.StandardOutput;
            while (await output.ReadLineAsync() is string line)
            {
                if (stopped || child != worker) return;
                if (Encoding.UTF8.GetByteCount(line) > limits.GetProperty("maxResponseBytes").GetInt32())
                    throw new InvalidDataException();
                if (grants.Contains("work.notice") && line.Length <= limits.GetProperty("maxNoticeBytes").GetInt32())
                {
                    using var evt = JsonDocument.Parse(line);
                    var root = evt.RootElement;
                    if (root.TryGetProperty("v", out var version) && version.GetInt32() == 1
                        && root.EnumerateObject().Count() == 2 && root.TryGetProperty("kind", out var kind))
                    {
                        if (!IsActive && kind.GetString() is "completed" or "failed" or "needs_attention")
                            Notice?.Invoke(kind.GetString()!);
                        continue;
                    }
                }
                if (line.StartsWith("{\"type\":\"browserCancel\",", StringComparison.Ordinal))
                {
                    var key = JsonSerializer.Deserialize<JsonElement>(line).GetProperty("id").GetString()!;
                    if (targets.Remove(key, out var pending)) pending.TrySetCanceled();
                    continue;
                }
                if (line.StartsWith("{\"type\":\"browser\",", StringComparison.Ordinal))
                {
                    // Only the worker can initiate a command. A web message can
                    // resolve its presentation, never provide a command.
                    _ = ForwardBrowserCommand(child, JsonSerializer.Deserialize<JsonElement>(line));
                    continue;
                }
                if (line.StartsWith("{\"type\":\"scheduledWorkResult\",", StringComparison.Ordinal))
                {
                    var result = JsonSerializer.Deserialize<JsonElement>(line);
                    if (result.GetProperty("requestId").GetString() is string key && scheduledReplies.Remove(key, out var reply))
                        reply(result);
                    continue;
                }
                if (line.StartsWith("{\"type\":\"companionHandoffResult\",", StringComparison.Ordinal))
                {
                    using var doc = JsonDocument.Parse(line);
                    if (doc.RootElement.TryGetProperty("requestId", out var id) && id.GetString() is string key &&
                        handoffReplies.Remove(key, out var entry))
                    {
                        entry.Reply(line);
                    }
                    continue;
                }
                if (line.StartsWith("{\"type\":\"companionReportEvent\",", StringComparison.Ordinal))
                {
                    int maxEventBytes = limits.GetProperty("handoff").GetProperty("maxEventBytes").GetInt32();
                    if (grants.Contains("work.handoff") && grants.Contains("work.handoff.report") &&
                        Encoding.UTF8.GetByteCount(line) <= maxEventBytes)
                    {
                        ReportEvent?.Invoke(line);
                    }
                    continue;
                }
                if (line.StartsWith("{\"type\":\"companionReportReadResult\",", StringComparison.Ordinal))
                {
                    using var doc = JsonDocument.Parse(line);
                    if (doc.RootElement.TryGetProperty("requestId", out var id) && id.GetString() is string key &&
                        reportReplies.Remove(key, out var reply))
                    {
                        reply(line);
                    }
                    continue;
                }
                if (running || starting.Count != 0 || view.CoreWebView2 == null || line.Contains("\"resolvedLocale\":", StringComparison.Ordinal) ||
                    ((grants.Contains("work.terminal") || grants.Contains("work.details") || grants.Contains("work.files")) && line.Contains("\"state\":", StringComparison.Ordinal)))
                {
                    using var doc = JsonDocument.Parse(line);
                    if (doc.RootElement.TryGetProperty("requestId", out var id) && id.GetString() is string key) starting.Remove(key);
                    if (doc.RootElement.TryGetProperty("state", out var state))
                    {
                        if (state.TryGetProperty("resolvedLocale", out var loc) && loc.GetString() is string resolved &&
                            resolved is "zh-CN" or "en")
                        {
                            locale = resolved;
                            LocaleChanged?.Invoke(resolved);
                        }
                        UpdateTerminalRoots(state);
                        running = state.GetProperty("threads").EnumerateArray().Any(t =>
                            t.GetProperty("status").GetString() is "starting" or "running" or "waiting" or "cancelling");
                    }
                }
                if (view.CoreWebView2?.Source == Page) Browser.PostWebMessageAsJson(line);
            }
            if (child == worker && shutdown == null) Fail(new EndOfStreamException());
        }
        catch (Exception error) { if (child == worker) Fail(error); }
    }

    private void Reply(object message)
    {
        if (!stopped && view.CoreWebView2?.Source == Page)
            Browser.PostWebMessageAsJson(JsonSerializer.Serialize(message));
    }

    private void FailAllHandoffs(string reason)
    {
        var scheduled = scheduledReplies.ToArray();
        scheduledReplies.Clear();
        foreach (var (id, callback) in scheduled) callback(ScheduledUnavailable(id));
        var items = handoffReplies.ToArray();
        handoffReplies.Clear();
        foreach (var (requestId, entry) in items)
        {
            bool write = entry.Op is "session_create" or "session_send" or "session_settle";
            string payload = write
                ? JsonSerializer.Serialize(new
                {
                    type = "companionHandoffResult",
                    requestId,
                    ok = false,
                    status = "unknown",
                    error = new { code = "OUTCOME_UNKNOWN", message = "工作台连接已中断，无法确认需求是否已受理。请先查询核实，不要自动重发。" },
                })
                : JsonSerializer.Serialize(new
                {
                    type = "companionHandoffResult",
                    requestId,
                    ok = false,
                    error = new { code = "WORK_DISCONNECTED", message = reason },
                });
            entry.Reply(payload);
        }
    }

    private void FailAllReportReads(string reason)
    {
        var items = reportReplies.ToArray();
        reportReplies.Clear();
        foreach (var (requestId, reply) in items)
        {
            reply(JsonSerializer.Serialize(new
            {
                type = "companionReportReadResult",
                requestId,
                ok = false,
                error = new { code = "WORK_DISCONNECTED", message = reason },
            }));
        }
    }

    internal void SendCompanionReportRead(string requestId, string reportRef, Action<string> reply)
    {
        int maxEventBytes = limits.GetProperty("handoff").GetProperty("maxEventBytes").GetInt32();
        if (!grants.Contains("work.handoff") || !grants.Contains("work.handoff.report") ||
            string.IsNullOrEmpty(reportRef))
        {
            reply(JsonSerializer.Serialize(new
            {
                type = "companionReportReadResult",
                requestId,
                ok = false,
                error = new { code = "REPORT_DISABLED", message = "工作结果主动汇报未授权或请求无效。" },
            }));
            return;
        }
        if (stopped || shutdown != null)
        {
            reply(JsonSerializer.Serialize(new
            {
                type = "companionReportReadResult",
                requestId,
                ok = false,
                error = new { code = "WORK_UNAVAILABLE", message = "工作台正在关闭，暂不可用。" },
            }));
            return;
        }
        if (disconnected)
        {
            reply(JsonSerializer.Serialize(new
            {
                type = "companionReportReadResult",
                requestId,
                ok = false,
                error = new { code = "WORK_DISCONNECTED", message = "工作台连接已断开，请先在工作台重连。" },
            }));
            return;
        }
        string line = JsonSerializer.Serialize(new
        {
            type = "companionReportRead",
            requestId,
            reportRef,
        });
        if (Encoding.UTF8.GetByteCount(line) > maxEventBytes)
        {
            reply(JsonSerializer.Serialize(new
            {
                type = "companionReportReadResult",
                requestId,
                ok = false,
                error = new { code = "FRAME_TOO_LARGE", message = "汇报读取请求过大。" },
            }));
            return;
        }
        if (worker == null)
        {
            try { StartWorker(); }
            catch (Exception error)
            {
                Fail(error);
                reply(JsonSerializer.Serialize(new
                {
                    type = "companionReportReadResult",
                    requestId,
                    ok = false,
                    error = new { code = "WORK_UNAVAILABLE", message = "无法启动本地工作台，请检查应用安装。" },
                }));
                return;
            }
        }
        if (reportReplies.ContainsKey(requestId)) return;
        reportReplies[requestId] = reply;
        Write(line);
    }

    private static object ScheduledUnavailable(string requestId) =>
        new { type = "scheduledWorkResult", requestId, ok = false, code = "WORK_UNAVAILABLE" };

    internal void SendScheduledWork(string id, string json, Action<object> reply)
    {
        if (stopped || shutdown != null || disconnected || !grants.Contains("companion.schedule") ||
            !grants.Contains("desktop.scheduled-tasks") || scheduledReplies.ContainsKey(id))
        {
            reply(ScheduledUnavailable(id));
            return;
        }
        if (worker == null)
        {
            try { StartWorker(); }
            catch (Exception error) { Fail(error); reply(ScheduledUnavailable(id)); return; }
        }
        scheduledReplies[id] = reply;
        Write(json);
    }

    internal void SendCompanionHandoff(string requestId, string op, JsonElement args, JsonElement? origin, Action<string> reply)
    {
        var handoff = limits.GetProperty("handoff");
        int maxBytes = handoff.GetProperty("maxFrameBytes").GetInt32();
        bool allowedOp = handoff.GetProperty("operations").EnumerateArray().Any(item => item.ValueEquals(op));
        if (!grants.Contains("work.handoff") || !allowedOp || args.ValueKind != JsonValueKind.Object)
        {
            reply(JsonSerializer.Serialize(new
            {
                type = "companionHandoffResult",
                requestId,
                ok = false,
                error = new { code = "HANDOFF_DISABLED", message = "桌宠访问工作台未授权或请求无效。" },
            }));
            return;
        }
        if (stopped || shutdown != null)
        {
            reply(JsonSerializer.Serialize(new
            {
                type = "companionHandoffResult",
                requestId,
                ok = false,
                error = new { code = "WORK_UNAVAILABLE", message = "工作台正在关闭，暂不可用。" },
            }));
            return;
        }
        if (disconnected)
        {
            reply(JsonSerializer.Serialize(new
            {
                type = "companionHandoffResult",
                requestId,
                ok = false,
                error = new { code = "WORK_DISCONNECTED", message = "工作台连接已断开，请先在工作台重连。" },
            }));
            return;
        }
        var payload = new Dictionary<string, object>
        {
            ["type"] = "companionHandoff",
            ["requestId"] = requestId,
            ["op"] = op,
            ["args"] = args.Clone(),
        };
        if (origin is { ValueKind: JsonValueKind.Object } validOrigin) payload["origin"] = validOrigin.Clone();
        string line = JsonSerializer.Serialize(payload);
        if (Encoding.UTF8.GetByteCount(line) > maxBytes)
        {
            reply(JsonSerializer.Serialize(new
            {
                type = "companionHandoffResult",
                requestId,
                ok = false,
                error = new { code = "FRAME_TOO_LARGE", message = "工作台请求过长，请缩短后重试。" },
            }));
            return;
        }
        if (worker == null)
        {
            try { StartWorker(); }
            catch (Exception error)
            {
                Fail(error);
                reply(JsonSerializer.Serialize(new
                {
                    type = "companionHandoffResult",
                    requestId,
                    ok = false,
                    error = new { code = "WORK_UNAVAILABLE", message = "无法启动本地工作台，请检查应用安装。" },
                }));
                return;
            }
        }
        if (handoffReplies.ContainsKey(requestId)) return;
        handoffReplies[requestId] = (op, reply);
        Write(line);
    }

    private static bool ValidMemoriesRequest(JsonElement message)
    {
        if (message.ValueKind != JsonValueKind.Object || message.EnumerateObject().Count() != 3 ||
            !message.TryGetProperty("input", out var input) || input.ValueKind != JsonValueKind.Object ||
            !input.TryGetProperty("action", out var actionValue) || actionValue.ValueKind != JsonValueKind.String)
            return false;
        string? action = actionValue.GetString();
        int count = input.EnumerateObject().Count();
        if (action is "status" or "reset" or "importHistory") return count == 1;
        if (action == "list") return count == 1 || (count == 2 && input.TryGetProperty("offset", out var offset) &&
            offset.ValueKind == JsonValueKind.Number && offset.TryGetInt32(out int start) && start >= 0);
        return action == "setSettings" && count == 2 &&
            input.TryGetProperty("useMemories", out var value) && value.ValueKind is JsonValueKind.True or JsonValueKind.False;
    }

    private static bool ValidAgentRolesRequest(JsonElement message)
    {
        if (message.ValueKind != JsonValueKind.Object || message.EnumerateObject().Count() != 3 ||
            !message.TryGetProperty("input", out var input) || input.ValueKind != JsonValueKind.Object ||
            !input.TryGetProperty("action", out var actionValue) || actionValue.ValueKind != JsonValueKind.String) return false;
        string? action = actionValue.GetString();
        int count = input.EnumerateObject().Count();
        if (action is "read" or "reset") return count == 1;
        if (action == "setMaxConcurrent") return count == 2 && input.TryGetProperty("maxConcurrent", out var concurrency) &&
            concurrency.ValueKind == JsonValueKind.Number && concurrency.TryGetInt32(out _);
        if (action == "delete") return count == 2 && input.TryGetProperty("id", out var id) && ValidRoleId(id);
        if (action != "save" || count != 2 || !input.TryGetProperty("role", out var role) || role.ValueKind != JsonValueKind.Object) return false;
        var allowed = new HashSet<string>(StringComparer.Ordinal) { "id", "title", "providerId", "model", "effort", "whenToUse", "avatarId" };
        int roleCount = role.EnumerateObject().Count();
        if (role.EnumerateObject().Any(property => !allowed.Contains(property.Name)) || (roleCount != 6 && roleCount != 7)) return false;
        bool Text(string name, int max, bool required = false) => role.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String &&
            value.GetString()!.Length <= max && (!required || value.GetString()!.Length > 0);
        if (role.TryGetProperty("avatarId", out var avatarId))
        {
            var avatars = new HashSet<string>(StringComparer.Ordinal) { "", "starfish", "headphones", "whale", "shell", "shark", "puffer" };
            if (avatarId.ValueKind != JsonValueKind.String || !avatars.Contains(avatarId.GetString()!)) return false;
        }
        if (!role.TryGetProperty("id", out var roleId) || !ValidRoleId(roleId) || !Text("title", 240, true) ||
            !Text("providerId", 128) || !Text("model", 512) || !Text("effort", 32) || !Text("whenToUse", 500)) return false;
        string provider = role.GetProperty("providerId").GetString()!;
        return provider.Length == 0 || System.Text.RegularExpressions.Regex.IsMatch(provider, @"\A[a-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?\z");
    }

    private static bool ValidRoleId(JsonElement value) => value.ValueKind == JsonValueKind.String &&
        System.Text.RegularExpressions.Regex.IsMatch(value.GetString()!, @"\A[a-z0-9][a-z0-9_-]{0,31}\z");

    private static bool ValidStorageRequest(JsonElement message)
    {
        if (message.ValueKind != JsonValueKind.Object || message.EnumerateObject().Count() != 3 ||
            !message.TryGetProperty("input", out var input) || input.ValueKind != JsonValueKind.Object ||
            !input.TryGetProperty("action", out var actionEl) || actionEl.ValueKind != JsonValueKind.String)
            return false;
        string? action = actionEl.GetString();
        int count = input.EnumerateObject().Count();
        if (action is "status" or "cancel" or "clearCache") return count == 1;
        if (action == "scan")
        {
            if (count == 1) return true;
            return count == 2 && input.TryGetProperty("force", out var forceEl) &&
                forceEl.ValueKind is JsonValueKind.True or JsonValueKind.False;
        }
        return false;
    }

    private bool ValidSpellId(JsonElement value) =>
        value.ValueKind == JsonValueKind.String &&
        value.GetString() is string id &&
        id.Length > 0 &&
        id.Length <= limits.GetProperty("maxRequestIdChars").GetInt32() &&
        id.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '.' or ':' or '-');

    private static bool ValidSpellUuid(JsonElement value) =>
        value.ValueKind == JsonValueKind.String &&
        value.GetString() is string s &&
        s.Length == 36 &&
        Guid.TryParseExact(s, "D", out var g) &&
        g.ToString("D") == s &&
        s[14] == '4' &&
        s[19] is '8' or '9' or 'a' or 'b';

    private static bool ValidSpellRevision(JsonElement value) =>
        value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out long rev) && rev >= 0 && rev <= 9007199254740991L;

    private static bool TrySpellCodePoints(JsonElement value, out int count)
    {
        count = 0;
        if (value.ValueKind != JsonValueKind.String) return false;
        string s = value.GetString()!;
        for (int i = 0; i < s.Length; i++)
        {
            char c = s[i];
            if (c == '\0') return false;
            if (char.IsHighSurrogate(c))
            {
                if (i + 1 >= s.Length || !char.IsLowSurrogate(s[++i])) return false;
            }
            else if (char.IsLowSurrogate(c)) return false;
            count++;
        }
        return true;
    }

    private bool ValidSpellsRequest(JsonElement message)
    {
        if (message.ValueKind != JsonValueKind.Object || message.EnumerateObject().Count() != 3 ||
            !message.TryGetProperty("input", out var input) || input.ValueKind != JsonValueKind.Object ||
            !input.TryGetProperty("action", out var actionEl) || actionEl.ValueKind != JsonValueKind.String)
            return false;
        var spellLimits = limits.GetProperty("composer").GetProperty("spells");
        int maxChars = spellLimits.GetProperty("maxChars").GetInt32();
        int maxHintChars = spellLimits.GetProperty("maxHintChars").GetInt32();
        int maxNameChars = spellLimits.GetProperty("maxNameChars").GetInt32();
        int maxFocusChars = spellLimits.GetProperty("maxFocusChars").GetInt32();
        string? action = actionEl.GetString();
        int count = input.EnumerateObject().Count();
        if (action == "list") return count == 1;
        if (action is "forget" or "restore")
        {
            return count == 3 &&
                input.TryGetProperty("id", out var idEl) && ValidSpellId(idEl) &&
                input.TryGetProperty("revision", out var revEl) && ValidSpellRevision(revEl);
        }
        if (action == "forge")
        {
            if (count is not (3 or 4)) return false;
            if (!input.TryGetProperty("threadId", out var threadEl) || !ValidSpellUuid(threadEl)) return false;
            if (!input.TryGetProperty("focus", out var focusEl) || !TrySpellCodePoints(focusEl, out int focusLen) || focusLen > maxFocusChars) return false;
            if (count == 4 && (!input.TryGetProperty("previous", out var prevEl) || !TrySpellCodePoints(prevEl, out int prevLen) || prevLen > maxChars)) return false;
            return true;
        }
        if (action != "save" || count is not (2 or 4)) return false;
        if (count == 4 && (!input.TryGetProperty("id", out var saveId) || !ValidSpellId(saveId) ||
            !input.TryGetProperty("revision", out var saveRev) || !ValidSpellRevision(saveRev))) return false;
        if (!input.TryGetProperty("spell", out var spell) || spell.ValueKind != JsonValueKind.Object || spell.EnumerateObject().Count() != 4)
            return false;
        if (!spell.TryGetProperty("cmd", out var cmdEl) || !TrySpellCodePoints(cmdEl, out _) ||
            cmdEl.GetString()!.Length > 2 * maxNameChars || cmdEl.GetString()!.Contains('/')) return false;
        if (!spell.TryGetProperty("hint", out var hintEl) || !TrySpellCodePoints(hintEl, out int hintLen) || hintLen > 2 * maxHintChars) return false;
        if (!spell.TryGetProperty("body", out var bodyEl) || !TrySpellCodePoints(bodyEl, out int bodyLen) || bodyLen > 2 * maxChars + 64) return false;
        return spell.TryGetProperty("category", out var catEl) && catEl.ValueKind == JsonValueKind.String &&
            catEl.GetString() is "debug" or "refactor" or "guard" or "ship" or "spark";
    }

    private string L(string zh, string en) => locale == "en" ? en : zh;

    private void ConfirmMemoryReset(string requestId, string json)
    {
        NativeProcess? child = worker;
        if (memoryResetRequest != null || !CanPromptSettings || child == null || !grants.Contains("work.memories"))
        {
            Reply(new { requestId, ok = false, cancelled = true });
            return;
        }
        memoryResetRequest = requestId;
        try
        {
            bool confirmed = !smoke && MessageBox.Show(Window.GetWindow(this),
                L("这会永久清空所有项目的工作台长期记忆。原始会话、角色设置和桌宠记忆会保留。",
                  "This permanently clears Workbench memories for all projects. Conversations, role settings and companion memories are kept."),
                L("重置全部工作台记忆？", "Reset all Workbench memories?"),
                MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No) == MessageBoxResult.Yes;
            bool current = confirmed && memoryResetRequest == requestId && child == worker && CanPromptSettings &&
                grants.Contains("work.memories");
            if (!current)
            {
                Reply(new { requestId, ok = false, cancelled = true });
                return;
            }
            var message = JsonNode.Parse(json)?.AsObject() ?? throw new JsonException();
            message["nativeConfirmedReset"] = true;
            Write(message.ToJsonString());
        }
        catch (Exception error) when (error is JsonException or InvalidOperationException)
        {
            Reply(new { requestId, ok = false, cancelled = true });
        }
        finally { memoryResetRequest = null; }
    }

    private void Receive(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (stopped || e.Source != Page || Browser.Source != Page) return;
        try
        {
            string json = e.WebMessageAsJson;
            if (json.Contains('\n') || json.Contains('\r')) return;
            var msg = JsonSerializer.Deserialize<JsonElement>(json);
            var type = msg.GetProperty("type").GetString();
            // These channels have their own WebMessageReceived handlers and IDs.
            if (type is "appearance" or "welcome") return;
            if (type == "browserTarget")
            {
                if (msg.TryGetProperty("id", out var id) && id.GetString() is string key &&
                    targets.TryGetValue(key, out var target)) target.TrySetResult(msg.GetProperty("state"));
                return;
            }
            if (type == "scheduledWorkRunOpened")
            {
                if (msg.TryGetProperty("requestId", out var jIdEl) && jIdEl.GetString() is string jId &&
                    pendingScheduledJumps.Remove(jId, out var pendingJump))
                {
                    bool ok = msg.TryGetProperty("ok", out var okEl) && okEl.ValueKind == JsonValueKind.True;
                    string? reason = msg.TryGetProperty("reason", out var rEl) && rEl.ValueKind == JsonValueKind.String ? rEl.GetString() : null;
                    pendingJump.TrySetResult((ok, reason));
                }
                return;
            }
            if (type == "openCompanion") { if (!overlayMode) Dispatcher.InvokeAsync(companion); return; }
            if (type == "openScheduledTasks") { if (!overlayMode && scheduledTasks != null) Dispatcher.InvokeAsync(scheduledTasks); return; }
            if (type == "loaded") { ready.TrySetResult(); return; }
            if (type == "pageError" && smoke)
            {
                var error = new InvalidDataException("工作台脚本异常 " + msg.GetProperty("message").GetString());
                pageError = error;
                Console.WriteLine(error.Message);
                ready.TrySetException(error);
                return;
            }
            if (type is "flushed" or "flushFailed") { flushed?.TrySetResult(type == "flushed"); return; }
            var requestId = msg.GetProperty("requestId").GetString();
            if (string.IsNullOrEmpty(requestId) || requestId.Length > limits.GetProperty("maxRequestIdChars").GetInt32()
                || requestId.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('-' or '_' or ':' or '.'))) return;
            if (overlayMode && !IsOverlaySettingsCommand(type))
            {
                Reply(new { requestId, ok = false, error = "请在工作台前台操作。" });
                return;
            }
            if ((type == "memories" && !ValidMemoriesRequest(msg)) ||
                (type == "agentRoles" && !ValidAgentRolesRequest(msg)))
            {
                Reply(new { requestId, ok = false, error = type == "agentRoles" ? "子智能体分工请求无效。" : "工作台记忆请求无效。" });
                return;
            }
            if (type == "storage" && !ValidStorageRequest(msg))
            {
                Reply(new { requestId, ok = false, error = "存储空间请求无效。" });
                return;
            }
            if (type == "spells")
            {
                if (!ValidSpellsRequest(msg))
                {
                    Reply(new { requestId, ok = false, error = "咒语请求无效。" });
                    return;
                }
                if (overlayMode && msg.GetProperty("input").GetProperty("action").GetString() == "forge")
                {
                    Reply(new { requestId, ok = false, error = "请在工作台前台操作。" });
                    return;
                }
            }
            if (type == "dictation" && grants.Contains("work.dictation"))
            {
                Dispatcher.InvokeAsync(() => Dictate(requestId, msg.GetProperty("input")));
                return;
            }
            if (type == "terminal" && grants.Contains("work.terminal"))
            {
                var input = msg.GetProperty("input");
                Dispatcher.InvokeAsync(() => TerminalRequest(requestId, input));
                return;
            }
            if (type == "attachment" && grants.Contains("work.attachments"))
            {
                var input = msg.GetProperty("input");
                Dispatcher.InvokeAsync(() => HandleAttachment(requestId, input));
                return;
            }
            if (type == "companionSettings" && connections != null)
            {
                _ = RequestCompanionSettingsAsync(requestId, msg.GetProperty("input"));
                return;
            }
            if (type is "mcp" or "cua" && connections != null && grants.Contains("work." + type))
            {
                _ = RequestConnectionAsync(type, requestId, msg.GetProperty("input"));
                return;
            }
            if (type == "local" && (grants.Contains("work.files") || grants.Contains("work.details") || grants.Contains("work.browser")))
            {
                Dispatcher.InvokeAsync(() => LocalRequest(requestId, msg.GetProperty("input")));
                return;
            }
            if (type == "visual" && grants.Contains("work.visual"))
            {
                VisualRequest(requestId, msg.GetProperty("input"));
                return;
            }
            if (Encoding.UTF8.GetByteCount(json) > limits.GetProperty("maxRequestBytes").GetInt32())
            {
                Reply(new { requestId, ok = false, error = "请求过大，请缩短内容后重试。" });
                return;
            }
            // A manual reconnect only fetches current state. Never replay a
            // pending turn, provider change or destructive action.
            if (disconnected && type == "snapshot" && shutdown == null)
            {
                try { StartWorker(); }
                catch (Exception error) { Fail(error); return; }
            }
            if (disconnected || worker == null) return;
            if (type == "chooseProject")
            {
                Dispatcher.InvokeAsync(() => PickFolder(requestId));
                return;
            }
            if (type == "browser" && browser != null)
            {
                _ = browser.HandleAsync(msg.Clone());
                return;
            }
            bool allowed = type switch
            {
                "quickDecision" => grants.Contains("work.browser.automation") && shutdown == null && msg.TryGetProperty("action", out var op) &&
                    op.ValueKind == JsonValueKind.String && (op.GetString() == "status" || CanPromptSettings),
                "startTurn" or "followUp" or "retryTurn" => shutdown == null && (grants.Contains("connections.models") || limits.GetProperty("providers").EnumerateArray().Any(p => grants.Contains(p.GetString()))),
                "stopBackground" => grants.Contains("work.background"),
                "memories" => msg.GetProperty("input").GetProperty("action").GetString() == "status" || grants.Contains("work.memories"),
                "agentRoles" => msg.GetProperty("input").GetProperty("action").GetString() == "read" || CanPromptSettings,
                "spells" => shutdown == null && (msg.GetProperty("input").GetProperty("action").GetString() == "list" || CanPromptSettings),
                "storage" => shutdown == null && (msg.GetProperty("input").GetProperty("action").GetString() != "clearCache" || CanPromptSettings),
                "setNotice" => grants.Contains("work.notice"),
                "issues" => grants.Contains("work.issues"),
                "suggestFiles" => grants.Contains("work.attachments"),
                "listFiles" or "readFile" => grants.Contains("work.files"),
                "loadRefs" or "listWorktrees" or "cleanWorktrees" or "setWorkspace" or "switchBranch" or "threadDetails" or "gitPreview" => grants.Contains("work.details"),
                _ => limits.GetProperty("commands").EnumerateArray().Any(item => item.ValueEquals(type)),
            };
            if (!allowed)
            {
                Reply(new { requestId, ok = false, error = "Windows 尚未启用此项能力。" });
                return;
            }
            if (type is "removeProject" or "deleteThread")
            {
                Dispatcher.InvokeAsync(() => ConfirmRemoval(type, requestId, json));
                return;
            }
            if (type == "memories" && msg.GetProperty("input").GetProperty("action").GetString() == "reset")
            {
                Dispatcher.InvokeAsync(() => ConfirmMemoryReset(requestId, json));
                return;
            }
            if (type is "startTurn" or "retryTurn" or "followUp") starting.Add(requestId);
            Write(json);
        }
        catch (Exception error) when (error is InvalidOperationException or JsonException or KeyNotFoundException)
        { if (smoke) Console.WriteLine(error); }
    }

    // Windows redirected pipes can block while the child drains a large
    // state update in the opposite direction. The dispatcher must remain
    // free to consume stdout. A single background writer preserves framing
    // and order, including chunked replies from several tabs at once.
    private async Task WriteToWorkerAsync(NativeProcess child, ChannelReader<string> messages)
    {
        try
        {
            await Task.Run(async () =>
            {
                var input = child.Process.StandardInput;
                await foreach (string line in messages.ReadAllAsync().ConfigureAwait(false))
                    input.WriteLine(line);
                input.Close();
            });
        }
        catch (Exception error) when (error is IOException or InvalidOperationException)
        {
            if (worker == child) Fail(error);
        }
    }

    private void Write(string json)
    {
        if (!stopped && !disconnected && outgoing?.Writer.TryWrite(json) != true)
            Fail(new IOException("工作进程输入已关闭。"));
    }

    private bool CanPromptSettings => !stopped && shutdown == null && !disconnected && IsVisible && view.CoreWebView2?.Source == Page;
    private bool CanPrompt => !overlayMode && CanPromptSettings;

    private void ConfirmRemoval(string type, string requestId, string json)
    {
        var question = type == "removeProject" ? "移除此项目及其本地会话记录？项目目录会保留。" : "删除这条会话及其本地记录？";
        if (!smoke && CanPrompt && MessageBox.Show(Window.GetWindow(this), question, "大肥鱼",
            MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No) == MessageBoxResult.Yes && CanPrompt)
            Write(json);
        else Reply(new { requestId, ok = false, cancelled = true });
    }

    private void PickFolder(string requestId)
    {
        if (!CanPrompt) { Reply(new { requestId, ok = false, cancelled = true }); return; }
        string path;
        if (smoke)
        {
            // The smoke profile is disposable. Never select a real folder in this mode.
            path = Directory.CreateDirectory(Path.Join(home, "示例 项目")).FullName;
            File.WriteAllText(Path.Join(path, "示例.md"), "<script>throw 1</script>");
        }
        else
        {
            var picker = new OpenFolderDialog { Title = "选择工作项目", Multiselect = false };
            bool accepted = picker.ShowDialog(Window.GetWindow(this)) == true;
            if (!accepted || !CanPrompt)
            {
                Reply(new { requestId, ok = false, cancelled = true });
                return;
            }
            path = picker.FolderName;
        }
        Write(JsonSerializer.Serialize(new { type = "openProject", requestId, path }));
    }

    public Task ShutdownAsync()
    {
        if (shutdown?.IsFaulted == true) shutdown = null;
        return shutdown ??= StopAsync();
    }

    private async Task StopAsync()
    {
        await Task.Yield();
        if (ready.Task.IsCompletedSuccessfully && !disconnected && view.CoreWebView2?.Source == Page)
        {
            flushed = new(TaskCreationOptions.RunContinuationsAsynchronously);
            Reply(new { type = "flush" });
            if (!await flushed.Task.WaitAsync(TimeSpan.FromMilliseconds(timeout)))
                throw new IOException("工作台未能确认退出前状态。");
        }
        stopped = true;
        FailAllHandoffs("工作台已关闭，未能完成请求。");
        FailAllReportReads("工作台已关闭，未能完成请求。");
        if (worker == null) return;
        try
        {
            outgoing?.Writer.TryComplete();
            await writer.WaitAsync(TimeSpan.FromMilliseconds(timeout));
            await worker.Process.WaitForExitAsync().WaitAsync(TimeSpan.FromMilliseconds(timeout));
        }
        catch (Exception error) when (error is TimeoutException or IOException or InvalidOperationException) { }
        finally { worker.Dispose(); worker = null; }
    }

    private async Task VerifyAsync(string condition)
    {
        for (int i = 0; i < 100; i++)
        {
            await Task.Delay(100);
            if (await Browser.ExecuteScriptAsync(condition) == "true") return;
        }
        var detail = await Browser.ExecuteScriptAsync("document.body.innerText.slice(0,1000)");
        throw new InvalidDataException("工作台检查失败 " + condition + detail);
    }

    public async Task SmokeColdSwitchAsync(Panel panel, string initialSurface)
    {
        if (!smoke) throw new InvalidOperationException();
        await ready.Task.WaitAsync(TimeSpan.FromSeconds(30));
        for (int i = 0; !panel.ShowsWorkspace(this) && i < 200; i++) await Task.Delay(50);
        if (!panel.ShowsWorkspace(this)) throw new InvalidDataException("Workbench did not become visible.");
        await VerifyAsync("(() => { const c = document.getElementById('cf-launch-curtain'), cv = c?.shadowRoot?.querySelector('canvas.surf.painted'); return !!cv && cv.width > 0 && cv.height > 0; })()");
        await VerifyAsync("!document.getElementById('cf-launch-curtain') && document.documentElement.dataset.workLaunch === 'ready' && !document.querySelector('.workspace')?.inert");
        Console.WriteLine($"ColdStart({initialSurface}) surf painted and exited OK");
        await Browser.ExecuteScriptAsync("document.querySelector('#startScratch').click()");
        await VerifyAsync("!document.querySelector('#draftHeading').hidden && !!document.querySelector('#draftProject').value");
        await VerifyAsync("""
            (() => {
              const el = document.querySelector('#draft');
              if (!el || el.disabled || el.getBoundingClientRect().width <= 0) return false;
              el.focus();
              const card = el.closest('.cf-card'), s = getComputedStyle(el);
              const clean = document.activeElement === el && s.outlineStyle === 'none' && parseFloat(s.outlineWidth) === 0 &&
                ['Top','Right','Bottom','Left'].every(k => parseFloat(s['border' + k + 'Width']) === 0) &&
                !!card && card.matches(':focus-within') && getComputedStyle(card).boxShadow !== 'none';
              if (!clean) return false;
              el.value = 'work-cold-switch'; el.dispatchEvent(new Event('input', { bubbles: true }));
              window.__cfCurtainSeen = 0;
              window.__cfCurtainObs?.disconnect();
              window.__cfCurtainObs = new MutationObserver(() => {
                if (document.getElementById('cf-launch-curtain')) window.__cfCurtainSeen++;
              });
              window.__cfCurtainObs.observe(document.body, { childList: true });
              return el.value === 'work-cold-switch';
            })()
            """);
        await Browser.ExecuteScriptAsync("document.querySelector('#companion').click()");
        await panel.VerifyCompanionColdAsync(initialSurface == "companion");
        for (int i = 0; !panel.ShowsWorkspace(this) && i < 200; i++) await Task.Delay(50);
        if (!panel.ShowsWorkspace(this)) throw new InvalidDataException("Workbench did not reappear after companion switch.");
        await Task.Delay(400);
        if (await Browser.ExecuteScriptAsync("window.__cfCurtainSeen === 0 && !document.getElementById('cf-launch-curtain') && document.querySelector('#draft').value === 'work-cold-switch'") != "true")
            throw new InvalidDataException("Workbench replayed loading curtain or lost draft on return.");
        Console.WriteLine($"ColdStart({initialSurface}) round-trip OK (no replay, drafts intact)");
    }

    public async Task SmokeAsync(Panel panel)
    {
        await ready.Task.WaitAsync(TimeSpan.FromSeconds(30));
        await VerifyAsync("['findThread','choose','new','settings','showFiles','showBrowser','modelPicker','draft'].every(id=>document.getElementById(id))");
        await VerifyAsync("!document.querySelector('#startScratch').hidden && !document.querySelector('#start').hidden");
        await Browser.ExecuteScriptAsync("document.querySelector('#startScratch').click()");
        await VerifyAsync("!document.querySelector('#draftHeading').hidden && !!document.querySelector('#draftProject').value");
        await Browser.ExecuteScriptAsync("const t=document.querySelector('#draft');t.value='整理项目中的待办事项';t.dispatchEvent(new Event('input',{bubbles:true}))");
        await VerifyAsync("!document.querySelector('#save') && !document.querySelector('#saveStatus').textContent && JSON.parse(localStorage.selection).threadId === null");
        await Browser.ExecuteScriptAsync("document.querySelector('#companion').click()");
        await panel.ReturnToWorkspaceAsync();
        await VerifyAsync("document.querySelector('#draft').value === '整理项目中的待办事项'");
        // Exercise both pipe directions at once. Unknown browser result IDs
        // are ignored by the broker, just like a late reply after cancellation.
        var largeReply = JsonSerializer.Serialize(new { type = "browserResult", id = "smoke-late", data = new string('A', 32768) });
        for (int i = 0; i < 32; i++)
        {
            Write(JsonSerializer.Serialize(new { type = "snapshot", requestId = Guid.NewGuid().ToString() }));
            Write(largeReply);
        }
        await VerifyAsync("document.querySelector('#draft').value === '整理项目中的待办事项'");
        Console.WriteLine("Concurrent workspace updates and large browser replies OK");
        await VerifyAsync("document.querySelectorAll('#modelGroups [data-cli]').length === 5 && !!document.querySelector('#modelGroups [data-cli=codex]')");
        await Browser.ExecuteScriptAsync("document.querySelector('#choose').click();document.querySelector('#addProject').click()");
        await VerifyAsync("document.querySelector('#projectName').textContent.includes('示例 项目')");
        await VerifyAsync("!document.querySelector('#projects').textContent.includes('整理项目中的待办事项') && !document.querySelector('#projects .draft-row')");
        await Browser.ExecuteScriptAsync("document.querySelector('#settings').click();document.querySelector('[data-setting=providers]').click()");
        await VerifyAsync("!!document.querySelector('.pr-refresh:enabled') && !document.querySelector('.pr-account .pr-actions button:disabled')");
        await VerifyAsync("document.querySelector('.tg [role=combobox][aria-label=记忆整理模型]')?.textContent.includes('自动 · 本机默认模型') && !document.querySelector('.tg [aria-label=测试记忆整理]')");
        Console.WriteLine("Memory generator uses the local CLI default when unconfigured OK");
        await Browser.ExecuteScriptAsync("document.querySelector('.pr-new').click()");
        await VerifyAsync("document.querySelectorAll('.pr-add button[aria-pressed]').length === 5 && !!document.querySelector('.pr-add input[name=name]:enabled') && !!document.querySelector('.pr-add input[name=path]')");
        await VerifyAsync("!!window.webkit?.messageHandlers?.fishAppearance && !!window.webkit.messageHandlers.workDictation && !document.querySelector('#dictate').hidden");
        await VerifyAsync("!!window.fishApplyAppearance");
        await VerifyAsync("document.querySelector('[data-panel=appearance]').dataset.available === 'true'");
        await Browser.ExecuteScriptAsync("document.querySelector('[data-setting=appearance]').click()");
        await VerifyAsync("!!document.querySelector('[data-panel=appearance]').shadowRoot?.querySelector('[data-skin=dafeiyu-armor] .whole')");
        await Browser.ExecuteScriptAsync("""
            const skins = document.querySelector('[data-panel=appearance]').shadowRoot
            skins.querySelectorAll('.mode')[2].click()
            """);
        await VerifyAsync("document.documentElement.dataset.fish === 'dark'");
        await Browser.ExecuteScriptAsync("skins.querySelector('[data-skin=dafeiyu-armor] .whole').click()");
        await VerifyAsync("document.documentElement.style.getPropertyValue('--fish-image').includes('dafeiyu-armor')");
        await Browser.ExecuteScriptAsync("""
            const assetTest = new Image()
            assetTest.src = document.documentElement.style.getPropertyValue('--fish-image').split('"')[1]
            window.webkit.messageHandlers.fishAppearance.postMessage({action:'load'}).then(x => window.testSkin = x.state)
            """);
        await VerifyAsync("assetTest.naturalWidth > 0 && window.testSkin?.dark === 'dafeiyu-armor' && testSkin.mode === 'dark'");
        Console.WriteLine("Appearance settings, local assets and persistence OK");
        await Browser.ExecuteScriptAsync("document.querySelector('[data-setting=mcp]').click()");
        await VerifyAsync("document.querySelector('[data-panel=mcp] .mc-meta')?.textContent.includes('仅对工作台会话生效')");
        Console.WriteLine("MCP settings and work scope OK");
        await Browser.ExecuteScriptAsync("document.querySelector('[data-setting=memories]').click()");
        await VerifyAsync("!!document.querySelector('.memory-toggle input:enabled:checked') && !!document.querySelector('.memory-plugin-state[data-enabled=true]')");
        await Browser.ExecuteScriptAsync("document.querySelector('.memory-view').click()");
        await VerifyAsync("document.querySelector('.memory-list-message')?.textContent === '还没有保存的记忆'");
        await Browser.ExecuteScriptAsync("document.querySelector('.memory-toolbar .tool-icon').click()");
        await VerifyAsync("!!document.querySelector('.memory-toggle input:enabled:checked') && !document.querySelector('.memory-list')");
        Console.WriteLine("Workbench saved memory list and return OK");
        await Browser.ExecuteScriptAsync("document.querySelector('.memory-toggle input').click()");
        await VerifyAsync("!!document.querySelector('.memory-toggle input:enabled:not(:checked)') && !!document.querySelector('.memory-view:disabled') && !!document.querySelector('.memory-plugin-state[data-enabled=false]')");
        await Browser.ExecuteScriptAsync("document.querySelector('.memory-toggle input').click()");
        await VerifyAsync("!!document.querySelector('.memory-toggle input:enabled:checked') && !!document.querySelector('.memory-plugin-state[data-enabled=true]') && !document.querySelector('.memory-error')");
        Console.WriteLine("Workbench memory default, pause and resume OK");
        await Browser.ExecuteScriptAsync("document.querySelector('#workSettings').close()");
        await Browser.ExecuteScriptAsync("document.dispatchEvent(new KeyboardEvent('keydown',{key:'n',code:'KeyN',ctrlKey:true,bubbles:true,cancelable:true}))");
        await VerifyAsync("document.querySelector('#newThreadPicker').open");
        await Browser.ExecuteScriptAsync("document.querySelector('#newThreadPicker').close()");
        await VerifyAsync("document.querySelector('#draft').value === ''");
        await SmokeAttachments();
        await Browser.ExecuteScriptAsync("document.querySelector('#showFiles').click()");
        await VerifyAsync("!!document.querySelector('#inspectorBody .file-tree-row>button')");
        await Browser.ExecuteScriptAsync("document.querySelector('#inspectorBody .file-tree-row>button').click()");
        await VerifyAsync("document.querySelector('#inspectorBody .preview-body')?.textContent.includes('throw 1') && !document.querySelector('#inspectorBody script')");
        Console.WriteLine("Workspace navigation, draft, project and inline file preview OK");
        await SmokeDocuments();
        await SmokeVisuals();
        await SmokeTerminal();
    }

    public async Task SmokeReconnectAndBrowserAsync()
    {
        if (browser != null)
        {
            await Browser.ExecuteScriptAsync("document.querySelector('#showBrowser').click()");
            await VerifyAsync("!!document.querySelector('#inspector .web-address input')");
        }
        await Browser.ExecuteScriptAsync("document.querySelector('#issueList [aria-label=新建议题]').click()");
        await VerifyAsync("!!document.querySelector('dialog[open] input[aria-label=议题名称]')");
        await Browser.ExecuteScriptAsync("const n=document.querySelector('dialog[open] input[aria-label=议题名称]');n.value='界面验证';n.form.requestSubmit()");
        await VerifyAsync("!document.querySelector('#issuePage').hidden && document.querySelector('#issueList').innerText.includes('界面验证')");
        outgoing!.Writer.TryComplete();
        await writer.WaitAsync(TimeSpan.FromMilliseconds(timeout));
        await VerifyAsync("!document.querySelector('#reconnect').hidden");
        await Browser.ExecuteScriptAsync("document.querySelector('#reconnect').click()");
        await VerifyAsync("document.querySelector('#reconnect').hidden && document.querySelector('#issueList').innerText.includes('界面验证')");
        if (browser != null) await browser.SmokeAsync(SmokeBrowserCommands);
        if (pageError != null) throw pageError;
        Console.WriteLine("Workspace issues, reconnect and companion round trip OK");
    }
}
