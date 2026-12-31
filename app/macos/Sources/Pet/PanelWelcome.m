#import "PanelWelcome.h"
#import "PetBuildConfig.h"
#import "PetHostProcess.h"
#import <QuartzCore/QuartzCore.h>
#import <fcntl.h>
#import <math.h>
#import <sys/stat.h>
#import <unistd.h>

typedef void (^WelcomeReply)(id _Nullable, NSString * _Nullable);
typedef BOOL (^WelcomePageCheck)(NSURL * _Nullable);
typedef struct { uint8_t frame; double x, top, size; } WelcomeMotionFrame;

static NSString *const WelcomeChannel = @"fishWelcome";
static void *PreStageContentViewContext = &PreStageContentViewContext;

static WKContentWorld *WelcomeWorld(void) { return [WKContentWorld worldWithName:WelcomeChannel]; }
static NSFileManager *WelcomeFiles(void) { return NSFileManager.defaultManager; }
static NSString *WelcomeAssets(void) {
    return [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@CHONKYFISH_WELCOME_RESOURCES];
}
static NSString *WelcomeHome(void) {
    return [PetHostProcess.productRoot stringByAppendingPathComponent:@CHONKYFISH_WELCOME_DIR];
}
static NSString *WelcomeStateFile(void) {
    return [WelcomeHome() stringByAppendingPathComponent:@CHONKYFISH_WELCOME_STATE];
}

static NSDictionary *ReadWelcomeState(NSString *path, NSUInteger limit) {
    if (!path.length) return nil;
    int fd = open(path.fileSystemRepresentation, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    if (fd < 0) return nil;
    struct stat st;
    NSData *result = nil;
    if (!fstat(fd, &st) && S_ISREG(st.st_mode) && st.st_size > 0 && (NSUInteger)st.st_size <= limit) {
        NSFileHandle *handle = [[NSFileHandle alloc] initWithFileDescriptor:fd closeOnDealloc:NO];
        result = [handle readDataUpToLength:(NSUInteger)st.st_size + 1 error:nil];
        if (result.length != (NSUInteger)st.st_size) result = nil;
    }
    close(fd);
    id json = result ? [NSJSONSerialization JSONObjectWithData:result options:0 error:nil] : nil;
    return [json isKindOfClass:NSDictionary.class] ? json : nil;
}

static BOOL IsNum(id v) {
    return [v isKindOfClass:NSNumber.class] && v != (__bridge id)kCFBooleanTrue && v != (__bridge id)kCFBooleanFalse;
}

static NSRect OceanCoverRect(NSSize bounds, NSSize image) {
    CGFloat scale = MAX(bounds.width / image.width, bounds.height / image.height);
    CGFloat w = image.width * scale, h = image.height * scale;
    return NSMakeRect((bounds.width - w) * 0.665, (bounds.height - h) * 0.68, w, h);
}

static CGRect SpriteCellRect(uint8_t f) {
    return CGRectMake((CGFloat)(f % 4) * 0.25, (CGFloat)(1 - f / 4) * 0.5, 0.25, 0.5);
}

static NSData *LoadMotionFrames(NSString *path, double *outStepMs) {
    NSDictionary *doc = ReadWelcomeState(path, 1024 * 1024);
    NSArray *rows = [doc[@"frames"] isKindOfClass:NSArray.class] ? doc[@"frames"] : nil;
    double stepMs = IsNum(doc[@"stepMs"]) ? [doc[@"stepMs"] doubleValue] : 0.0;
    if (!rows.count || !isfinite(stepMs) || stepMs <= 0.0 || stepMs > 10000.0) return nil;
    NSMutableData *buf = [NSMutableData dataWithLength:rows.count * sizeof(WelcomeMotionFrame)];
    WelcomeMotionFrame *frames = buf.mutableBytes;
    for (NSUInteger i = 0; i < rows.count; i++) {
        NSArray *t = [rows[i] isKindOfClass:NSArray.class] ? rows[i] : nil;
        if (t.count != 4 || !IsNum(t[0]) || !IsNum(t[1]) || !IsNum(t[2]) || !IsNum(t[3])) return nil;
        double f = [t[0] doubleValue], x = [t[1] doubleValue], top = [t[2] doubleValue], size = [t[3] doubleValue];
        if (!isfinite(f) || floor(f) != f || f < 0 || f > 7 || !isfinite(x) || !isfinite(top) || !isfinite(size) || size <= 0) return nil;
        frames[i] = (WelcomeMotionFrame){ (uint8_t)f, x, top, size };
    }
    *outStepMs = stepMs;
    return [buf copy];
}

@interface PanelWelcomePreStageView : NSView
@property(nonatomic, strong, nullable) NSImage *previewImage;
@property(nonatomic, strong, nullable) NSImage *strideImage;
@property(nonatomic, strong, nullable) CALayer *oceanLayer;
@property(nonatomic, strong, nullable) CALayer *runnerLayer;
@property(nonatomic, copy, nullable) NSData *motionData;
@property(nonatomic) double stepMs;
@property(nonatomic) CFTimeInterval animStartTime;
@property(nonatomic) NSSize lastLayoutSize;
- (BOOL)isAnimating;
- (double)elapsedMs;
- (void)stopAnimations;
@end

@implementation PanelWelcomePreStageView
- (instancetype)initWithFrame:(NSRect)frame
                  previewPath:(nullable NSString *)previewPath
                   stridePath:(nullable NSString *)stridePath
                   motionPath:(nullable NSString *)motionPath {
    self = [super initWithFrame:frame];
    if (!self) return nil;
    NSImage *ocean = previewPath.length ? [[NSImage alloc] initWithContentsOfFile:previewPath] : nil;
    BOOL validOcean = ocean.isValid && ocean.size.width > 0 && ocean.size.height > 0;
    CGImageRef oceanCG = validOcean ? [ocean CGImageForProposedRect:NULL context:nil hints:nil] : NULL;
    if (validOcean) _previewImage = ocean;
    if (!oceanCG) return self;
    self.wantsLayer = YES;
    self.layerContentsRedrawPolicy = NSViewLayerContentsRedrawNever;
    self.layer.masksToBounds = YES;
    self.layer.backgroundColor = NSColor.windowBackgroundColor.CGColor;
    _oceanLayer = [CALayer layer];
    _oceanLayer.contents = (__bridge id)oceanCG;
    _oceanLayer.actions = @{ @"frame": NSNull.null, @"position": NSNull.null, @"bounds": NSNull.null };
    [self.layer addSublayer:_oceanLayer];
    if (!NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion && stridePath.length && motionPath.length) {
        double stepMs = 0.0;
        NSData *motion = LoadMotionFrames(motionPath, &stepMs);
        NSImage *stride = motion ? [[NSImage alloc] initWithContentsOfFile:stridePath] : nil;
        CGImageRef strideCG = (stride.isValid && stride.size.width > 0 && stride.size.height > 0)
            ? [stride CGImageForProposedRect:NULL context:nil hints:nil] : NULL;
        if (motion && strideCG && CGImageGetWidth(strideCG) >= 4 && CGImageGetHeight(strideCG) >= 2) {
            _strideImage = stride;
            _motionData = motion;
            _stepMs = stepMs;
            _runnerLayer = [CALayer layer];
            _runnerLayer.contents = (__bridge id)strideCG;
            _runnerLayer.actions = @{ @"contentsRect": NSNull.null, @"position": NSNull.null, @"bounds": NSNull.null };
            [self.layer addSublayer:_runnerLayer];
            _animStartTime = CACurrentMediaTime();
            [NSWorkspace.sharedWorkspace.notificationCenter addObserver:self
                selector:@selector(onAccessibilityChanged:)
                name:NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification object:nil];
        }
    }
    [self applyAnimationsForSize:self.bounds.size];
    return self;
}
- (instancetype)initWithFrame:(NSRect)frame {
    NSString *assets = WelcomeAssets();
    return [self initWithFrame:frame
                   previewPath:[assets stringByAppendingPathComponent:@CHONKYFISH_WELCOME_PREVIEW]
                    stridePath:[assets stringByAppendingPathComponent:@CHONKYFISH_WELCOME_STRIDE]
                    motionPath:[assets stringByAppendingPathComponent:@CHONKYFISH_WELCOME_MOTION]];
}
- (void)dealloc { [self stopAnimations]; }
- (BOOL)wantsUpdateLayer { return _oceanLayer != nil; }
- (BOOL)isAnimating { return _runnerLayer != nil && _motionData.length > 0; }
- (double)elapsedMs {
    if (!self.isAnimating) return 0.0;
    double ms = (CACurrentMediaTime() - _animStartTime) * 1000.0;
    return ms > 0.0 ? floor(ms) : 0.0;
}
- (CAKeyframeAnimation *)discreteAnim:(NSString *)key values:(NSArray *)vals
                                times:(NSArray<NSNumber *> *)times begin:(CFTimeInterval)begin duration:(double)dur {
    CAKeyframeAnimation *anim = [CAKeyframeAnimation animationWithKeyPath:key];
    anim.calculationMode = kCAAnimationDiscrete;
    anim.values = vals;
    anim.keyTimes = times;
    anim.duration = dur;
    anim.beginTime = begin;
    anim.fillMode = kCAFillModeBoth;
    anim.removedOnCompletion = NO;
    return anim;
}
- (void)applyAnimationsForSize:(NSSize)size {
    if (!_oceanLayer || size.width <= 0 || size.height <= 0 || NSEqualSizes(size, _lastLayoutSize)) return;
    _lastLayoutSize = size;
    CGFloat scale = self.window.backingScaleFactor ?: NSScreen.mainScreen.backingScaleFactor ?: 1.0;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    _oceanLayer.contentsScale = scale;
    _oceanLayer.frame = OceanCoverRect(size, _previewImage.size);
    if (self.isAnimating) {
        _runnerLayer.contentsScale = scale;
        NSUInteger count = _motionData.length / sizeof(WelcomeMotionFrame);
        const WelcomeMotionFrame *frames = _motionData.bytes;
        double duration = (double)count * (_stepMs / 1000.0);
        BOOL addRect = [_runnerLayer animationForKey:@"welcome.contentsRect"] == nil;
        NSMutableArray<NSNumber *> *times = [NSMutableArray arrayWithCapacity:count + 1];
        NSMutableArray<NSValue *> *positions = [NSMutableArray arrayWithCapacity:count + 1];
        NSMutableArray<NSValue *> *boundsVals = [NSMutableArray arrayWithCapacity:count + 1];
        NSMutableArray<NSValue *> *rects = addRect ? [NSMutableArray arrayWithCapacity:count + 1] : nil;
        for (NSUInteger i = 0; i <= count; i++) {
            const WelcomeMotionFrame *f = &frames[i < count ? i : count - 1];
            CGFloat side = (CGFloat)f->size * size.height;
            [times addObject:@(i < count ? (double)i / (double)count : 1.0)];
            [positions addObject:[NSValue valueWithPoint:CGPointMake((CGFloat)f->x * size.width,
                size.height - (CGFloat)f->top * size.height - side * 0.5)]];
            [boundsVals addObject:[NSValue valueWithRect:CGRectMake(0, 0, side, side)]];
            if (rects) [rects addObject:[NSValue valueWithRect:SpriteCellRect(f->frame)]];
        }
        _runnerLayer.contentsRect = SpriteCellRect(frames[count - 1].frame);
        _runnerLayer.position = positions.lastObject.pointValue;
        _runnerLayer.bounds = boundsVals.lastObject.rectValue;
        if (count > 1 && CACurrentMediaTime() - _animStartTime < duration) {
            CFTimeInterval begin = [_runnerLayer convertTime:_animStartTime fromLayer:nil];
            [_runnerLayer addAnimation:[self discreteAnim:@"position" values:positions times:times begin:begin duration:duration] forKey:@"welcome.position"];
            [_runnerLayer addAnimation:[self discreteAnim:@"bounds" values:boundsVals times:times begin:begin duration:duration] forKey:@"welcome.bounds"];
            if (rects) [_runnerLayer addAnimation:[self discreteAnim:@"contentsRect" values:rects times:times begin:begin duration:duration] forKey:@"welcome.contentsRect"];
        } else {
            [_runnerLayer removeAllAnimations];
        }
    }
    [CATransaction commit];
}
- (void)stopAnimations {
    [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:self
        name:NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification object:nil];
    [_runnerLayer removeAllAnimations];
    [_runnerLayer removeFromSuperlayer];
    _runnerLayer = nil;
    _strideImage = nil;
    _motionData = nil;
}
- (void)onAccessibilityChanged:(NSNotification *)note {
    (void)note;
    if (NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion && self.isAnimating) [self stopAnimations];
}
- (void)setFrameSize:(NSSize)size {
    [super setFrameSize:size];
    if (_oceanLayer) [self applyAnimationsForSize:self.bounds.size];
    else self.needsDisplay = YES;
}
- (NSView *)hitTest:(NSPoint)point { (void)point; return nil; }
- (void)drawRect:(NSRect)dirtyRect {
    (void)dirtyRect;
    if (_oceanLayer) return;
    NSRect bounds = self.bounds;
    if (bounds.size.width <= 0 || bounds.size.height <= 0) return;
    [NSColor.windowBackgroundColor setFill];
    NSRectFill(bounds);
    NSImage *image = self.previewImage;
    if (image && image.isValid && image.size.width > 0 && image.size.height > 0) {
        [NSGraphicsContext saveGraphicsState];
        NSRectClip(bounds);
        [image drawInRect:OceanCoverRect(bounds.size, image.size) fromRect:NSZeroRect operation:NSCompositingOperationSourceOver fraction:1.0];
        [NSGraphicsContext restoreGraphicsState];
        return;
    }
    BOOL en = [[PetHostProcess.shared.currentLocale lowercaseString] hasPrefix:@"en"];
    NSString *text = en ? @"Starting ChonkyFish…" : @"正在启动大肥鱼…";
    NSDictionary *attrs = @{ NSFontAttributeName: [NSFont systemFontOfSize:14], NSForegroundColorAttributeName: NSColor.secondaryLabelColor };
    NSSize size = [text sizeWithAttributes:attrs];
    [text drawAtPoint:NSMakePoint(NSMidX(bounds) - size.width * 0.5, NSMidY(bounds) - size.height * 0.5) withAttributes:attrs];
}
@end

@interface PanelWelcomeEntry : NSObject
@property(nonatomic, copy) NSString *surface;
@property(nonatomic, copy) WelcomePageCheck allows;
@end

@implementation PanelWelcomeEntry
@end

@interface PanelWelcome () <WKScriptMessageHandlerWithReply>
@property(nonatomic, strong) NSMapTable<WKWebView *, PanelWelcomeEntry *> *pages;
@property(nonatomic, copy, nullable) NSString *source;
@property(nonatomic, copy, nullable) NSString *pendingMode;
@property(nonatomic) BOOL completed;
@property(nonatomic, copy) NSString *lastSurface;
@property(nonatomic, copy, nullable) dispatch_block_t chooseWorkHandler;
@property(nonatomic, weak, nullable) PanelWelcomePreStageView *preStageView;
@property(nonatomic, strong, nullable) NSWindow *preStageWindow;
@property(nonatomic, weak, nullable) WKWebView *preStageWeb;
@property(nonatomic) NSUInteger preStageToken;
@property(nonatomic) BOOL preStageHandoffScheduled;
@end

@implementation PanelWelcome

+ (PanelWelcome *)shared {
    static PanelWelcome *instance;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        instance = [PanelWelcome new];
        instance.pages = [NSMapTable weakToStrongObjectsMapTable];
        instance.lastSurface = @"companion";
        NSString *scriptPath = [WelcomeAssets() stringByAppendingPathComponent:@CHONKYFISH_WELCOME_SCRIPT];
        instance.source = [NSString stringWithContentsOfFile:scriptPath encoding:NSUTF8StringEncoding error:nil];
        [instance loadPersistedState];
        instance.pendingMode = @"loading";
    });
    return instance;
}

- (void)dealloc {
    [self unobservePreStageWindow];
}

- (void)unobservePreStageWindow {
    if (!_preStageWindow) return;
    [_preStageWindow removeObserver:self forKeyPath:@"contentView" context:PreStageContentViewContext];
    [NSNotificationCenter.defaultCenter removeObserver:self name:NSWindowWillCloseNotification object:_preStageWindow];
}

- (void)loadPersistedState {
    NSDictionary *saved = ReadWelcomeState(WelcomeStateFile(), CHONKYFISH_WELCOME_STATE_BYTES);
    if ([saved[@"schema"] isKindOfClass:NSNumber.class] && [saved[@"schema"] integerValue] == CHONKYFISH_WELCOME_SCHEMA) {
        self.completed = [saved[@"completed"] isEqual:@YES];
        NSString *surf = saved[@"surface"];
        if ([surf isKindOfClass:NSString.class] && ([@[@"companion", @"work"] containsObject:surf])) {
            self.lastSurface = surf;
        }
    }
}

- (void)savePersistedStateWithCompleted:(BOOL)completed surface:(NSString *)surface {
    NSDictionary *payload = @{
        @"schema": @(CHONKYFISH_WELCOME_SCHEMA),
        @"completed": @(completed),
        @"surface": surface ?: @"companion",
    };
    NSData *bytes = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];
    if (!bytes.length || bytes.length > CHONKYFISH_WELCOME_STATE_BYTES) return;
    if (![WelcomeFiles() createDirectoryAtPath:WelcomeHome() withIntermediateDirectories:YES
                                    attributes:@{NSFilePosixPermissions: @0700} error:nil]) return;
    [bytes writeToFile:WelcomeStateFile() options:NSDataWritingAtomic error:nil];
}

- (void)keepPreStageOnTop {
    NSView *stage = self.preStageView, *content = self.preStageWindow.contentView;
    NSView *container = content.superview ?: content;
    if (!stage || !container) return;
    NSView *anchor = (content && content.superview == container) ? content : nil;
    if (!NSEqualRects(stage.frame, container.bounds)) stage.frame = container.bounds;
    NSUInteger sIdx = [container.subviews indexOfObjectIdenticalTo:stage];
    NSUInteger cIdx = anchor ? [container.subviews indexOfObjectIdenticalTo:anchor] : NSNotFound;
    if (stage.superview != container || sIdx == NSNotFound || (cIdx != NSNotFound && sIdx < cIdx)) {
        [container addSubview:stage positioned:NSWindowAbove relativeTo:anchor];
    }
}

- (void)onPreStageWindowWillClose:(NSNotification *)note {
    if (note.object == self.preStageWindow) [PanelWelcome clearPreStageForWindow:self.preStageWindow];
}

- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object
                        change:(NSDictionary<NSKeyValueChangeKey, id> *)change context:(void *)context {
    if (context != PreStageContentViewContext) {
        [super observeValueForKeyPath:keyPath ofObject:object change:change context:context];
        return;
    }
    if (object != self.preStageWindow || !self.preStageView) return;
    if (self.preStageWeb && self.preStageWindow.contentView != self.preStageWeb) {
        [PanelWelcome clearPreStageForWindow:self.preStageWindow];
    } else {
        [self keepPreStageOnTop];
    }
}

+ (BOOL)isEnabled {
    if (NSApplication.sharedApplication.activationPolicy == NSApplicationActivationPolicyProhibited) return NO;
    return self.shared.source.length > 0;
}

+ (BOOL)isFirstLaunch { return [self isEnabled] && !self.shared.completed; }
+ (BOOL)shouldOpenOnLaunch { return [self isFirstLaunch]; }
+ (BOOL)hasActivePreStage { return self.shared.preStageView != nil && self.shared.preStageWindow != nil; }
+ (NSString *)preferredSurface { return self.shared.lastSurface ?: @"companion"; }

+ (void)recordSurface:(NSString *)surface {
    if (![self isEnabled]) return;
    PanelWelcome *host = self.shared;
    if (!host.completed || !([@[@"companion", @"work"] containsObject:surface])) return;
    if ([host.lastSurface isEqualToString:surface]) return;
    host.lastSurface = [surface copy];
    [host savePersistedStateWithCompleted:YES surface:host.lastSurface];
}

+ (void)showPreStageOnLaunch:(NSWindow *)window {
    if (![self isEnabled] || !window) return;
    PanelWelcome *host = self.shared;
    if (host.preStageView) {
        if (host.preStageWindow == window) { [host keepPreStageOnTop]; return; }
        [self clearPreStageForWindow:host.preStageWindow];
    }
    NSView *container = window.contentView.superview ?: window.contentView;
    if (!container) return;
    PanelWelcomePreStageView *stage = [[PanelWelcomePreStageView alloc] initWithFrame:container.bounds];
    stage.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    host.preStageToken += 1;
    host.preStageView = stage;
    host.preStageWindow = window;
    host.preStageWeb = nil;
    host.preStageHandoffScheduled = NO;
    [host keepPreStageOnTop];
    [window addObserver:host forKeyPath:@"contentView" options:NSKeyValueObservingOptionNew context:PreStageContentViewContext];
    [NSNotificationCenter.defaultCenter addObserver:host selector:@selector(onPreStageWindowWillClose:)
                                               name:NSWindowWillCloseNotification object:window];
    [window makeKeyAndOrderFront:nil];
}

+ (void)finishPreStageNavigation:(WKWebView *)web inWindow:(NSWindow *)window {
    PanelWelcome *host = self.shared;
    PanelWelcomePreStageView *stage = host.preStageView;
    if (!stage || (window && host.preStageWindow && window != host.preStageWindow)) return;
    if (web && host.preStageWindow && host.preStageWindow.contentView != web) return;
    if (!stage.isAnimating) { [self clearPreStageForWindow:window ?: host.preStageWindow]; return; }
    if (web) host.preStageWeb = web;
    if (host.preStageHandoffScheduled) return;
    host.preStageHandoffScheduled = YES;
    NSUInteger token = host.preStageToken;
    NSWindow *target = host.preStageWindow;
    __weak PanelWelcome *weakSelf = host;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(MAX(0, CHONKYFISH_WELCOME_HANDOFF_MS) * NSEC_PER_MSEC)),
                   dispatch_get_main_queue(), ^{
        if (weakSelf && weakSelf.preStageToken == token) [PanelWelcome clearPreStageForWindow:target];
    });
}

+ (void)clearPreStageForWindow:(NSWindow *)window {
    PanelWelcome *host = self.shared;
    if (window && host.preStageWindow && window != host.preStageWindow) return;
    PanelWelcomePreStageView *stage = host.preStageView;
    NSWindow *prev = host.preStageWindow;
    if (!stage && !prev) return;
    host.preStageToken += 1;
    if (prev) [host unobservePreStageWindow];
    host.preStageView = nil;
    host.preStageWindow = nil;
    host.preStageWeb = nil;
    host.preStageHandoffScheduled = NO;
    [stage stopAnimations];
    [stage removeFromSuperview];
}

+ (void)configure:(WKWebViewConfiguration *)config onChooseWork:(dispatch_block_t)openWork {
    if (![self isEnabled]) return;
    PanelWelcome *host = self.shared;
    if (openWork) host.chooseWorkHandler = openWork;
    [config.userContentController removeScriptMessageHandlerForName:WelcomeChannel contentWorld:WelcomeWorld()];
    [config.userContentController addScriptMessageHandlerWithReply:host contentWorld:WelcomeWorld() name:WelcomeChannel];
}

+ (void)installScript:(WKUserContentController *)controller {
    if (![self isEnabled]) return;
    WKUserScript *script = [[WKUserScript alloc] initWithSource:self.shared.source
        injectionTime:WKUserScriptInjectionTimeAtDocumentEnd forMainFrameOnly:YES inContentWorld:WelcomeWorld()];
    [controller addUserScript:script];
}

+ (void)bind:(WKWebView *)web surface:(NSString *)surface allows:(WelcomePageCheck)allows {
    if (![self isEnabled]) return;
    PanelWelcomeEntry *entry = [PanelWelcomeEntry new];
    entry.surface = surface;
    entry.allows = allows;
    [self.shared.pages setObject:entry forKey:web];
}

+ (void)detach:(WKUserContentController *)controller {
    if (!controller) return;
    [controller removeScriptMessageHandlerForName:WelcomeChannel contentWorld:WelcomeWorld()];
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(WelcomeReply)reply {
    (void)controller;
    WKWebView *web = message.webView;
    PanelWelcomeEntry *entry = [self.pages objectForKey:web];
    NSDictionary *body = message.body;
    if (![PanelWelcome isEnabled] || !entry || !message.frameInfo.isMainFrame ||
        !entry.allows(message.frameInfo.request.URL) ||
        ![body isKindOfClass:NSDictionary.class] || ![body[@"action"] isKindOfClass:NSString.class]) {
        reply(@{@"active": @NO}, nil);
        return;
    }
    NSString *action = body[@"action"];
    BOOL workActive = [PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK];
    BOOL ownsWindow = self.preStageWindow && web.window == self.preStageWindow &&
                      self.preStageWindow.contentView == web && entry.allows(web.URL);
    BOOL ownsWorkPreStage = ownsWindow && [entry.surface isEqualToString:@"work"] && self.preStageView;
    if ([action isEqualToString:@"load"]) {
        if (!self.pendingMode || (![entry.surface isEqualToString:@"work"] && workActive)) {
            if (ownsWorkPreStage) [PanelWelcome clearPreStageForWindow:self.preStageWindow];
            reply(@{@"active": @NO}, nil);
            return;
        }
        NSString *mode = self.pendingMode;
        if ([mode isEqualToString:@"loading"] || [mode isEqualToString:@"handoff"]) self.pendingMode = nil;
        NSNumber *elapsedMs = ownsWorkPreStage && self.preStageView.isAnimating ? @(self.preStageView.elapsedMs) : @0;
        if (ownsWorkPreStage) self.preStageWeb = web;
        reply(@{
            @"active": @YES, @"mode": mode, @"surface": entry.surface ?: @"companion",
            @"workAvailable": @(workActive), @"locale": PetHostProcess.shared.currentLocale ?: @"zh-CN",
            @"elapsedMs": elapsedMs,
        }, nil);
        return;
    }
    if ([action isEqualToString:@"painted"]) {
        BOOL ok = ownsWorkPreStage && [body[@"surface"] isEqual:@"work"];
        if (ok) [PanelWelcome clearPreStageForWindow:self.preStageWindow];
        reply(@(ok), nil);
        return;
    }
    if ([action isEqualToString:@"choose"]) {
        NSString *chosen = [body[@"surface"] isKindOfClass:NSString.class] ? body[@"surface"] : @"companion";
        if (![@[@"companion", @"work"] containsObject:chosen]) chosen = @"companion";
        if ([chosen isEqualToString:@"work"] && !workActive) { reply(@NO, nil); return; }
        self.completed = YES;
        self.lastSurface = chosen;
        [self savePersistedStateWithCompleted:YES surface:chosen];
        if ([chosen isEqualToString:@"work"]) {
            self.pendingMode = @"handoff";
            dispatch_block_t openWork = self.chooseWorkHandler;
            if (openWork) dispatch_async(dispatch_get_main_queue(), openWork);
        } else {
            self.pendingMode = nil;
        }
        reply(@YES, nil);
        return;
    }
    if ([action isEqualToString:@"dismiss"]) {
        if (!self.completed) {
            self.completed = YES;
            self.lastSurface = entry.surface ?: @"companion";
            [self savePersistedStateWithCompleted:YES surface:self.lastSurface];
        }
        self.pendingMode = nil;
        if (ownsWindow) [PanelWelcome clearPreStageForWindow:self.preStageWindow];
        reply(@YES, nil);
        return;
    }
    reply(@{@"active": @NO}, nil);
}

@end
