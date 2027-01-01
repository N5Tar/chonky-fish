using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Media;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace ChonkyFish;

internal sealed class Panel : Window
{
    private readonly System.Windows.Controls.Grid pages = new();
    private readonly WebView2 view = new();
    private readonly Welcome.PreStage? preStage;
    private DispatcherTimer? handoffTimer;
    private Workspace? workspace;
    private readonly Companion host;
    private readonly Action<string?> work;
    private readonly Action<string?>? openSettings;
    private readonly Func<string, string, string, Task<(bool Ok, string? Reason)>>? openWorkRun;
    private Appearance? appearance;
    private Welcome? welcome;
    private readonly CompanionVoice companionVoice;
    private readonly bool smoke;
    private bool initialized, preStageShown, workLoadNotified, workPreStageRetired;
    internal bool ClosedDuringStartup { get; private set; }
    private bool pending;
    private bool exiting;
    private bool trusted;
    private long scheduledTasksGeneration;
    private readonly Dictionary<string, long> pendingScheduledTasks = new();
    private bool companionLoaded;
    private bool workspaceLoaded;
    private bool showingWorkspace;
    private string? pendingOverlaySection;
    private int overlayRequest;
    private CoreWebView2 Browser => view.CoreWebView2;
    private string DefaultView => host.Pages.ContainsKey("chat") ? "chat" : host.Pages.ContainsKey("home") ? "home" : "plugins";

    private string L(string zh, string en) => host.IsEnglish ? en : zh;

    public void ApplyLocale(string source)
    {
        Title = workspace is { IsVisible: true } ? L("工作台 · 大肥鱼", "Workbench · ChonkyFish") : L("大肥鱼", "ChonkyFish");
        if (source == "work" && view.CoreWebView2 != null && !string.IsNullOrEmpty(Browser.Source)) Browser.Reload();
    }

    public Panel(string home, Companion host, Action<string?> work, Appearance? appearance, Welcome? welcome = null, bool smoke = false, bool forcePreStage = false, Action<string?>? openSettings = null, Func<string, string, string, Task<(bool Ok, string? Reason)>>? openWorkRun = null)
    {
        this.host = host;
        this.work = work;
        this.openSettings = openSettings;
        this.openWorkRun = openWorkRun;
        this.appearance = appearance;
        this.welcome = welcome;
        this.smoke = smoke;
        companionVoice = new CompanionVoice(
            Dispatcher,
            () => view.CoreWebView2,
            () => !exiting && view.IsVisible && trusted && host.Running && host.Activated.Contains("companion.voice") && Is("chat", Browser.Source),
            SpeakerProfile.ForHome(home));
        Title = L("大肥鱼", "ChonkyFish");
        Width = Math.Min(1160, SystemParameters.WorkArea.Width * .88);
        Height = Math.Min(810, SystemParameters.WorkArea.Height * .88);
        MinWidth = 720;
        MinHeight = 520;
        Background = new SolidColorBrush(Color.FromRgb(243, 249, 255));
        WindowStartupLocation = WindowStartupLocation.CenterScreen;
        if (smoke) { ShowActivated = false; ShowInTaskbar = false; Opacity = 0; }
        if (!smoke || forcePreStage)
        {
            preStage = Welcome.CreatePreStage(host.Config.Welcome, host.IsEnglish);
            pages.Children.Add(preStage);
            view.Visibility = Visibility.Hidden;
        }
        view.IsVisibleChanged += (_, _) => { if (!view.IsVisible) companionVoice.Stop(); };
        Content = pages;
        Closing += (_, e) =>
        {
            if (exiting) return;
            if (preStageShown && !companionLoaded && !workspaceLoaded)
            {
                ClosedDuringStartup = true;
                StopHandoff(false);
            }
            e.Cancel = true;
            Hide();
        };
        Closed += (_, _) =>
        {
            StopHandoff(true);
            CancelPendingScheduledTasks(false);
            companionVoice.Dispose();
            host.PluginResult -= PluginResult;
            host.ScheduledTasksResult -= OnScheduledTasksResult;
            host.Disconnected -= OnHostDisconnected;
            view.Dispose();
        };
    }

    // Pure display phase before PORT: never touches user data or WebView2 userDataFolder.
    public void ShowPreStage()
    {
        if (exiting || preStage == null || workPreStageRetired) return;
        preStageShown = true;
        if (!IsVisible) Show();
        preStage.Start();
    }

    public async Task Initialize(string dataDirectory, bool verifyPages, bool deferInitialNavigate = false,
        Appearance? runtimeAppearance = null, Welcome? runtimeWelcome = null)
    {
        if (initialized || exiting) return;
        initialized = true;
        appearance = runtimeAppearance ?? appearance;
        welcome = runtimeWelcome ?? welcome;
        welcome?.BindWorkPreStage(
            () => showingWorkspace && !workPreStageRetired && preStage != null ? preStage.ConsumeElapsedMs() : 0,
            requireLoaded =>
            {
                if (exiting || !showingWorkspace || workspace == null || workPreStageRetired) return false;
                if (requireLoaded) workLoadNotified = true;
                if (!requireLoaded || workspaceLoaded) StopHandoff(true, true);
                return true;
            });
        if (!pages.Children.Contains(view)) pages.Children.Add(view);
        if (!preStageShown && !IsVisible) Show();
        var environment = await Appearance.Environment(dataDirectory, host.Origin, appearance);
        await view.EnsureCoreWebView2Async(environment);
        if (smoke) Program.TrackBrowser(environment);
        Browser.Settings.AreHostObjectsAllowed = false;
        Browser.Settings.AreDevToolsEnabled = false;
        Browser.Settings.IsPasswordAutosaveEnabled = false;
        Browser.Settings.IsGeneralAutofillEnabled = false;
        Browser.Settings.IsStatusBarEnabled = false;
        Browser.NavigationStarting += (_, e) =>
        {
            e.Cancel = !Allowed(e.Uri);
            if (!e.Cancel)
            {
                trusted = false;
                CancelPendingScheduledTasks(false);
                companionVoice.Stop();
            }
        };
        Browser.NavigationCompleted += (_, e) =>
        {
            trusted = e.IsSuccess && Allowed(Browser.Source);
            if (!verifyPages && trusted) companionLoaded = true;
            if (!verifyPages && !showingWorkspace && (trusted || (!e.IsSuccess && e.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled)))
            {
                StopHandoff(true);
                view.Visibility = Visibility.Visible;
                if (trusted && IsActive) view.Focus();
            }
        };
        Browser.FrameNavigationStarting += (_, e) => e.Cancel = true;
        Browser.NewWindowRequested += (_, e) => e.Handled = true;
        Browser.PermissionRequested += (_, e) =>
        {
            // Only the chat surface can ask the user for a microphone. The
            // platform's dialog still decides whether to grant access.
            if (e.PermissionKind != CoreWebView2PermissionKind.Microphone || !trusted ||
                !host.Activated.Contains("companion.voice") || !Is("chat", Browser.Source) ||
                !e.Uri.StartsWith(host.Origin + "/", StringComparison.Ordinal))
                e.State = CoreWebView2PermissionState.Deny;
        };
        var allowedPages = host.Pages.Values.ToArray();
        if (appearance != null) await appearance.Attach(view, environment, allowedPages);
        if (welcome != null) await welcome.Attach(view, allowedPages, "companion");
        Browser.WebMessageReceived += OnMessage;
        host.PluginResult += PluginResult;
        host.ScheduledTasksResult += OnScheduledTasksResult;
        host.Disconnected += OnHostDisconnected;
        if (verifyPages) await VerifyPages();
        else if (!deferInitialNavigate) Browser.Navigate(host.Pages[DefaultView]);
    }

    private void EnsureWorkspaceAttached(Workspace page)
    {
        if (workspace != null) return;
        workspace = page;
        page.PageReady += () =>
        {
            workspaceLoaded = true;
            if (exiting || workspace != page) return;
            if (showingWorkspace)
            {
                if (preStage == null || !preStage.IsAnimating || workPreStageRetired || workLoadNotified)
                    StopHandoff(true, true);
                else if (handoffTimer == null)
                {
                    var ms = host.Config.Welcome.HandoffMs > 0 ? host.Config.Welcome.HandoffMs : 500;
                    handoffTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(ms) };
                    handoffTimer.Tick += (_, _) => StopHandoff(true, true);
                    handoffTimer.Start();
                }
            }
            else if (pendingOverlaySection != null)
            {
                var target = pendingOverlaySection;
                pendingOverlaySection = null;
                _ = RevealSettingsOverlayAsync(page, target);
            }
        };
        page.PageFailed += () => { if (!exiting && workspace == page && showingWorkspace) StopHandoff(true); };
        page.Visibility = Visibility.Hidden;
        pages.Children.Add(page);
    }

    private async Task RevealSettingsOverlayAsync(Workspace page, string section)
    {
        int token = ++overlayRequest;
        await page.SetOverlayMode(true, section);
        if (exiting || workspace != page || showingWorkspace || !page.IsOverlayMode || token != overlayRequest) return;
        page.Visibility = Visibility.Visible;
        if (IsActive) page.FocusPage();
    }

    public void ShowWorkspace(Workspace page)
    {
        if (exiting) return;
        pendingOverlaySection = null;
        ++overlayRequest;
        showingWorkspace = true;
        EnsureWorkspaceAttached(page);
        if (page.IsOverlayMode) _ = page.SetOverlayMode(false);
        welcome?.RecordSurface("work");
        if (preStage == null || workspaceLoaded) StopHandoff(true, true);
        else
        {
            view.Visibility = Visibility.Hidden;
            preStage.Visibility = Visibility.Visible;
            if (!workPreStageRetired && !exiting) preStage.Start();
        }
        Title = L("工作台 · 大肥鱼", "Workbench · ChonkyFish");
        Open();
    }

    public void AttachWorkspaceHidden(Workspace page)
    {
        if (exiting) return;
        EnsureWorkspaceAttached(page);
    }

    public void ShowSettingsOverlay(Workspace page, string? section = null)
    {
        if (exiting || showingWorkspace) return;
        pendingOverlaySection = section ?? "";
        EnsureWorkspaceAttached(page);
        view.Visibility = Visibility.Visible;
        // Keep the workspace hidden until overlay CSS/dialog state is applied to prevent flashing.
        if (!workspaceLoaded)
        {
            page.Visibility = Visibility.Hidden;
            return;
        }
        var target = pendingOverlaySection;
        pendingOverlaySection = null;
        _ = RevealSettingsOverlayAsync(page, target);
    }

    public void CloseSettingsOverlay()
    {
        pendingOverlaySection = null;
        ++overlayRequest;
        if (exiting || showingWorkspace || workspace == null || !workspace.IsOverlayMode) return;
        _ = workspace.SetOverlayMode(false);
        workspace.Visibility = Visibility.Hidden;
        view.Visibility = Visibility.Visible;
        if (IsActive)
        {
            view.Focus();
            _ = Browser.ExecuteScriptAsync("globalThis.__cfFocusSettingsEntry?.()");
        }
    }

    public void ShowCompanion()
    {
        welcome?.RecordSurface("companion");
        string source = view.CoreWebView2?.Source ?? "";
        string? target = host.Pages.ContainsKey("chat") && !Is("chat", source) ? "chat" : null;
        Open(target, true);
    }

    public void ShowScheduledTasks()
    {
        welcome?.RecordSurface("companion");
        Open(host.Config.ScheduledTasks.View, true);
    }

    public void Open(string? target = null, bool companion = false)
    {
        if (exiting) return;
        if (target != null || companion)
        {
            pendingOverlaySection = null;
            ++overlayRequest;
            showingWorkspace = false;
            StopHandoff(preStage == null || companionLoaded);
            if (workspace != null)
            {
                if (workspace.IsOverlayMode) _ = workspace.SetOverlayMode(false);
                workspace.Visibility = Visibility.Hidden;
            }
            // Deferred WebView2 navigation starts at about:blank, not an empty URL.
            string source = view.CoreWebView2?.Source ?? "";
            string? navTarget = target ?? (!Allowed(source) ? DefaultView : null);
            if (navTarget != null && view.CoreWebView2 != null && host.Pages.TryGetValue(navTarget, out var url) && source != url)
                Browser.Navigate(url);
            if (preStage == null || companionLoaded) view.Visibility = Visibility.Visible;
            else { view.Visibility = Visibility.Hidden; preStage.Visibility = Visibility.Visible; }
            Title = L("大肥鱼", "ChonkyFish");
        }
        if (!IsVisible) Show();
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
        if (ShowActivated) Activate();
        if (workspace is { IsVisible: true }) workspace.FocusPage();
        else if (view.IsVisible) view.Focus();
    }

    internal bool IsDeferredSource => smoke && !Allowed(view.CoreWebView2?.Source ?? "");
    internal bool ShowsWorkspace(Workspace page) => smoke && preStage?.Visibility != Visibility.Visible && view.Visibility != Visibility.Visible && page.Visibility == Visibility.Visible;

    internal async Task VerifyCompanionColdAsync(bool expectExisting)
    {
        if (!smoke) throw new InvalidOperationException();
        for (int i = 0; i < 300; i++)
        {
            bool visible = preStage?.Visibility != Visibility.Visible && view.Visibility == Visibility.Visible && workspace?.Visibility != Visibility.Visible;
            if (visible && Allowed(view.CoreWebView2?.Source ?? "") && await Browser.ExecuteScriptAsync($$"""
                (() => {
                  const el = document.querySelector('#chat-input');
                  if (!el || el.disabled || el.getBoundingClientRect().width <= 0) return false;
                  el.focus();
                  const card = el.closest('.cf-card'), s = getComputedStyle(el);
                  const clean = document.activeElement === el && s.outlineStyle === 'none' && parseFloat(s.outlineWidth) === 0 &&
                    ['Top','Right','Bottom','Left'].every(k => parseFloat(s['border' + k + 'Width']) === 0) &&
                    !!card && card.matches(':focus-within') && getComputedStyle(card).boxShadow !== 'none';
                  if (!clean) return false;
                  if ({{(expectExisting ? "true" : "false")}}) return el.value === 'cold-chat';
                  el.value = 'cold-chat'; el.dispatchEvent(new Event('input', { bubbles: true }));
                  return el.value === 'cold-chat';
                })()
                """) == "true")
            {
                if (welcome?.LastSurface != "companion") throw new InvalidDataException($"Expected last surface companion, got {welcome?.LastSurface}.");
                await Task.Delay(350);
                if (await Browser.ExecuteScriptAsync("document.querySelector('#chat-input').value === 'cold-chat'") != "true")
                    throw new InvalidDataException("Companion draft lost before opening workbench.");
                await Browser.ExecuteScriptAsync("document.querySelector('[data-open-work]').click()");
                return;
            }
            await Task.Delay(50);
        }
        throw new InvalidDataException($"Companion page blank or focus check failed (src={view.CoreWebView2?.Source}, loaded={companionLoaded}).");
    }

    public async Task ReturnToWorkspaceAsync()
    {
        for (int i = 0; !view.IsVisible && i < 50; i++) await Task.Delay(50);
        if (!view.IsVisible || workspace?.IsVisible != false || !Is("chat", Browser.Source))
            throw new InvalidDataException("工作台未切回原聊天页。");
        await Browser.ExecuteScriptAsync("document.querySelector('[data-open-work]').click()");
        for (int i = 0; !workspace.IsVisible && i < 50; i++) await Task.Delay(50);
        if (view.IsVisible || !workspace.IsVisible) throw new InvalidDataException("未能从聊天页返回工作台。");
    }

    public void Shutdown()
    {
        exiting = true;
        StopHandoff(true);
        CancelPendingScheduledTasks(false);
        companionVoice.Dispose();
        Close();
    }

    private void StopHandoff(bool collapse, bool revealWork = false)
    {
        workPreStageRetired = true;
        handoffTimer?.Stop();
        handoffTimer = null;
        preStage?.Stop(collapse);
        if (revealWork && !exiting && showingWorkspace && workspace != null)
        {
            view.Visibility = Visibility.Hidden;
            workspace.Visibility = Visibility.Visible;
            if (IsActive) workspace.FocusPage();
        }
    }

    private void OnHostDisconnected() => CancelPendingScheduledTasks(false);

    private void CancelPendingScheduledTasks(bool notifyPage)
    {
        scheduledTasksGeneration += 1;
        var ids = pendingScheduledTasks.Keys.ToArray();
        pendingScheduledTasks.Clear();
        if (!notifyPage || exiting || !trusted || view.CoreWebView2 == null) return;
        foreach (var id in ids) PostScheduledTaskError(id, "CANCELLED", "页面已切换或连接中断，请求已取消。");
    }

    private bool ValidScheduledTaskId(string? value) =>
        !string.IsNullOrEmpty(value) && value.Length <= host.Config.ScheduledTasks.RequestIdChars &&
        value.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '.' or ':' or '-');

    private void PostScheduledTaskError(string? requestId, string code, string message)
    {
        if (exiting || view.CoreWebView2 == null) return;
        var payload = JsonSerializer.Serialize(new
        {
            type = host.Config.ScheduledTasks.Reply,
            requestId,
            ok = false,
            error = new { code, message },
        });
        Browser.PostWebMessageAsJson(payload);
    }

    private void HandleScheduledTaskMessage(string rawJson, JsonElement value)
    {
        var policy = host.Config.ScheduledTasks;
        string? requestId = value.TryGetProperty("requestId", out var idEl) && idEl.ValueKind == JsonValueKind.String
            ? idEl.GetString()
            : null;
        if (!ValidScheduledTaskId(requestId))
        {
            PostScheduledTaskError(null, "VALIDATION", "请求编号无效。");
            return;
        }
        if (rawJson.Contains('\n') || rawJson.Contains('\r') || Encoding.UTF8.GetByteCount(rawJson) > policy.RequestBytes)
        {
            PostScheduledTaskError(requestId, "VALIDATION", "定时任务请求超过大小限制或包含非法换行。");
            return;
        }
        var allowedKeys = new HashSet<string>(StringComparer.Ordinal) { "type", "requestId", "revision", "input" };
        if (value.EnumerateObject().Count() != 4 || value.EnumerateObject().Any(prop => !allowedKeys.Contains(prop.Name)))
        {
            PostScheduledTaskError(requestId, "VALIDATION", "定时任务请求字段无效。");
            return;
        }
        if (!host.IsScheduledTasksAuthorized())
        {
            PostScheduledTaskError(requestId, "DISABLED", "定时任务管理未授权或已停用。");
            return;
        }
        if (!value.TryGetProperty("revision", out var revEl) || revEl.ValueKind != JsonValueKind.String ||
            !revEl.ValueEquals(host.Catalog.Revision))
        {
            PostScheduledTaskError(requestId, "VERSION_CONFLICT", "插件状态已变更，请刷新页面。");
            return;
        }
        if (!value.TryGetProperty("input", out var inputEl) || inputEl.ValueKind != JsonValueKind.Object ||
            !inputEl.TryGetProperty("action", out var actionEl) || actionEl.ValueKind != JsonValueKind.String ||
            !policy.Actions.Contains(actionEl.GetString()))
        {
            PostScheduledTaskError(requestId, "VALIDATION", "不支持的定时任务操作。");
            return;
        }
        if (pendingScheduledTasks.ContainsKey(requestId!))
        {
            PostScheduledTaskError(requestId, "VALIDATION", "重复的请求编号。");
            return;
        }
        var frame = new
        {
            type = policy.Command,
            requestId = requestId!,
            revision = revEl.GetString()!,
            input = inputEl.Clone(),
        };
        pendingScheduledTasks[requestId!] = scheduledTasksGeneration;
        if (!host.Send(frame))
        {
            pendingScheduledTasks.Remove(requestId!);
            PostScheduledTaskError(requestId, "DISABLED", "桌面宿主管道不可用。");
        }
    }

    private void HandleOpenWorkRunMessage(string rawJson, JsonElement value)
    {
        var policy = host.Config.ScheduledTasks;
        string? requestId = value.TryGetProperty("requestId", out var idEl) && idEl.ValueKind == JsonValueKind.String
            ? idEl.GetString()
            : null;
        if (!ValidScheduledTaskId(requestId))
        {
            PostScheduledTaskError(null, "VALIDATION", "请求编号无效。");
            return;
        }
        if (rawJson.Contains('\n') || rawJson.Contains('\r') || Encoding.UTF8.GetByteCount(rawJson) > policy.RequestBytes)
        {
            PostScheduledTaskError(requestId, "VALIDATION", "工作会话跳转请求无效。");
            return;
        }
        var allowedKeys = new HashSet<string>(StringComparer.Ordinal) { "type", "requestId", "revision", "projectId", "threadId", "turnId" };
        if (value.EnumerateObject().Count() != 6 || value.EnumerateObject().Any(prop => !allowedKeys.Contains(prop.Name)))
        {
            PostScheduledTaskError(requestId, "VALIDATION", "工作会话跳转字段无效。");
            return;
        }
        if (!host.IsScheduledTasksAuthorized())
        {
            PostScheduledTaskError(requestId, "DISABLED", "定时任务管理未授权或已停用。");
            return;
        }
        if (!value.TryGetProperty("revision", out var revEl) || revEl.ValueKind != JsonValueKind.String ||
            !revEl.ValueEquals(host.Catalog.Revision))
        {
            PostScheduledTaskError(requestId, "VERSION_CONFLICT", "插件状态已变更，请刷新页面。");
            return;
        }
        if (!host.Has("work") || openWorkRun == null)
        {
            PostScheduledTaskError(requestId, "DISABLED", "工作台插件未启用。");
            return;
        }
        string? projectId = value.TryGetProperty("projectId", out var pEl) && pEl.ValueKind == JsonValueKind.String ? pEl.GetString() : null;
        string? threadId = value.TryGetProperty("threadId", out var tEl) && tEl.ValueKind == JsonValueKind.String ? tEl.GetString() : null;
        string? turnId = value.TryGetProperty("turnId", out var rEl) && rEl.ValueKind == JsonValueKind.String ? rEl.GetString() : null;
        if (!ValidScheduledTaskId(projectId) || !ValidScheduledTaskId(threadId) || !ValidScheduledTaskId(turnId))
        {
            PostScheduledTaskError(requestId, "VALIDATION", "工作会话标识无效。");
            return;
        }
        if (pendingScheduledTasks.ContainsKey(requestId!))
        {
            PostScheduledTaskError(requestId, "VALIDATION", "重复的请求编号。");
            return;
        }
        var gen = scheduledTasksGeneration;
        pendingScheduledTasks[requestId!] = gen;
        _ = Dispatcher.InvokeAsync(async () =>
        {
            try
            {
                var (ok, reason) = await openWorkRun(projectId!, threadId!, turnId!);
                if (!pendingScheduledTasks.TryGetValue(requestId!, out var activeGen) || activeGen != gen) return;
                pendingScheduledTasks.Remove(requestId!);
                if (exiting || !trusted || view.CoreWebView2 == null) return;
                if (!ok)
                {
                    var payload = JsonSerializer.Serialize(new
                    {
                        type = policy.Reply,
                        requestId,
                        ok = false,
                        reason = reason ?? "work_thread_missing",
                        error = new { code = reason == "work_unavailable" ? "WORK_UNAVAILABLE" : "NOT_FOUND", message = "原工作会话不可用。" },
                    });
                    Browser.PostWebMessageAsJson(payload);
                    return;
                }
                var done = JsonSerializer.Serialize(new { type = policy.Reply, requestId, ok = true });
                Browser.PostWebMessageAsJson(done);
            }
            catch (Exception)
            {
                if (!pendingScheduledTasks.TryGetValue(requestId!, out var activeGen) || activeGen != gen) return;
                pendingScheduledTasks.Remove(requestId!);
                PostScheduledTaskError(requestId, "WORK_UNAVAILABLE", "工作台暂不可用。");
            }
        });
    }

    private void OnScheduledTasksResult(string rawJson)
    {
        if (exiting || !trusted || view.CoreWebView2 == null) return;
        try
        {
            using var doc = JsonDocument.Parse(rawJson);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object ||
                !root.TryGetProperty("requestId", out var idEl) || idEl.ValueKind != JsonValueKind.String) return;
            var requestId = idEl.GetString();
            if (requestId == null || !pendingScheduledTasks.TryGetValue(requestId, out var gen)) return;
            pendingScheduledTasks.Remove(requestId);
            if (gen != scheduledTasksGeneration || !Is(host.Config.ScheduledTasks.View, Browser.Source)) return;
            var node = System.Text.Json.Nodes.JsonNode.Parse(rawJson)?.AsObject();
            if (node == null) return;
            node["type"] = host.Config.ScheduledTasks.Reply;
            Browser.PostWebMessageAsJson(node.ToJsonString());
        }
        catch (JsonException) { }
    }

    private bool Is(string viewId, string uri) => host.Pages.GetValueOrDefault(viewId) == uri;
    private bool Allowed(string uri) => !exiting && host.Running && host.Pages.ContainsValue(uri);

    private void OnMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (!trusted || !Allowed(e.Source) || Browser.Source != e.Source) return;
        string json = e.WebMessageAsJson;
        if (Encoding.UTF8.GetByteCount(json) > host.Config.MaxControlBytes) return;
        try
        {
            using var doc = JsonDocument.Parse(json);
            var value = doc.RootElement;
            if (value.ValueKind != JsonValueKind.Object || !value.TryGetProperty("type", out var type)) return;
            if (type.ValueEquals("companion.voice") && !smoke && host.Activated.Contains("companion.voice") && Is("chat", e.Source))
            {
                bool isStop = value.TryGetProperty("action", out var actionEl) && actionEl.ValueEquals("stop");
                if (isStop || view.Visibility == Visibility.Visible)
                {
                    var clone = value.Clone();
                    Dispatcher.InvokeAsync(() => companionVoice.Handle(clone));
                }
                return;
            }
            if (view.Visibility != Visibility.Visible) return;
            if (type.ValueEquals("settings.open") && host.Has("work") && openSettings != null)
            {
                string? section = value.TryGetProperty("section", out var sEl) && sEl.ValueKind == JsonValueKind.String ? sEl.GetString() : null;
                Dispatcher.InvokeAsync(() => openSettings(section));
                return;
            }
            if (type.ValueEquals("work.open") && host.Has("work"))
            {
                if (!IsActive || view.Visibility != Visibility.Visible) return;
                var count = value.EnumerateObject().Count();
                if (count == 1)
                {
                    if (!host.Pages.ContainsValue(e.Source)) return;
                    Dispatcher.InvokeAsync(() => work(null));
                    return;
                }
                var names = value.EnumerateObject().Select(property => property.Name).ToArray();
                var target = value.TryGetProperty("target", out var targetValue) && targetValue.ValueKind == JsonValueKind.String
                    ? targetValue.GetString()
                    : null;
                if (count != 3 || names.Distinct(StringComparer.Ordinal).Count() != 3 ||
                    !new HashSet<string>(names, StringComparer.Ordinal).SetEquals(new[] { "type", "view", "target" }) ||
                    !value.TryGetProperty("view", out var viewEl) || viewEl.ValueKind != JsonValueKind.String ||
                    target is null || !new[] { "monitor", "sessions" }.Contains(target, StringComparer.Ordinal)) return;
                var sourceView = host.Pages.FirstOrDefault(entry => entry.Value == e.Source).Key;
                if (string.IsNullOrEmpty(sourceView) || viewEl.GetString() != sourceView) return;
                Dispatcher.InvokeAsync(() => work(target));
                return;
            }
            if (type.ValueEquals(host.Config.ScheduledTasks.Command))
            {
                if (!Is(host.Config.ScheduledTasks.View, e.Source)) return;
                HandleScheduledTaskMessage(json, value);
                return;
            }
            if (type.ValueEquals("scheduledTasks.openWorkRun"))
            {
                if (!Is(host.Config.ScheduledTasks.View, e.Source)) return;
                HandleOpenWorkRunMessage(json, value);
                return;
            }
            if (pending || !Is("plugins", e.Source) || !type.ValueEquals("plugins.set") ||
                value.EnumerateObject().Count() != 4 || !value.TryGetProperty("id", out var id) ||
                !value.TryGetProperty("enabled", out var enabled) || !value.TryGetProperty("revision", out var revision) ||
                !revision.ValueEquals(host.Catalog.Revision)) return;
            var plugin = host.Catalog.Plugins.FirstOrDefault(p => id.ValueEquals(p.Id));
            bool enable = enabled.GetBoolean();
            if (plugin == null || plugin.Required || plugin.Enabled == enable) return;
            pending = true;
            var expected = host.Catalog.Revision;
            // Leave WebView2's callback before starting a modal native dialog.
            Dispatcher.InvokeAsync(() => Confirm(plugin, enable, expected));
        }
        catch (JsonException) { }
        catch (InvalidOperationException) { }
    }

    private void Confirm(Plugin plugin, bool enabled, string revision)
    {
        bool Current() => !exiting && trusted && view.IsVisible && Is("plugins", Browser.Source)
            && host.Catalog.Revision == revision && host.Running;
        pending = false;
        if (!Current()) return;
        var lines = new List<string>
        {
            host.IsEnglish ? $"{(enabled ? "Enable" : "Disable")} \"{plugin.Title}\"  v{plugin.Version}?" : $"{(enabled ? "启用" : "停用")}「{plugin.Title}」  v{plugin.Version}？",
            host.IsEnglish ? $"Permissions: {Permissions(plugin.Permissions)}" : $"权限　{Permissions(plugin.Permissions)}"
        };
        if (enabled)
        {
            foreach (var child in plugin.Includes)
                lines.Add(host.IsEnglish
                    ? $"Also enables \"{child.Title}\" v{child.Version}: {Permissions(child.Permissions)}"
                    : $"同时启用「{child.Title}」 v{child.Version}　{Permissions(child.Permissions)}");
            if (plugin.Permissions.Contains("work.execute") || plugin.Includes.Any(p => p.Permissions.Contains("work.execute")))
                lines.Add(L("这项功能使用当前用户的完整权限，可执行命令、联网、读写或删除项目内外的文件，无需逐次确认。工作内容可能发送给模型。请只打开可信项目。",
                    "This feature runs with your full user permissions: it can run commands, access the network, and read/edit/delete files outside the project without prompting. Content may be sent to models. Only open trusted projects."));
            if (plugin.Id is "work.cua" or "connections.cua")
                lines.Add(L("桌面操控可读取屏幕、操作本机应用，工具结果可能发送给模型。请仅授权可信的驱动和工具。",
                    "Desktop Control can read the screen and control local apps; tool output may be sent to models. Authorize trusted drivers and tools only."));
            if (plugin.Id == "work.dictation")
                lines.Add(L("开始听写时使用麦克风。启用文本整理后，转写内容可能发送给选定的模型。",
                    "Uses the microphone while dictating. When text cleanup is enabled, transcripts may be sent to the selected model."));
            if (plugin.Id == "work.browser.automation")
                lines.Add(L("执行器可读取和截图当前工作会话的内嵌网页、执行网页脚本、填写和提交表单。网页内容可能发送给模型，网页操作可能更改线上数据。登录时请先接管。",
                    "Executors can inspect, screenshot, run scripts, and submit forms in the active conversation's embedded browser. Take over manually for logins."));
            if (plugin.Permissions.Contains("schedule.manage"))
                lines.Add(L("默认启用，依赖「日程」，可随时停用。不开放 HTTP 写接口或通用命令透传。主人可在「定时任务」页主框架通过专用原生桥接管理月月定时任务。",
                    "Enabled by default, depends on Schedule, and can be disabled anytime. No HTTP write endpoints or generic command passthrough. Companion scheduled tasks are managed through the trusted main-frame native bridge."));
        }
        else
        {
            var affected = new HashSet<string> { plugin.Id };
            int before;
            do
            {
                before = affected.Count;
                foreach (var item in host.Catalog.Plugins)
                    if (item.Enabled && item.Requires.Any(affected.Contains) && affected.Add(item.Id))
                        lines.Add(host.IsEnglish ? $"Affected: {item.Title}" : $"受影响　{item.Title}");
            } while (before != affected.Count);
        }
        lines.Add(L("更改将在退出并重新打开大肥鱼后生效。已有资料会保留。", "Changes take effect after quitting and reopening ChonkyFish. Existing data is preserved."));
        pending = true;
        var result = MessageBox.Show(this, string.Join("\n\n", lines), L("确认插件权限", "Confirm Plugin Permissions"),
            MessageBoxButton.OKCancel, MessageBoxImage.Question, MessageBoxResult.Cancel);
        if (result == MessageBoxResult.OK && Current())
        {
            if (!host.Send(new { type = "plugins.set", id = plugin.Id, enabled, revision })) PluginResult(false);
            else if (!enabled && plugin.Id == "companion.voice") companionVoice.Stop();
        }
        else pending = false;
    }

    private string Permissions(string[] permissions) => permissions.Length > 0 ? string.Join(host.IsEnglish ? ", " : "、", permissions) : L("无额外权限", "No extra permissions");

    private void PluginResult(bool success)
    {
        if (!pending || exiting) return;
        pending = false;
        if (!success) MessageBox.Show(this, L("无法保存更改，请检查依赖项后重试。", "Unable to save changes. Check dependencies and try again."), L("插件管理", "Plugins"));
        if (Is("plugins", Browser.Source)) Browser.Reload();
    }

    private async Task VerifyPages()
    {
        if (Allowed(host.Origin + "/") || Allowed(host.Pages["plugins"] + "?extra") ||
            Allowed("https://example.invalid/")) throw new InvalidDataException("导航限制失效。");
        foreach (var page in new[] { "plugins", "home", "chat" })
        {
            var done = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            void LoadedPage(object? sender, CoreWebView2NavigationCompletedEventArgs e)
                => done.TrySetResult(e.IsSuccess && e.HttpStatusCode == 200 && Is(page, Browser.Source));
            Browser.NavigationCompleted += LoadedPage;
            try
            {
                Browser.Navigate(host.Pages[page]);
                string check = page switch
                {
                    "plugins" => "document.querySelector('#plugin-bridge-note')?.hidden && !!document.querySelector('button[data-plugin]:enabled')",
                    "home" => "!!document.querySelector('#open-work:enabled')",
                    _ => """
                        (() => {
                            const editor = document.querySelector('textarea#chat-input.cf-conv-draft');
                            const send = document.querySelector('.cf-conv-composer .cf-conv-send');
                            const voice = document.querySelector('.cf-conv-tools #voice-button');
                            const models = document.querySelector('.cf-conv-tools #desktop-model-select');
                            const column = editor?.closest('.cf-conv-column');
                            if (!editor || !send || !voice || !models || !column ||
                                document.querySelector('.cf-companion-stage') || document.querySelectorAll('#feed-button').length !== 1 ||
                                !document.querySelector('#messages.cf-conv-messages.cf-conv-column') ||
                                !document.querySelector('.cf-conv-stop') || !window.ChonkyFishVoiceBundle?.createDesktopVoiceController) return false;
                            const box = column.getBoundingClientRect();
                            if (box.width > 745 || box.width < 1 || box.bottom > innerHeight + 1 ||
                                box.left < 0 || box.right > innerWidth + 1) return false;
                            editor.value = '草稿';
                            editor.dispatchEvent(new Event('input', {bubbles:true}));
                            editor.dispatchEvent(new CompositionEvent('compositionstart'));
                            const selection = editor.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', cancelable:true, isComposing:true}));
                            editor.dispatchEvent(new CompositionEvent('compositionend'));
                            const newline = editor.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', shiftKey:true, cancelable:true}));
                            const intact = editor.value === '草稿' && selection && newline && editor.getBoundingClientRect().width > 0;
                            editor.value = '';
                            editor.dispatchEvent(new Event('input', {bubbles:true}));
                            return intact && send.disabled;
                        })()
                        """
                };
                if (!await done.Task || await Browser.ExecuteScriptAsync(check) != "true")
                    throw new InvalidDataException($"页面未正常载入 {page}");
                Console.WriteLine($"WebView2 {page} OK");
            }
            finally { Browser.NavigationCompleted -= LoadedPage; }
        }
        Hide();
    }
}
