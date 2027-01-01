using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows;
using Microsoft.Win32;

namespace ChonkyFish;

internal sealed partial class Workspace
{
    private readonly HttpClient? connections;
    private readonly Func<object>? companionMeta;
    private readonly Action? closeSettingsOverlay;
    private bool pickingMigration;

    private JsonObject? ReadCompanionMeta()
    {
        var meta = companionMeta?.Invoke();
        return meta == null ? null : JsonSerializer.SerializeToNode(meta)?.AsObject();
    }

    private static async Task<byte[]?> ReadBoundedBytesAsync(HttpContent content, long maxBytes)
    {
        if (content.Headers.ContentLength is long len && len > maxBytes) return null;
        using var stream = await content.ReadAsStreamAsync();
        using var ms = new MemoryStream();
        var buf = new byte[81920];
        long total = 0;
        int read;
        while ((read = await stream.ReadAsync(buf)) > 0)
        {
            total += read;
            if (total > maxBytes) return null;
            ms.Write(buf, 0, read);
        }
        return ms.ToArray();
    }

    private HttpClient CreateSettingsClient(string origin)
    {
        var address = new Uri(origin);
        if (address.Scheme != Uri.UriSchemeHttp || address.Host != "127.0.0.1" || address.AbsolutePath != "/")
            throw new InvalidOperationException("无效的本机工作台服务地址。");
        return new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false, UseProxy = false }) {
            BaseAddress = address, Timeout = TimeSpan.FromSeconds(Math.Max(limits.GetProperty("mcpTimeout").GetInt32(), limits.GetProperty("cuaTimeout").GetInt32())),
            MaxResponseContentBufferSize = limits.GetProperty("maxResponseBytes").GetInt32(),
        };
    }

    // Only the host supplies the origin, HTTP method, route and work scope.
    private async Task RequestConnectionAsync(string type, string requestId, JsonElement request)
    {
        try
        {
            if (request.GetProperty("action").GetString() is not string action ||
                !limits.GetProperty(type + "Routes").TryGetProperty(action, out var route) ||
                request.GetProperty("input") is not { ValueKind: JsonValueKind.Object } input)
                throw new JsonException();
            using var message = new HttpRequestMessage(new HttpMethod(route[0].GetString()!), route[1].GetString()!);
            if (message.Method != HttpMethod.Get)
            {
                var json = input.GetRawText();
                if (Encoding.UTF8.GetByteCount(json) > limits.GetProperty(type + "RequestBytes").GetInt32())
                    throw new JsonException();
                message.Content = new StringContent(json, Encoding.UTF8, "application/json");
            }
            using var response = await connections!.SendAsync(message);
            var data = JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsByteArrayAsync());
            if (data.ValueKind != JsonValueKind.Object) throw new JsonException();
            Reply(new { requestId, ok = true, data });
        }
        catch (Exception error) when (error is HttpRequestException or OperationCanceledException or
            InvalidOperationException or JsonException or KeyNotFoundException)
        { Reply(new { requestId, ok = false, error = type == "mcp" ? "MCP 服务管理暂不可用。" : "桌面操控服务暂不可用。" }); }
    }

    private async Task RequestCompanionSettingsAsync(string requestId, JsonElement request)
    {
        try
        {
            var action = request.GetProperty("action").GetString();
            if (action == "closeOverlay")
            {
                Dispatcher.Invoke(() => closeSettingsOverlay?.Invoke());
                Reply(new { requestId, ok = true, data = new { ok = true } });
                return;
            }
            if (action == "meta")
            {
                var metaJson = ReadCompanionMeta();
                metaJson ??= new JsonObject { ["ok"] = false };
                if (metaJson["active"]?["state"]?.GetValue<bool>() == true && connections != null && limits.TryGetProperty("routeState", out var stateRoute))
                {
                    try
                    {
                        using var sResp = await connections.GetAsync(stateRoute.GetString());
                        if (sResp.IsSuccessStatusCode)
                        {
                            using var doc = JsonDocument.Parse(await sResp.Content.ReadAsByteArrayAsync());
                            if (doc.RootElement.TryGetProperty("state", out var st) && st.TryGetProperty("name", out var nm) && nm.ValueKind == JsonValueKind.String)
                            {
                                var cleaned = Regex.Replace(nm.GetString()!, @"[\x00-\x1f\x7f]", "").Trim();
                                if (cleaned.Length > 32) cleaned = cleaned[..32];
                                metaJson["petName"] = cleaned;
                            }
                        }
                    }
                    catch { /* keep empty petName fallback */ }
                }
                Reply(new { requestId, ok = true, data = metaJson });
                return;
            }
            if (action == "speakerProfile")
            {
                var meta = ReadCompanionMeta();
                bool voiceEnabled = meta?["active"]?["voice"]?.GetValue<bool>() == true;
                bool allowed = CanPromptSettings && (IsActive || overlayMode) && Window.GetWindow(this)?.IsActive == true && voiceEnabled;
                object result = await SpeakerProfile.ForHome(home).HandleSettingsAsync(request, allowed).ConfigureAwait(true);
                Reply(new { requestId, ok = true, data = result });
                return;
            }
            if (action is "mcp" or "cua")
            {
                var metaJson = ReadCompanionMeta();
                if (metaJson?["active"]?[action]?.GetValue<bool>() != true)
                {
                    Reply(new { requestId, ok = false, error = action == "mcp" ? "陪伴 MCP 插件未启用。" : "陪伴桌面操控插件未启用。" });
                    return;
                }
                var routeKey = action == "mcp" ? "companionMcpRoutes" : "companionCuaRoutes";
                if (request.GetProperty("op").GetString() is not string op ||
                    !limits.GetProperty(routeKey).TryGetProperty(op, out var cRoute) ||
                    request.GetProperty("input") is not { ValueKind: JsonValueKind.Object } cInput)
                    throw new JsonException();
                using var cMsg = new HttpRequestMessage(new HttpMethod(cRoute[0].GetString()!), cRoute[1].GetString()!);
                if (cMsg.Method != HttpMethod.Get)
                {
                    var json = cInput.GetRawText();
                    if (Encoding.UTF8.GetByteCount(json) > limits.GetProperty(action + "RequestBytes").GetInt32())
                        throw new JsonException();
                    cMsg.Content = new StringContent(json, Encoding.UTF8, "application/json");
                }
                using var cResp = await connections!.SendAsync(cMsg);
                var cData = JsonSerializer.Deserialize<JsonElement>(await cResp.Content.ReadAsByteArrayAsync());
                if (cData.ValueKind != JsonValueKind.Object) throw new JsonException();
                Reply(new { requestId, ok = true, data = cData });
                return;
            }
            if (action == "http")
            {
                if (request.GetProperty("op").GetString() is not string op ||
                    !limits.GetProperty("companionSettingsRoutes").TryGetProperty(op, out var route))
                    throw new JsonException();
                var method = new HttpMethod(route[0].GetString()!);
                var path = route[1].GetString()!;
                if (op == "migrationStatus" && request.TryGetProperty("input", out var statusInput) && statusInput.ValueKind != JsonValueKind.Null)
                {
                    string? id = null;
                    var valid = statusInput.ValueKind == JsonValueKind.Object;
                    if (valid)
                    {
                        var props = statusInput.EnumerateObject().Take(2).ToList();
                        if (props.Count > 0)
                        {
                            id = props.Count == 1 && props[0].Name == "id" && props[0].Value.ValueKind == JsonValueKind.String
                                ? props[0].Value.GetString() : null;
                            valid = method == HttpMethod.Get && id != null &&
                                Guid.TryParseExact(id, "D", out var uuid) &&
                                string.Equals(uuid.ToString("D"), id, StringComparison.Ordinal) &&
                                id[14] == '4' && id[19] is '8' or '9' or 'a' or 'b';
                        }
                    }
                    if (!valid)
                    {
                        Reply(new { requestId, ok = true, data = new { ok = false, status = 400, error = "无效的陪伴设置请求。" } });
                        return;
                    }
                    if (id != null) path += "?id=" + id;
                }
                using var message = new HttpRequestMessage(method, path);
                if (request.TryGetProperty("expectedRevision", out var revEl) &&
                    revEl.GetString() is string rev && Regex.IsMatch(rev, @"\A[a-fA-F0-9]{64}\z"))
                {
                    message.Headers.TryAddWithoutValidation("x-config-revision", rev);
                }
                if (message.Method != HttpMethod.Get && message.Method != HttpMethod.Head)
                {
                    var payload = request.TryGetProperty("input", out var inputEl) ? inputEl.GetRawText() : "{}";
                    if (Encoding.UTF8.GetByteCount(payload) > limits.GetProperty("maxRequestBytes").GetInt32())
                        throw new JsonException();
                    message.Content = new StringContent(payload, Encoding.UTF8, "application/json");
                }
                using var response = await connections!.SendAsync(message);
                var raw = await response.Content.ReadAsByteArrayAsync();
                object? body = raw.Length > 0 ? JsonSerializer.Deserialize<JsonElement>(raw) : null;
                Reply(new { requestId, ok = true, data = new { ok = response.IsSuccessStatusCode, status = (int)response.StatusCode, data = body } });
                return;
            }
            if (action == "voiceSynthesize")
            {
                var metaJson = ReadCompanionMeta();
                if (metaJson?["active"]?["voice"]?.GetValue<bool>() != true || connections == null)
                {
                    Reply(new { requestId, ok = true, data = new { ok = false, status = 403, error = "语音插件未启用。" } });
                    return;
                }
                if (!request.TryGetProperty("input", out var vInput) || vInput.ValueKind != JsonValueKind.Object ||
                    !vInput.TryGetProperty("action", out var vAct) || vAct.GetString() != "synthesize")
                {
                    Reply(new { requestId, ok = true, data = new { ok = false, status = 400, error = "无效的试听请求。" } });
                    return;
                }
                var payload = vInput.GetRawText();
                if (Encoding.UTF8.GetByteCount(payload) > limits.GetProperty("maxRequestBytes").GetInt32())
                    throw new JsonException();
                var maxWavBytes = limits.GetProperty("voiceWavBytes").GetInt64();
                var previewRoute = limits.GetProperty("routeVoicePreview").GetString()!;
                using var message = new HttpRequestMessage(HttpMethod.Post, previewRoute)
                {
                    Content = new StringContent(payload, Encoding.UTF8, "application/json"),
                };
                using var response = await connections.SendAsync(message, HttpCompletionOption.ResponseHeadersRead);
                if (!response.IsSuccessStatusCode)
                {
                    var errBytes = await ReadBoundedBytesAsync(response.Content, limits.GetProperty("maxResponseBytes").GetInt64());
                    object? errBody = errBytes is { Length: > 0 } ? JsonSerializer.Deserialize<JsonElement>(errBytes) : null;
                    Reply(new { requestId, ok = true, data = new { ok = false, status = (int)response.StatusCode, data = errBody } });
                    return;
                }
                var mediaType = response.Content.Headers.ContentType?.MediaType ?? "";
                if (!mediaType.Contains("text/event-stream", StringComparison.OrdinalIgnoreCase))
                {
                    var bodyBytes = await ReadBoundedBytesAsync(response.Content, limits.GetProperty("maxResponseBytes").GetInt64());
                    object? jsonBody = bodyBytes is { Length: > 0 } ? JsonSerializer.Deserialize<JsonElement>(bodyBytes) : null;
                    Reply(new { requestId, ok = true, data = new { ok = false, status = (int)response.StatusCode, data = jsonBody } });
                    return;
                }
                using var stream = await response.Content.ReadAsStreamAsync();
                using var reader = new StreamReader(stream, Encoding.UTF8);
                using var wav = new MemoryStream();
                var block = new StringBuilder();
                string? errorCode = null;
                long frameBytes = 0;
                long maxStreamBytes = maxWavBytes * 2 + 1024 * 1024;
                async Task<bool> ProcessFrameAsync()
                {
                    var text = block.ToString();
                    block.Clear();
                    foreach (var rawLine in text.Split('\n'))
                    {
                        var line = rawLine.TrimEnd('\r');
                        if (!line.StartsWith("data:", StringComparison.Ordinal)) continue;
                        try
                        {
                            using var evtDoc = JsonDocument.Parse(line[5..].Trim());
                            var evt = evtDoc.RootElement;
                            if (!evt.TryGetProperty("type", out var tEl)) continue;
                            var evType = tEl.GetString();
                            if (evType == "audio" &&
                                evt.TryGetProperty("format", out var fmt) &&
                                fmt.TryGetProperty("codec", out var codec) &&
                                codec.GetString() == "wav" &&
                                evt.TryGetProperty("data", out var dataEl) &&
                                dataEl.GetString() is string b64)
                            {
                                var chunk = Convert.FromBase64String(b64);
                                if (wav.Length + chunk.Length > maxWavBytes) return false;
                                await wav.WriteAsync(chunk);
                            }
                            else if (evType == "error")
                            {
                                errorCode = evt.TryGetProperty("code", out var cEl) && cEl.GetString() is string c ? c : "TTS_FAILED";
                            }
                        }
                        catch (JsonException) { }
                        catch (FormatException) { }
                    }
                    return true;
                }
                while (await reader.ReadLineAsync() is string line)
                {
                    frameBytes += Encoding.UTF8.GetByteCount(line) + 1;
                    if (frameBytes > maxStreamBytes)
                    {
                        Reply(new { requestId, ok = true, data = new { ok = false, status = 413, error = "试听音频超过大小限制。" } });
                        return;
                    }
                    if (line.Length == 0)
                    {
                        if (!await ProcessFrameAsync())
                        {
                            Reply(new { requestId, ok = true, data = new { ok = false, status = 413, error = "试听音频超过大小限制。" } });
                            return;
                        }
                    }
                    else
                    {
                        block.Append(line).Append('\n');
                    }
                }
                if (block.Length > 0 && !await ProcessFrameAsync())
                {
                    Reply(new { requestId, ok = true, data = new { ok = false, status = 413, error = "试听音频超过大小限制。" } });
                    return;
                }
                Reply(new
                {
                    requestId,
                    ok = true,
                    data = new
                    {
                        ok = errorCode == null,
                        status = (int)response.StatusCode,
                        wavBase64 = wav.Length > 0 ? Convert.ToBase64String(wav.ToArray()) : null,
                        error = errorCode,
                    },
                });
                return;
            }
            if (action == "migrationDownload")
            {
                var metaJson = ReadCompanionMeta();
                if (metaJson?["active"]?["migration"]?.GetValue<bool>() != true || connections == null)
                {
                    Reply(new { requestId, ok = true, data = new { ok = false, error = "迁移插件未启用。" } });
                    return;
                }
                if (!CanPromptSettings || pickingMigration)
                {
                    Reply(new { requestId, ok = true, data = new { ok = false, cancelled = true } });
                    return;
                }
                var exportId = request.TryGetProperty("id", out var idEl) ? idEl.GetString() : null;
                if (string.IsNullOrEmpty(exportId) || !Regex.IsMatch(exportId, @"\A[A-Za-z0-9_-]{1,128}\z"))
                {
                    Reply(new { requestId, ok = true, data = new { ok = false, error = "导出编号无效。" } });
                    return;
                }
                pickingMigration = true;
                try
                {
                    string? dest = null;
                    await Dispatcher.InvokeAsync(() =>
                    {
                        if (!CanPromptSettings) return;
                        var picker = new SaveFileDialog
                        {
                            FileName = "chonkyfish.fishpack",
                            DefaultExt = ".fishpack",
                            Filter = "ChonkyFish Pack (*.fishpack)|*.fishpack|ZIP (*.zip)|*.zip",
                            AddExtension = true,
                            OverwritePrompt = true,
                        };
                        if (picker.ShowDialog(Window.GetWindow(this)) == true && CanPromptSettings) dest = picker.FileName;
                    });
                    if (string.IsNullOrEmpty(dest))
                    {
                        Reply(new { requestId, ok = true, data = new { ok = false, cancelled = true } });
                        return;
                    }
                    var maxBytes = limits.GetProperty("migrationMaxBytes").GetInt64();
                    var exportRoute = limits.GetProperty("routeMigrationExport").GetString()!;
                    using var response = await connections.GetAsync($"{exportRoute}?id={Uri.EscapeDataString(exportId)}", HttpCompletionOption.ResponseHeadersRead);
                    if (!response.IsSuccessStatusCode || (response.Content.Headers.ContentLength is long len && len > maxBytes))
                    {
                        Reply(new { requestId, ok = false, error = "下载资料包失败。" });
                        return;
                    }
                    var tmpPath = dest + ".part-" + Guid.NewGuid().ToString("N");
                    try
                    {
                        await using (var src = await response.Content.ReadAsStreamAsync())
                        await using (var dst = new FileStream(tmpPath, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, true))
                        {
                            var buf = new byte[81920];
                            long total = 0;
                            int read;
                            while ((read = await src.ReadAsync(buf)) > 0)
                            {
                                total += read;
                                if (total > maxBytes)
                                {
                                    throw new InvalidDataException("资料包超过大小限制。");
                                }
                                await dst.WriteAsync(buf.AsMemory(0, read));
                            }
                        }
                        File.Move(tmpPath, dest, true);
                        Reply(new { requestId, ok = true, data = new { ok = true } });
                    }
                    catch
                    {
                        try { if (File.Exists(tmpPath)) File.Delete(tmpPath); } catch { }
                        Reply(new { requestId, ok = false, error = "下载资料包失败。" });
                    }
                }
                finally { pickingMigration = false; }
                return;
            }
            if (action == "migrationInspectPick")
            {
                var metaJson = ReadCompanionMeta();
                if (metaJson?["active"]?["migration"]?.GetValue<bool>() != true || connections == null)
                {
                    Reply(new { requestId, ok = true, data = new { ok = false, error = "迁移插件未启用。" } });
                    return;
                }
                if (!CanPromptSettings || pickingMigration)
                {
                    Reply(new { requestId, ok = true, data = new { ok = false, cancelled = true } });
                    return;
                }
                pickingMigration = true;
                try
                {
                    string? srcPath = null;
                    await Dispatcher.InvokeAsync(() =>
                    {
                        if (!CanPromptSettings) return;
                        var picker = new OpenFileDialog
                        {
                            Filter = "ChonkyFish Pack (*.fishpack;*.zip)|*.fishpack;*.zip",
                            Multiselect = false,
                            CheckFileExists = true,
                        };
                        if (picker.ShowDialog(Window.GetWindow(this)) == true && CanPromptSettings) srcPath = picker.FileName;
                    });
                    if (string.IsNullOrEmpty(srcPath))
                    {
                        Reply(new { requestId, ok = true, data = new { ok = false, cancelled = true } });
                        return;
                    }
                    var info = new FileInfo(srcPath);
                    var maxBytes = limits.GetProperty("migrationMaxBytes").GetInt64();
                    if (!info.Exists || info.LinkTarget != null || info.Length > maxBytes)
                    {
                        Reply(new { requestId, ok = true, data = new { ok = false, error = "资料包超过大小限制。" } });
                        return;
                    }
                    var inspectRoute = limits.GetProperty("routeMigrationInspect").GetString()!;
                    await using var fs = new FileStream(srcPath, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, true);
                    using var content = new StreamContent(fs);
                    content.Headers.ContentType = new MediaTypeHeaderValue("application/zip");
                    using var message = new HttpRequestMessage(HttpMethod.Post, inspectRoute) { Content = content };
                    using var response = await connections.SendAsync(message);
                    var raw = await ReadBoundedBytesAsync(response.Content, limits.GetProperty("maxResponseBytes").GetInt64());
                    object? body = raw is { Length: > 0 } ? JsonSerializer.Deserialize<JsonElement>(raw) : null;
                    Reply(new { requestId, ok = true, data = new { ok = response.IsSuccessStatusCode, status = (int)response.StatusCode, data = body } });
                }
                finally { pickingMigration = false; }
                return;
            }
            Reply(new { requestId, ok = false, error = "未识别的陪伴设置操作。" });
        }
        catch (Exception error) when (error is HttpRequestException or OperationCanceledException or
            InvalidOperationException or JsonException or KeyNotFoundException)
        { Reply(new { requestId, ok = false, error = "陪伴设置暂不可用。" }); }
    }
}
