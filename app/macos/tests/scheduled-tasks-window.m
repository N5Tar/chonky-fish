#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

static BOOL allowKey = YES, confirmDialog = NO;
static int prompts = 0, notices = 0;

@interface SilentWindow : NSWindow
@property(nonatomic) NSUInteger frontRequests;
@end
@implementation SilentWindow
- (BOOL)isKeyWindow { return allowKey; }
- (void)makeKeyAndOrderFront:(id)sender { self.frontRequests++; }
@end

@interface TestAlert : NSAlert
@end
@implementation TestAlert
- (NSModalResponse)runModal {
    if (self.buttons.count == 2) {
        prompts++;
        return confirmDialog ? NSAlertSecondButtonReturn : NSAlertFirstButtonReturn;
    }
    notices++;
    return NSAlertFirstButtonReturn;
}
@end

#define NSAlert TestAlert
#define NSWindow SilentWindow
#define NSApp ((NSApplication *)nil)
#import "PetMenu.m"
#import "WorkWindow.m"
#undef NSApp
#undef NSWindow
#undef NSAlert

#define CHECK(expr) do { if (!(expr)) { fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #expr); return 1; } } while (0)

static BOOL waitUntil(BOOL (^check)(void), double seconds) {
    NSDate *until = [NSDate dateWithTimeIntervalSinceNow:seconds];
    while (!check() && until.timeIntervalSinceNow > 0)
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.025]];
    return check();
}

static id evalJs(WKWebView *web, NSString *js) {
    __block BOOL done = NO;
    __block id value = nil;
    [web evaluateJavaScript:js completionHandler:^(id output, NSError *error) {
        if (error) NSLog(@"JS error: %@", error);
        value = output;
        done = YES;
    }];
    return waitUntil(^BOOL { return done; }, 6) ? value : nil;
}

static id callAsyncJs(WKWebView *web, NSString *js, NSDictionary *args) {
    __block BOOL done = NO;
    __block id value = nil;
    [web callAsyncJavaScript:js arguments:args inFrame:nil inContentWorld:WKContentWorld.pageWorld
        completionHandler:^(id output, NSError *error) {
            if (error) NSLog(@"Async JS error: %@", error);
            value = output;
            done = YES;
        }];
    return waitUntil(^BOOL { return done; }, 6) ? value : nil;
}

static BOOL capturePng(WKWebView *web, NSString *path) {
    __block BOOL done = NO;
    __block BOOL ok = NO;
    [web displayIfNeeded];
    WKSnapshotConfiguration *cfg = [WKSnapshotConfiguration new];
    cfg.rect = web.bounds;
    [web takeSnapshotWithConfiguration:cfg completionHandler:^(NSImage *image, NSError *error) {
        if (image && !error) {
            NSData *tiff = [image TIFFRepresentation];
            NSBitmapImageRep *rep = tiff ? [NSBitmapImageRep imageRepWithData:tiff] : nil;
            NSData *png = rep ? [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}] : nil;
            ok = png && [png writeToFile:path atomically:YES];
        } else {
            NSLog(@"Snapshot failed (%@): %@", path, error);
        }
        done = YES;
    }];
    return waitUntil(^BOOL { return done; }, 8) && ok;
}

static int runUnauthorized(PetHostProcess *host, NSString *shotDir) {
    NSInteger port = [host ensureRunningPort];
    CHECK(port > 0);
    CHECK(![host isPluginActive:@CHONKYFISH_PLUGIN_SCHEDULED_TASKS]);
    CHECK(![host isScheduledTasksAuthorized]);

    openHome(port, NO, NO, NO, YES);
    WKWebView *web = CompanionWeb;
    CHECK(web != nil);
    NSURL *expected = PageURL(port, @CHONKYFISH_ROUTE_SCHEDULED_TASKS);
    CHECK(waitUntil(^BOOL { return !web.loading && [web.URL isEqual:expected]; }, 10));
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"document.body.innerText.includes('只读预览')") boolValue]; }, 5));
    CHECK([evalJs(web, @"!!document.querySelector('a[href=\"/desktop/plugins\"]')") boolValue]);
    CHECK([evalJs(web, @"!window.webkit?.messageHandlers?.desktopScheduledTasks") boolValue]);
    CHECK([evalJs(web, @"document.documentElement.scrollWidth <= document.documentElement.clientWidth") boolValue]);
    CHECK([evalJs(web, @"document.body.innerText.includes('旧日程样本')") boolValue]);
    NSLog(@"PASS unauthorized state renders read-only list + Plugins auth entry, no native bridge exposed");
    if (shotDir.length) {
        CHECK(capturePng(web, [shotDir stringByAppendingPathComponent:@"st-unauthorized.png"]));
    }
    CloseWorkWindow();
    PetClosePages();
    return 0;
}

static NSDictionary *loadFixture(NSString *path) {
    if (!path.length) return nil;
    NSData *data = [NSData dataWithContentsOfFile:path];
    if (!data) return nil;
    id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
    return [obj isKindOfClass:NSDictionary.class] ? obj : nil;
}

static NSDictionary *findItemByTitle(NSArray *items, NSString *title) {
    for (NSDictionary *row in items) {
        if ([row[@"title"] isEqual:title]) return row;
    }
    return nil;
}

static int runAuthorized(PetHostProcess *host, NSString *shotDir, NSDictionary *fixture) {
    NSInteger port = [host ensureRunningPort];
    CHECK(port > 0);
    CHECK([host isPluginActive:@CHONKYFISH_PLUGIN_SCHEDULED_TASKS]);
    CHECK([host isScheduledTasksAuthorized]);
    CHECK(fixture[@"reportProjectId"] && fixture[@"otherProjectId"] && fixture[@"liveThreadId"] && fixture[@"liveTurnId"]);
    [host setScheduledWorkHandler:^(NSDictionary *request, void (^reply)(NSDictionary *result)) {
        ForwardScheduledWork(request, reply);
    }];
    NSString *revision = [host valueForKey:@"catalog"][@"revision"];
    CHECK(revision.length > 0);
    NSString *reportProjectId = fixture[@"reportProjectId"];
    NSString *otherProjectId = fixture[@"otherProjectId"];
    NSString *liveThreadId = fixture[@"liveThreadId"];

    // 1. Open companion chat first to establish real activeSessionId panel target.
    openHome(port, NO, YES, YES, NO);
    WKWebView *web = CompanionWeb;
    NSURL *chatURL = PageURL(port, @CHONKYFISH_ROUTE_CHAT_PAGE);
    CHECK(waitUntil(^BOOL { return !web.loading && [web.URL isEqual:chatURL]; }, 10));
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.getElementById('chat-input')") boolValue]; }, 5));
    // Give proactive activeSessionId registration a moment.
    waitUntil(^BOOL { return NO; }, 0.3);

    // 2. Navigate to trusted scheduled tasks page and verify rail order & no duplicate schedule menu.
    NSURL *tasksURL = PageURL(port, @CHONKYFISH_ROUTE_SCHEDULED_TASKS);
    openHome(port, NO, NO, NO, YES);
    CHECK(waitUntil(^BOOL { return !web.loading && [web.URL isEqual:tasksURL]; }, 10));
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.querySelector('.st-list-pane') && document.body.innerText.includes('旧日程样本')") boolValue]; }, 6));
    CHECK([evalJs(web, @"document.documentElement.scrollWidth <= document.documentElement.clientWidth") boolValue]);

    // 3. Security checks: wrong URL query, iframe, inactive window, stale revision, oversized, generic command.
    [web loadRequest:[NSURLRequest requestWithURL:PageURL(port, [@CHONKYFISH_ROUTE_SCHEDULED_TASKS stringByAppendingString:@"?extra=1"])]];
    CHECK(waitUntil(^BOOL { return !web.loading && [web.URL.absoluteString containsString:@"?extra=1"]; }, 10));
    NSDictionary *wrongUrl = callAsyncJs(web, @"return window.webkit.messageHandlers.desktopScheduledTasks.postMessage({type:'scheduledTasks.request',requestId:'bad1',revision:rev,input:{action:'list'}})", @{@"rev": revision});
    CHECK([wrongUrl[@"ok"] isEqual:@NO] && [wrongUrl[@"error"][@"code"] isEqual:@"FORBIDDEN"]);

    [web loadRequest:[NSURLRequest requestWithURL:tasksURL]];
    CHECK(waitUntil(^BOOL { return !web.loading && [web.URL isEqual:tasksURL]; }, 10));
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.querySelector('.st-list-pane')") boolValue]; }, 6));

    // iframe rejected
    CHECK([evalJs(web, @"window.fr=document.createElement('iframe');fr.src=location.href;document.body.appendChild(fr);true") boolValue]);
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!window.fr.contentWindow?.webkit?.messageHandlers?.desktopScheduledTasks") boolValue]; }, 5));
    NSDictionary *iframeRes = callAsyncJs(web, @"return window.fr.contentWindow.webkit.messageHandlers.desktopScheduledTasks.postMessage({type:'scheduledTasks.request',requestId:'ifr1',revision:rev,input:{action:'list'}})", @{@"rev": revision});
    CHECK([iframeRes[@"ok"] isEqual:@NO] && [iframeRes[@"error"][@"code"] isEqual:@"FORBIDDEN"]);
    evalJs(web, @"window.fr.remove();true");

    // inactive window rejected
    allowKey = NO;
    NSDictionary *bgRes = callAsyncJs(web, @"return window.webkit.messageHandlers.desktopScheduledTasks.postMessage({type:'scheduledTasks.request',requestId:'bg1',revision:rev,input:{action:'list'}})", @{@"rev": revision});
    CHECK([bgRes[@"ok"] isEqual:@NO] && [bgRes[@"error"][@"code"] isEqual:@"FORBIDDEN"]);
    allowKey = YES;

    // stale revision, generic action, oversized payload
    NSDictionary *staleRes = callAsyncJs(web, @"return window.webkit.messageHandlers.desktopScheduledTasks.postMessage({type:'scheduledTasks.request',requestId:'st1',revision:'wrong',input:{action:'list'}})", @{});
    CHECK([staleRes[@"ok"] isEqual:@NO] && [staleRes[@"error"][@"code"] isEqual:@"VERSION_CONFLICT"]);

    NSDictionary *genericRes = callAsyncJs(web, @"return window.webkit.messageHandlers.desktopScheduledTasks.postMessage({type:'scheduledTasks.request',requestId:'gen1',revision:rev,input:{action:'exec',cmd:'ls'}})", @{@"rev": revision});
    CHECK([genericRes[@"ok"] isEqual:@NO] && [genericRes[@"error"][@"code"] isEqual:@"VALIDATION"]);

    NSString *bigPrompt = [@"" stringByPaddingToLength:CHONKYFISH_SCHEDULED_TASKS_MAX_BYTES + 10 withString:@"A" startingAtIndex:0];
    NSDictionary *bigRes = callAsyncJs(web, @"return window.webkit.messageHandlers.desktopScheduledTasks.postMessage({type:'scheduledTasks.request',requestId:'big1',revision:rev,input:{action:'create',actor:'yueyue',title:'t',prompt:p,recurrence:'daily',at:'09:00'}})", @{@"rev": revision, @"p": bigPrompt});
    CHECK([bigRes[@"ok"] isEqual:@NO] && [bigRes[@"error"][@"code"] isEqual:@"VALIDATION"]);
    NSLog(@"PASS native bridge rejects wrong URL, iframe, inactive window, stale revision, generic command, oversized payload");

    // 4. Verify Step 3B UI cleanup, project search, delegated badge, and actor lock.
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"document.body.innerText.includes('周报项目')") boolValue]; }, 8));
    CHECK(![evalJs(web, @"/第\\s*3\\s*步|Step\\s*3|版本\\s*v\\d/.test(document.body.innerText)") boolValue]);
    CHECK([evalJs(web, @"(() => { const i=document.querySelector('.st-search input'); i.value='周报项目'; i.dispatchEvent(new Event('input')); const txt=document.getElementById('st-task-scroll').innerText; const ok=txt.includes('周五周报') && !txt.includes('旧日程样本') && !txt.includes('手动暂停工作任务'); i.value=''; i.dispatchEvent(new Event('input')); return ok; })()") boolValue]);
    evalJs(web, @"[...document.querySelectorAll('.st-task-card')].find(b=>b.textContent.includes('周五周报')).click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"document.querySelector('.st-detail-pane').innerText.includes('月月代建')") boolValue]; }, 4));
    CHECK([evalJs(web, @"((document.querySelector('.st-detail-pane').innerText.match(/月月代建/g)||[]).length) === 1") boolValue]);
    CHECK([evalJs(web, @"!document.querySelector('.st-detail-pane').innerText.includes('版本 v')") boolValue]);

    // Edit form locks actor buttons.
    evalJs(web, @"[...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='编辑').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.getElementById('st-project')") boolValue]; }, 4));
    CHECK([evalJs(web, @"[...document.querySelectorAll('.st-form .st-field:first-child .st-chip-btn')].every(b=>b.disabled)") boolValue]);
    evalJs(web, @"[...document.querySelectorAll('.st-form-footer button')].find(b=>b.textContent==='取消').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.querySelector('.st-detail-actions')") boolValue]; }, 3));

    // Create work task (new session each run) via real UI form.
    CHECK([evalJs(web, @"document.querySelector('[aria-label=\"新建任务\"]').click();true") boolValue]);
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.getElementById('st-title')") boolValue]; }, 3));
    evalJs(web, @"[...document.querySelectorAll('.st-form .st-field:first-child .st-chip-btn')].find(b=>b.textContent==='工作台').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.getElementById('st-project') && document.getElementById('st-project').options.length >= 3") boolValue]; }, 5));
    callAsyncJs(web, @"const p=document.getElementById('st-project');p.value=pid;p.dispatchEvent(new Event('change'));"
        "const t=document.getElementById('st-title');t.value='新建工作任务';t.dispatchEvent(new Event('input'));"
        "const m=document.getElementById('st-prompt');m.value='执行自动化检查';m.dispatchEvent(new Event('input'));"
        "document.querySelector('form.st-form button[type=\"submit\"]').click();return true", @{@"pid": reportProjectId});
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"document.body.innerText.includes('新建工作任务')") boolValue]; }, 5));

    // Create work task (pinned unsettled session) using real sessions dropdown.
    CHECK([evalJs(web, @"document.querySelector('[aria-label=\"新建任务\"]').click();true") boolValue]);
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.getElementById('st-title')") boolValue]; }, 3));
    evalJs(web, @"[...document.querySelectorAll('.st-form .st-field:first-child .st-chip-btn')].find(b=>b.textContent==='工作台').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.getElementById('st-project') && document.getElementById('st-project').options.length >= 3") boolValue]; }, 5));
    callAsyncJs(web, @"const p=document.getElementById('st-project');p.value=pid;p.dispatchEvent(new Event('change'));return true", @{@"pid": reportProjectId});
    evalJs(web, @"[...document.querySelectorAll('.st-chip-btn')].find(b=>b.textContent==='指定未收尾会话').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.getElementById('st-session') && document.getElementById('st-session').options.length >= 2") boolValue]; }, 5));
    callAsyncJs(web, @"const s=document.getElementById('st-session');s.value=tid;s.dispatchEvent(new Event('change'));"
        "const t=document.getElementById('st-title');t.value='指定会话任务';t.dispatchEvent(new Event('input'));"
        "const m=document.getElementById('st-prompt');m.value='继续当前周报会话';m.dispatchEvent(new Event('input'));"
        "document.querySelector('form.st-form button[type=\"submit\"]').click();return true", @{@"tid": liveThreadId});
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"document.body.innerText.includes('指定会话任务')") boolValue]; }, 5));

    // Ordinary edit (title only) on pinned-session task must preserve target.threadId!
    evalJs(web, @"[...document.querySelectorAll('.st-task-card')].find(b=>b.textContent.includes('指定会话任务')).click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!![...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='编辑')") boolValue]; }, 3));
    evalJs(web, @"[...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='编辑').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.getElementById('st-title')") boolValue]; }, 3));
    evalJs(web, @"(() => { const t=document.getElementById('st-title');t.value='指定会话任务已改名';t.dispatchEvent(new Event('input'));"
        "document.querySelector('form.st-form button[type=\"submit\"]').click(); })();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"document.body.innerText.includes('指定会话任务已改名')") boolValue]; }, 5));
    NSDictionary *afterEditList = callAsyncJs(web, @"return window.webkit.messageHandlers.desktopScheduledTasks.postMessage({type:'scheduledTasks.request',requestId:'chkEdit',revision:rev,input:{action:'list'}})", @{@"rev": revision});
    NSDictionary *editedPinned = findItemByTitle(afterEditList[@"items"], @"指定会话任务已改名");
    CHECK(editedPinned != nil && [editedPinned[@"target"][@"projectId"] isEqual:reportProjectId] && [editedPinned[@"target"][@"threadId"] isEqual:liveThreadId]);

    // pauseReason: thread_settled disables Resume & Trial, reselecting target clears pauseReason & enables.
    evalJs(web, @"[...document.querySelectorAll('.st-task-card')].find(b=>b.textContent.includes('已收尾目标任务')).click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"document.querySelector('.st-detail-pane').innerText.includes('指定的会话已收尾')") boolValue]; }, 4));
    CHECK([evalJs(web, @"[...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='恢复')?.disabled === true") boolValue]);
    CHECK([evalJs(web, @"[...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='试跑一次')?.disabled === true") boolValue]);
    evalJs(web, @"[...document.querySelectorAll('.st-detail-pane button')].find(b=>b.textContent==='重选目标会话').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.getElementById('st-project')") boolValue]; }, 4));
    evalJs(web, @"[...document.querySelectorAll('.st-chip-btn')].find(b=>b.textContent==='每次新建会话').click();true");
    evalJs(web, @"document.querySelector('form.st-form button[type=\"submit\"]').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!document.querySelector('.st-detail-pane').innerText.includes('指定的会话已收尾')") boolValue]; }, 5));
    NSDictionary *afterReselect = callAsyncJs(web, @"return window.webkit.messageHandlers.desktopScheduledTasks.postMessage({type:'scheduledTasks.request',requestId:'chkResel',revision:rev,input:{action:'list'}})", @{@"rev": revision});
    NSDictionary *reselected = findItemByTitle(afterReselect[@"items"], @"已收尾目标任务");
    CHECK(reselected != nil && [reselected[@"enabled"] isEqual:@YES] &&
          (!reselected[@"pauseReason"] || reselected[@"pauseReason"] == [NSNull null]) &&
          reselected[@"target"][@"threadId"] == [NSNull null]);

    // Manual pause preserved when changing project target.
    evalJs(web, @"[...document.querySelectorAll('.st-task-card')].find(b=>b.textContent.includes('手动暂停工作任务')).click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!![...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='编辑')") boolValue]; }, 3));
    evalJs(web, @"[...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='编辑').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.getElementById('st-project') && document.getElementById('st-project').options.length >= 3") boolValue]; }, 5));
    callAsyncJs(web, @"const p=document.getElementById('st-project');p.value=pid;p.dispatchEvent(new Event('change'));"
        "document.querySelector('form.st-form button[type=\"submit\"]').click();return true", @{@"pid": reportProjectId});
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"document.querySelector('.st-detail-pane').innerText.includes('周报项目')") boolValue]; }, 5));
    NSDictionary *afterManual = callAsyncJs(web, @"return window.webkit.messageHandlers.desktopScheduledTasks.postMessage({type:'scheduledTasks.request',requestId:'chkMan',revision:rev,input:{action:'list'}})", @{@"rev": revision});
    NSDictionary *manualTask = findItemByTitle(afterManual[@"items"], @"手动暂停工作任务");
    CHECK(manualTask != nil && [manualTask[@"enabled"] isEqual:@NO] && [manualTask[@"target"][@"projectId"] isEqual:reportProjectId] && ![otherProjectId isEqual:reportProjectId]);
    NSLog(@"PASS Step 3B UI cleanup, project search, delegated badge, work create (new+session), ordinary edit preserves target, reselect clears pauseReason, manual pause preserved");

    // Verify work run jumps BEFORE injecting synthetic Workbench revision=999999 state.
    evalJs(web, @"[...document.querySelectorAll('.st-task-card')].find(b=>b.textContent.includes('周五周报')).click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.querySelector('[data-run-id=\"wrun-missing\"]') && !!document.querySelector('[data-run-id=\"wrun-live\"]')") boolValue]; }, 5));
    evalJs(web, @"document.querySelector('[data-run-id=\"wrun-missing\"]').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!![...document.querySelectorAll('button')].find(b=>b.textContent==='打开原工作会话')") boolValue]; }, 4));
    evalJs(web, @"[...document.querySelectorAll('button')].find(b=>b.textContent==='打开原工作会话').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"document.body.innerText.includes('原工作会话已删除或与所属项目不匹配')") boolValue]; }, 8));
    CHECK(HomeWindow.contentView == CompanionWeb && [CompanionWeb.URL isEqual:tasksURL]);
    NSLog(@"PASS missing work run stays on scheduled tasks page and reports unavailable without fallback");

    // Back to 周五周报 -> open live work run -> verify real WorkWindow switch & turn highlight!
    evalJs(web, @"[...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='返回任务').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.querySelector('[data-run-id=\"wrun-live\"]')") boolValue]; }, 4));
    evalJs(web, @"document.querySelector('[data-run-id=\"wrun-live\"]').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!![...document.querySelectorAll('button')].find(b=>b.textContent==='打开原工作会话')") boolValue]; }, 4));
    evalJs(web, @"[...document.querySelectorAll('button')].find(b=>b.textContent==='打开原工作会话').click();true");
    CHECK(waitUntil(^BOOL { return CurrentWork != nil && HomeWindow.contentView == [CurrentWork valueForKey:@"_web"]; }, 10));
    WKWebView *jumpedWorkWeb = [CurrentWork valueForKey:@"_web"];
    CHECK(waitUntil(^BOOL { return [evalJs(jumpedWorkWeb, @"document.body.innerText.includes('生成本周周报汇总') && !!document.querySelector('.message.is-jump-highlight')") boolValue]; }, 8));
    NSLog(@"PASS live work run jumps to exact Workbench project/thread and highlights original turn");

    // Return to Scheduled Tasks page for Yueyue creation, screenshots, and round-trip checks.
    openHome(port, NO, NO, NO, YES);
    CHECK(waitUntil(^BOOL { return !web.loading && [web.URL isEqual:tasksURL]; }, 10));
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.querySelector('.st-list-pane') && document.body.innerText.includes('旧日程样本')") boolValue]; }, 6));

    // 5. Create weekly Yueyue task with Sunday = 0 via real UI form.
    CHECK([evalJs(web, @"document.querySelector('[aria-label=\"新建任务\"]').click();true") boolValue]);
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.getElementById('st-title')") boolValue]; }, 3));
    evalJs(web, @"(() => { const t=document.getElementById('st-title');t.value='周日喝水提醒';t.dispatchEvent(new Event('input'));"
        "const p=document.getElementById('st-prompt');p.value='提醒我周日喝一大杯温水';p.dispatchEvent(new Event('input'));"
        "[...document.querySelectorAll('.st-chip-btn')].find(b=>b.textContent==='每周').click(); })();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.querySelector('[data-weekday=\"0\"]')") boolValue]; }, 2));
    evalJs(web, @"(() => { const sun=document.querySelector('[data-weekday=\"0\"]');if(sun.getAttribute('aria-pressed')!=='true')sun.click(); })();true");
    evalJs(web, @"document.querySelector('form.st-form button[type=\"submit\"]').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"document.body.innerText.includes('周日喝水提醒') && document.body.innerText.includes('主人创建')") boolValue]; }, 5));

    // Pause disables trial run; Resume re-enables trial run (with active panel session target).
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!![...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='暂停')") boolValue]; }, 3));
    evalJs(web, @"[...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='暂停').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"document.body.innerText.includes('任务已暂停，无法试跑')") boolValue]; }, 4));
    evalJs(web, @"[...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='恢复').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!![...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='试跑一次' && !b.disabled)") boolValue]; }, 4));

    // Trigger real trial run; headless SilentWindow reports visibilityState==='hidden' so wake visibility once to test auto-polling.
    evalJs(web, @"Object.defineProperty(document,'visibilityState',{get:()=>'visible',configurable:true});document.dispatchEvent(new Event('visibilitychange'));true");
    evalJs(web, @"[...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='试跑一次').click();true");
    BOOL trialOk = waitUntil(^BOOL { return [evalJs(web, @"document.body.innerText.includes('成功') && !!document.querySelector('.st-run-row')") boolValue]; }, 10);
    if (!trialOk) {
        NSLog(@"TRIAL DEBUG text: %@", evalJs(web, @"document.body.innerText"));
        NSLog(@"TRIAL DEBUG visibility: %@", evalJs(web, @"document.visibilityState"));
    }
    CHECK(trialOk);
    CHECK(waitUntil(^BOOL { return ![evalJs(web, @"document.body.innerText.includes('已受理试跑')") boolValue]; }, 4));
    NSLog(@"PASS real create (Sunday=0), pause disables trial, real trial completes via polling and clears transient banner");

    // Capture wide light screenshot via real PanelAppearance content-world handler!
    [HomeWindow setFrame:NSMakeRect(0, 0, 1100, 760) display:YES];
    __block BOOL initLightSent = NO;
    [web callAsyncJavaScript:@"globalThis.fishApplyAppearance?.({state:{version:1,mode:'light'},published:{},top:0});return true"
        arguments:@{} inFrame:nil inContentWorld:[WKContentWorld worldWithName:@"fishAppearance"]
        completionHandler:^(id out, NSError *err) { (void)out; if (err) NSLog(@"Appearance err: %@", err); initLightSent = YES; }];
    CHECK(waitUntil(^BOOL { return initLightSent; }, 4));
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"document.documentElement.dataset.fish==='light'") boolValue]; }, 5));
    evalJs(web, @"document.getAnimations().forEach(a=>a.finish());true");
    NSString *lightRailBg = evalJs(web, @"getComputedStyle(document.querySelector('.rail-btn.is-active')).backgroundColor");
    CHECK(lightRailBg.length > 0 && ![lightRailBg isEqual:@"rgb(31, 42, 56)"]);
    waitUntil(^BOOL { return NO; }, 0.25);
    if (shotDir.length) {
        CHECK(capturePng(web, [shotDir stringByAppendingPathComponent:@"st-wide-light.png"]));
    }

    // Capture wide dark screenshot via real PanelAppearance content-world handler!
    __block BOOL darkSent = NO;
    [web callAsyncJavaScript:@"globalThis.fishApplyAppearance?.({state:{version:1,mode:'dark'},published:{},top:0});return true"
        arguments:@{} inFrame:nil inContentWorld:[WKContentWorld worldWithName:@"fishAppearance"]
        completionHandler:^(id out, NSError *err) { (void)out; if (err) NSLog(@"Appearance err: %@", err); darkSent = YES; }];
    CHECK(waitUntil(^BOOL { return darkSent; }, 4));
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"document.documentElement.dataset.fish==='dark'") boolValue]; }, 5));
    evalJs(web, @"document.getAnimations().forEach(a=>a.finish());true");
    NSString *darkRailBg = evalJs(web, @"getComputedStyle(document.querySelector('.rail-btn.is-active')).backgroundColor");
    CHECK(darkRailBg.length > 0 && ![darkRailBg isEqual:lightRailBg]);
    waitUntil(^BOOL { return NO; }, 0.2);
    if (shotDir.length) {
        CHECK(capturePng(web, [shotDir stringByAppendingPathComponent:@"st-wide-dark.png"]));
    }
    __block BOOL lightSent = NO;
    [web callAsyncJavaScript:@"globalThis.fishApplyAppearance?.({state:{version:1,mode:'light'},published:{},top:0});return true"
        arguments:@{} inFrame:nil inContentWorld:[WKContentWorld worldWithName:@"fishAppearance"]
        completionHandler:^(id out, NSError *err) { (void)out; if (err) NSLog(@"Appearance err: %@", err); lightSent = YES; }];
    CHECK(waitUntil(^BOOL { return lightSent; }, 4));
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"document.documentElement.dataset.fish==='light'") boolValue]; }, 5));
    evalJs(web, @"document.getAnimations().forEach(a=>a.finish());true");

    // Open run detail and verify jump-to-original-turn works!
    evalJs(web, @"document.querySelector('.st-run-row').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"document.body.innerText.includes('已匹配当前会话中的原轮次')") boolValue]; }, 6));
    NSLog(@"PASS run detail matches live companion turn");

    // Capture narrow 720x520 screenshot of detail view + verify zero horizontal overflow & back arrow SVG size.
    [HomeWindow setFrame:NSMakeRect(0, 0, 720, 520) display:YES];
    waitUntil(^BOOL { return NO; }, 0.25);
    CHECK([evalJs(web, @"document.documentElement.scrollWidth <= document.documentElement.clientWidth") boolValue]);
    CHECK([evalJs(web, @"getComputedStyle(document.querySelector('.st-mobile-back')).display !== 'none'") boolValue]);
    CHECK([evalJs(web, @"(()=>{const r=document.querySelector('.st-mobile-back svg')?.getBoundingClientRect();return !!r && r.width>=12 && r.height>=12;})()") boolValue]);
    if (shotDir.length) {
        CHECK(capturePng(web, [shotDir stringByAppendingPathComponent:@"st-narrow-detail.png"]));
    }

    // Verify Workbench <-> Scheduled Tasks switching preserves Workbench running thread, draft, and scroll.
    [HomeWindow setFrame:NSMakeRect(0, 0, 1100, 760) display:YES];
    OpenWorkWindow();
    WKWebView *workWeb = [CurrentWork valueForKey:@"_web"];
    CHECK(workWeb != nil);
    CHECK(waitUntil(^BOOL { return !workWeb.loading && [evalJs(workWeb, @"!!document.getElementById('scheduledTasks') && !!document.getElementById('draft') && typeof window.receiveWork==='function'") boolValue]; }, 10));
    waitUntil(^BOOL { return NO; }, 0.3);
    CHECK([evalJs(workWeb,
        @"(()=>{const pid='11111111-1111-4111-8111-111111111111',tid='22222222-2222-4222-8222-222222222222';"
        "window.receiveWork({type:'update',state:{revision:999999,projects:[{id:pid,name:'往返项目',path:'/tmp/rt'}],"
        "threads:[{id:tid,projectId:pid,title:'往返任务',provider:'codex',status:'running',turnId:'t-rt',draft:'',"
        "messages:Array.from({length:30},(_,i)=>({id:'m-'+i,role:i%2?'assistant':'user',turnId:'t-rt',text:'往返测试消息 '+i+' '+'正文'.repeat(24)}))}],"
        "providers:{codex:{available:true}},noticeEnabled:true,noticeLevel:'off'}});"
        "return true})()") boolValue]);
    BOOL workReady = waitUntil(^BOOL {
        evalJs(workWeb, @"if(document.getElementById('status')?.textContent!=='执行中'){const b=[...document.querySelectorAll('#projects button')].find(x=>x.textContent.includes('往返任务'));if(b)b.click();}true");
        return [evalJs(workWeb, @"document.getElementById('status').textContent==='执行中' && (document.getElementById('feed')?.scrollHeight - document.getElementById('feed')?.clientHeight) > 200") boolValue];
    }, 5);
    if (!workReady) {
        NSLog(@"WORK DEBUG: %@", evalJs(workWeb, @"JSON.stringify({status:document.getElementById('status')?.textContent,h:document.getElementById('feed')?.scrollHeight,ch:document.getElementById('feed')?.clientHeight,proj:document.getElementById('projects')?.textContent?.slice(0,120)})"));
    }
    CHECK(workReady);
    evalJs(workWeb, @"const d=document.getElementById('draft');d.value='保留的工作台草稿';d.dispatchEvent(new Event('input',{bubbles:true}));const f=document.getElementById('feed');f.scrollTop=260;f.dispatchEvent(new Event('scroll'));window.__stScroll=f.scrollTop;true");
    CHECK([evalJs(workWeb, @"window.__stScroll >= 100") boolValue]);
    evalJs(workWeb, @"document.getElementById('scheduledTasks').click();true");
    CHECK(waitUntil(^BOOL { return HomeWindow.contentView == CompanionWeb && [CompanionWeb.URL isEqual:tasksURL]; }, 6));
    CHECK(waitUntil(^BOOL { return [evalJs(CompanionWeb, @"!!document.querySelector('[data-open-work=\"scheduled-tasks\"]:not([hidden])')") boolValue]; }, 5));
    evalJs(CompanionWeb, @"document.querySelector('[data-open-work=\"scheduled-tasks\"]').click();true");
    CHECK(waitUntil(^BOOL { return HomeWindow.contentView == workWeb; }, 5));
    CHECK([evalJs(workWeb, @"document.getElementById('status').textContent==='执行中' && document.getElementById('draft').value==='保留的工作台草稿' && Math.abs(document.getElementById('feed').scrollTop - window.__stScroll) <= 2") boolValue]);
    evalJs(workWeb, @"document.getElementById('scheduledTasks').click();true");
    CHECK(waitUntil(^BOOL { return HomeWindow.contentView == CompanionWeb && [CompanionWeb.URL isEqual:tasksURL]; }, 6));
    CHECK(waitUntil(^BOOL { return [evalJs(CompanionWeb, @"document.body.innerText.includes('已匹配当前会话中的原轮次')") boolValue]; }, 6));
    CHECK(waitUntil(^BOOL { return [evalJs(CompanionWeb, @"!!document.querySelector('[data-open-work=\"scheduled-tasks\"][data-work-target=\"monitor\"]:not([hidden])')") boolValue]; }, 5));
    evalJs(CompanionWeb, @"document.querySelector('[data-open-work=\"scheduled-tasks\"][data-work-target=\"monitor\"]').click();true");
    CHECK(waitUntil(^BOOL { return HomeWindow.contentView == workWeb && [evalJs(workWeb, @"document.getElementById('monitorPage')?.hidden===false") boolValue]; }, 6));
    evalJs(workWeb, @"document.getElementById('sessionsNav').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(workWeb, @"document.getElementById('monitorPage')?.hidden===true && !document.body.classList.contains('monitor-mode')") boolValue]; }, 5));
    CHECK([evalJs(workWeb, @"document.getElementById('status').textContent==='执行中' && document.getElementById('draft').value==='保留的工作台草稿' && Math.abs(document.getElementById('feed').scrollTop - window.__stScroll) <= 2") boolValue]);
    evalJs(workWeb, @"document.getElementById('scheduledTasks').click();true");
    CHECK(waitUntil(^BOOL { return HomeWindow.contentView == CompanionWeb && [CompanionWeb.URL isEqual:tasksURL]; }, 6));
    NSLog(@"PASS Workbench <-> Scheduled Tasks preserves Workbench session, draft, and scroll");

    // Jump to original turn in companion chat!
    evalJs(web, @"[...document.querySelectorAll('button')].find(b=>b.textContent==='查看原对话轮次').click();true");
    CHECK(waitUntil(^BOOL { return !web.loading && [web.URL isEqual:chatURL]; }, 10));
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.querySelector('.is-jump-highlight')") boolValue]; }, 6));
    NSLog(@"PASS jump to original Yueyue turn scrolls & highlights exact message");

    // Return to tasks, test VERSION_CONFLICT preserves edit draft.
    [HomeWindow setFrame:NSMakeRect(0, 0, 1100, 760) display:YES];
    openHome(port, NO, NO, NO, YES);
    CHECK(waitUntil(^BOOL { return !web.loading && [web.URL isEqual:tasksURL]; }, 10));
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.querySelector('.st-task-card')") boolValue]; }, 5));
    evalJs(web, @"[...document.querySelectorAll('.st-task-card')].find(b=>b.textContent.includes('周日喝水提醒')).click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!![...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='编辑')") boolValue]; }, 3));
    evalJs(web, @"[...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='编辑').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.getElementById('st-title')") boolValue]; }, 3));
    // Bump task version behind the form's back via direct native bridge update.
    NSDictionary *listRes = callAsyncJs(web, @"return window.webkit.messageHandlers.desktopScheduledTasks.postMessage({type:'scheduledTasks.request',requestId:'lstC',revision:rev,input:{action:'list'}})", @{@"rev": revision});
    NSDictionary *targetItem = nil;
    for (NSDictionary *row in listRes[@"items"]) {
        if ([row[@"title"] isEqual:@"周日喝水提醒"]) targetItem = row;
    }
    CHECK(targetItem != nil);
    NSDictionary *bumpRes = callAsyncJs(web, @"return window.webkit.messageHandlers.desktopScheduledTasks.postMessage({type:'scheduledTasks.request',requestId:'bmpC',revision:rev,input:{action:'update',id:id,version:ver,prompt:'服务端新内容'}})", @{@"rev": revision, @"id": targetItem[@"id"], @"ver": targetItem[@"version"]});
    CHECK([bumpRes[@"ok"] isEqual:@YES]);
    // Submit stale draft and confirm conflict banner appears while user's draft text stays intact.
    evalJs(web, @"const p=document.getElementById('st-prompt');p.value='我的未保存草稿';p.dispatchEvent(new Event('input'));document.querySelector('form.st-form button[type=\"submit\"]').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"document.body.innerText.includes('检测到版本冲突') && document.getElementById('st-prompt').value==='我的未保存草稿'") boolValue]; }, 5));
    NSLog(@"PASS VERSION_CONFLICT keeps user draft without overwriting");

    // Cancel edit, delete task via confirm dialog (cancel first, then confirm).
    evalJs(web, @"[...document.querySelectorAll('.st-form-footer button')].find(b=>b.textContent==='取消').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!![...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='删除')") boolValue]; }, 3));
    evalJs(web, @"[...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='删除').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.querySelector('dialog.st-dialog[open]')") boolValue]; }, 2));
    evalJs(web, @"document.querySelector('dialog.st-dialog .cf-btn.is-ghost').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!document.querySelector('dialog.st-dialog[open]') && document.body.innerText.includes('周日喝水提醒')") boolValue]; }, 2));
    evalJs(web, @"[...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='删除').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.querySelector('dialog.st-dialog[open]')") boolValue]; }, 2));
    evalJs(web, @"document.querySelector('dialog.st-dialog .cf-btn.is-danger').click();true");
    // Because bumpRes incremented version to v4 while the card still held v3, first delete must refuse with VERSION_CONFLICT and refresh.
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"document.body.innerText.includes('版本已变化') && document.body.innerText.includes('服务端新内容') && ![...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='删除')?.disabled && [...document.querySelectorAll('.st-task-card')].some(c=>c.textContent.includes('周日喝水提醒'))") boolValue]; }, 5));
    // Now delete the refreshed latest version explicitly.
    evalJs(web, @"[...document.querySelectorAll('.st-detail-actions button')].find(b=>b.textContent==='删除').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"!!document.querySelector('dialog.st-dialog[open]')") boolValue]; }, 2));
    evalJs(web, @"document.querySelector('dialog.st-dialog .cf-btn.is-danger').click();true");
    CHECK(waitUntil(^BOOL { return [evalJs(web, @"![...document.querySelectorAll('.st-task-card')].some(c=>c.textContent.includes('周日喝水提醒'))") boolValue]; }, 5));
    NSLog(@"PASS delete dialog cancel keeps task, stale delete refuses with conflict and refreshes, confirm removes task");

    CloseWorkWindow();
    PetClosePages();
    return 0;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        [NSApplication.sharedApplication setActivationPolicy:NSApplicationActivationPolicyProhibited];
        NSString *mode = argc > 1 ? [NSString stringWithUTF8String:argv[1]] : @"unauthorized";
        NSString *shotDir = argc > 2 ? [NSString stringWithUTF8String:argv[2]] : @"";
        NSDictionary *fixture = argc > 3 ? loadFixture([NSString stringWithUTF8String:argv[3]]) : nil;
        PetHostProcess *host = PetHostProcess.shared;
        int rc = [mode isEqual:@"authorized"] ? runAuthorized(host, shotDir, fixture) : runUnauthorized(host, shotDir);
        [host shutdown];
        return rc;
    }
}
