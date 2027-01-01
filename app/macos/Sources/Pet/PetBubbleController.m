#import "PetBubbleController.h"
#import "PetChatClient.h"
#import "PetHostProcess.h"
#import "PetOverlayLayout.h"
#import "PetQuickInputView.h"
#import "PetSpeechBubbleView.h"
#import "PetTheme.h"
#import "PetBuildConfig.h"
#import "WorkWindow.h"
#import <QuartzCore/QuartzCore.h>

typedef NS_ENUM(NSInteger, PetBubbleContentKind) {
    PetBubbleContentNone = 0,
    PetBubbleContentCustom,
    PetBubbleContentWorkNotice,
    PetBubbleContentThinking,
    PetBubbleContentStreamingReply,
    PetBubbleContentReply,
    PetBubbleContentSendFailedLocal,
    PetBubbleContentSendFailedHostUnavailable,
    PetBubbleContentSendFailedRaw,
};

static NSString *BubbleL(NSString *zh, NSString *en) {
    return PetHostProcess.shared.isEnglish ? en : zh;
}

static NSString *BubbleNoticeText(WorkNoticeKind kind) {
    switch (kind) {
        case WorkNoticeAttention:
            return BubbleL(@"有一步在等你点头。", @"A step is waiting for your approval.");
        case WorkNoticeCompleted:
            return BubbleL(@"这一轮忙完啦，有空看看结果吧。", @"This turn is done. Check the result when you have a moment.");
        case WorkNoticeFailed:
            return BubbleL(@"这一步没走完，等你有空看看。", @"This step didn't finish. Check it when you have a moment.");
        default:
            return nil;
    }
}

static NSString *BubbleThinkingText(void) {
    return BubbleL(@"思考中…", @"Thinking…");
}

static NSString *BubbleFailedText(void) {
    return BubbleL(@"发送失败", @"Failed to send");
}

static NSString *BubbleHostUnavailableText(void) {
    return BubbleL(@"桌面宿主未启动，暂时连不上大肥鱼", @"Desktop host is not running; unable to reach ChonkyFish.");
}

@interface PetBubbleController () <PetChatClientDelegate>
@end

@implementation PetBubbleController {
    __weak NSWindow *_petWindow;
    PetChatClient *_chatClient;
    PetBubblePanel *_bubblePanel;
    PetSpeechBubbleView *_bubbleView;
    PetQuickInputPanel *_inputPanel;
    PetQuickInputView *_inputView;

    NSRect _petFrame;
    BOOL _petHidden;
    BOOL _bubbleVisible;
    BOOL _inputVisible;
    BOOL _hoveringBubble;
    BOOL _running;

    BOOL _initialized;
    NSInteger _lastEpoch;
    NSString *_lastFishMessageId;
    BOOL _pendingLocalSend;
    BOOL _wasRunning;
    PetBubbleContentKind _bubbleKind;
    WorkNoticeKind _currentNoticeKind;
    NSString *_currentBubbleText;
    NSString *_currentStatusTitle;
    NSColor *_currentDotColor;
    NSTimer *_dismissTimer;
    NSMutableSet<NSNumber *> *_noticeCooldown;
}

- (instancetype)initWithPetWindow:(NSWindow *)petWindow {
    self = [super init];
    if (self) {
        _petWindow = petWindow;
        _petFrame = petWindow.frame;
        _petHidden = NO;
        _noticeCooldown = [NSMutableSet set];
        [[NSNotificationCenter defaultCenter] addObserver:self
                                                 selector:@selector(onLocaleChanged:)
                                                     name:ChonkyFishLocaleChangedNotification
                                                   object:PetHostProcess.shared];
    }
    return self;
}

- (void)dealloc {
    [[NSNotificationCenter defaultCenter] removeObserver:self];
}

- (void)start {
    _chatClient = [[PetChatClient alloc] init];
    [self ensurePanels];
    [[NSNotificationCenter defaultCenter] addObserver:self
                                             selector:@selector(onInputResignKey:)
                                                 name:NSWindowDidResignKeyNotification
                                               object:_inputPanel];

    _chatClient.delegate = self;
    [_chatClient start];
}

- (void)shutdown {
    [self cancelDismissTimer];
    [[NSNotificationCenter defaultCenter] removeObserver:self];
    [_chatClient stop];
    _chatClient = nil;
    [_bubblePanel orderOut:nil];
    [_inputPanel orderOut:nil];
}

- (void)ensurePanels {
    if (!_bubblePanel) {
        _bubblePanel = [PetBubblePanel createBubblePanel];
        _bubbleView = [[PetSpeechBubbleView alloc] initWithFrame:_bubblePanel.contentView.bounds];
        __weak PetBubbleController *weakSelf = self;
        _bubbleView.onHoverChange = ^(BOOL hovering) {
            PetBubbleController *strongSelf = weakSelf;
            if (!strongSelf) return;
            strongSelf->_hoveringBubble = hovering;
            if (hovering) {
                [strongSelf cancelDismissTimer];
            } else if (!strongSelf->_running && !strongSelf->_inputVisible && strongSelf->_bubbleVisible) {
                [strongSelf armDismissTimerAfter:4.0];
            }
        };
        _bubbleView.onReplyTap = ^{
            PetBubbleController *strongSelf = weakSelf;
            if (!strongSelf || !strongSelf->_bubbleVisible) return;
            if (strongSelf->_bubbleView.workNotice) {
                [strongSelf hideBubbleAnimated:NO];
                OpenWorkWindow();
            } else {
                [strongSelf openQuickInput];
            }
        };
        _bubbleView.onCloseTap = ^{
            [weakSelf hideBubbleAnimated:YES];
        };
        _bubblePanel.contentView = _bubbleView;
    }

    if (_chatClient && !_inputPanel) {
        _inputPanel = [PetQuickInputPanel createQuickInputPanel];
        _inputView = [[PetQuickInputView alloc] initWithFrame:_inputPanel.contentView.bounds];
        __weak PetBubbleController *weakSelf = self;
        _inputView.onSubmit = ^(NSString *text) {
            [weakSelf handleUserSubmit:text];
        };
        _inputView.onStop = ^{
            PetBubbleController *strongSelf = weakSelf;
            if (strongSelf) [strongSelf->_chatClient stopGeneration];
        };
        _inputView.onEscape = ^{
            [weakSelf hideQuickInput];
        };
        _inputPanel.contentView = _inputView;
    }
}

- (void)showWorkNotice:(WorkNoticeKind)kind {
    if (!_petWindow || _petHidden || _bubbleVisible || _inputVisible || _running || _pendingLocalSend ||
        [_noticeCooldown containsObject:@(kind)]) return;
    NSString *text = BubbleNoticeText(kind);
    NSColor *color;
    switch (kind) {
        case WorkNoticeAttention: color = PetAccentBlue(); break;
        case WorkNoticeCompleted: color = PetSuccessGreen(); break;
        case WorkNoticeFailed: color = PetErrorRed(); break;
        default: return;
    }
    if (!text) return;
    _currentNoticeKind = kind;
    [self showBubbleWithText:text
                 statusTitle:BubbleL(@"工作提醒", @"Work Notice")
                    dotColor:color
                   streaming:NO
                        kind:PetBubbleContentWorkNotice
                  workNotice:YES];
    [self armDismissTimerAfter:8.0];
    [_noticeCooldown addObject:@(kind)];
    __weak NSMutableSet *cooldown = _noticeCooldown;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, CHONKYFISH_WORK_NOTICE_COOLDOWN_MS * NSEC_PER_MSEC),
                   dispatch_get_main_queue(), ^{ [cooldown removeObject:@(kind)]; });
}

- (void)showThinkingBubble {
    [self showBubbleWithText:BubbleThinkingText()
                 statusTitle:BubbleL(@"大肥鱼 · 思考中", @"ChonkyFish · Thinking")
                    dotColor:PetAccentBlue()
                   streaming:YES
                        kind:PetBubbleContentThinking
                  workNotice:NO];
}

- (void)showStreamingReply:(NSString *)text {
    [self showBubbleWithText:text
                 statusTitle:BubbleL(@"大肥鱼 · 回复中", @"ChonkyFish · Replying")
                    dotColor:PetAccentBlue()
                   streaming:YES
                        kind:PetBubbleContentStreamingReply
                  workNotice:NO];
}

- (void)showReplyBubble:(NSString *)text {
    [self showBubbleWithText:text
                 statusTitle:BubbleL(@"大肥鱼", @"ChonkyFish")
                    dotColor:PetSuccessGreen()
                   streaming:NO
                        kind:PetBubbleContentReply
                  workNotice:NO];
}

- (void)handleUserSubmit:(NSString *)text {
    [_inputView clearInput];
    _pendingLocalSend = YES;
    _running = YES;
    [_inputView setRunning:YES];
    [self showThinkingBubble];
    [_chatClient sendText:text];
}

- (void)onLocaleChanged:(NSNotification *)notification {
    (void)notification;
    [_inputView applyLocale];
    [_bubbleView applyLocale];
    if (!_bubbleVisible || !_bubbleView) return;
    switch (_bubbleKind) {
        case PetBubbleContentWorkNotice: {
            NSString *text = BubbleNoticeText(_currentNoticeKind);
            if (!text) break;
            _currentBubbleText = text;
            _currentStatusTitle = BubbleL(@"工作提醒", @"Work Notice");
            [_bubbleView applyText:_currentBubbleText statusTitle:_currentStatusTitle dotColor:_currentDotColor scrollToBottom:NO];
            break;
        }
        case PetBubbleContentThinking:
            _currentBubbleText = BubbleThinkingText();
            _currentStatusTitle = BubbleL(@"大肥鱼 · 思考中", @"ChonkyFish · Thinking");
            [_bubbleView applyText:_currentBubbleText statusTitle:_currentStatusTitle dotColor:PetAccentBlue() scrollToBottom:YES];
            break;
        case PetBubbleContentStreamingReply:
            _currentStatusTitle = BubbleL(@"大肥鱼 · 回复中", @"ChonkyFish · Replying");
            [_bubbleView applyStatusTitle:_currentStatusTitle dotColor:PetAccentBlue()];
            break;
        case PetBubbleContentReply:
            _currentStatusTitle = BubbleL(@"大肥鱼", @"ChonkyFish");
            [_bubbleView applyStatusTitle:_currentStatusTitle dotColor:PetSuccessGreen()];
            break;
        case PetBubbleContentSendFailedLocal:
            _currentBubbleText = BubbleFailedText();
            _currentStatusTitle = BubbleL(@"大肥鱼 · 连接异常", @"ChonkyFish · Connection Error");
            [_bubbleView applyText:_currentBubbleText statusTitle:_currentStatusTitle dotColor:PetErrorRed() scrollToBottom:NO];
            break;
        case PetBubbleContentSendFailedHostUnavailable:
            _currentBubbleText = BubbleHostUnavailableText();
            _currentStatusTitle = BubbleL(@"大肥鱼 · 连接异常", @"ChonkyFish · Connection Error");
            [_bubbleView applyText:_currentBubbleText statusTitle:_currentStatusTitle dotColor:PetErrorRed() scrollToBottom:NO];
            break;
        case PetBubbleContentSendFailedRaw:
            _currentStatusTitle = BubbleL(@"大肥鱼 · 连接异常", @"ChonkyFish · Connection Error");
            [_bubbleView applyStatusTitle:_currentStatusTitle dotColor:PetErrorRed()];
            break;
        case PetBubbleContentCustom:
        case PetBubbleContentNone:
            break;
    }
    [self layoutOverlays];
}

- (void)updatePetFrame:(NSRect)petFrame hidden:(BOOL)hidden {
    _petFrame = petFrame;
    _petHidden = hidden;
    if (hidden) {
        [self hideBubbleAnimated:NO];
        [self hideQuickInput];
        return;
    }
    [self layoutOverlays];
}

- (void)toggleQuickInput {
    if (_petHidden) return;
    if (_inputVisible) [self hideQuickInput];
    else [self openQuickInput];
}

- (void)openQuickInput {
    if (_petHidden || !_chatClient) return;
    if (_bubbleView.workNotice) [self hideBubbleAnimated:NO];
    [self ensurePanels];
    [self cancelDismissTimer];
    if (_inputVisible) {
        [NSApp activateIgnoringOtherApps:YES];
        [_inputPanel makeKeyAndOrderFront:nil];
        [_inputPanel makeFirstResponder:_inputView.inputField];
        return;
    }

    _inputVisible = YES;
    [self layoutOverlays];
    BOOL reduced = NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
    [NSApp activateIgnoringOtherApps:YES];
    if (!reduced) {
        _inputPanel.alphaValue = 0.0;
        [_inputPanel makeKeyAndOrderFront:nil];
        [_inputPanel makeFirstResponder:_inputView.inputField];
        __weak PetBubbleController *weakSelf = self;
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
            ctx.duration = 0.15;
            ctx.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
            PetBubbleController *strongSelf = weakSelf;
            if (strongSelf) strongSelf->_inputPanel.animator.alphaValue = 1.0;
        }];
    } else {
        _inputPanel.alphaValue = 1.0;
        [_inputPanel makeKeyAndOrderFront:nil];
        [_inputPanel makeFirstResponder:_inputView.inputField];
    }
}

- (void)hideQuickInput {
    if (!_inputVisible) return;
    _inputVisible = NO;
    [_inputPanel orderOut:nil];
    if (_bubbleVisible) {
        [self layoutOverlays];
        if (!_running && !_hoveringBubble) {
            [self armDismissTimerAfter:6.0];
        }
    }
}

- (void)onInputResignKey:(NSNotification *)notification {
    (void)notification;
    if (_inputVisible) {
        [self hideQuickInput];
    }
}

- (void)showBubbleWithText:(NSString *)text
               statusTitle:(NSString *)statusTitle
                  dotColor:(NSColor *)dotColor
                 streaming:(BOOL)streaming {
    [self showBubbleWithText:text
                 statusTitle:statusTitle
                    dotColor:dotColor
                   streaming:streaming
                        kind:PetBubbleContentCustom
                  workNotice:NO];
}

- (void)showBubbleWithText:(NSString *)text
               statusTitle:(NSString *)statusTitle
                  dotColor:(NSColor *)dotColor
                 streaming:(BOOL)streaming
                      kind:(PetBubbleContentKind)kind
                workNotice:(BOOL)workNotice {
    if (_petHidden) return;
    [self ensurePanels];
    [self cancelDismissTimer];

    BOOL wasVisible = _bubbleVisible;
    _bubbleKind = kind;
    _currentBubbleText = text ?: @"";
    _currentStatusTitle = statusTitle ?: BubbleL(@"大肥鱼", @"ChonkyFish");
    _currentDotColor = dotColor ?: PetSuccessGreen();
    _bubbleView.workNotice = workNotice;
    [_bubbleView applyText:_currentBubbleText statusTitle:_currentStatusTitle dotColor:_currentDotColor scrollToBottom:streaming];
    _bubbleVisible = YES;
    [self layoutOverlays];

    BOOL reduced = NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
    if (!wasVisible && !reduced) {
        NSRect finalFrame = _bubblePanel.frame;
        NSRect startFrame = NSOffsetRect(finalFrame, 0, _bubbleView.tailOnTop ? 5.0 : -5.0);
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
            ctx.duration = 0.0;
            [self->_bubblePanel setFrame:startFrame display:YES];
            self->_bubblePanel.alphaValue = 0.0;
        }];
        [_bubblePanel orderFrontRegardless];
        __weak PetBubbleController *weakSelf = self;
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
            ctx.duration = 0.18;
            ctx.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
            PetBubbleController *strongSelf = weakSelf;
            if (!strongSelf) return;
            strongSelf->_bubblePanel.animator.alphaValue = 1.0;
            [strongSelf->_bubblePanel.animator setFrame:finalFrame display:YES];
        }];
    } else {
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
            ctx.duration = 0.0;
            self->_bubblePanel.animator.alphaValue = 1.0;
        }];
        [_bubblePanel orderFrontRegardless];
    }
}

- (void)hideBubbleAnimated:(BOOL)animated {
    [self cancelDismissTimer];
    if (!_bubbleVisible) return;
    _bubbleVisible = NO;
    _bubbleKind = PetBubbleContentNone;
    _hoveringBubble = NO;
    BOOL reduced = NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
    if (!animated || reduced) {
        [_bubblePanel orderOut:nil];
        return;
    }
    __weak PetBubbleController *weakSelf = self;
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
        ctx.duration = 0.2;
        ctx.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseIn];
        PetBubbleController *strongSelf = weakSelf;
        if (strongSelf) strongSelf->_bubblePanel.animator.alphaValue = 0.0;
    } completionHandler:^{
        PetBubbleController *strongSelf = weakSelf;
        if (strongSelf && !strongSelf->_bubbleVisible) {
            [strongSelf->_bubblePanel orderOut:nil];
            strongSelf->_bubblePanel.alphaValue = 1.0;
        }
    }];
}

- (void)cancelDismissTimer {
    if (_dismissTimer) {
        [_dismissTimer invalidate];
        _dismissTimer = nil;
    }
}

- (void)armDismissTimerAfter:(NSTimeInterval)seconds {
    [self cancelDismissTimer];
    if (_running || _hoveringBubble || _inputVisible) return;
    __weak PetBubbleController *weakSelf = self;
    _dismissTimer = [NSTimer scheduledTimerWithTimeInterval:seconds repeats:NO block:^(NSTimer *timer) {
        (void)timer;
        [weakSelf hideBubbleAnimated:YES];
    }];
}

- (NSScreen *)screenForPet {
    NSPoint center = NSMakePoint(NSMidX(_petFrame), NSMidY(_petFrame));
    for (NSScreen *screen in NSScreen.screens) {
        if (NSPointInRect(center, screen.frame)) return screen;
    }
    return _petWindow.screen ?: NSScreen.mainScreen;
}

- (void)layoutOverlays {
    NSScreen *screen = [self screenForPet];
    if (!screen) return;
    NSSize bubbleSize = _bubbleVisible ? [_bubbleView preferredSizeForText:_currentBubbleText] : NSZeroSize;
    PetOverlayPlacement placement = PetComputeOverlayLayout(_petFrame,
                                                            screen.visibleFrame,
                                                            bubbleSize,
                                                            _bubbleVisible,
                                                            _inputVisible);
    if (_inputVisible) {
        [_inputPanel setFrame:placement.inputRect display:YES];
    }
    if (_bubbleVisible) {
        _bubbleView.tailOnTop = placement.tailOnTop;
        _bubbleView.tailX = placement.tailX;
        [_bubblePanel setFrame:placement.bubbleRect display:YES];
        [_bubbleView setNeedsLayout:YES];
        [_bubbleView layoutSubtreeIfNeeded];
    }
}

#pragma mark - PetChatClientDelegate

- (void)petChatClient:(PetChatClient *)client didReceiveSnapshot:(NSDictionary *)snapshot {
    (void)client;
    BOOL running = [snapshot[@"running"] boolValue];
    NSInteger epoch = [snapshot[@"epoch"] integerValue];
    NSArray *messages = [snapshot[@"messages"] isKindOfClass:[NSArray class]] ? snapshot[@"messages"] : @[];

    NSDictionary *streamingFish = nil;
    NSDictionary *lastCommittedFish = nil;
    for (id item in messages) {
        if (![item isKindOfClass:[NSDictionary class]]) continue;
        if (![item[@"role"] isEqualToString:@"fish"]) continue;
        if ([item[@"streaming"] boolValue] || [item[@"id"] isEqualToString:@"streaming"]) {
            streamingFish = item;
        } else {
            lastCommittedFish = item;
        }
    }

    NSString *committedId = [lastCommittedFish[@"id"] isKindOfClass:[NSString class]] ? lastCommittedFish[@"id"] : @"";
    NSString *committedText = [lastCommittedFish[@"text"] isKindOfClass:[NSString class]] ? lastCommittedFish[@"text"] : @"";
    NSString *streamText = [streamingFish[@"text"] isKindOfClass:[NSString class]] ? streamingFish[@"text"] : @"";

    _running = running;
    [_inputView setRunning:running];

    if (!_initialized) {
        _initialized = YES;
        _lastEpoch = epoch;
        _lastFishMessageId = committedId;
        _wasRunning = running;
        if (running) {
            if (streamText.length > 0) {
                [self showStreamingReply:streamText];
            } else {
                [self showThinkingBubble];
            }
        } else if (_pendingLocalSend && committedText.length > 0) {
            _pendingLocalSend = NO;
            [self showReplyBubble:committedText];
            NSTimeInterval duration = MIN(20.0, MAX(8.5, 6.0 + (double)committedText.length / 22.0));
            [self armDismissTimerAfter:duration];
        }
        return;
    }

    if (epoch != _lastEpoch) {
        _lastEpoch = epoch;
        _lastFishMessageId = committedId;
        _pendingLocalSend = NO;
        if (!running) [self hideBubbleAnimated:YES];
        _wasRunning = running;
        return;
    }

    if (running) {
        if (streamText.length > 0) {
            [self showStreamingReply:streamText];
        } else if (_pendingLocalSend || !_wasRunning || (_bubbleVisible && _bubbleKind != PetBubbleContentThinking)) {
            [self showThinkingBubble];
        }
        _wasRunning = YES;
        return;
    }

    BOOL isNewReply = committedId.length > 0 && ![committedId isEqualToString:_lastFishMessageId];
    if (isNewReply && committedText.length > 0) {
        _lastFishMessageId = committedId;
        _pendingLocalSend = NO;
        [self showReplyBubble:committedText];
        NSTimeInterval duration = MIN(20.0, MAX(8.5, 6.0 + (double)committedText.length / 22.0));
        [self armDismissTimerAfter:duration];
    } else if (_wasRunning) {
        _pendingLocalSend = NO;
        if (_bubbleVisible) {
            if (_bubbleKind == PetBubbleContentThinking || _currentBubbleText.length == 0) {
                [self hideBubbleAnimated:YES];
            } else {
                [self showReplyBubble:_currentBubbleText];
                [self armDismissTimerAfter:8.0];
            }
        }
    }
    _wasRunning = NO;
}

- (void)petChatClient:(PetChatClient *)client didFailToSendLocalError:(PetChatSendError)error {
    (void)client;
    _pendingLocalSend = NO;
    _running = NO;
    [_inputView setRunning:NO];
    BOOL offline = error == PetChatSendErrorHostUnavailable;
    [self showBubbleWithText:(offline ? BubbleHostUnavailableText() : BubbleFailedText())
                 statusTitle:BubbleL(@"大肥鱼 · 连接异常", @"ChonkyFish · Connection Error")
                    dotColor:PetErrorRed()
                   streaming:NO
                        kind:(offline ? PetBubbleContentSendFailedHostUnavailable : PetBubbleContentSendFailedLocal)
                  workNotice:NO];
    [self armDismissTimerAfter:6.0];
}

- (void)petChatClient:(PetChatClient *)client didFailToSend:(NSString *)message {
    (void)client;
    _pendingLocalSend = NO;
    _running = NO;
    [_inputView setRunning:NO];
    BOOL hasRawMessage = message.length > 0;
    [self showBubbleWithText:(hasRawMessage ? message : BubbleFailedText())
                 statusTitle:BubbleL(@"大肥鱼 · 连接异常", @"ChonkyFish · Connection Error")
                    dotColor:PetErrorRed()
                   streaming:NO
                        kind:(hasRawMessage ? PetBubbleContentSendFailedRaw : PetBubbleContentSendFailedLocal)
                  workNotice:NO];
    [self armDismissTimerAfter:6.0];
}

@end
