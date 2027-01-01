using System;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;

namespace ChonkyFish;

// The lightweight composer uses the same conversation as the full panel. No
// conversation IDs, prompts, credentials or messages are stored by the shell.
internal sealed class QuickChat : Window
{
    private enum ReplyKind
    {
        Idle,
        TooLong,
        Thinking,
        NoReplyError,
        RawMessage,
    }

    private readonly HttpClient http = new(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false });
    private readonly Companion host;
    private ReplyKind replyKind = ReplyKind.Idle;
    private readonly TextBlock headerTitle = new()
    {
        VerticalAlignment = VerticalAlignment.Center,
        FontSize = 17, FontWeight = FontWeights.SemiBold
    };
    private readonly Button panelButton = new()
    {
        Background = Brushes.Transparent, Foreground = Brushes.SteelBlue,
        HorizontalAlignment = HorizontalAlignment.Right, Cursor = Cursors.Hand, BorderThickness = new Thickness(0)
    };
    private readonly TextBlock hintText = new()
    {
        Foreground = Brushes.SlateGray,
        VerticalAlignment = VerticalAlignment.Center, FontSize = 12
    };
    private readonly TextBox input = new()
    {
        AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, FontSize = 15, MinLines = 2, MaxLines = 5,
        VerticalScrollBarVisibility = ScrollBarVisibility.Auto, BorderThickness = new Thickness(0),
        Background = Brushes.Transparent, Padding = new Thickness(10), VerticalContentAlignment = VerticalAlignment.Center,
    };
    private readonly TextBox reply = new()
    {
        IsReadOnly = true, BorderThickness = new Thickness(0), Background = Brushes.Transparent,
        TextWrapping = TextWrapping.Wrap, MaxHeight = 184, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
        Margin = new Thickness(0, 13, 0, 15), FontSize = 14, Foreground = Brushes.DarkSlateGray,
    };
    private readonly Button send = new()
    {
        Padding = new Thickness(19, 6, 19, 6), IsDefault = false,
        Background = new SolidColorBrush(Color.FromRgb(19, 104, 185)), Foreground = Brushes.White,
        BorderThickness = new Thickness(0), Cursor = Cursors.Hand, HorizontalAlignment = HorizontalAlignment.Right
    };

    private string L(string zh, string en) => host.IsEnglish ? en : zh;

    private void SyncReplyText()
    {
        reply.Text = replyKind switch
        {
            ReplyKind.Idle => L("和鱼鱼说点什么吧。这里与面板里的悄悄话同步。", "Say something to ChonkyFish. Synced with whispers in the panel."),
            ReplyKind.TooLong => L("消息太长，请分段发送。", "Message is too long. Please split it into shorter messages."),
            ReplyKind.Thinking => L("鱼鱼正在想…", "ChonkyFish is thinking…"),
            ReplyKind.NoReplyError => L("暂时没有收到回复，请在完整对话中查看进度。", "No reply received yet. Check progress in the full chat."),
            _ => reply.Text,
        };
    }

    public void ApplyLocale()
    {
        Title = L("大肥鱼 · 快速对话", "ChonkyFish · Quick Chat");
        headerTitle.Text = L("快速对话", "Quick Chat");
        panelButton.Content = L("查看完整对话  ↗", "Open Full Chat  ↗");
        send.Content = L("发送", "Send");
        hintText.Text = L("Enter 发送   Shift + Enter 换行", "Enter to send   Shift + Enter for newline");
        SyncReplyText();
    }

    public QuickChat(Companion host, Action openChat, ImageSource avatar)
    {
        this.host = host;
        WindowStartupLocation = WindowStartupLocation.CenterScreen;
        ResizeMode = ResizeMode.NoResize;
        Width = 405;
        SizeToContent = SizeToContent.Height;
        Topmost = true;
        ShowInTaskbar = false;
        FontFamily = new FontFamily("Microsoft YaHei UI");
        Background = Brushes.White;
        var header = new DockPanel();
        header.Children.Add(new Image { Width = 35, Height = 35, Source = avatar, Margin = new Thickness(0, 0, 8, 0) });
        header.Children.Add(headerTitle);
        panelButton.Click += (_, _) => { Hide(); openChat(); };
        header.Children.Add(panelButton);
        var composer = new Border
        {
            Background = new SolidColorBrush(Color.FromRgb(244, 248, 253)), CornerRadius = new CornerRadius(8),
            BorderBrush = new SolidColorBrush(Color.FromRgb(221, 230, 242)), BorderThickness = new Thickness(1),
            Child = input
        };
        var footer = new DockPanel { Margin = new Thickness(0, 12, 0, 0) };
        footer.Children.Add(hintText);
        footer.Children.Add(send);
        Content = new StackPanel { Margin = new Thickness(18), Children = { header, reply, composer, footer } };
        ApplyLocale();
        Closing += (_, e) => { if (host.Running) { e.Cancel = true; Hide(); } };
        Closed += (_, _) => http.Dispose();
        send.Click += async (_, _) => await Submit();
        PreviewKeyDown += async (_, e) =>
        {
            if (e.Key == Key.Escape) { Hide(); e.Handled = true; }
            if (e.Key != Key.Enter || Keyboard.Modifiers != ModifierKeys.None || !input.IsKeyboardFocused) return;
            e.Handled = true;
            if (!e.IsRepeat) await Submit();
        };
    }

    public void Open()
    {
        Show();
        Activate();
        input.Focus();
    }

    private async System.Threading.Tasks.Task Submit()
    {
        string text = input.Text.Trim();
        if (text.Length == 0 || !send.IsEnabled || !host.Running) return;
        var json = JsonSerializer.SerializeToUtf8Bytes(new { text });
        if (json.Length > host.Config.Chat.MaxBodyBytes) { replyKind = ReplyKind.TooLong; SyncReplyText(); return; }
        send.IsEnabled = false;
        input.IsReadOnly = true;
        replyKind = ReplyKind.Thinking;
        SyncReplyText();
        try
        {
            using var body = new ByteArrayContent(json);
            body.Headers.ContentType = new MediaTypeHeaderValue("application/json");
            using var response = await http.PostAsync(host.Origin + host.Config.Turn, body);
            using var doc = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync());
            var result = doc.RootElement;
            bool success = result.GetProperty("ok").GetBoolean();
            replyKind = ReplyKind.RawMessage;
            reply.Text = result.GetProperty(success ? "text" : "error").GetString();
            if (success) input.Clear();
            reply.ScrollToHome();
        }
        catch (Exception e) when (e is HttpRequestException or OperationCanceledException or JsonException or
            System.Collections.Generic.KeyNotFoundException or InvalidOperationException)
        {
            replyKind = ReplyKind.NoReplyError;
            SyncReplyText();
        }
        finally
        {
            input.IsReadOnly = false;
            send.IsEnabled = true;
            if (IsActive) input.Focus();
        }
    }
}
