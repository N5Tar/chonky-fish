/** macOS-only PanelWelcome pre-stage animation, coordinates, race and security checks. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { desktopPlugins } from '../../desktop/modules/index.ts'
import { buildWelcome } from '../../desktop/ui/welcome/build.mjs'
import { petBuildConfig } from '../native-plugin-config.mjs'

if (process.platform !== 'darwin') {
  console.log('SKIP macOS welcome pre-stage')
  process.exit(0)
}
const src = fileURLToPath(new URL('../Sources/Pet/', import.meta.url))
const temp = mkdtempSync(join(realpathSync(tmpdir()), 'chonkyfish-welcome-prestage-'))
const [home, data, dsh, fixtures] = ['home', 'data', 'dsh', 'fixtures'].map(name => join(temp, name))
const contents = join(temp, 'PreStageTest.app/Contents')
const [macos, resources] = [join(contents, 'MacOS'), join(contents, 'Resources')]
const bin = join(macos, 'prestage-test')

try {
  for (const dir of [home, data, dsh, fixtures, macos, resources]) mkdirSync(dir, { recursive: true })
  const realConfig = petBuildConfig()
  for (const [k, v] of [['STRIDE', DESKTOP.welcome.stride], ['MOTION', DESKTOP.welcome.motion], ['HANDOFF_MS', DESKTOP.welcome.handoffMs]]) {
    assert.ok(realConfig.includes(`#define CHONKYFISH_WELCOME_${k} ${JSON.stringify(v)}`))
  }
  buildWelcome(resources)
  const native = desktopPlugins.filter(p => p.native).map(({ id, native, version }) => ({ id, native, version }))
  const hostFixture = join(temp, 'host-fixture.mjs')
  writeFileSync(hostFixture, `import { createInterface } from 'node:readline'
const plugins = ${JSON.stringify(native)}
const active = plugins.filter(r => r.id.startsWith('work.') || r.id === 'desktop.home').map(r => r.id)
process.stdout.write('PLUGINS=' + JSON.stringify({ active, revision: 'test', plugins }) + '\\nPORT=45678\\n')
for await (const line of createInterface({ input: process.stdin })) if (JSON.parse(line).type === 'shutdown') process.exit(0)\n`)
  writeFileSync(join(temp, 'PetBuildConfig.h'), realConfig.replace(/^#define CHONKYFISH_PAGE_SERVER .+$/m, '#define CHONKYFISH_PAGE_SERVER ' + JSON.stringify(hostFixture)))
  writeFileSync(join(contents, 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>prestage-test</string><key>CFBundleIdentifier</key><string>local.chonkyfish.prestage-test</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>')

  const mainPath = join(temp, 'main.m')
  writeFileSync(mainPath, String.raw`
#import <Cocoa/Cocoa.h>
#import <objc/runtime.h>
#import <QuartzCore/QuartzCore.h>
#import <WebKit/WebKit.h>
#import <ImageIO/ImageIO.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import "PanelWelcome.h"
#import "PetBuildConfig.h"
#import "PetHostProcess.h"

@interface PanelWelcomePreStageView : NSView
@property(nonatomic, strong, nullable) CALayer *oceanLayer;
@property(nonatomic, strong, nullable) CALayer *runnerLayer;
@property(nonatomic, copy, nullable) NSData *motionData;
@property(nonatomic) double stepMs;
- (instancetype)initWithFrame:(NSRect)f previewPath:(nullable NSString *)p stridePath:(nullable NSString *)s motionPath:(nullable NSString *)m;
- (BOOL)isAnimating;
- (double)elapsedMs;
- (void)stopAnimations;
@end
@interface PanelWelcome (Test) <WKScriptMessageHandlerWithReply>
+ (PanelWelcome *)shared;
@property(nonatomic, copy, nullable) NSString *pendingMode;
@property(nonatomic, weak, nullable) PanelWelcomePreStageView *preStageView;
@end
@interface FakeFrame : WKFrameInfo
@property(nonatomic) BOOL isMain;
@property(nonatomic, copy) NSURLRequest *req;
@end
@implementation FakeFrame
- (BOOL)isMainFrame { return _isMain; }
- (NSURLRequest *)request { return _req; }
@end
@interface FakeMsg : WKScriptMessage
@property(nonatomic, strong) id msgBody;
@property(nonatomic, weak) WKWebView *msgWeb;
@property(nonatomic, strong) FakeFrame *msgFrame;
@end
@implementation FakeMsg
- (id)body { return _msgBody; }
- (WKWebView *)webView { return _msgWeb; }
- (WKFrameInfo *)frameInfo { return _msgFrame; }
- (NSString *)name { return @"fishWelcome"; }
@end
@interface StubWeb : WKWebView
@property(nonatomic, copy) NSURL *stubURL;
@end
@implementation StubWeb
- (NSURL *)URL { return _stubURL; }
@end

static void Pump(NSTimeInterval s) {
    NSDate *end = [NSDate dateWithTimeIntervalSinceNow:s];
    while (end.timeIntervalSinceNow > 0) [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:end];
}
static void Reset(NSWindow *w) { PanelWelcome.shared.pendingMode = @"loading"; [PanelWelcome showPreStageOnLaunch:w]; }
static void Near(double a, double b, double tol) { assert(fabs(a - b) <= tol); }
@interface TestWindow : NSWindow
@end
@implementation TestWindow
- (void)makeKeyAndOrderFront:(id)sender { [self orderBack:sender]; }
@end
static NSWindow *MakeWin(CGFloat w, CGFloat h) {
    NSWindow *win = [[TestWindow alloc] initWithContentRect:NSMakeRect(0, 0, w, h)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskResizable backing:NSBackingStoreBuffered defer:NO];
    win.releasedWhenClosed = NO; win.ignoresMouseEvents = YES; win.alphaValue = 0.01;
    return win;
}
static id Send(WKWebView *w, NSDictionary *body, NSURL *url, BOOL main) {
    FakeFrame *f = [FakeFrame new]; f.isMain = main; f.req = [NSURLRequest requestWithURL:url];
    FakeMsg *m = [FakeMsg new]; m.msgBody = body; m.msgWeb = w; m.msgFrame = f;
    __block id out = nil; __block BOOL done = NO;
    [PanelWelcome.shared userContentController:w.configuration.userContentController didReceiveScriptMessage:m
        replyHandler:^(id res, NSString *err) { assert(!err); out = res; done = YES; }];
    assert(done); return out;
}
static CGContextRef MakeRGBCtx(NSMutableData *buf, size_t w, size_t h) {
    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
    CGContextRef ctx = CGBitmapContextCreate(buf.mutableBytes, w, h, 8, w * 4, cs, kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
    CGColorSpaceRelease(cs);
    return ctx;
}
static void WritePNG(NSString *path, size_t w, size_t h, void (^paint)(uint8_t *px, size_t x, size_t y)) {
    NSMutableData *buf = [NSMutableData dataWithLength:w * h * 4];
    for (size_t y = 0; y < h; y++) for (size_t x = 0; x < w; x++) paint((uint8_t *)buf.mutableBytes + (y * w + x) * 4, x, y);
    CGContextRef ctx = MakeRGBCtx(buf, w, h); CGImageRef img = CGBitmapContextCreateImage(ctx);
    CGImageDestinationRef dst = CGImageDestinationCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:path], (__bridge CFStringRef)UTTypePNG.identifier, 1, NULL);
    CGImageDestinationAddImage(dst, img, NULL); assert(CGImageDestinationFinalize(dst));
    CFRelease(dst); CGImageRelease(img); CGContextRelease(ctx);
}
static const uint8_t *Px(CALayer *layer, size_t w, size_t h, size_t x, size_t yTop) {
    static NSMutableData *buf; buf = [NSMutableData dataWithLength:w * h * 4];
    CGContextRef ctx = MakeRGBCtx(buf, w, h); [layer renderInContext:ctx]; CGContextRelease(ctx);
    return (const uint8_t *)buf.bytes + (yTop * w + x) * 4;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        assert(argc == 2);
        NSString *fx = [NSString stringWithUTF8String:argv[1]];
        [NSApplication.sharedApplication setActivationPolicy:NSApplicationActivationPolicyAccessory];
        assert([PetHostProcess.shared ensureRunningPort] == 45678 && [PanelWelcome isEnabled]);

        // Simulate both settings inside this test process without writing system preferences.
        __block BOOL reduced = NO;
        Method setting = class_getInstanceMethod(NSWorkspace.class, @selector(accessibilityDisplayShouldReduceMotion));
        IMP original = method_setImplementation(setting, imp_implementationWithBlock(^BOOL(id ws) { return reduced; }));
        // 1. Real buildWelcome() assets: CA discrete keyframes, resize & live motion.
        NSString *dir = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@CHONKYFISH_WELCOME_RESOURCES];
        PanelWelcomePreStageView *real = [[PanelWelcomePreStageView alloc] initWithFrame:NSMakeRect(0, 0, 1100, 760)
            previewPath:[dir stringByAppendingPathComponent:@CHONKYFISH_WELCOME_PREVIEW]
             stridePath:[dir stringByAppendingPathComponent:@CHONKYFISH_WELCOME_STRIDE]
             motionPath:[dir stringByAppendingPathComponent:@CHONKYFISH_WELCOME_MOTION]];
        NSUInteger count = real.motionData.length / 32;
        assert(real.oceanLayer.contents && real.isAnimating && real.wantsUpdateLayer && ![real hitTest:NSMakePoint(20, 20)]);
        assert(count * real.stepMs >= 30000.0); Near(real.stepMs, 17.0, 0.001);
        NSWindow *tw = MakeWin(1100, 760); [tw.contentView addSubview:real]; [tw orderBack:nil]; [CATransaction flush]; Pump(0.02);
        CAKeyframeAnimation *cA = (CAKeyframeAnimation *)[real.runnerLayer animationForKey:@"welcome.contentsRect"];
        CAKeyframeAnimation *pA = (CAKeyframeAnimation *)[real.runnerLayer animationForKey:@"welcome.position"];
        assert([cA.calculationMode isEqual:kCAAnimationDiscrete] && [pA.calculationMode isEqual:kCAAnimationDiscrete]);
        assert(cA.values.count == count + 1 && cA.keyTimes.count == count + 1);
        CGPoint p0 = [pA.values[0] pointValue]; double e1 = real.elapsedMs, begin = cA.beginTime;
        [real setFrameSize:NSMakeSize(1320, 800)]; [CATransaction flush];
        CAKeyframeAnimation *pA2 = (CAKeyframeAnimation *)[real.runnerLayer animationForKey:@"welcome.position"];
        assert([real.runnerLayer animationForKey:@"welcome.contentsRect"] == cA && fabs([pA2.values[0] pointValue].x - p0.x) > 1.0);
        Near(cA.beginTime, begin, 0.0001);
        Pump(0.08); double e2 = real.elapsedMs; assert(e2 > e1 + 40.0);
        CALayer *pres = real.runnerLayer.presentationLayer;
        if (pres) {
            NSUInteger idx = MIN(count - 1, (NSUInteger)floor(e2 / real.stepMs));
            CGPoint pe = [pA2.values[idx] pointValue];
            Near(pres.position.x, pe.x, 40.0); Near(pres.position.y, pe.y, 40.0);
            printf("INFO motion elapsed=%.0fms idx=%lu pres=(%.1f,%.1f) exp=(%.1f,%.1f)\n", e2, (unsigned long)idx, pres.position.x, pres.position.y, pe.x, pe.y);
        }
        reduced = YES;
        [NSWorkspace.sharedWorkspace.notificationCenter postNotificationName:NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification object:nil];
        assert(!real.isAnimating && real.oceanLayer.contents);
        PanelWelcomePreStageView *still = [[PanelWelcomePreStageView alloc] initWithFrame:real.frame];
        assert(!still.isAnimating && still.oceanLayer.contents);
        reduced = NO;
        [real stopAnimations]; [real removeFromSuperview]; [tw close];

        // 2. Synthetic 4x2 sheet: contentsRect cell order, non-flipped Y & resize.
        static const uint8_t colors[8][3] = {{220,30,30},{30,200,30},{30,60,230},{230,210,20},{20,210,220},{210,30,210},{240,130,20},{130,40,220}};
        NSString *sO = [fx stringByAppendingPathComponent:@"o.png"], *sS = [fx stringByAppendingPathComponent:@"s.png"], *sM = [fx stringByAppendingPathComponent:@"m.json"];
        WritePNG(sO, 160, 90, ^(uint8_t *px, size_t x, size_t y) { (void)x; (void)y; px[0]=10; px[1]=20; px[2]=40; px[3]=255; });
        WritePNG(sS, 64, 32, ^(uint8_t *px, size_t x, size_t y) {
            size_t ly = y % 16, idx = (y / 16) * 4 + (x / 16);
            if (ly < 4) { px[0]=px[1]=px[2]=px[3]=255; }
            else if (ly >= 12) { px[0]=px[1]=px[2]=0; px[3]=255; }
            else { px[0]=colors[idx][0]; px[1]=colors[idx][1]; px[2]=colors[idx][2]; px[3]=255; }
        });
        [[NSJSONSerialization dataWithJSONObject:@{@"stepMs":@17, @"frames":@[@[@0,@0.25,@0.20,@0.30], @[@4,@0.70,@0.25,@0.40]]} options:0 error:nil] writeToFile:sM atomically:YES];
        PanelWelcomePreStageView *syn = [[PanelWelcomePreStageView alloc] initWithFrame:NSMakeRect(0, 0, 800, 600) previewPath:sO stridePath:sS motionPath:sM];
        CAKeyframeAnimation *sp = (CAKeyframeAnimation *)[syn.runnerLayer animationForKey:@"welcome.position"];
        CAKeyframeAnimation *sr = (CAKeyframeAnimation *)[syn.runnerLayer animationForKey:@"welcome.contentsRect"];
        CGRect r0 = [sr.values[0] rectValue], r1 = [sr.values[1] rectValue];
        Near(r0.origin.y, 0.5, 0.001); Near(r1.origin.y, 0.0, 0.001);
        [syn.runnerLayer removeAllAnimations];
        [CATransaction begin]; [CATransaction setDisableActions:YES];
        syn.runnerLayer.contentsRect = r0; syn.runnerLayer.position = [sp.values[0] pointValue]; syn.runnerLayer.bounds = CGRectMake(0, 0, 180, 180);
        [CATransaction commit];
        assert(Px(syn.layer, 800, 600, 200, 140)[0] > 240 && Px(syn.layer, 800, 600, 200, 210)[0] > 200 && Px(syn.layer, 800, 600, 200, 280)[0] < 15);
        [syn setFrameSize:NSMakeSize(1200, 720)];
        const uint8_t *c4 = Px(syn.layer, 1200, 720, 840, 324);
        assert(c4[0] < 60 && c4[1] > 190 && c4[2] > 200);
        [syn stopAnimations];

        // 3. Fallback & invalid motion rejection.
        assert(![[PanelWelcomePreStageView alloc] initWithFrame:NSMakeRect(0, 0, 400, 300) previewPath:sO stridePath:[fx stringByAppendingPathComponent:@"no.webp"] motionPath:sM].isAnimating);
        for (NSString *bad in @[@"{x", @"{\"stepMs\":0,\"frames\":[[0,0.5,0.5,0.2]]}", @"{\"stepMs\":17,\"frames\":[[true,0.5,0.5,0.2]]}", @"{\"stepMs\":17,\"frames\":[[8,0.5,0.5,0.2]]}"]) {
            NSString *bp = [fx stringByAppendingPathComponent:@"bad.json"];
            [bad writeToFile:bp atomically:YES encoding:NSUTF8StringEncoding error:nil];
            assert(![[PanelWelcomePreStageView alloc] initWithFrame:NSMakeRect(0, 0, 400, 300) previewPath:sO stridePath:sS motionPath:bp].isAnimating);
        }
        assert(![[PanelWelcomePreStageView alloc] initWithFrame:NSMakeRect(0, 0, 400, 300) previewPath:[fx stringByAppendingPathComponent:@"no.png"] stridePath:sS motionPath:sM].oceanLayer);

        // 4. Z-order, security, async races, timeout, dismiss, switch & close cleanup.
        NSWindow *win = MakeWin(1100, 760), *other = MakeWin(600, 400);
        NSURL *wURL = [NSURL fileURLWithPath:[fx stringByAppendingPathComponent:@"work.html"]];
        NSURL *cURL = [NSURL URLWithString:@"http://127.0.0.1:45678/page"];
        NSURL *eURL = [NSURL URLWithString:@"https://evil.example/work.html"];
        StubWeb *wWeb = [[StubWeb alloc] initWithFrame:win.contentView.bounds configuration:[WKWebViewConfiguration new]]; wWeb.stubURL = wURL;
        StubWeb *cWeb = [[StubWeb alloc] initWithFrame:win.contentView.bounds configuration:[WKWebViewConfiguration new]]; cWeb.stubURL = cURL;
        StubWeb *oWeb = [[StubWeb alloc] initWithFrame:other.contentView.bounds configuration:[WKWebViewConfiguration new]]; oWeb.stubURL = wURL;
        other.contentView = oWeb;
        [PanelWelcome bind:wWeb surface:@"work" allows:^BOOL(NSURL *u) { return [u isEqual:wURL]; }];
        [PanelWelcome bind:cWeb surface:@"companion" allows:^BOOL(NSURL *u) { return [u isEqual:cURL]; }];
        [PanelWelcome bind:oWeb surface:@"work" allows:^BOOL(NSURL *u) { return [u isEqual:wURL]; }];

        [PanelWelcome showPreStageOnLaunch:win];
        PanelWelcomePreStageView *stage = PanelWelcome.shared.preStageView;
        win.contentView = wWeb;
        assert([win.contentView.superview.subviews indexOfObjectIdenticalTo:stage] > [win.contentView.superview.subviews indexOfObjectIdenticalTo:wWeb]);
        [PanelWelcome clearPreStageForWindow:other]; assert([PanelWelcome hasActivePreStage]);
        assert([Send(cWeb, @{@"action":@"painted", @"surface":@"work"}, cURL, YES) isEqual:@NO]);
        assert([Send(wWeb, @{@"action":@"painted", @"surface":@"companion"}, wURL, YES) isEqual:@NO]);
        assert([Send(wWeb, @{@"action":@"painted"}, wURL, YES) isEqual:@NO]);
        assert([Send(oWeb, @{@"action":@"painted", @"surface":@"work"}, wURL, YES) isEqual:@NO]);
        assert([Send(wWeb, @{@"action":@"painted", @"surface":@"work"}, wURL, NO) isEqual:@{@"active":@NO}]);
        assert([Send(wWeb, @{@"action":@"painted", @"surface":@"work"}, eURL, YES) isEqual:@{@"active":@NO}]);
        assert([PanelWelcome hasActivePreStage]);

        [PanelWelcome finishPreStageNavigation:wWeb inWindow:win]; Pump(0.05);
        assert([Send(wWeb, @{@"action":@"load", @"surface":@"work"}, wURL, YES)[@"elapsedMs"] doubleValue] >= 40.0);
        assert([Send(wWeb, @{@"action":@"load", @"surface":@"work"}, wURL, YES)[@"active"] isEqual:@NO] && ![PanelWelcome hasActivePreStage]);
        Reset(win); [PanelWelcome finishPreStageNavigation:wWeb inWindow:win]; Pump(0.03);
        assert([Send(wWeb, @{@"action":@"load", @"surface":@"work"}, wURL, YES)[@"elapsedMs"] doubleValue] >= 20.0);
        assert([Send(wWeb, @{@"action":@"painted", @"surface":@"work"}, wURL, YES) isEqual:@YES] && ![PanelWelcome hasActivePreStage]);
        assert([Send(wWeb, @{@"action":@"painted", @"surface":@"work"}, wURL, YES) isEqual:@NO]);
        Reset(win); [PanelWelcome finishPreStageNavigation:wWeb inWindow:win];
        Pump(0.15); assert([PanelWelcome hasActivePreStage]);
        Pump((double)CHONKYFISH_WELCOME_HANDOFF_MS / 1000.0 + 0.15); assert(![PanelWelcome hasActivePreStage]);
        Reset(win); [PanelWelcome.shared.preStageView stopAnimations];
        [PanelWelcome finishPreStageNavigation:wWeb inWindow:win]; assert(![PanelWelcome hasActivePreStage]);
        Reset(win); assert([Send(wWeb, @{@"action":@"dismiss", @"surface":@"work"}, wURL, YES) isEqual:@YES] && ![PanelWelcome hasActivePreStage]);
        Reset(win); Send(wWeb, @{@"action":@"load", @"surface":@"work"}, wURL, YES); win.contentView = cWeb; assert(![PanelWelcome hasActivePreStage]);
        Reset(win); [win close]; assert(![PanelWelcome hasActivePreStage]); win.contentView = nil;
        [other close];
        imp_removeBlock(method_setImplementation(setting, original));
        [PetHostProcess.shared shutdown];
    }
    printf("PASS macOS welcome pre-stage animation, coordinates, fallback, security, race and timeout\n");
    return 0;
}
`)
  const fw = ['Cocoa', 'WebKit', 'QuartzCore', 'ImageIO', 'UniformTypeIdentifiers', 'IOKit', 'CoreGraphics'].flatMap(n => ['-framework', n])
  execFileSync('clang', ['-fobjc-arc', '-Wall', '-Werror', '-mmacosx-version-min=14.0', '-I', src, '-I', temp, ...fw, '-o', bin, mainPath,
    join(src, 'PanelWelcome.m'), join(src, 'PetHostProcess.m'), join(src, 'PetPowerGuard.m')], { stdio: 'inherit' })
  execFileSync('clang', ['-fsyntax-only', '-fobjc-arc', '-Wall', '-Werror', '-mmacosx-version-min=14.0', '-I', src, '-I', temp,
    join(src, 'WorkWindow.m'), join(src, 'PetApp.m')], { stdio: 'inherit' })
  execFileSync(bin, [fixtures], { cwd: temp, timeout: 15000, stdio: 'inherit',
    env: { HOME: home, CFFIXED_USER_HOME: home, CHONKYFISH_DESKTOP_HOME: data, DSH_HOME: dsh, TMPDIR: temp + '/', TMP: temp, TEMP: temp, CHONKYFISH_SYSTEM_LOCALE: 'zh-CN', PATH: '/usr/bin:/bin' } })
} finally {
  rmSync(temp, { recursive: true, force: true })
}
