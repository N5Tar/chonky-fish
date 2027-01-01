#import "WorkMiniPlayer.h"
#import "PetHostProcess.h"
#import "algorithms/WorkMiniPlayerLayout.h"
#import <QuartzCore/QuartzCore.h>

static const CGFloat GripWidth = 5;

static NSString *MiniL(NSString *zh, NSString *en) {
    return PetHostProcess.shared.isEnglish ? en : zh;
}

@implementation WorkMiniPlayer {
    NSView *_pill, *_dot;
    NSImageView *_grip;
    NSButton *_control, *_dock, *_dismiss;
    NSTrackingArea *_tracking;
    NSRect _canvas, _preferred, _start;
    NSSize _source;
    NSPoint _down;
    WorkMiniEdge _edge;
    BOOL _hover, _human, _dragging;
}

- (BOOL)isFlipped { return YES; }
- (void)applyButton:(NSButton *)button symbol:(NSString *)symbol label:(NSString *)label {
    button.image = [NSImage imageWithSystemSymbolName:symbol accessibilityDescription:label];
    button.toolTip = label;
    [button setAccessibilityLabel:label];
}

- (NSButton *)button:(NSString *)symbol label:(NSString *)label command:(NSString *)command x:(CGFloat)x {
    NSButton *button = [NSButton buttonWithImage:[NSImage imageWithSystemSymbolName:symbol accessibilityDescription:label]
                                         target:self action:@selector(activate:)];
    button.identifier = command;
    button.bordered = NO;
    button.frame = NSMakeRect(x, 2, 26, 26);
    [self applyButton:button symbol:symbol label:label];
    [_pill addSubview:button];
    return button;
}

- (void)syncControlButton {
    NSString *label = _human ? MiniL(@"交还控制", @"Hand back control") : MiniL(@"接管", @"Take over");
    [self applyButton:_control symbol:(_human ? @"hand.raised.fill" : @"hand.raised") label:label];
    _control.contentTintColor = _human ? NSColor.controlAccentColor : nil;
}

- (void)applyLocale {
    self.accessibilityLabel = MiniL(@"浮动浏览器预览", @"Floating browser preview");
    NSString *gripLabel = MiniL(@"拖动小窗", @"Drag mini player");
    _grip.image = [NSImage imageWithSystemSymbolName:@"line.3.horizontal" accessibilityDescription:gripLabel];
    _grip.toolTip = gripLabel;
    [_grip setAccessibilityLabel:gripLabel];
    [self syncControlButton];
    [self applyButton:_dock symbol:@"sidebar.right" label:MiniL(@"在右侧栏打开", @"Open in right sidebar")];
    [self applyButton:_dismiss symbol:@"xmark" label:MiniL(@"收起小窗，保留标签页", @"Collapse mini player and keep tab")];
}

- (void)onLocaleChanged:(NSNotification *)notification {
    (void)notification;
    [self applyLocale];
}

- (void)dealloc {
    [NSNotificationCenter.defaultCenter removeObserver:self];
}

- (instancetype)initWithFrame:(NSRect)frame {
    if ((self = [super initWithFrame:frame])) {
        self.wantsLayer = YES;
        _backdrop = [[NSView alloc] initWithFrame:NSZeroRect];
        _backdrop.wantsLayer = YES;
        _backdrop.clipsToBounds = NO;
        _backdrop.layer.backgroundColor = NSColor.whiteColor.CGColor;
        _backdrop.layer.cornerRadius = 12;
        _backdrop.layer.shadowOpacity = .18;
        _backdrop.layer.shadowRadius = 10;
        _backdrop.layer.shadowOffset = CGSizeMake(0, -4);
        _dot = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 9, 9)];
        _dot.wantsLayer = YES;
        _dot.layer.cornerRadius = 4.5;
        _dot.layer.backgroundColor = [NSColor colorWithWhite:.2 alpha:.55].CGColor;
        _dot.layer.borderColor = [NSColor colorWithWhite:1 alpha:.85].CGColor;
        _dot.layer.borderWidth = 1;
        [self addSubview:_dot];
        _pill = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 101, 30)];
        _pill.wantsLayer = YES;
        _pill.appearance = [NSAppearance appearanceNamed:NSAppearanceNameAqua];
        _pill.layer.backgroundColor = [NSColor colorWithWhite:1 alpha:.96].CGColor;
        _pill.layer.cornerRadius = 9;
        _pill.layer.borderWidth = .5;
        _pill.layer.borderColor = [NSColor colorWithWhite:0 alpha:.16].CGColor;
        _pill.layer.shadowOpacity = .18;
        _pill.layer.shadowRadius = 5;
        _pill.layer.shadowOffset = CGSizeMake(0, -2);
        _pill.hidden = YES;
        [self addSubview:_pill];
        _grip = [NSImageView imageViewWithImage:[NSImage imageWithSystemSymbolName:@"line.3.horizontal"
            accessibilityDescription:MiniL(@"拖动小窗", @"Drag mini player")]];
        _grip.frame = NSMakeRect(5, 7, 14, 16);
        _grip.contentTintColor = NSColor.secondaryLabelColor;
        [_pill addSubview:_grip];
        _control = [self button:@"hand.raised" label:MiniL(@"接管", @"Take over") command:@"control" x:21];
        _dock = [self button:@"sidebar.right" label:MiniL(@"在右侧栏打开", @"Open in right sidebar") command:@"dock" x:47];
        _dismiss = [self button:@"xmark" label:MiniL(@"收起小窗，保留标签页", @"Collapse mini player and keep tab") command:@"dismiss" x:73];
        [self applyLocale];
        [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(onLocaleChanged:)
            name:ChonkyFishLocaleChangedNotification object:PetHostProcess.shared];
    }
    return self;
}

- (void)activate:(NSButton *)sender {
    if (self.command) self.command(sender.identifier);
}

- (void)updateControls {
    _pill.hidden = !(_hover || _human || _dragging);
    _dot.hidden = !_pill.hidden;
}

- (void)setHuman:(BOOL)human {
    if (_human == human) return;
    _human = human;
    [self syncControlButton];
    [self updateControls];
}

- (void)mouseEntered:(NSEvent *)event { _hover = YES; [self updateControls]; }
- (void)mouseExited:(NSEvent *)event { _hover = NO; [self updateControls]; }

- (void)viewDidMoveToSuperview {
    [super viewDidMoveToSuperview];
    if (!self.superview) {
        [_backdrop removeFromSuperview];
        _hover = _dragging = NO;
        [self updateControls];
    }
}

- (void)layoutInCanvas:(NSRect)canvas source:(NSSize)source {
    _canvas = canvas;
    _source = source;
    NSRect rect = WorkMiniFit(canvas.size, source, _preferred);
    if (!self.superview.flipped) rect.origin.y = NSHeight(canvas) - NSMaxY(rect);
    rect = NSOffsetRect(rect, NSMinX(canvas), NSMinY(canvas));
    self.frame = NSInsetRect(rect, -GripWidth, -GripWidth);
    _backdrop.frame = rect;
    [_dot setFrameOrigin:NSMakePoint(NSWidth(self.bounds) - GripWidth - 17, GripWidth + 8)];
    [_pill setFrameOrigin:NSMakePoint(MAX(GripWidth, NSWidth(self.bounds) - GripWidth - NSWidth(_pill.bounds) - 6), GripWidth + 6)];
    NSRect region = NSInsetRect(_pill.frame, -6, -6);
    if (!_tracking || !NSEqualRects(_tracking.rect, region)) {
        if (_tracking) [self removeTrackingArea:_tracking];
        _tracking = [[NSTrackingArea alloc] initWithRect:region options:NSTrackingMouseEnteredAndExited |
            NSTrackingActiveInActiveApp owner:self userInfo:nil];
        [self addTrackingArea:_tracking];
    }
    if (self.place) self.place(rect, source);
    [self.window invalidateCursorRectsForView:self];
}

- (WorkMiniEdge)edgeAt:(NSPoint)p {
    NSRect inside = NSInsetRect(self.bounds, GripWidth, GripWidth);
    if (NSPointInRect(p, inside)) return 0;
    WorkMiniEdge edges = 0;
    if (p.x < 14) edges |= WorkMiniLeft;
    else if (p.x > NSWidth(self.bounds) - 14) edges |= WorkMiniRight;
    if (p.y < 14) edges |= WorkMiniTop;
    else if (p.y > NSHeight(self.bounds) - 14) edges |= WorkMiniBottom;
    return edges;
}

- (NSView *)hitTest:(NSPoint)point {
    NSView *hit = [super hitTest:point];
    if (!hit || [hit isKindOfClass:NSButton.class]) return hit;
    NSPoint p = [self convertPoint:point fromView:self.superview];
    if ([self edgeAt:p] || hit != self) return self;
    return nil;
}

- (void)resetCursorRects {
    NSRect b = self.bounds;
    for (NSInteger i = 0; i < 2; ++i) {
        CGFloat x = i * (NSWidth(b) - GripWidth), y = i * (NSHeight(b) - GripWidth);
        [self addCursorRect:NSMakeRect(x, 0, GripWidth, NSHeight(b)) cursor:NSCursor.resizeLeftRightCursor];
        [self addCursorRect:NSMakeRect(0, y, NSWidth(b), GripWidth) cursor:NSCursor.resizeUpDownCursor];
    }
    [self addCursorRect:NSMakeRect(NSMinX(_pill.frame), NSMinY(_pill.frame), 21, NSHeight(_pill.frame))
                 cursor:NSCursor.openHandCursor];
}

- (void)mouseDown:(NSEvent *)event {
    _down = event.locationInWindow;
    _edge = [self edgeAt:[self convertPoint:_down fromView:nil]];
    _start = WorkMiniFit(_canvas.size, _source, _preferred);
    _dragging = YES;
    [self updateControls];
}

- (void)mouseDragged:(NSEvent *)event {
    if (!_dragging) return;
    NSPoint delta = NSMakePoint(event.locationInWindow.x - _down.x, _down.y - event.locationInWindow.y);
    _preferred = WorkMiniFit(_canvas.size, _source, WorkMiniDrag(_start, _edge, delta));
    [self layoutInCanvas:_canvas source:_source];
}

- (void)mouseUp:(NSEvent *)event { _dragging = NO; [self updateControls]; }
@end
