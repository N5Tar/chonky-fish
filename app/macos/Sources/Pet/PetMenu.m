#import "PetMenu.h"
#import "PetHostProcess.h"
#import "PanelAppearance.h"
#import "PanelWelcome.h"
#import "PetBuildConfig.h"
#import "CompanionVoice.h"
#import "SpeakerProfile.h"
#import "WorkWindow.h"
#import <WebKit/WebKit.h>

// Only the visible document is attached to the panel. Each side retains its own WebView and bridge.
static NSWindow *HomeWindow;
static WKWebView *CompanionWeb;
static CompanionVoice *PetCompanionVoice;
static BOOL HomeShowsWork;
static id LocaleObserver;
static id SpeakerProfileObserver;
static void NotifySpeakerProfileChanged(void);
static NSString *const LastCompanionPage = @"PanelCompanionPage";
static NSString *const LastPageIsWork = @"PanelShowsWork";
static NSString *const LastPanelOpen = @"PanelOpenOnLaunch";

static NSString *MenuL(NSString *zh, NSString *en) {
    return PetHostProcess.shared.isEnglish ? en : zh;
}

static void SyncPanelTitle(void) {
    if (!HomeWindow) return;
    HomeWindow.title = HomeShowsWork
        ? MenuL(@"大肥鱼 · 工作台", @"ChonkyFish · Workbench")
        : MenuL(@"大肥鱼", @"ChonkyFish");
}

@interface PetMainWindow : NSWindow
@end

@implementation PetMainWindow
- (void)orderOut:(id)sender {
    [PetCompanionVoice stop];
    [super orderOut:sender];
}
- (void)close {
    [PetCompanionVoice stop];
    [super close];
}
- (void)sendEvent:(NSEvent *)event {
    // Full-size WebKit content paints the wallpaper behind the transparent
    // title bar. Only reclaim clicks there that AppKit would send to the page.
    if (event.type == NSEventTypeLeftMouseDown && (event.clickCount == 1 || event.clickCount == 2) &&
        (self.styleMask & NSWindowStyleMaskFullSizeContentView) &&
        !(self.styleMask & NSWindowStyleMaskFullScreen) && !self.attachedSheet &&
        event.locationInWindow.y >= NSMaxY(self.contentLayoutRect)) {
        NSView *root = self.contentView;
        while (root.superview) root = root.superview;
        NSView *hit = [root hitTest:event.locationInWindow];
        if ([hit isDescendantOf:self.contentView]) {
            if (event.clickCount == 2) [self performZoom:nil];
            else [self performWindowDragWithEvent:event];
            return;
        }
    }
    [super sendEvent:event];
}
@end

NSWindow *PetPanelWindow(void) {
    if (!HomeWindow) {
        HomeWindow = [[PetMainWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1100, 760)
            styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
            backing:NSBackingStoreBuffered defer:NO];
        HomeWindow.minSize = NSMakeSize(720, 520);
        HomeWindow.titlebarAppearsTransparent = YES;
        HomeWindow.backgroundColor = [NSColor colorWithSRGBRed:0.984 green:0.992 blue:1.0 alpha:1.0];
        HomeWindow.releasedWhenClosed = NO;
        [HomeWindow center];
    }
    return HomeWindow;
}

BOOL PetShouldRestorePanelOnLaunch(void) {
    NSUserDefaults *defaults = NSUserDefaults.standardUserDefaults;
    // Closing the panel window during a session only hides it; relaunching the app
    // always restores the last opened view (Work or Companion) once it has been used.
    return [defaults objectForKey:LastPageIsWork] != nil || [defaults boolForKey:LastPanelOpen];
}

void PetShowPanelPage(NSView *page, BOOL work) {
    NSWindow *window = PetPanelWindow();
    if (!LocaleObserver) {
        LocaleObserver = [NSNotificationCenter.defaultCenter addObserverForName:ChonkyFishLocaleChangedNotification
            object:PetHostProcess.shared queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) {
                SyncPanelTitle();
                if ([note.userInfo[@"source"] isEqual:@"work"] && CompanionWeb && !CompanionWeb.loading) {
                    [CompanionWeb reload];
                }
            }];
    }
    if (!SpeakerProfileObserver) {
        SpeakerProfileObserver = [NSNotificationCenter.defaultCenter
            addObserverForName:ChonkyFishSpeakerProfileChangedNotification object:nil
            queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) {
                (void)note;
                [PetCompanionVoice stop];
                NotifySpeakerProfileChanged();
            }];
    }
    if (window.contentView != page) {
        if (window.contentView == CompanionWeb) [PetCompanionVoice stop];
        page.frame = window.contentView.bounds;
        window.contentView = page;
        [window makeFirstResponder:page];
    }
    HomeShowsWork = work;
    SyncPanelTitle();
    NSUserDefaults *defaults = NSUserDefaults.standardUserDefaults;
    [defaults setBool:work forKey:LastPageIsWork];
    [defaults setBool:YES forKey:LastPanelOpen];
    [PanelWelcome recordSurface:work ? @"work" : @"companion"];
    if (window.isMiniaturized) [window deminiaturize:nil];
    [window makeKeyAndOrderFront:nil];
    [PanelAppearance present:window];
    [NSApp activateIgnoringOtherApps:YES];
}

static NSURL *PageURL(NSInteger port, NSString *path) {
    return [NSURL URLWithString:[NSString stringWithFormat:@"http://127.0.0.1:%ld%@", (long)port, path]];
}

// The port changes between launches. Only keep the ID of an enabled, registered page.
static NSDictionary<NSString *, NSArray<NSString *> *> *PanelPages(void) {
    static NSDictionary *pages;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ pages = CHONKYFISH_PANEL_PAGES; });
    return pages;
}

static NSString *ActivePagePath(NSString *identifier) {
    NSArray *entry = identifier ? PanelPages()[identifier] : nil;
    return entry && [PetHostProcess.shared isPluginActive:entry[1]] ? entry[0] : nil;
}

static NSString *PageIdentifier(NSURL *url, NSInteger port) {
    if (!url || port <= 0) return nil;
    for (NSString *identifier in PanelPages()) {
        if ([url isEqual:PageURL(port, PanelPages()[identifier][0])]) return ActivePagePath(identifier) ? identifier : nil;
    }
    return nil;
}

static NSString *EntryPathFor(BOOL plugins, BOOL preferChat) {
    if (plugins) return @CHONKYFISH_ROUTE_PLUGINS;
    if (preferChat) {
        return ActivePagePath(@"chat")
            ?: ActivePagePath([NSUserDefaults.standardUserDefaults stringForKey:LastCompanionPage])
            ?: ActivePagePath(@"home") ?: @CHONKYFISH_ROUTE_PLUGINS;
    }
    return ActivePagePath([NSUserDefaults.standardUserDefaults stringForKey:LastCompanionPage])
        ?: ActivePagePath(@"chat") ?: ActivePagePath(@"home") ?: @CHONKYFISH_ROUTE_PLUGINS;
}

static NSString *EntryPath(BOOL plugins) {
    return EntryPathFor(plugins, NO);
}

static void ShowNotice(NSString *title, NSString *message) {
    NSAlert *alert = [NSAlert new];
    alert.messageText = title;
    alert.informativeText = message;
    [alert runModal];
}

static NSString *ConfirmationDetails(NSDictionary *plugin, NSArray<NSDictionary *> *affected) {
    NSArray *permissions = [plugin[@"permissions"] isKindOfClass:NSArray.class] ? plugin[@"permissions"] : @[];
    NSMutableString *details = [NSMutableString stringWithFormat:@"插件标识　%@\n版本　%@\n声明权限　%@",
        plugin[@"id"], plugin[@"version"] ?: @"未知", permissions.count ? [permissions componentsJoinedByString:@"、"] : @"无"];
    if ([permissions containsObject:@"full-access"]) [details appendFormat:@"\n\n%@", @CHONKYFISH_FULL_ACCESS_NOTICE];
    NSMutableSet *granted = [NSMutableSet setWithArray:permissions];
    BOOL files = [plugin[@"id"] isEqual:@CHONKYFISH_PLUGIN_WORK_FILES];
    BOOL codex = [plugin[@"id"] isEqual:@CHONKYFISH_PLUGIN_WORK_CODEX];
    for (NSDictionary *child in plugin[@"includes"]) {
        NSArray *grants = child[@"permissions"];
        [details appendFormat:@"\n同时启用　%@（%@）　%@", child[@"title"], child[@"version"],
            grants.count ? [grants componentsJoinedByString:@"、"] : @"无额外权限"];
        [granted addObjectsFromArray:grants];
        files |= [child[@"id"] isEqual:@CHONKYFISH_PLUGIN_WORK_FILES];
        codex |= [child[@"id"] isEqual:@CHONKYFISH_PLUGIN_WORK_CODEX];
    }
    if ([plugin[@"group"] isEqual:@"work"] && ![granted containsObject:@"work.execute"]) {
        if (files)
            [details appendString:@"\n\n文件预览可读取当前用户可访问的本机文件，包括项目外的文件。"];
        if ([granted containsObject:@"network"])
            [details appendString:@"\n\n内嵌浏览器可联网访问网页。"];
        if ([granted containsObject:@"work.automate"])
            [details appendString:@"\n\n网页自动化允许执行器读取网页、执行页面脚本、截图、提交表单及上传本机文件。网页内容和截图可能发送给所选模型。可在插件页单独停用。"];
    }
    if ([granted containsObject:@"work.issues"])
        [details appendString:@"\n\n议题在本机保存会话关联和已发布的内容。引用时只发送议题编号和查询方式，模型可在本轮按需读取共享正文。"];
    if ([permissions containsObject:@"work.execute"]) {
        [details appendString:@"\n\n执行器沿用本机登录，默认以当前用户的全权限运行，无需逐次确认即可执行命令、读写项目外的文件、联网并向云端服务发送工作内容。请只打开可信项目。"];
    }
    if (codex)
        [details appendString:@"\n\n本机 Codex 启用 Computer Use 后可查看和操作其他应用，屏幕内容可能发送给模型。工作台自动允许单次应用访问，系统权限由 macOS 管理。"];
    if ([granted containsObject:@"cua.use"] || [granted containsObject:@"cua.manage"])
        [details appendString:@"\n\n桌面操控通过本机 CuaDriver.app 读取窗口无障碍树与屏幕画面，并向本机应用发送点击、输入或快捷键。屏幕内容与界面结构可能发送给当前所选模型。请仅在可信场景启用，可随时在插件管理或设置页关闭。"];
    if ([permissions containsObject:@"work.notify"]) {
        [details appendString:@"\n\n提醒偏好可在工作台设置，初始为关闭。鱼鱼只会显示状态，例如「有一步在等你点头。」"];
    }
    if ([permissions containsObject:@"work.handoff"]) {
        [details appendString:@"\n\n默认启用，可随时停用。启用时，桌宠可读取所有项目与工作台用户会话（含手动发起的会话）的状态和必要回复，并将脱敏内容交给当前陪伴模型（可能在远端）；转交的纯文本需求会以工作台已有执行器权限运行（可能拥有本机全权限、修改文件、执行命令或联网）。不会暴露绝对路径、凭据、审批选项或通用控制接口，也不能替你批准或代开任意目录。关闭后立即阻止后续调用，重启后完全生效。"];
    }
    if ([permissions containsObject:@"work.handoff.report"]) {
        [details appendString:@"\n\n默认启用，依赖「桌宠访问工作台」，可单独关闭（关闭后仍可手动查询和转交）。启用时，仅对从桌宠新建或追加的需求发出无正文状态信号，并在当前陪伴聊天中按需读取脱敏结果生成无工具摘要；工作台直接输入、接管后手动追加/插话/改写或来源不明的工作不发汇报事件。原始材料仅用于当次概括，不写入聊天记录、记忆、日记或社交。关闭后立即停止接收与汇报。"];
    }
    if ([permissions containsObject:@"schedule.manage"]) {
        [details appendString:@"\n\n默认启用，依赖「日程」，可随时停用。不开放 HTTP 写接口或通用命令透传。主人可在「定时任务」页主框架通过专用原生桥接管理月月定时任务（创建、编辑、启停、试跑与删除）。停用后立即拒绝写入与试跑，并保留已有任务与记录。"];
    }
    if (affected.count) {
        NSMutableArray *titles = [NSMutableArray array];
        for (NSDictionary *row in affected) [titles addObject:row[@"title"] ?: row[@"id"]];
        [details appendFormat:@"\n\n下次启动时，依赖此插件的%@也将无法加载。已有资料会保留。", [titles componentsJoinedByString:@"、"]];
    }
    [details appendString:@"\n\n退出并重新打开大肥鱼后生效。"];
    return details;
}

@interface PetPluginBridge : NSObject <WKScriptMessageHandler, WKScriptMessageHandlerWithReply, WKNavigationDelegate>
@property(nonatomic, copy) NSURL *committedDocument;
@property(nonatomic) NSUInteger scheduledTasksGeneration;
@property(nonatomic, strong) NSMutableSet<void (^)(NSDictionary *)> *pendingScheduledTasks;
- (void)cancelPendingScheduledTasks;
@end

static void NotifySpeakerProfileChanged(void) {
    PetPluginBridge *bridge = [CompanionWeb.navigationDelegate isKindOfClass:PetPluginBridge.class]
        ? (PetPluginBridge *)CompanionWeb.navigationDelegate : nil;
    NSInteger port = PetHostProcess.shared.currentPort;
    NSURL *document = CompanionWeb.URL;
    if (!bridge || HomeWindow.contentView != CompanionWeb || port <= 0 ||
        ![bridge.committedDocument isEqual:document] || ![PageIdentifier(document, port) isEqual:@"chat"] ||
        ![PetHostProcess.shared isPluginActive:@"companion.voice"]) return;
    NSDictionary *event = @{@"type": @"companion.voice", @"event": @"speaker-profile-changed"};
    [CompanionWeb callAsyncJavaScript:@"window.__chonkyfishNativeVoiceEvent?.(event)"
        arguments:@{@"event": event} inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:nil];
}

@implementation PetPluginBridge

- (instancetype)init {
    self = [super init];
    if (self) {
        _pendingScheduledTasks = [NSMutableSet set];
    }
    return self;
}

- (void)cancelPendingScheduledTasks {
    self.scheduledTasksGeneration += 1;
    NSArray<void (^)(NSDictionary *)> *pending = self.pendingScheduledTasks.allObjects;
    [self.pendingScheduledTasks removeAllObjects];
    NSDictionary *cancelled = @{
        @"requestId": NSNull.null,
        @"ok": @NO,
        @"error": @{ @"code": @"CANCELLED", @"message": @"页面已切换或关闭，请求已取消。" },
    };
    for (void (^finish)(NSDictionary *) in pending) finish(cancelled);
    [PetHostProcess.shared cancelAllScheduledTaskRequests];
}

// A same-origin client-side history update does not authorize a different document.
- (void)webView:(WKWebView *)webView didStartProvisionalNavigation:(WKNavigation *)navigation {
    self.committedDocument = nil;
    [self cancelPendingScheduledTasks];
    if (webView == CompanionWeb) {
        [PetCompanionVoice stop];
        CloseWorkSettingsOverlay();
    }
}

- (void)webView:(WKWebView *)webView didCommitNavigation:(WKNavigation *)navigation {
    self.committedDocument = webView.URL;
    NSString *identifier = PageIdentifier(webView.URL, PetHostProcess.shared.currentPort);
    if (identifier && webView == CompanionWeb)
        [NSUserDefaults.standardUserDefaults setObject:identifier forKey:LastCompanionPage];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    (void)navigation;
    if (webView == CompanionWeb) [PanelWelcome clearPreStageForWindow:HomeWindow];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    self.committedDocument = nil;
    [self cancelPendingScheduledTasks];
    if (webView == CompanionWeb) [PetCompanionVoice stop];
    NSInteger port = PetHostProcess.shared.currentPort;
    if (webView == CompanionWeb && port > 0)
        [webView loadRequest:[NSURLRequest requestWithURL:PageURL(port, EntryPath(NO))]];
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id, NSString *))replyHandler {
    (void)controller;
    PetHostProcess *host = PetHostProcess.shared;
    NSInteger port = host.currentPort;
    NSURL *expected = port > 0 ? PageURL(port, @CHONKYFISH_ROUTE_SCHEDULED_TASKS) : nil;
    WKWebView *web = message.webView;
    WKSecurityOrigin *origin = message.frameInfo.securityOrigin;
    id rawId = [message.body isKindOfClass:NSDictionary.class] ? message.body[@"requestId"] : nil;
    if (![message.name isEqual:@"desktopScheduledTasks"] || port <= 0 || !expected ||
        !web || web != CompanionWeb || web != HomeWindow.contentView || !HomeWindow.isKeyWindow ||
        !message.frameInfo.isMainFrame ||
        ![origin.protocol isEqual:@"http"] || ![origin.host isEqual:@"127.0.0.1"] || origin.port != port ||
        ![self.committedDocument isEqual:expected] ||
        ![message.frameInfo.request.URL isEqual:expected] || ![web.URL isEqual:expected]) {
        replyHandler(@{
            @"requestId": [rawId isKindOfClass:NSString.class] ? rawId : NSNull.null,
            @"ok": @NO,
            @"error": @{ @"code": @"FORBIDDEN", @"message": @"仅允许在受信任的定时任务页面主框架中操作。" },
        }, nil);
        return;
    }
    if (![host isScheduledTasksAuthorized]) {
        replyHandler(@{
            @"requestId": [rawId isKindOfClass:NSString.class] ? rawId : NSNull.null,
            @"ok": @NO,
            @"error": @{ @"code": @"DISABLED", @"message": @"定时任务管理未授权或已停用。" },
        }, nil);
        return;
    }
    NSUInteger gen = self.scheduledTasksGeneration;
    __block BOOL completed = NO;
    __weak PetPluginBridge *weakSelf = self;
    __block void (^finish)(NSDictionary *) = nil;
    finish = ^(NSDictionary *payload) {
        if (completed) return;
        completed = YES;
        PetPluginBridge *strongSelf = weakSelf;
        if (strongSelf && finish) [strongSelf.pendingScheduledTasks removeObject:finish];
        replyHandler(payload, nil);
        finish = nil;
    };
    if ([message.body isKindOfClass:NSDictionary.class] && [message.body[@"type"] isEqual:@"scheduledTasks.openWorkRun"]) {
        NSDictionary *body = message.body;
        NSSet *allowed = [NSSet setWithArray:@[@"type", @"requestId", @"revision", @"projectId", @"threadId", @"turnId"]];
        NSCharacterSet *invalid = [NSCharacterSet characterSetWithCharactersInString:
            @"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.:-"].invertedSet;
        BOOL (^validId)(id) = ^BOOL(id value) {
            return [value isKindOfClass:NSString.class] && [value length] > 0 &&
                [value length] <= CHONKYFISH_SCHEDULED_TASKS_MAX_REQUEST_ID &&
                [value rangeOfCharacterFromSet:invalid].location == NSNotFound;
        };
        if (body.count != 6 || ![allowed isEqualToSet:[NSSet setWithArray:body.allKeys]] ||
            !validId(body[@"requestId"]) || ![body[@"revision"] isKindOfClass:NSString.class] ||
            !validId(body[@"projectId"]) || !validId(body[@"threadId"]) || !validId(body[@"turnId"])) {
            replyHandler(@{
                @"requestId": [rawId isKindOfClass:NSString.class] ? rawId : NSNull.null,
                @"ok": @NO,
                @"error": @{ @"code": @"VALIDATION", @"message": @"工作会话跳转参数无效。" },
            }, nil);
            return;
        }
        if (![body[@"revision"] isEqual:[host valueForKey:@"catalog"][@"revision"]]) {
            replyHandler(@{
                @"requestId": body[@"requestId"],
                @"ok": @NO,
                @"error": @{ @"code": @"VERSION_CONFLICT", @"message": @"插件状态已变更，请刷新页面。" },
            }, nil);
            return;
        }
        if (![host isPluginActive:@CHONKYFISH_PLUGIN_WORK]) {
            replyHandler(@{
                @"requestId": body[@"requestId"],
                @"ok": @NO,
                @"reason": @"work_disabled",
                @"error": @{ @"code": @"DISABLED", @"message": @"工作台插件未启用。" },
            }, nil);
            return;
        }
        NSString *requestId = body[@"requestId"];
        [self.pendingScheduledTasks addObject:finish];
        OpenWorkScheduledRun(body[@"projectId"], body[@"threadId"], body[@"turnId"], ^(NSDictionary *result) {
            PetPluginBridge *strongSelf = weakSelf;
            if (!strongSelf || strongSelf.scheduledTasksGeneration != gen ||
                web != CompanionWeb || ![strongSelf.committedDocument isEqual:expected] || ![web.URL isEqual:expected]) {
                finish(@{
                    @"requestId": requestId,
                    @"ok": @NO,
                    @"error": @{ @"code": @"CANCELLED", @"message": @"页面已切换或导航，请求已取消。" },
                });
                return;
            }
            NSMutableDictionary *payload = [result mutableCopy] ?: [NSMutableDictionary dictionary];
            payload[@"requestId"] = requestId;
            finish(payload);
        });
        return;
    }
    [self.pendingScheduledTasks addObject:finish];
    [host requestScheduledTask:message.body reply:^(NSDictionary *result) {
        PetPluginBridge *strongSelf = weakSelf;
        if (!strongSelf || strongSelf.scheduledTasksGeneration != gen ||
            web != CompanionWeb || ![strongSelf.committedDocument isEqual:expected] || ![web.URL isEqual:expected]) {
            finish(@{
                @"requestId": [result[@"requestId"] isKindOfClass:NSString.class] ? result[@"requestId"] : NSNull.null,
                @"ok": @NO,
                @"error": @{ @"code": @"CANCELLED", @"message": @"页面已切换或导航，请求已取消。" },
            });
            return;
        }
        finish(result);
    }];
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    PetHostProcess *host = PetHostProcess.shared;
    NSInteger port = host.currentPort;
    BOOL openWork = [message.name isEqual:@"openWork"];
    BOOL openSettings = [message.name isEqual:@"openSettings"];
    BOOL voiceCall = [message.name isEqual:@"companionVoice"];
    NSURL *expected = (openWork || openSettings || voiceCall) ? self.committedDocument : PageURL(port, @CHONKYFISH_ROUTE_PLUGINS);
    WKWebView *web = message.webView;
    WKSecurityOrigin *origin = message.frameInfo.securityOrigin;
    BOOL requireKey = !(voiceCall && [message.body isKindOfClass:NSDictionary.class] &&
        ([message.body[@"action"] isEqual:@"stop"] || [message.body[@"action"] isEqual:@"inspect"]));
    if (port <= 0 || !web || web != HomeWindow.contentView || (requireKey && !HomeWindow.isKeyWindow) ||
        !message.frameInfo.isMainFrame ||
        ![origin.protocol isEqual:@"http"] || ![origin.host isEqual:@"127.0.0.1"] || origin.port != port ||
        ![self.committedDocument isEqual:expected] ||
        ![message.frameInfo.request.URL isEqual:expected] || ![web.URL isEqual:expected]) return;

    NSDictionary *body = message.body;
    if (openSettings) {
        if (!PageIdentifier(expected, port) || ![host isPluginActive:@CHONKYFISH_PLUGIN_WORK] ||
            ![body isKindOfClass:NSDictionary.class] || ![body[@"action"] isEqual:@"open"]) return;
        NSString *section = [body[@"section"] isKindOfClass:NSString.class] ? body[@"section"] : nil;
        if (section.length && section.length > 48) section = nil;
        OpenWorkSettingsOverlay(section);
        return;
    }
    if (voiceCall) {
        if (![host isPluginActive:@"companion.voice"] || ![body isKindOfClass:NSDictionary.class]) return;
        BOOL isChat = [PageIdentifier(expected, port) isEqual:@"chat"];
        [PetCompanionVoice handle:body web:web isChatAllowed:isChat];
        return;
    }
    if (openWork) {
        NSString *view = PageIdentifier(expected, port);
        if (!view || ![host isPluginActive:@CHONKYFISH_PLUGIN_WORK] || ![body isKindOfClass:NSDictionary.class]) return;
        id targetValue = body[@"target"];
        BOOL explicitTarget = targetValue != nil;
        BOOL valid = explicitTarget
            ? (body.count == 2 && [body[@"view"] isKindOfClass:NSString.class] && [view isEqual:body[@"view"]] &&
                ([targetValue isEqual:@"monitor"] || [targetValue isEqual:@"sessions"]))
            : ([view isEqual:@"home"] ? !body.count : (body.count == 1 && [view isEqual:body[@"view"]]));
        if (valid && explicitTarget) OpenWorkWindowForModule(targetValue);
        else if (valid) OpenWorkWindow();
        return;
    }
    if (![message.name isEqual:@"desktopPlugins"] || ![host isPluginActive:@CHONKYFISH_PLUGIN_PLUGINS] ||
        ![body isKindOfClass:NSDictionary.class] || body.count != 3 ||
        ![body[@"id"] isKindOfClass:NSString.class] || ![body[@"revision"] isKindOfClass:NSString.class] ||
        ![body[@"enabled"] isKindOfClass:NSNumber.class] ||
        CFGetTypeID((__bridge CFTypeRef)body[@"enabled"]) != CFBooleanGetTypeID()) return;
    NSString *identifier = body[@"id"];
    NSString *revision = body[@"revision"];
    BOOL enabled = [body[@"enabled"] boolValue];
    NSDictionary *plugin = [host plugin:identifier revision:revision];
    if (!plugin) {
        ShowNotice(MenuL(@"插件信息已变更", @"Plugin list changed"), MenuL(@"请刷新后再试。", @"Please refresh and try again."));
        [web reload];
        return;
    }
    if ([plugin[@"required"] isEqual:@YES] || [plugin[@"enabled"] isEqual:@(enabled)]) return;
    NSString *title = [plugin[@"title"] isKindOfClass:NSString.class] ? plugin[@"title"] : identifier;
    NSArray *affected = enabled ? @[] : [host dependentsOf:identifier revision:revision];
    for (NSDictionary *row in affected) {
        if ([row[@"required"] isEqual:@YES] && ![row[@"follows"] isEqual:identifier]) {
            ShowNotice(MenuL(@"无法停用", @"Cannot disable"),
                PetHostProcess.shared.isEnglish
                    ? [NSString stringWithFormat:@"Required plugin \"%@\" depends on this feature.", row[@"title"] ?: row[@"id"]]
                    : [NSString stringWithFormat:@"必需插件「%@」依赖此功能。", row[@"title"] ?: row[@"id"]]);
            return;
        }
    }
    NSString *action = enabled ? MenuL(@"启用", @"Enable") : MenuL(@"停用", @"Disable");
    NSAlert *alert = [NSAlert new];
    alert.messageText = PetHostProcess.shared.isEnglish
        ? [NSString stringWithFormat:@"%@ \"%@\"?", action, title]
        : [NSString stringWithFormat:@"%@「%@」？", action, title];
    alert.informativeText = ConfirmationDetails(plugin, affected);
    [alert addButtonWithTitle:MenuL(@"取消", @"Cancel")];
    [alert addButtonWithTitle:action];
    if ([alert runModal] != NSAlertSecondButtonReturn) return;
    if (HomeWindow.contentView != web || host.currentPort != port || ![self.committedDocument isEqual:expected] || ![web.URL isEqual:expected] ||
        ![host requestPlugin:identifier enabled:enabled revision:revision]) {
        ShowNotice(MenuL(@"未能保存", @"Unable to save"), MenuL(@"宿主连接或插件状态已变化，请重新打开插件管理页。", @"Host connection or plugin state changed. Reopen Plugins."));
    }
}

@end

void PetPluginResult(NSDictionary *result) {
    if ([result[@"ok"] isEqual:@YES]) {
        ShowNotice(MenuL(@"插件设置已保存", @"Plugin settings saved"), MenuL(@"请退出并重新打开大肥鱼，使新的设置生效。", @"Quit and reopen ChonkyFish to apply changes."));
    } else {
        id reason = result[@"error"];
        if ([reason isKindOfClass:NSDictionary.class]) reason = reason[@"message"] ?: reason[@"code"];
        ShowNotice(MenuL(@"插件设置未保存", @"Plugin settings not saved"), [reason isKindOfClass:NSString.class] ? reason : MenuL(@"请重新打开插件管理页后再试。", @"Reopen Plugins and try again."));
    }
    if ([CompanionWeb.URL isEqual:PageURL(PetHostProcess.shared.currentPort, @CHONKYFISH_ROUTE_PLUGINS)]) [CompanionWeb reload];
}

void PetClosePages(void) {
    CloseWorkWindow();
    if (LocaleObserver) {
        [NSNotificationCenter.defaultCenter removeObserver:LocaleObserver];
        LocaleObserver = nil;
    }
    if (SpeakerProfileObserver) {
        [NSNotificationCenter.defaultCenter removeObserver:SpeakerProfileObserver];
        SpeakerProfileObserver = nil;
    }
    [PetCompanionVoice stop];
    PetCompanionVoice = nil;
    PetPluginBridge *bridge = [CompanionWeb.navigationDelegate isKindOfClass:PetPluginBridge.class]
        ? (PetPluginBridge *)CompanionWeb.navigationDelegate : nil;
    [bridge cancelPendingScheduledTasks];
    [CompanionWeb.configuration.userContentController removeScriptMessageHandlerForName:@"desktopPlugins"];
    [CompanionWeb.configuration.userContentController removeScriptMessageHandlerForName:@"desktopScheduledTasks" contentWorld:WKContentWorld.pageWorld];
    [CompanionWeb.configuration.userContentController removeScriptMessageHandlerForName:@"openWork"];
    [CompanionWeb.configuration.userContentController removeScriptMessageHandlerForName:@"openSettings"];
    [CompanionWeb.configuration.userContentController removeScriptMessageHandlerForName:@"companionVoice"];
    [PanelWelcome detach:CompanionWeb.configuration.userContentController];
    [PanelWelcome clearPreStageForWindow:HomeWindow];
    CompanionWeb.navigationDelegate = nil;
    [CompanionWeb stopLoading];
    CompanionWeb = nil;
    [HomeWindow close];
    HomeWindow = nil;
}

static void openHome(NSInteger port, BOOL plugins, BOOL preferChat, BOOL forceChat, BOOL scheduledTasks) {
    if (!CompanionWeb) {
        WKWebViewConfiguration *config = [WKWebViewConfiguration new];
        PetPluginBridge *bridge = [PetPluginBridge new];
        if ([PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_PLUGINS]) {
            [config.userContentController addScriptMessageHandler:bridge name:@"desktopPlugins"];
        }
        if ([PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_SCHEDULED_TASKS]) {
            [config.userContentController addScriptMessageHandlerWithReply:bridge contentWorld:WKContentWorld.pageWorld name:@"desktopScheduledTasks"];
        }
        if ([PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK]) {
            [config.userContentController addScriptMessageHandler:bridge name:@"openWork"];
            [config.userContentController addScriptMessageHandler:bridge name:@"openSettings"];
        }
        if ([PetHostProcess.shared isPluginActive:@"companion.voice"]) {
            PetCompanionVoice = [CompanionVoice new];
            [config.userContentController addScriptMessageHandler:bridge name:@"companionVoice"];
        }
        [PanelAppearance configure:config window:PetPanelWindow()];
        [PanelAppearance installScript:config.userContentController];
        [PanelWelcome configure:config onChooseWork:^{ OpenWorkWindow(); }];
        [PanelWelcome installScript:config.userContentController];
        CompanionWeb = [[WKWebView alloc] initWithFrame:PetPanelWindow().contentView.bounds configuration:config];
        [PanelAppearance bind:CompanionWeb allows:^BOOL(NSURL *url) {
            return PageIdentifier(url, PetHostProcess.shared.currentPort) != nil;
        }];
        [PanelWelcome bind:CompanionWeb surface:@"companion" allows:^BOOL(NSURL *url) {
            return PageIdentifier(url, PetHostProcess.shared.currentPort) != nil;
        }];
        CompanionWeb.navigationDelegate = bridge;
        CompanionWeb.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    }
    // Reopening and switching back are presentation changes, not page navigations.
    PetPluginBridge *bridge = (PetPluginBridge *)CompanionWeb.navigationDelegate;
    NSString *current = [bridge.committedDocument isEqual:CompanionWeb.URL] ? PageIdentifier(CompanionWeb.URL, port) : nil;
    NSString *chatPath = preferChat ? ActivePagePath(@"chat") : nil;
    if (plugins) {
        if (![current isEqual:@"plugins"]) {
            [CompanionWeb loadRequest:[NSURLRequest requestWithURL:PageURL(port, EntryPath(YES))]];
        }
    } else if (scheduledTasks) {
        NSURL *tasksURL = PageURL(port, @CHONKYFISH_ROUTE_SCHEDULED_TASKS);
        if (![current isEqual:@"scheduled-tasks"] && (!CompanionWeb.loading || ![CompanionWeb.URL isEqual:tasksURL])) {
            [CompanionWeb loadRequest:[NSURLRequest requestWithURL:tasksURL]];
        }
    } else if (chatPath && (forceChat ? ![current isEqual:@"chat"] : [current isEqual:@"home"])) {
        NSURL *chatURL = PageURL(port, chatPath);
        if (!forceChat || !CompanionWeb.loading || ![CompanionWeb.URL isEqual:chatURL]) {
            [CompanionWeb loadRequest:[NSURLRequest requestWithURL:chatURL]];
        }
    } else if (!current && !CompanionWeb.loading) {
        [CompanionWeb loadRequest:[NSURLRequest requestWithURL:PageURL(port, EntryPathFor(NO, forceChat))]];
    }
    PetShowPanelPage(CompanionWeb, NO);
}

typedef NS_ENUM(NSInteger, PanelDestination) {
    PanelResume, PanelCompanion, PanelCompanionChat, PanelPlugins, PanelScheduledTasks
};

static void OpenPanel(PanelDestination destination) {
    PetHostProcess *host = PetHostProcess.shared;
    void (^show)(NSInteger) = ^(NSInteger port) {
        if (port <= 0 || host.currentPort != port) {
            ShowNotice(MenuL(@"桌面宿主未启动", @"Desktop host unavailable"), MenuL(@"请从菜单栏再次打开插件管理以重试，或退出大肥鱼。", @"Reopen Plugins from the menu bar to retry, or quit ChonkyFish."));
            return;
        }
        BOOL preferWork = [NSUserDefaults.standardUserDefaults objectForKey:LastPageIsWork]
            ? [NSUserDefaults.standardUserDefaults boolForKey:LastPageIsWork]
            : ([[PanelWelcome preferredSurface] isEqualToString:@"work"] || [PanelWelcome isFirstLaunch]);
        if (destination == PanelResume && preferWork && [host isPluginActive:@CHONKYFISH_PLUGIN_WORK]) {
            OpenWorkWindow();
            return;
        }
        BOOL preferChat = destination == PanelCompanion || destination == PanelCompanionChat;
        openHome(port, destination == PanelPlugins, preferChat, destination == PanelCompanionChat, destination == PanelScheduledTasks);
    };
    NSInteger port = host.currentPort;
    if (port > 0) show(port);
    else [host prepareWithCompletion:show];
}

void PetOpenMenu(NSView *view) {
    (void)view;
    OpenPanel(PanelResume);
}

void PetOpenPlugins(void) {
    OpenPanel(PanelPlugins);
}

void PetOpenScheduledTasks(void) {
    OpenPanel(PanelScheduledTasks);
}

void PetBringCompanionForward(void) {
    OpenPanel(PanelCompanion);
}

void PetOpenCompanionChat(void) {
    OpenPanel(PanelCompanionChat);
}

void PetRestoreCompanionSettingsFocus(void) {
    if (!HomeWindow || !CompanionWeb || HomeWindow.contentView != CompanionWeb) return;
    [HomeWindow makeFirstResponder:CompanionWeb];
    [CompanionWeb evaluateJavaScript:@"globalThis.__cfFocusSettingsEntry?.()" completionHandler:nil];
}
