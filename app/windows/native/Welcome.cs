using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using Microsoft.Web.WebView2.Wpf;

namespace ChonkyFish;

// Shared startup welcome & loading curtain coordinator for Companion and Workbench.
// Never touches the user data directory until Companion has verified root ACLs.
internal sealed class Welcome
{
    private readonly WelcomeConfig spec;
    private readonly string directory, statePath, script;
    private readonly bool smoke;
    private readonly Func<bool> workAvailable;
    private readonly Func<string> currentLocale;
    private readonly Action openWork;
    private Func<long>? consumeWorkElapsedMs;
    private Func<bool, bool>? onWorkHandoff;
    private string? pendingMode;

    private readonly record struct MotionFrame(int Frame, double X, double Top, double Size);

    // Lightweight native pre-stage curtain (bundle resources only; never touches user data).
    internal sealed class PreStage : Grid
    {
        private readonly int stepMs;
        private readonly MotionFrame[] frames = [];
        private BitmapSource[]? cells;
        private readonly Image? runner;
        private readonly MatrixTransform? runnerTransform;
        private bool started, retired, elapsedConsumed, subscribed;
        private long startTimestamp;
        private double viewWidth, viewHeight;
        private int lastRow = -1, lastFrame = -1;

        public bool IsAnimating => cells != null && started && !retired && SystemParameters.ClientAreaAnimation;

        public PreStage(WelcomeConfig spec, bool isEnglish)
        {
            IsHitTestVisible = false;
            ClipToBounds = true;
            Background = new SolidColorBrush(Color.FromRgb(0xF5, 0xF7, 0xFA));
            var dir = Path.Join(AppContext.BaseDirectory, "resources", spec.Resources);
            var preview = LoadBitmap(dir, spec.Preview);
            if (preview == null)
            {
                Children.Add(new TextBlock
                {
                    Text = isEnglish ? "Starting ChonkyFish…" : "正在启动大肥鱼…",
                    FontSize = 14,
                    Foreground = new SolidColorBrush(Color.FromRgb(0x5B, 0x65, 0x73)),
                    HorizontalAlignment = HorizontalAlignment.Center,
                    VerticalAlignment = VerticalAlignment.Center
                });
                return;
            }
            var image = new Image { Source = preview, Stretch = Stretch.Fill };
            var canvas = new Canvas { ClipToBounds = true, IsHitTestVisible = false };
            RenderOptions.SetBitmapScalingMode(canvas, BitmapScalingMode.HighQuality);
            canvas.Children.Add(image);
            if (SystemParameters.ClientAreaAnimation && TryLoadRunner(dir, spec) is { } loaded)
            {
                (stepMs, frames, cells) = loaded;
                runnerTransform = new MatrixTransform();
                runner = new Image
                {
                    Width = cells[0].PixelWidth,
                    Height = cells[0].PixelHeight,
                    Stretch = Stretch.Fill,
                    Visibility = Visibility.Hidden,
                    RenderTransform = runnerTransform
                };
                canvas.Children.Add(runner);
            }
            canvas.SizeChanged += (_, e) =>
            {
                if (e.NewSize.Width <= 0 || e.NewSize.Height <= 0) return;
                (viewWidth, viewHeight) = (e.NewSize.Width, e.NewSize.Height);
                var scale = Math.Max(viewWidth / preview.PixelWidth, viewHeight / preview.PixelHeight);
                image.Width = preview.PixelWidth * scale;
                image.Height = preview.PixelHeight * scale;
                Canvas.SetLeft(image, (viewWidth - image.Width) * 0.665);
                Canvas.SetTop(image, (viewHeight - image.Height) * 0.32);
                lastRow = -1;
                if (started && !retired) UpdateFrame();
            };
            Children.Add(canvas);
            IsVisibleChanged += (_, _) => SyncRendering();
            Loaded += (_, _) => SyncRendering();
            Unloaded += (_, _) => SetSubscribed(false);
        }

        private double ElapsedMs() => Math.Max(0, (Stopwatch.GetTimestamp() - startTimestamp) * 1000.0 / Stopwatch.Frequency);

        public void Start()
        {
            if (cells == null || retired || started) return;
            started = true;
            startTimestamp = Stopwatch.GetTimestamp();
            SyncRendering();
        }

        public long ConsumeElapsedMs()
        {
            if (!IsAnimating || elapsedConsumed) return 0;
            elapsedConsumed = true;
            return (long)Math.Floor(ElapsedMs());
        }

        public void Stop(bool collapse = false)
        {
            retired = true;
            SetSubscribed(false);
            cells = null;
            if (runner != null) runner.Source = null;
            if (collapse) Visibility = Visibility.Collapsed;
        }

        private void SyncRendering()
        {
            if (!SystemParameters.ClientAreaAnimation) { if (cells != null) Stop(); return; }
            var active = IsVisible && started && !retired && cells != null;
            if (active) UpdateFrame();
            SetSubscribed(active);
        }

        private void SetSubscribed(bool enable)
        {
            if (subscribed == enable) return;
            subscribed = enable;
            if (enable) CompositionTarget.Rendering += OnRendering;
            else CompositionTarget.Rendering -= OnRendering;
        }

        private void OnRendering(object? sender, EventArgs e)
        {
            if (retired || !IsVisible) { SetSubscribed(false); return; }
            if (!SystemParameters.ClientAreaAnimation) { Stop(); return; }
            UpdateFrame();
        }

        private void UpdateFrame()
        {
            if (cells == null || runner == null || runnerTransform == null || !started || retired ||
                viewWidth <= 0 || viewHeight <= 0 || frames.Length == 0 || stepMs <= 0) return;
            var index = (long)(ElapsedMs() / stepMs);
            var row = index >= frames.Length ? frames.Length - 1 : (int)index;
            if (row == lastRow) return;
            lastRow = row;
            var pose = frames[row];
            var edge = viewHeight * pose.Size;
            runnerTransform.Matrix = new Matrix(edge / runner.Width, 0, 0, edge / runner.Height,
                viewWidth * pose.X - edge * 0.5, viewHeight * pose.Top);
            if (pose.Frame != lastFrame) { runner.Source = cells[pose.Frame]; lastFrame = pose.Frame; }
            if (runner.Visibility != Visibility.Visible) runner.Visibility = Visibility.Visible;
        }

        private static BitmapImage? LoadBitmap(string dir, string? file)
        {
            if (string.IsNullOrEmpty(file)) return null;
            try
            {
                var path = Path.Join(dir, file);
                if (!File.Exists(path)) return null;
                var bitmap = new BitmapImage();
                bitmap.BeginInit();
                bitmap.CacheOption = BitmapCacheOption.OnLoad;
                bitmap.UriSource = new Uri(path);
                bitmap.EndInit();
                if (bitmap.PixelWidth <= 0 || bitmap.PixelHeight <= 0) return null;
                bitmap.Freeze();
                return bitmap;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or NotSupportedException
                or FormatException or ArgumentException or InvalidOperationException
                or System.Runtime.InteropServices.ExternalException) { return null; }
        }

        private static (int StepMs, MotionFrame[] Frames, BitmapSource[] Cells)? TryLoadRunner(string dir, WelcomeConfig spec)
        {
            if (string.IsNullOrEmpty(spec.Motion) || string.IsNullOrEmpty(spec.Stride)) return null;
            try
            {
                var info = new FileInfo(Path.Join(dir, spec.Motion));
                if (!info.Exists || info.Length is <= 0 or > 2 * 1024 * 1024) return null;
                using var doc = JsonDocument.Parse(File.ReadAllBytes(info.FullName));
                var root = doc.RootElement;
                if (root.ValueKind != JsonValueKind.Object ||
                    !root.TryGetProperty("stepMs", out var stepEl) || !stepEl.TryGetInt32(out var stepMs) || stepMs <= 0 ||
                    !root.TryGetProperty("frames", out var list) || list.ValueKind != JsonValueKind.Array ||
                    list.GetArrayLength() is <= 0 or > 20000) return null;
                var frames = new MotionFrame[list.GetArrayLength()];
                int i = 0;
                foreach (var r in list.EnumerateArray())
                {
                    if (r.ValueKind != JsonValueKind.Array || r.GetArrayLength() != 4 ||
                        !r[0].TryGetInt32(out var f) || (uint)f >= 8 ||
                        !r[1].TryGetDouble(out var x) || !double.IsFinite(x) ||
                        !r[2].TryGetDouble(out var top) || !double.IsFinite(top) ||
                        !r[3].TryGetDouble(out var size) || !double.IsFinite(size) || size <= 0) return null;
                    frames[i++] = new MotionFrame(f, x, top, size);
                }
                var stride = LoadBitmap(dir, spec.Stride);
                if (stride == null || stride.PixelWidth < 4 || stride.PixelHeight < 2 ||
                    stride.PixelWidth % 4 != 0 || stride.PixelHeight % 2 != 0) return null;
                int cw = stride.PixelWidth / 4, ch = stride.PixelHeight / 2;
                var cells = new BitmapSource[8];
                for (int c = 0; c < 8; c++)
                {
                    var crop = new CroppedBitmap(stride, new Int32Rect((c % 4) * cw, (c / 4) * ch, cw, ch));
                    crop.Freeze();
                    cells[c] = crop;
                }
                return (stepMs, frames, cells);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException
                or NotSupportedException or ArgumentException or InvalidOperationException
                or System.Runtime.InteropServices.ExternalException) { return null; }
        }
    }

    public bool Completed { get; private set; }
    public string LastSurface { get; private set; } = "companion";

    public Welcome(WelcomeConfig spec, string home, bool smoke, bool forceLoading,
        Func<bool> workAvailable, Func<string> currentLocale, Action openWork)
    {
        this.spec = spec;
        this.smoke = smoke;
        this.workAvailable = workAvailable;
        this.currentLocale = currentLocale;
        this.openWork = openWork;
        var resources = Path.Join(AppContext.BaseDirectory, "resources", spec.Resources);
        script = File.ReadAllText(Path.Join(resources, spec.Script));
        directory = home;
        foreach (var part in spec.Directory.Split('/'))
        {
            directory = Path.Join(directory, part);
            if (new DirectoryInfo(directory).LinkTarget != null) throw new IOException("欢迎状态目录不可用。");
        }
        statePath = Path.Join(directory, spec.State);
        LoadState();
        if (smoke) pendingMode = null;
        else pendingMode = "loading";
    }

    public void BindWorkPreStage(Func<long> consumeElapsedMs, Func<bool, bool> onHandoff)
    {
        consumeWorkElapsedMs = consumeElapsedMs;
        onWorkHandoff = onHandoff;
    }

    public static PreStage CreatePreStage(WelcomeConfig spec, bool isEnglish = false) => new(spec, isEnglish);

    public async Task Attach(WebView2 view, string[] pages, string surface)
    {
        var browser = view.CoreWebView2;
        browser.WebMessageReceived += (_, e) =>
        {
            var source = e.Source;
            if (source != browser.Source || !pages.Contains(source)) return;
            try
            {
                var json = e.WebMessageAsJson;
                if (!json.StartsWith("{\"type\":\"welcome\",", StringComparison.Ordinal)) return;
                using var doc = JsonDocument.Parse(json);
                var msg = doc.RootElement;
                if (msg.ValueKind != JsonValueKind.Object || !msg.TryGetProperty("type", out var type) ||
                    !type.ValueEquals("welcome") || !msg.TryGetProperty("welcomeId", out var key) ||
                    !key.TryGetGuid(out var id) || !msg.TryGetProperty("input", out var input)) return;
                var payload = input.Clone();
                view.Dispatcher.InvokeAsync(() =>
                {
                    if (view.CoreWebView2?.Source != source) return;
                    try
                    {
                        var (value, afterReply) = Handle(surface, payload);
                        if (view.CoreWebView2?.Source == source)
                        {
                            browser.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "welcome", welcomeId = id, value }));
                            afterReply?.Invoke();
                        }
                    }
                    catch (Exception)
                    {
                        if (view.CoreWebView2?.Source == source)
                            browser.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "welcome", welcomeId = id, error = "启动画面状态读取失败。" }));
                    }
                });
            }
            catch (Exception error) when (error is JsonException or InvalidOperationException) { }
        };
        await browser.AddScriptToExecuteOnDocumentCreatedAsync(
            "if (window===top && " + JsonSerializer.Serialize(pages) + ".includes(location.href)) " +
            "document.addEventListener('readystatechange',()=>{\n" + script + "\n},{once:true});");
    }

    public void RecordSurface(string surface)
    {
        if (smoke || !Completed || !spec.Surfaces.Contains(surface) || LastSurface == surface) return;
        LastSurface = surface;
        SaveState(Completed, LastSurface);
    }

    private (object Value, Action? AfterReply) Handle(string pageSurface, JsonElement input)
    {
        if (input.ValueKind != JsonValueKind.Object || !input.TryGetProperty("action", out var actionProp))
            return (new { active = false }, null);
        var action = actionProp.GetString();
        switch (action)
        {
            case "load":
                if (smoke || pendingMode == null || (pageSurface != "work" && workAvailable()))
                    return (new { active = false }, pageSurface == "work" ? () => onWorkHandoff?.Invoke(true) : null);
                var mode = pendingMode;
                if (mode is "loading" or "handoff") pendingMode = null;
                var elapsedMs = pageSurface == "work" ? (consumeWorkElapsedMs?.Invoke() ?? 0) : 0L;
                return (new
                {
                    active = true,
                    mode,
                    surface = pageSurface,
                    workAvailable = workAvailable(),
                    locale = currentLocale(),
                    elapsedMs
                }, pageSurface == "work" ? () => onWorkHandoff?.Invoke(true) : null);
            case "painted":
                if (pageSurface != "work" || !input.TryGetProperty("surface", out var paintSurf) ||
                    paintSurf.ValueKind != JsonValueKind.String || !paintSurf.ValueEquals("work"))
                    return (false, null);
                return (onWorkHandoff?.Invoke(false) ?? false, null);
            case "choose":
                var chosen = input.TryGetProperty("surface", out var surfProp) ? surfProp.GetString() : "companion";
                if (chosen is not ("companion" or "work")) chosen = "companion";
                if (chosen == "work" && !workAvailable()) return (false, null);
                Completed = true;
                LastSurface = chosen;
                SaveState(true, chosen);
                if (chosen == "work")
                {
                    pendingMode = "handoff";
                    openWork();
                }
                else
                {
                    pendingMode = null;
                }
                return (true, null);
            case "dismiss":
                if (!Completed)
                {
                    Completed = true;
                    LastSurface = spec.Surfaces.Contains(pageSurface) ? pageSurface : "companion";
                    SaveState(true, LastSurface);
                }
                pendingMode = null;
                return (true, pageSurface == "work" ? () => onWorkHandoff?.Invoke(false) : null);
            default:
                return (new { active = false }, null);
        }
    }

    private void LoadState()
    {
        try
        {
            if (!File.Exists(statePath)) return;
            var info = new FileInfo(statePath);
            if (info.LinkTarget != null || info.Length <= 0 || info.Length > spec.MaxStateBytes) return;
            using var doc = JsonDocument.Parse(File.ReadAllBytes(statePath));
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object ||
                !root.TryGetProperty("schema", out var schema) || schema.GetInt32() != spec.Schema) return;
            Completed = root.TryGetProperty("completed", out var comp) && comp.ValueKind == JsonValueKind.True;
            if (root.TryGetProperty("surface", out var surf) && surf.GetString() is string s && spec.Surfaces.Contains(s))
                LastSurface = s;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException) { }
    }

    private void SaveState(bool completed, string surface)
    {
        try
        {
            if (new DirectoryInfo(directory).LinkTarget != null) return;
            Directory.CreateDirectory(directory);
            var bytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { schema = spec.Schema, completed, surface }));
            if (bytes.Length > spec.MaxStateBytes) return;
            var temp = statePath + "." + Guid.NewGuid().ToString("N");
            try
            {
                using (var file = File.Open(temp, FileMode.CreateNew, FileAccess.Write)) file.Write(bytes);
                File.Move(temp, statePath, true);
            }
            finally { File.Delete(temp); }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
    }
}
