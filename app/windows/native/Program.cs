using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows;
using Microsoft.Web.WebView2.Core;
using Forms = System.Windows.Forms;

namespace ChonkyFish;

internal sealed partial class Program : Application
{
    [DllImport("kernel32.dll")]
    private static extern uint SetThreadExecutionState(uint flags);
    private const uint Continuous = 0x80000000, SystemRequired = 1;

    private bool smoke, exiting, startWorkbench;
    private string? coldSwitch;
    private string home = "";
    private DirectoryInfo? scratch;
    private Forms.NotifyIcon? tray;
    private Companion? host;
    private Panel? panel;
    private Appearance? appearance;
    private Welcome? welcome;
    private Workspace? workspace;
    private Pet? pet;
    private QuickChat? quick;
    private (string Id, string Text, long At)? pendingNotice;
    private long nextNotice;
    private static readonly List<Task> browserExits = new();

    internal static void TrackBrowser(CoreWebView2Environment environment)
    {
        var completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        environment.BrowserProcessExited += (_, _) => completion.TrySetResult();
        browserExits.Add(completion.Task);
    }

    [STAThread]
    public static int Main(string[] args)
    {
        if (args is ["--jev-probe"]) return JevWorker.Probe();
        if (args is ["--jev-worker", var directory]) return JevWorker.Run(directory, false);
        if (args is ["--jev-worker", var gpuDir, "gpu"]) return JevWorker.Run(gpuDir, true);
        string? coldSwitch = args switch
        {
            ["--smoke-cold-switch=work"] => "work",
            ["--smoke-cold-switch=companion"] => "companion",
            _ => null
        };
        var app = new Program
        {
            ShutdownMode = ShutdownMode.OnExplicitShutdown,
            smoke = args is ["--smoke-test"] || coldSwitch != null,
            coldSwitch = coldSwitch,
            startWorkbench = args is ["--workbench"]
        };
        if (args is ["--visual-preview"])
        {
            app.Startup += async (_, _) => await app.PreviewVisual();
            return app.Run();
        }
        app.Startup += async (_, _) => await app.Start();
        app.Exit += (_, _) =>
        {
            app.tray?.Dispose();
            app.host?.Dispose();
            SetThreadExecutionState(Continuous);
        };
        return app.Run();
    }

    private async Task Start()
    {
        bool verifyAllPages = smoke && coldSwitch == null;
        try
        {
            var config = ShellConfig.Load();
            if (smoke)
            {
                Console.OutputEncoding = new UTF8Encoding(false);
                var path = Path.Join(Path.GetTempPath(), "ChonkyFish-smoke-" + Guid.NewGuid().ToString("N"));
                if (Path.Exists(path)) throw new IOException("测试目录冲突。");
                scratch = new DirectoryInfo(path);
            }
            // Node verifies the root (including aliases and DSH overlap) and
            // creates a private ACL before publishing PORT. Do not write early.
            var customHome = Environment.GetEnvironmentVariable("CHONKYFISH_DESKTOP_HOME")?.Trim();
            home = scratch?.FullName ?? (string.IsNullOrEmpty(customHome)
                ? Path.Join(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), config.DataDir)
                : customHome);
            host = new Companion(config, home);
            host.Available += DisplayNotice;
            host.ScheduledWork += json => Dispatcher.InvokeAsync(() => ForwardScheduledWork(json));
            host.WorkHandoff += json => Dispatcher.InvokeAsync(() => ForwardWorkHandoff(json));
            host.WorkReportRead += json => Dispatcher.InvokeAsync(() => ForwardWorkReportRead(json));
            host.Power += enabled => SetThreadExecutionState(Continuous | (enabled && !smoke ? SystemRequired : 0));
            host.LocaleChanged += (_, source) => Dispatcher.InvokeAsync(() =>
            {
                RebuildTrayMenu();
                panel?.ApplyLocale(source);
                pet?.ApplyLocale();
                quick?.ApplyLocale();
                if (source == "companion") workspace?.RefreshLocale();
            });
            host.Disconnected += () => Dispatcher.InvokeAsync(async () =>
            {
                if (exiting) return;
                panel?.Hide();
                if (!smoke) MessageBox.Show(
                    L("桌面服务已断开。请重新打开大肥鱼，未确认的消息不会自动重发。", "Desktop service disconnected. Reopen ChonkyFish; unconfirmed messages will not be resent."),
                    L("大肥鱼", "ChonkyFish"));
                await Quit(true);
            });
            panel = new Panel(home, host, OpenWorkspace, null, null, smoke, coldSwitch != null, section =>
            {
                if (!host.Has("work")) return;
                workspace ??= CreateWorkspace();
                panel!.ShowSettingsOverlay(workspace, section);
            }, async (projectId, threadId, turnId) =>
            {
                if (!host.Has("work") || exiting) return (false, "work_disabled");
                workspace ??= CreateWorkspace();
                panel!.AttachWorkspaceHidden(workspace);
                var result = await workspace.OpenScheduledWorkRunAsync(projectId, threadId, turnId);
                if (result.Ok && !exiting) panel!.ShowWorkspace(workspace);
                return result;
            });
            MainWindow = panel;
            // Pure display phase runs in parallel with host ACL/lock startup; never reads or writes user data.
            if (!verifyAllPages) panel.ShowPreStage();
            await host.WaitUntilReady();
            var webData = Path.Join(home, config.WebDataDir);
            if (new DirectoryInfo(webData).LinkTarget != null) throw new InvalidDataException("浏览器资料目录不可用。");
            if (host.Has("appearance")) appearance = new Appearance(config.Appearance, home, smoke);
            if (coldSwitch != null)
            {
                var welcomeDir = home;
                foreach (var part in config.Welcome.Directory.Split('/')) welcomeDir = Path.Join(welcomeDir, part);
                Directory.CreateDirectory(welcomeDir);
                File.WriteAllText(Path.Join(welcomeDir, config.Welcome.State),
                    JsonSerializer.Serialize(new { schema = config.Welcome.Schema, completed = true, surface = coldSwitch }));
            }
            welcome = new Welcome(config.Welcome, home, verifyAllPages, startWorkbench && host.Has("work"),
                () => host.Has("work"), () => host.CurrentLocale, () => OpenWorkspace());
            bool openWorkOnLaunch = !verifyAllPages && host.Has("work") &&
                (startWorkbench || !welcome.Completed || welcome.LastSurface == "work");
            if (!smoke && host.Has("work") && host.IsScheduledTasksAuthorized()) host.Send(new { type = "scheduledWorkReady" });
            await panel.Initialize(webData, verifyAllPages, openWorkOnLaunch, appearance, welcome).WaitAsync(TimeSpan.FromMilliseconds(config.StartupTimeoutMs));
            if (exiting) return;
            if (coldSwitch != null)
            {
                if (!host.Has("work")) throw new InvalidDataException("工作台插件未激活。");
                if (openWorkOnLaunch != (coldSwitch == "work")) throw new InvalidDataException("未恢复上次打开的页面。");
                if (openWorkOnLaunch)
                {
                    if (!panel.IsDeferredSource) throw new InvalidDataException("Expected deferred companion navigation on cold start to work.");
                    OpenWorkspace();
                }
                else
                {
                    await panel.VerifyCompanionColdAsync(false);
                    for (int i = 0; workspace == null && i < 100; i++) await Task.Delay(50);
                }
                if (workspace == null) throw new InvalidDataException("Workbench did not open.");
                await workspace.SmokeColdSwitchAsync(panel, coldSwitch);
                if (welcome.LastSurface != "work") throw new InvalidDataException($"Expected last surface work, got {welcome.LastSurface}.");
                Console.WriteLine($"Cold-switch smoke ({coldSwitch}) OK");
                await Quit();
                return;
            }
            if (host.Has("avatar"))
            {
                if (host.Has("quickChat"))
                    quick = new QuickChat(host, () => panel.Open("chat"), Pet.LoadFrame(config.Avatar.Frames[config.Avatar.IdleFrame]));
                pet = new Pet(host, () => panel.Open(), quick == null ? null : quick.Open);
            }
            SetupTray();
            if (!smoke)
            {
                if (openWorkOnLaunch && !panel.ClosedDuringStartup) OpenWorkspace();
                if (!startWorkbench) pet?.Show();
                return;
            }
            if (pet == null || quick == null || !host.Has("work")) throw new InvalidDataException("默认插件未完整激活。");
            var motion = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
            host.Frame += value => motion.TrySetResult(value);
            pet.Opacity = 0;
            pet.Show();
            host.Send(new { type = "pet.motion", enabled = true });
            var index = await motion.Task.WaitAsync(TimeSpan.FromMilliseconds(config.StartupTimeoutMs));
            if ((uint)index >= (uint)config.Avatar.Frames.Length) throw new InvalidDataException("帧索引越界。");
            pet.Hide();
            Console.WriteLine($"Pet OK ({config.Avatar.Frames.Length} frames), native activation OK");
            workspace = CreateWorkspace();
            panel.ShowWorkspace(workspace);
            await workspace.SmokeAsync(panel).WaitAsync(TimeSpan.FromMilliseconds(config.StartupTimeoutMs));
            await workspace.SmokeReconnectAndBrowserAsync().WaitAsync(TimeSpan.FromMilliseconds(config.StartupTimeoutMs));
            Console.WriteLine("Workspace OK");
            await Quit();
        }
        catch (Exception error)
        {
            if (smoke) Console.WriteLine(error);
            else if (!exiting)
            {
                panel?.Hide();
                var message = error is WebView2RuntimeNotFoundException
                    ? L("缺少 Microsoft Edge WebView2 Runtime，请重新运行安装程序。",
                        "Microsoft Edge WebView2 Runtime is missing. Please run the installer again.")
                    : L("无法启动大肥鱼。请检查是否已在运行、当前账户是否可以访问资料目录，以及安装文件是否完整。",
                        "Unable to start ChonkyFish. Check whether it is already running, whether this account can access the data directory, and whether the installation files are complete.");
                MessageBox.Show(message, L("大肥鱼", "ChonkyFish"), MessageBoxButton.OK, MessageBoxImage.Error);
            }
            await Quit(true);
        }
    }

    private static bool FallbackIsEnglish()
    {
        var raw = Environment.GetEnvironmentVariable("CHONKYFISH_SYSTEM_LOCALE");
        if (string.IsNullOrEmpty(raw)) raw = CultureInfo.CurrentUICulture.Name;
        if (string.IsNullOrWhiteSpace(raw)) return false;
        var trimmed = raw.TrimStart();
        return trimmed.Length >= 2 && !trimmed.StartsWith("zh", StringComparison.OrdinalIgnoreCase);
    }

    private string L(string zh, string en) =>
        (host is { HasLocale: true } active ? active.IsEnglish : FallbackIsEnglish()) ? en : zh;

    private Workspace CreateWorkspace()
    {
        var active = host!.Activated.Where(id => id == "connections.models" || id.StartsWith("work.", StringComparison.Ordinal) ||
            id == host.Config.ScheduledTasks.PluginId || id == "companion.schedule").ToArray();
        var window = new Workspace(home, host.Config, active, host.Origin, () => panel!.ShowCompanion(), smoke, appearance, welcome, () => new
        {
            ok = true,
            petName = "",
            active = new
            {
                state = host.Activated.Contains("companion.state"),
                preferences = host.Activated.Contains("desktop.preferences"),
                proactive = host.Activated.Contains("companion.proactive"),
                diary = host.Activated.Contains("companion.diary"),
                skills = host.Activated.Contains("companion.skills"),
                perception = host.Activated.Contains("companion.perception"),
                memory = host.Activated.Contains("companion.memory"),
                voice = host.Activated.Contains("companion.voice"),
                schedule = host.Activated.Contains("companion.schedule"),
                migration = host.Activated.Contains("desktop.migration"),
                mcp = host.Activated.Contains("connections.mcp"),
                cua = host.Activated.Contains("connections.cua"),
            },
        }, () => panel!.CloseSettingsOverlay(), () => panel!.ShowScheduledTasks());
        window.Notice += RequestNotice;
        window.ReportEvent += ForwardWorkReportEvent;
        window.LocaleChanged += locale => host.UpdateLocale(locale, "work");
        return window;
    }

    // Only a random correlation ID travels to the companion. No project data or
    // message text is included, even in the final system notification.
    private bool CanNotify() => !smoke && !exiting && workspace is { IsActive: false } &&
        host?.Running == true && host.Has("workNotice") && host.Catalog.Plugins.Any(p => p.Id == "work.notice" && p.Enabled);

    private void RequestNotice(string kind)
    {
        var now = Environment.TickCount64;
        if (!CanNotify() || now < nextNotice) return;
        var requestId = Guid.NewGuid().ToString("N");
        var text = kind switch
        {
            "completed" => L("工作任务已完成。", "Task completed."),
            "failed" => L("工作任务未完成，请查看详情。", "Task did not finish. Open Workbench for details."),
            _ => L("工作台有一项请求等待确认。", "Workbench has a request awaiting your confirmation."),
        };
        pendingNotice = (requestId, text, now);
        host!.Send(new { type = "pet.availability", requestId });
    }

    private void DisplayNotice(string id)
    {
        if (pendingNotice is not { } item || id != item.Id || !CanNotify()) return;
        pendingNotice = null;
        var now = Environment.TickCount64;
        if (now - item.At > host!.Config.AvailabilityTimeoutMs || now < nextNotice) return;
        nextNotice = now + host.Config.NoticeCooldownMs;
        tray?.ShowBalloonTip(3000, L("大肥鱼工作台", "ChonkyFish Workbench"), item.Text, Forms.ToolTipIcon.Info);
    }

    private static bool ValidHandoffId(string? value) =>
        !string.IsNullOrEmpty(value) && value.Length <= 128 &&
        value.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '.' or ':' or '-');

    private void ReplyHandoffError(string requestId, string code, string message)
    {
        host?.Send(new
        {
            type = "work.handoff.result",
            requestId,
            ok = false,
            error = new { code, message },
        });
    }

    private void ForwardScheduledWork(string json)
    {
        var parent = host;
        if (parent == null || smoke || exiting || Encoding.UTF8.GetByteCount(json) > parent.Config.ScheduledTasks.RequestBytes) return;
        try
        {
            using var doc = JsonDocument.Parse(json);
            var frame = doc.RootElement;
            if (frame.ValueKind != JsonValueKind.Object || frame.EnumerateObject().Count() != 4 ||
                !frame.GetProperty("type").ValueEquals("scheduledWork") ||
                frame.GetProperty("args").ValueKind != JsonValueKind.Object ||
                frame.GetProperty("requestId").GetString() is not string id || !ValidHandoffId(id) ||
                frame.GetProperty("op").GetString() is not string op || !parent.Config.ScheduledTasks.WorkOps.Contains(op)) return;
            bool authorized = parent.IsScheduledTasksAuthorized() && parent.Has("work") &&
                parent.Catalog.Plugins.Any(p => p.Id == "work.workspace" && p.Enabled) &&
                (op != "delegate" || (parent.Has("workHandoff") && parent.Activated.Contains("companion.chat") &&
                 parent.Catalog.Plugins.Any(p => p.Id == "work.handoff" && p.Enabled)));
            if (!authorized)
            {
                parent.Send(new { type = "scheduledWorkResult", requestId = id, ok = false, code = "DISABLED" });
                return;
            }
            workspace ??= CreateWorkspace();
            workspace.SendScheduledWork(id, json, result =>
            {
                if (!exiting && host == parent && parent.Running) parent.Send(result);
            });
        }
        catch (Exception error) when (error is JsonException or KeyNotFoundException or InvalidOperationException) { }
    }

    private void ForwardWorkHandoff(string json)
    {
        string requestId = "";
        try
        {
            var maxBytes = host?.Config.Work.GetProperty("handoff").GetProperty("maxFrameBytes").GetInt32() ?? 65536;
            if (Encoding.UTF8.GetByteCount(json) > maxBytes) return;
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return;
            if (root.TryGetProperty("requestId", out var reqEl) && reqEl.ValueKind == JsonValueKind.String)
                requestId = reqEl.GetString() ?? "";
            if (!ValidHandoffId(requestId)) return;
            bool allowed = !smoke && !exiting && host?.Running == true &&
                host.Has("workHandoff") && host.Has("work") &&
                host.Activated.Contains("companion.chat") &&
                host.Catalog.Plugins.Any(p => p.Id == "work.handoff" && p.Enabled);
            if (!allowed)
            {
                ReplyHandoffError(requestId, "HANDOFF_DISABLED", "桌宠访问工作台未授权或已停用。");
                return;
            }
            var allowedKeys = new HashSet<string> { "requestId", "op", "args", "origin" };
            foreach (var prop in root.EnumerateObject())
            {
                if (!allowedKeys.Contains(prop.Name))
                {
                    ReplyHandoffError(requestId, "INVALID_REQUEST", "工作台转交请求格式无效。");
                    return;
                }
            }
            if (!root.TryGetProperty("op", out var opEl) || opEl.ValueKind != JsonValueKind.String ||
                !root.TryGetProperty("args", out var argsEl) || argsEl.ValueKind != JsonValueKind.Object)
            {
                ReplyHandoffError(requestId, "INVALID_REQUEST", "工作台转交请求格式无效。");
                return;
            }
            string op = opEl.GetString()!;
            var ops = host!.Config.Work.GetProperty("handoff").GetProperty("operations");
            if (!ops.EnumerateArray().Any(item => item.ValueEquals(op)))
            {
                ReplyHandoffError(requestId, "INVALID_OPERATION", "不支持的工作台操作。");
                return;
            }
            JsonElement? origin = null;
            if (root.TryGetProperty("origin", out var originEl))
            {
                if (originEl.ValueKind != JsonValueKind.Object)
                {
                    ReplyHandoffError(requestId, "INVALID_ORIGIN", "陪伴消息来源格式无效。");
                    return;
                }
                origin = originEl.Clone();
            }
            workspace ??= CreateWorkspace();
            workspace.SendCompanionHandoff(requestId, op, argsEl, origin, replyJson =>
            {
                using var replyDoc = JsonDocument.Parse(replyJson);
                var result = replyDoc.RootElement;
                var envelope = new Dictionary<string, object?>
                {
                    ["type"] = "work.handoff.result",
                    ["requestId"] = result.TryGetProperty("requestId", out var rId) && rId.ValueKind == JsonValueKind.String ? rId.GetString() : requestId,
                    ["ok"] = result.TryGetProperty("ok", out var okEl) && okEl.ValueKind == JsonValueKind.True,
                };
                if (result.TryGetProperty("status", out var statusEl)) envelope["status"] = statusEl.Clone();
                if (result.TryGetProperty("data", out var dataEl)) envelope["data"] = dataEl.Clone();
                if (result.TryGetProperty("meta", out var metaEl) && metaEl.ValueKind == JsonValueKind.Object) envelope["meta"] = metaEl.Clone();
                if (result.TryGetProperty("error", out var errEl)) envelope["error"] = errEl.Clone();
                host?.Send(envelope);
            });
        }
        catch (Exception error) when (error is JsonException or KeyNotFoundException or InvalidOperationException)
        {
            if (ValidHandoffId(requestId)) ReplyHandoffError(requestId, "INVALID_REQUEST", "工作台转交请求格式无效。");
        }
    }

    private static bool ValidReportToken(string? value, string prefix) =>
        value != null && value.Length == prefix.Length + 24 &&
        value.StartsWith(prefix, StringComparison.Ordinal) &&
        value[prefix.Length..].All(c => c is (>= '0' and <= '9') or (>= 'a' and <= 'f'));

    private bool ReportAllowed() =>
        !smoke && !exiting && host?.Running == true &&
        host.Has("workHandoffReport") && host.Has("workHandoff") && host.Has("work") &&
        host.Activated.Contains("companion.chat") &&
        host.Catalog.Plugins.Any(p => p.Id == "work.handoff.report" && p.Enabled) &&
        host.Catalog.Plugins.Any(p => p.Id == "work.handoff" && p.Enabled);

    private void ReplyReportReadError(string requestId, string code, string message)
    {
        host?.Send(new
        {
            type = "work.report.read.result",
            requestId,
            ok = false,
            error = new { code, message },
        });
    }

    private bool ValidReportEvent(JsonElement root, out string reportRef, out string sessionKey, out string turnKey, out string itemKey, out string eventKind, out long version)
    {
        reportRef = sessionKey = turnKey = itemKey = eventKind = "";
        version = 0;
        if (root.ValueKind != JsonValueKind.Object || root.EnumerateObject().Count() != 7) return false;
        var allowed = new HashSet<string> { "type", "reportRef", "sessionKey", "turnKey", "itemKey", "eventKind", "version" };
        if (root.EnumerateObject().Any(prop => !allowed.Contains(prop.Name))) return false;
        if (!root.TryGetProperty("type", out var typeEl) || typeEl.ValueKind != JsonValueKind.String ||
            typeEl.GetString() != "companionReportEvent") return false;
        if (!root.TryGetProperty("reportRef", out var rr) || rr.ValueKind != JsonValueKind.String || !ValidReportToken(rr.GetString(), "rr_")) return false;
        if (!root.TryGetProperty("sessionKey", out var sk) || sk.ValueKind != JsonValueKind.String || !ValidReportToken(sk.GetString(), "sk_")) return false;
        if (!root.TryGetProperty("turnKey", out var tk) || tk.ValueKind != JsonValueKind.String || !ValidReportToken(tk.GetString(), "tk_")) return false;
        if (!root.TryGetProperty("itemKey", out var ik) || ik.ValueKind != JsonValueKind.String || !ValidReportToken(ik.GetString(), "ik_")) return false;
        if (!root.TryGetProperty("eventKind", out var ek) || ek.ValueKind != JsonValueKind.String) return false;
        string kind = ek.GetString()!;
        var kinds = host!.Config.Work.GetProperty("handoff").GetProperty("reportKinds");
        if (!kinds.EnumerateArray().Any(item => item.ValueEquals(kind))) return false;
        if (!root.TryGetProperty("version", out var verEl) || verEl.ValueKind != JsonValueKind.Number ||
            !verEl.TryGetInt64(out var parsedVer) || parsedVer < 1) return false;
        reportRef = rr.GetString()!;
        sessionKey = sk.GetString()!;
        turnKey = tk.GetString()!;
        itemKey = ik.GetString()!;
        eventKind = kind;
        version = parsedVer;
        return true;
    }

    private void ForwardWorkReportEvent(string json)
    {
        try
        {
            if (!ReportAllowed()) return;
            int maxEventBytes = host!.Config.Work.GetProperty("handoff").GetProperty("maxEventBytes").GetInt32();
            if (Encoding.UTF8.GetByteCount(json) > maxEventBytes) return;
            using var doc = JsonDocument.Parse(json);
            if (!ValidReportEvent(doc.RootElement, out var reportRef, out var sessionKey, out var turnKey, out var itemKey, out var eventKind, out var version))
                return;
            host.Send(new
            {
                type = "work.report.event",
                reportRef,
                sessionKey,
                turnKey,
                itemKey,
                eventKind,
                version,
            });
        }
        catch (Exception error) when (error is JsonException or KeyNotFoundException or InvalidOperationException) { }
    }

    private void ForwardWorkReportRead(string json)
    {
        string requestId = "";
        try
        {
            int maxEventBytes = host?.Config.Work.GetProperty("handoff").GetProperty("maxEventBytes").GetInt32() ?? 1024;
            if (Encoding.UTF8.GetByteCount(json) > maxEventBytes) return;
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return;
            if (root.TryGetProperty("requestId", out var reqEl) && reqEl.ValueKind == JsonValueKind.String)
                requestId = reqEl.GetString() ?? "";
            if (!ValidHandoffId(requestId)) return;
            if (!ReportAllowed())
            {
                ReplyReportReadError(requestId, "REPORT_DISABLED", "工作结果主动汇报未授权或已停用。");
                return;
            }
            if (root.EnumerateObject().Count() != 2 ||
                !root.TryGetProperty("reportRef", out var rrEl) ||
                rrEl.ValueKind != JsonValueKind.String ||
                !ValidReportToken(rrEl.GetString(), "rr_"))
            {
                ReplyReportReadError(requestId, "INVALID_REQUEST", "汇报读取请求格式无效。");
                return;
            }
            string reportRef = rrEl.GetString()!;
            workspace ??= CreateWorkspace();
            workspace.SendCompanionReportRead(requestId, reportRef, replyJson =>
            {
                using var replyDoc = JsonDocument.Parse(replyJson);
                var result = replyDoc.RootElement;
                var envelope = new Dictionary<string, object?>
                {
                    ["type"] = "work.report.read.result",
                    ["requestId"] = result.TryGetProperty("requestId", out var rId) && rId.ValueKind == JsonValueKind.String ? rId.GetString() : requestId,
                    ["ok"] = result.TryGetProperty("ok", out var okEl) && okEl.ValueKind == JsonValueKind.True,
                };
                if (result.TryGetProperty("data", out var dataEl)) envelope["data"] = dataEl.Clone();
                if (result.TryGetProperty("error", out var errEl)) envelope["error"] = errEl.Clone();
                host?.Send(envelope);
            });
        }
        catch (Exception error) when (error is JsonException or KeyNotFoundException or InvalidOperationException)
        {
            if (ValidHandoffId(requestId)) ReplyReportReadError(requestId, "INVALID_REQUEST", "汇报读取请求格式无效。");
        }
    }

    private void OpenWorkspace(string? target = null)
    {
        if (exiting || host?.Running != true || !host.Has("work")) return;
        workspace ??= CreateWorkspace();
        panel!.ShowWorkspace(workspace);
        if (target is "monitor" or "sessions") _ = workspace.OpenModuleAsync(target);
    }

    private Forms.ContextMenuStrip BuildTrayMenu()
    {
        var menu = new Forms.ContextMenuStrip();
        menu.Items.Add(L("打开面板", "Open Panel"), null, (_, _) => panel!.Open());
        if (host!.Has("work")) menu.Items.Add(L("打开工作台", "Open Workbench"), null, (_, _) => OpenWorkspace());
        if (quick != null) menu.Items.Add(L("快速对话", "Quick Chat"), null, (_, _) => quick.Open());
        if (pet != null)
        {
            var toggle = menu.Items.Add(L("隐藏桌宠", "Hide Pet"), null, (_, _) => { if (pet.IsVisible) pet.Hide(); else pet.Show(); });
            menu.Opening += (_, _) => toggle.Text = pet.IsVisible ? L("隐藏桌宠", "Hide Pet") : L("显示桌宠", "Show Pet");
        }
        menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add(L("插件管理…", "Plugins…"), null, (_, _) => panel!.Open("plugins"));
        menu.Items.Add(L("退出大肥鱼", "Quit ChonkyFish"), null, async (_, _) => await Quit());
        return menu;
    }

    private void RebuildTrayMenu()
    {
        if (tray == null) return;
        tray.Text = L("大肥鱼", "ChonkyFish");
        tray.ContextMenuStrip?.Dispose();
        tray.ContextMenuStrip = BuildTrayMenu();
    }

    private void SetupTray()
    {
        tray = new Forms.NotifyIcon
        {
            Text = L("大肥鱼", "ChonkyFish"),
            Icon = System.Drawing.Icon.ExtractAssociatedIcon(Environment.ProcessPath!) ?? System.Drawing.SystemIcons.Application,
            ContextMenuStrip = BuildTrayMenu(), Visible = !smoke
        };
        tray.MouseClick += (_, e) => { if (e.Button == Forms.MouseButtons.Left) panel!.Open(); };
        tray.BalloonTipClicked += (_, _) => OpenWorkspace();
    }

    private async Task Quit(bool failed = false)
    {
        if (exiting) return;
        if (!failed && workspace?.ConfirmStop() == false) return;
        exiting = true;
        if (workspace is Workspace window)
        {
            try { await window.ShutdownAsync(); }
            catch (Exception error)
            {
                if (smoke) Console.WriteLine(error);
                if (!smoke && !failed && MessageBox.Show(
                    L("工作台未能正常关闭，仍要退出吗？未保存的输入可能丢失。", "Workbench did not close cleanly. Quit anyway? Unsaved drafts may be lost."),
                    L("大肥鱼", "ChonkyFish"), MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No) != MessageBoxResult.Yes)
                {
                    exiting = false;
                    return;
                }
                failed = true;
            }
            window.Dispose();
        }
        tray?.Dispose();
        panel?.Shutdown();
        if (host != null)
        {
            if (!await host.ShutdownAsync()) failed = true;
            host.Dispose();
        }
        pet?.Close();
        quick?.Close();
        if (scratch != null)
        {
            // Wait for the two WebView2 browser processes to release their own
            // profiles before deleting the isolated smoke-test directory.
            if (host != null)
            {
                try { await Task.WhenAll(browserExits).WaitAsync(TimeSpan.FromMilliseconds(host.Config.ShutdownTimeoutMs)); }
                catch (TimeoutException) { Console.WriteLine("Waiting for WebView2 to release its temporary profile."); }
            }
            for (int i = 0; i < 40 && Directory.Exists(scratch.FullName); i++)
            {
                try { scratch.Delete(true); break; }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException)
                {
                    if (i == 39) Console.WriteLine(e.Message);
                    await Task.Delay(150);
                }
            }
            if (Directory.Exists(scratch.FullName)) { failed = true; Console.WriteLine("Temporary profile still in use."); }
            Console.WriteLine(failed
                ? (coldSwitch != null ? $"Windows cold-switch smoke ({coldSwitch}) FAILED" : "Windows smoke test FAILED")
                : (coldSwitch != null ? $"Windows cold-switch smoke ({coldSwitch}) OK, shutdown acknowledged" : "Windows smoke test OK, shutdown acknowledged"));
        }
        Shutdown(failed ? 1 : 0);
    }
}
