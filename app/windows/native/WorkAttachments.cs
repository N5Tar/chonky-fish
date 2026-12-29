using System;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows;
using Microsoft.Win32;

namespace ChonkyFish;

internal sealed partial class Workspace
{
    private int ComposerLimit(string name) => limits.GetProperty("composer").GetProperty(name).GetInt32();

    private object Reference(string path, bool folder)
    {
        if (path.Length > limits.GetProperty("maxPathChars").GetInt32() || !Path.IsPathFullyQualified(path) ||
            path[1] != ':' || path.Any(char.IsControl) || Path.GetFullPath(path) != path ||
            new DriveInfo(Path.GetPathRoot(path)!).DriveType != DriveType.Fixed) throw new InvalidDataException();
        var extension = Path.GetExtension(path).ToLowerInvariant();
        var kind = folder ? "folder" : extension is ".png" or ".jpg" or ".jpeg" or ".gif" or ".webp" ? "image" : "file";
        return new { path, kind };
    }

    // Drag and paste do not supply persistent filesystem paths. Keep one
    // immutable copy per content hash, and leave picked originals untouched.
    private object ImportAttachment(string name, string data)
    {
        int max = ComposerLimit("maxImportBytes");
        if (data.Length > (max + 2) / 3 * 4 || string.IsNullOrWhiteSpace(name) ||
            name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || name.EndsWith('.') || name.EndsWith(' ') ||
            Regex.IsMatch(name, @"^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]) *(?:\.|$)", RegexOptions.IgnoreCase))
            throw new InvalidDataException();
        var bytes = Convert.FromBase64String(data);
        if (bytes.Length > max) throw new InvalidDataException();
        var digest = Convert.ToHexStringLower(SHA256.HashData(bytes));
        var root = home;
        foreach (var part in new[] { limits.GetProperty("attachments").GetString()!, digest })
        {
            root = Path.Join(root, part);
            if (Directory.CreateDirectory(root).LinkTarget != null) throw new InvalidDataException();
        }
        var path = Path.Join(root, name);
        var result = Reference(path, false);
        try
        {
            using var file = File.Open(path, FileMode.CreateNew, FileAccess.Write);
            file.Write(bytes);
        }
        catch (IOException)
        {
            var existing = new FileInfo(path);
            if (existing.LinkTarget != null || existing.Length != bytes.Length) throw;
            using var file = existing.OpenRead();
            if (Convert.ToHexStringLower(SHA256.HashData(file)) != digest) throw;
        }
        return result;
    }

    private async Task HandleAttachment(string requestId, JsonElement input)
    {
        try
        {
            var op = input.GetProperty("action");
            // Explorer can retain foreground focus across a drop. Only accept
            // supplied bytes in that case, never a picker or a local path.
            bool dropped = op.ValueEquals("import") && input.TryGetProperty("dropped", out var flag) &&
                flag.ValueKind == JsonValueKind.True;
            if (!CanPrompt || (!smoke && !IsActive && !dropped))
            {
                Reply(new { requestId, ok = false, error = "请切回工作台后重新添加附件。" });
                return;
            }
            object data;
            if (op.ValueEquals("import"))
            {
                var name = input.GetProperty("name").GetString()!;
                var contents = input.GetProperty("data").GetString()!;
                data = await Task.Run(() => ImportAttachment(name, contents));
            }
            else if (op.ValueEquals("pick") && !smoke)
            {
                if (input.TryGetProperty("folder", out var folder) && folder.GetBoolean())
                {
                    var dialog = new OpenFolderDialog { Title = "添加文件夹", Multiselect = true };
                    data = dialog.ShowDialog(Window.GetWindow(this)) == true
                        ? dialog.FolderNames.Select(path => Reference(path, true)).ToArray() : Array.Empty<object>();
                }
                else
                {
                    var dialog = new OpenFileDialog { Title = "添加文件", Multiselect = true };
                    data = dialog.ShowDialog(Window.GetWindow(this)) == true
                        ? dialog.FileNames.Select(path => Reference(path, false)).ToArray() : Array.Empty<object>();
                }
                if (((object[])data).Length > ComposerLimit("maxFiles")) throw new InvalidOperationException();
            }
            else throw new InvalidOperationException();
            if (grants.Contains("work.files"))
            {
                var refs = JsonSerializer.SerializeToElement(data is object[] list ? list : new[] { data });
                foreach (var item in refs.EnumerateArray()) RememberSelection(item.GetProperty("path").GetString()!);
            }
            Reply(new { requestId, ok = true, data });
        }
        catch (Exception error)
        {
            var reason = error switch
            {
                InvalidDataException => "附件名称、路径或大小不符合要求。",
                UnauthorizedAccessException => "没有权限访问附件或写入附件目录。",
                IOException => "无法读写附件，请检查文件占用和磁盘空间。",
                _ => "无法添加附件。请检查文件名、位置、大小和数量。"
            };
            Reply(new { requestId, ok = false, error = reason });
        }
    }

    private async Task SmokeAttachments()
    {
        await VerifyAsync("!document.querySelector('#attach').hidden");
        await Browser.ExecuteScriptAsync("""
            const dropped = new DataTransfer()
            dropped.items.add(new File(['本机附件测试'], '样本.txt', { type: 'text/plain' }))
            dropped.items.add(new File(['第二个'], '第二个.txt'))
            document.querySelector('#draftBox').dispatchEvent(new DragEvent('drop', {dataTransfer:dropped, bubbles:true}))
            const more = new DataTransfer()
            more.items.add(new File(['追加'], '追加.txt'))
            document.querySelector('#draftBox').dispatchEvent(new DragEvent('drop', {dataTransfer:more, bubbles:true}))
            """);
        await VerifyAsync("!!document.querySelector('[aria-label=\"移除 样本.txt\"]') && !document.querySelector('#save') && !document.querySelector('#saveStatus').textContent");
        await VerifyAsync("document.querySelectorAll('#attachedFiles .attached').length === 3");
        var copied = Directory.GetFiles(Path.Join(home, limits.GetProperty("attachments").GetString()!), "样本.txt", SearchOption.AllDirectories);
        if (copied.Length != 1 || File.ReadAllText(copied[0]) != "本机附件测试") throw new IOException("附件导入失败");
        await Browser.ExecuteScriptAsync("""
            document.querySelector('.attachment-link').click()
            """);
        await VerifyAsync("document.querySelector('#inspectorBody .preview-body')?.textContent.includes('本机附件测试')");
        await Browser.ExecuteScriptAsync("""
            document.querySelector('[aria-label="移除 样本.txt"]').click()
            document.querySelector('[aria-label="移除 第二个.txt"]').click()
            document.querySelector('[aria-label="移除 追加.txt"]').click()
            const attachments = window.webkit.messageHandlers.workAttachments
            attachments.postMessage({ action: 'import', name: '../越界.txt', data: 'YQ==' }).catch(() => window.invalidAttachment = true)
            attachments.postMessage({ action: 'suggest', root: document.querySelector('#directory').title, trigger: '@', query: '示例' })
              .then(items => window.referenceFound = items.some(item => item.label === '示例.md'))
            """);
        await VerifyAsync("!!window.invalidAttachment && !!window.referenceFound && document.querySelector('#attachedFiles').hidden");
        Console.WriteLine("Attachment import, removal, path validation and project suggestions OK");
    }
}
