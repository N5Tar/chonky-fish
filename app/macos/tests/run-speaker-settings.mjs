import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'darwin') process.exit(0)

// Only the guards, companion transcript merger, and segmented workbench dictation.
// No capture, worker or Keychain calls.
const temp = mkdtempSync(join(tmpdir(), 'cf-speaker-settings-'))
try {
  const { petBuildConfig } = await import('../native-plugin-config.mjs')
  writeFileSync(join(temp, 'PetBuildConfig.h'), petBuildConfig())
  const binary = join(temp, 'check')
  const src = fileURLToPath(new URL('../Sources/Pet/', import.meta.url))
  execFileSync('clang', ['-fobjc-arc', '-Wall', '-Werror', '-framework', 'Foundation',
    '-framework', 'Speech', '-framework', 'AVFoundation', '-framework', 'Accelerate', '-framework', 'WebKit',
    '-I', temp, '-I', src, '-x', 'objective-c', '-', '-o', binary], { input: `
#import "SpeakerProfile.h"
#import "algorithms/SpeechTranscript.h"
#import "WorkDictation.m"
#include <assert.h>
#include <math.h>
#import <objc/runtime.h>
@interface SyntheticWord : NSObject
@property NSTimeInterval timestamp;
@property NSTimeInterval duration;
@property float confidence;
@property NSRange substringRange;
@end
@implementation SyntheticWord
@end
@interface SyntheticText : NSObject
@property(copy) NSString *formattedString;
@property(copy) NSArray *segments;
@end
@implementation SyntheticText
@end
static SFTranscription *timedPhrase(NSString *text, NSTimeInterval start,
        NSTimeInterval step, NSTimeInterval duration, float confidence) {
    SyntheticText *value = [SyntheticText new];
    value.formattedString = text;
    NSMutableArray *words = [NSMutableArray array];
    for (NSUInteger i = 0; i < text.length; ++i) {
        SyntheticWord *word = [SyntheticWord new];
        word.timestamp = start + i * step;
        word.duration = duration;
        word.confidence = confidence;
        word.substringRange = NSMakeRange(i, 1);
        [words addObject:word];
    }
    value.segments = words;
    return (id)value;
}
static SFTranscription *phrase(NSString *text, NSUInteger start) {
    return timedPhrase(text, start, 1, 0.8, 0.9);
}
static SFTranscription *preview(NSString *text) {
    SFTranscription *value = phrase(text, 0);
    for (SyntheticWord *word in (NSArray *)value.segments) word.timestamp = word.duration = 0;
    return value;
}
@interface FakeRequest : NSObject
@property BOOL ended;
@end
@implementation FakeRequest
- (void)endAudio { _ended = YES; }
@end
@interface FakeEngine : NSObject
@property BOOL stopped;
@property BOOL tapRemoved;
@end
@implementation FakeEngine
- (id)inputNode { return self; }
- (void)removeTapOnBus:(NSUInteger)bus { (void)bus; _tapRemoved = YES; }
- (void)stop { _stopped = YES; }
@end
@interface FakeTask : NSObject
@property BOOL cancelled;
@property(copy) void (^onCancel)(void);
@end
@implementation FakeTask
- (void)cancel {
    _cancelled = YES;
    void (^handler)(void) = _onCancel;
    _onCancel = nil;
    if (handler) handler();
}
@end
@interface FakeResult : NSObject
@property BOOL isFinal;
@property(strong) SFTranscription *bestTranscription;
@end
@implementation FakeResult
@end
typedef void (^Reply)(SFSpeechRecognitionResult *, NSError *);
@interface FakeRecognizer : NSObject
@property(copy) Reply reply;
@property(strong) FakeTask *lastTask;
@property NSUInteger taskCount;
@end
@implementation FakeRecognizer
- (id)recognitionTaskWithRequest:(id)request resultHandler:(Reply)reply {
    (void)request;
    self.reply = reply;
    self.taskCount += 1;
    self.lastTask = [FakeTask new];
    return self.lastTask;
}
@end
@interface Recording : WorkDictation
@property(strong) NSMutableArray<NSDictionary *> *events;
@end
@implementation Recording
- (instancetype)init {
    self = [super init];
    if (self) _events = [NSMutableArray array];
    return self;
}
- (SFSpeechAudioBufferRecognitionRequest *)newRequest { return (id)[FakeRequest new]; }
- (void)emit:(NSString *)phase text:(NSString *)text {
    if (![self valueForKey:@"token"]) return;
    [self.events addObject:@{@"phase": phase, @"text": text ?: @""}];
}
@end
static NSDictionary *ev(NSString *phase, NSString *text) {
    return @{@"phase": phase, @"text": text ?: @""};
}
static void assertEvents(Recording *take, NSArray<NSDictionary *> *expected) {
    if (![take.events isEqualToArray:expected]) {
        fprintf(stderr, "Event mismatch\\nActual:   %s\\nExpected: %s\\n",
            [take.events.description UTF8String],
            [expected.description UTF8String]);
        assert(0);
    }
}
static void deliverResult(Reply callback, SFTranscription *text, BOOL final) {
    FakeResult *result = [FakeResult new];
    result.isFinal = final;
    result.bestTranscription = text;
    callback((id)result, nil);
}
static void deliver(Reply callback, NSString *text, BOOL final) {
    deliverResult(callback, phrase(text, 0), final);
}
static void deliverError(Reply callback, NSError *error) {
    callback(nil, error);
}
static void runLoopFor(NSTimeInterval seconds) {
    [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:seconds]];
}
static NSError *noSpeechError(void) {
    return [NSError errorWithDomain:@"kAFAssistantErrorDomain" code:1110 userInfo:nil];
}
static NSError *realError(void) {
    return [NSError errorWithDomain:@"kAFAssistantErrorDomain" code:1101 userInfo:nil];
}
static Recording *startWorkbenchTake(NSString *token, FakeRecognizer **recognizerOut,
        FakeRequest **requestOut, FakeEngine **engineOut) {
    Recording *take = [Recording new];
    FakeRecognizer *recognizer = [FakeRecognizer new];
    FakeRequest *request = [FakeRequest new];
    FakeEngine *engine = [FakeEngine new];
    [take setValue:token forKey:@"token"];
    [take setValue:recognizer forKey:@"recognizer"];
    [take setValue:request forKey:@"request"];
    [take setValue:engine forKey:@"engine"];
    [take setValue:@YES forKey:@"tapped"];
    [take recognize:token];
    *recognizerOut = recognizer;
    *requestOut = request;
    *engineOut = engine;
    return take;
}
static void checkNoFullTranscriptState(void) {
    assert(class_getInstanceVariable(WorkDictation.class, "_prefix") == NULL);
    assert(class_getInstanceVariable(WorkDictation.class, "_retryAttempts") == NULL);
}
static void checkCompanionTranscript(void) {
    NSString *draft = @"在工作台的对话也是重复的";
    NSString *reproDraft = @"因为现在他这个在工作台的对话也是重复的";
    NSString *reproFinal = @"因为现在他这个在工作台对话也是重复的。";
    // Changing any word, even when the first timestamp shifts, is a revision.
    for (NSUInteger i = 0; i < draft.length; ++i) {
        NSString *revision = [draft stringByReplacingCharactersInRange:NSMakeRange(i, 1) withString:@"改"];
        for (NSUInteger start = 0; start < 16; ++start) {
            SpeechTranscript merge = NewSpeechTranscript();
            assert([merge(preview(draft)) isEqual:draft]);
            assert([merge(phrase(revision, start)) isEqual:revision]);
        }
    }
    SpeechTranscript rolling = NewSpeechTranscript();
    assert([rolling(phrase(@"甲乙", 0)) isEqual:@"甲乙"]);
    assert([rolling(preview(@"乙临时")) isEqual:@"乙临时"]);
    assert([rolling(phrase(@"乙丙", 1)) isEqual:@"甲乙丙"]);
    assert([rolling(phrase(@"乙丙", 3)) isEqual:@"甲乙丙乙丙"]);
    SpeechTranscript mixed = NewSpeechTranscript();
    SFTranscription *part = phrase(@"确认草稿", 0);
    [(SyntheticWord *)[part.segments objectAtIndex:2] setDuration:0];
    assert([mixed(part) isEqual:@"确认草稿"]);
    assert([mixed(phrase(@"定稿", 3)) isEqual:@"确认定稿"]);

    SpeechTranscript companionOverlap = NewSpeechTranscript();
    assert([companionOverlap(timedPhrase(reproDraft, 0, 0.1, 0.08, 0.8)) isEqual:reproDraft]);
    assert([companionOverlap(timedPhrase(reproFinal, 0.2, 0.1, 0.08, 0.9))
        isEqual:[@"因为" stringByAppendingString:reproFinal]]);
    SpeechTranscript companionZero = NewSpeechTranscript();
    assert([companionZero(timedPhrase(reproDraft, 0, 0.1, 0.08, 0)) isEqual:reproDraft]);
    assert([companionZero(timedPhrase(reproFinal, 2.0, 0.1, 0.08, 0.9))
        isEqual:[reproDraft stringByAppendingString:reproFinal]]);

    SpeechTranscript revise = NewSpeechTranscript();
    assert([revise(preview(@"已经点了停止")) isEqual:@"已经点了停止"]);
    assert([revise(phrase(@"已经点了停止，再点发送", 1)) isEqual:@"已经点了停止，再点发送"]);
    SpeechTranscript merge = NewSpeechTranscript();
    assert([merge(phrase(@"甲乙", 0)) isEqual:@"甲乙"]);
    assert([merge(phrase(@"甲仪", 0)) isEqual:@"甲仪"]);
    assert([merge(phrase(@"乙丙", 1)) isEqual:@"甲乙丙"]);
    assert([merge(phrase(@"丁", 4)) isEqual:@"甲乙丙丁"]);
    assert([merge(phrase(@"丁", 6)) isEqual:@"甲乙丙丁丁"]);
    assert([merge(phrase(@"乙丙改", 1)) isEqual:@"甲乙丙改"]);
    assert([merge(phrase(@"全句修正", 0)) isEqual:@"全句修正"]);
    assert([NewSpeechTranscript()(phrase(@"新录音", 8)) isEqual:@"新录音"]);
    assert([JoinSpeechText(@"hello", @"world") isEqual:@"hello world"]);
}
static void checkRealPauseTimerAndReset(void) {
    FakeRecognizer *recognizer = nil;
    FakeRequest *req1 = nil;
    FakeEngine *engine = nil;
    Recording *take = startWorkbenchTake(@"real-pause", &recognizer, &req1, &engine);
    assert([take valueForKey:@"pauseTimer"] == nil);
    NSTimer *windowTimer = [take valueForKey:@"windowTimer"];
    assert(windowTimer != nil && fabs([windowTimer.fireDate timeIntervalSinceNow] - CHONKYFISH_WORK_RECOGNITION_WINDOW_SECONDS) < 0.5);

    Reply reply1 = recognizer.reply;
    deliverResult(reply1, preview(@"无时间戳的第一段长话"), NO);
    NSTimer *pauseTimer = [take valueForKey:@"pauseTimer"];
    NSTimeInterval pauseSeconds = (NSTimeInterval)CHONKYFISH_WORK_SEGMENT_PAUSE_MS / 1000.0;
    assert(pauseTimer != nil && fabs([pauseTimer.fireDate timeIntervalSinceNow] - pauseSeconds) < 0.25);

    // Repeating the same partial or blank partial must NOT reset the pause timer.
    NSDate *initialFireDate = pauseTimer.fireDate;
    runLoopFor(0.25);
    deliverResult(reply1, preview(@"无时间戳的第一段长话"), NO);
    deliverResult(reply1, preview(@"   "), NO);
    assert([take valueForKey:@"pauseTimer"] == pauseTimer);
    assert([pauseTimer.fireDate isEqualToDate:initialFireDate]);

    // A genuinely new partial pushes the pause timer forward.
    deliverResult(reply1, preview(@"无时间戳的第一段长话继续"), NO);
    NSTimer *updatedTimer = [take valueForKey:@"pauseTimer"];
    assert(updatedTimer != pauseTimer && [updatedTimer.fireDate compare:initialFireDate] == NSOrderedDescending);

    // Let the real NSTimer fire without calling [timer fire].
    NSTimeInterval waitSeconds = pauseSeconds + 0.15;
    runLoopFor(waitSeconds);
    FakeRequest *req2 = [take valueForKey:@"request"];
    assert(req1.ended && req2 != req1 && !engine.stopped);
    assert([take valueForKey:@"pauseTimer"] == nil);

    // Stale pause timer firing must be a no-op; old request finalizes once.
    [updatedTimer fire];
    [pauseTimer fire];
    assert([take valueForKey:@"request"] == req2);
    deliverResult(reply1, timedPhrase(@"无时间戳的第一段长话继续。", 0, 0.1, 0.08, 0.9), YES);
    deliverResult(reply1, preview(@"迟到预览"), NO);
    deliverResult(reply1, phrase(@"迟到定稿", 0), YES);

    // Next segment starts fresh with timestamps reset to 0 and no dedup.
    Reply reply2 = recognizer.reply;
    deliverResult(reply2, timedPhrase(@"第二段从零开始", 0, 0.1, 0.08, 0.9), NO);
    [take stop];
    assert(engine.stopped && engine.tapRemoved && req2.ended);
    assert([take valueForKey:@"pauseTimer"] == nil && [take valueForKey:@"windowTimer"] == nil);
    deliverResult(reply2, timedPhrase(@"第二段从零开始。", 0, 0.1, 0.08, 0.9), YES);

    assertEvents(take, @[
        ev(@"partial", @"无时间戳的第一段长话"),
        ev(@"partial", @"无时间戳的第一段长话继续"),
        ev(@"segment", @"无时间戳的第一段长话继续。"),
        ev(@"partial", @"第二段从零开始"),
        ev(@"transcribing", @""),
        ev(@"final", @"第二段从零开始。"),
    ]);
}
static void checkConsecutivePausesRepeatsAndRevisions(void) {
    FakeRecognizer *recognizer = nil;
    FakeRequest *req = nil;
    FakeEngine *engine = nil;
    Recording *take = startWorkbenchTake(@"multi-pause", &recognizer, &req, &engine);
    NSMutableArray<NSDictionary *> *expected = [NSMutableArray array];

    // Segment 1: pause timer, in-segment revision replaces preview without duplicating.
    Reply r1 = recognizer.reply;
    deliver(r1, @"在工作台的对话也是重复的", NO);
    [expected addObject:ev(@"partial", @"在工作台的对话也是重复的")];
    deliver(r1, @"在工作台对话也是重复的", NO);
    [expected addObject:ev(@"partial", @"在工作台对话也是重复的")];
    [[take valueForKey:@"pauseTimer"] fire];
    deliver(r1, @"在工作台对话也是重复的。", YES);
    [expected addObject:ev(@"segment", @"在工作台对话也是重复的。")];

    // Segment 2: identical repeated sentence across requests is preserved.
    Reply r2 = recognizer.reply;
    deliver(r2, @"好的", NO);
    [expected addObject:ev(@"partial", @"好的")];
    [[take valueForKey:@"pauseTimer"] fire];
    deliver(r2, @"好的", YES);
    [expected addObject:ev(@"segment", @"好的")];

    // Segment 3: same text again via pause timer.
    Reply r3 = recognizer.reply;
    deliver(r3, @"好的", NO);
    [expected addObject:ev(@"partial", @"好的")];
    [[take valueForKey:@"pauseTimer"] fire];
    deliver(r3, @"好的", YES);
    [expected addObject:ev(@"segment", @"好的")];

    // Segment 4: final segment on stop emits ONLY final, no extra segment.
    Reply r4 = recognizer.reply;
    deliver(r4, @"收尾一句", NO);
    [expected addObject:ev(@"partial", @"收尾一句")];
    [take stop];
    [expected addObject:ev(@"transcribing", @"")];
    deliver(r4, @"收尾一句。", YES);
    [expected addObject:ev(@"final", @"收尾一句。")];
    deliver(r4, @"迟到定稿", YES);

    assertEvents(take, expected);
}
static void checkEmptyFinalAndTruncation(void) {
    // Empty final after a completed segment keeps the earlier segment cleanly.
    {
        FakeRecognizer *recognizer = nil;
        FakeRequest *req = nil;
        FakeEngine *engine = nil;
        Recording *take = startWorkbenchTake(@"empty-tail", &recognizer, &req, &engine);
        Reply r1 = recognizer.reply;
        deliver(r1, @"第一段内容", NO);
        [[take valueForKey:@"pauseTimer"] fire];
        deliver(r1, @"第一段内容。", YES);
        Reply r2 = recognizer.reply;
        [take stop];
        deliver(r2, @"", YES);
        assertEvents(take, @[
            ev(@"partial", @"第一段内容"),
            ev(@"segment", @"第一段内容。"),
            ev(@"transcribing", @""),
            ev(@"final", @""),
        ]);
    }
    // Truncated or empty final on stop preserves visible preview and emits empty final.
    for (NSString *last in @[@"", @"开头", @"结尾", @"开头。", @"结尾。", @"。"]) {
        FakeRecognizer *recognizer = nil;
        FakeRequest *req = nil;
        FakeEngine *engine = nil;
        Recording *take = startWorkbenchTake(@"trunc-stop", &recognizer, &req, &engine);
        deliver(recognizer.reply, @"开头中间结尾", NO);
        [take stop];
        deliver(recognizer.reply, last, YES);
        assertEvents(take, @[
            ev(@"partial", @"开头中间结尾"),
            ev(@"transcribing", @""),
            ev(@"final", @""),
        ]);
    }
    // Punctuation drop or addition on full sentence is accepted.
    {
        FakeRecognizer *recognizer = nil;
        FakeRequest *req = nil;
        FakeEngine *engine = nil;
        Recording *take = startWorkbenchTake(@"punct-drop", &recognizer, &req, &engine);
        deliver(recognizer.reply, @"完整长句子。", NO);
        [take stop];
        deliver(recognizer.reply, @"完整长句子", YES);
        assertEvents(take, @[
            ev(@"partial", @"完整长句子。"),
            ev(@"transcribing", @""),
            ev(@"final", @"完整长句子"),
        ]);
    }
    // Truncated final during pause rotation emits empty segment (keep visible) and blocks auto-send on stop.
    {
        FakeRecognizer *recognizer = nil;
        FakeRequest *req = nil;
        FakeEngine *engine = nil;
        Recording *take = startWorkbenchTake(@"trunc-rotate", &recognizer, &req, &engine);
        Reply r1 = recognizer.reply;
        deliver(r1, @"这一段很长不能丢", NO);
        [[take valueForKey:@"pauseTimer"] fire];
        deliver(r1, @"不能丢。", YES);
        Reply r2 = recognizer.reply;
        deliver(r2, @"第二段", NO);
        [take stop];
        deliver(r2, @"第二段。", YES);
        assertEvents(take, @[
            ev(@"partial", @"这一段很长不能丢"),
            ev(@"segment", @""),
            ev(@"partial", @"第二段"),
            ev(@"transcribing", @""),
            ev(@"partial", @"第二段。"),
            ev(@"final", @""),
        ]);
    }
    // Truncated final with in-sentence punctuation inserted (including cases
    // where punctuation makes the truncated text as long as the preview).
    for (NSDictionary *item in @[
        @{ @"draft": @"因为现在他这个在工作台的对话也是重复的", @"final": @"因为现在，他这个在工作台。" },
        @{ @"draft": @"因为现在他这个在工作台的对话也是重复的", @"final": @"因为现在他这个在工作台" },
        @{ @"draft": @"因为现在他这个在工作台的对话也是重复的", @"final": @"因为现在 他这个在工作台 " },
        @{ @"draft": @"因为现在他这个在工作台的对话也是重复的", @"final": @"因为现在他这个在工作台。" },
        @{ @"draft": @"因为现在他这个在工作台的长句", @"final": @"因为现在，他这个，在工作台。" },
    ]) {
        FakeRecognizer *recognizer = nil;
        FakeRequest *req = nil;
        FakeEngine *engine = nil;
        Recording *take = startWorkbenchTake(@"trunc-punct-stop", &recognizer, &req, &engine);
        deliver(recognizer.reply, item[@"draft"], NO);
        [take stop];
        deliver(recognizer.reply, item[@"final"], YES);
        assertEvents(take, @[
            ev(@"partial", item[@"draft"]),
            ev(@"transcribing", @""),
            ev(@"final", @""),
        ]);

        Recording *rot = startWorkbenchTake(@"trunc-punct-rotate", &recognizer, &req, &engine);
        Reply r1 = recognizer.reply;
        deliver(r1, item[@"draft"], NO);
        [[rot valueForKey:@"pauseTimer"] fire];
        deliver(r1, item[@"final"], YES);
        Reply r2 = recognizer.reply;
        FakeTask *tailTask = recognizer.lastTask;
        __block BOOL syncCalled = NO;
        tailTask.onCancel = ^{
            syncCalled = YES;
            deliverError(r2, realError());
            deliver(r2, @"迟到", YES);
        };
        [rot stop];
        deliver(r2, @"", YES);
        assert(tailTask.cancelled && syncCalled);
        assertEvents(rot, @[
            ev(@"partial", item[@"draft"]),
            ev(@"segment", @""),
            ev(@"transcribing", @""),
            ev(@"cancelled", @""),
        ]);
    }
    // Original middle-edit revisions and punctuation-only changes must not be blocked.
    for (NSDictionary *item in @[
        @{ @"draft": @"因为现在他这个在工作台的对话也是重复的", @"final": @"因为现在他这个在工作台对话也是重复的。" },
        @{ @"draft": @"因为现在他这个在工作台的对话也是重复的", @"final": @"因为现在他这个在工作台对话也是重复的" },
        @{ @"draft": @"因为现在，他这个在工作台的对话也是重复的。", @"final": @"因为现在他这个在工作台对话也是重复的" },
        @{ @"draft": @"你这分明是实时实时识别的时候网速快速消息，然后还要结束的时候又把输入框重复发送了一",
           @"final": @"你这分明是实时实时识别的时候网速宽恕消息，然后还要结束的时候又往输入框重复发送了一次消息" },
        @{ @"draft": @"奇怪现象短句好像", @"final": @"奇怪现象短句好像。" },
        @{ @"draft": @"时间前移也需要覆盖", @"final": @"时间前移也需要覆盖。" },
    ]) {
        FakeRecognizer *recognizer = nil;
        FakeRequest *req = nil;
        FakeEngine *engine = nil;
        Recording *take = startWorkbenchTake(@"middle-edit-ok", &recognizer, &req, &engine);
        deliver(recognizer.reply, item[@"draft"], NO);
        [take stop];
        deliver(recognizer.reply, item[@"final"], YES);
        assertEvents(take, @[
            ev(@"partial", item[@"draft"]),
            ev(@"transcribing", @""),
            ev(@"final", item[@"final"]),
        ]);
    }
    // Window timer fires with no partial yet: no empty segment emitted.
    {
        FakeRecognizer *recognizer = nil;
        FakeRequest *req = nil;
        FakeEngine *engine = nil;
        Recording *take = startWorkbenchTake(@"empty-window", &recognizer, &req, &engine);
        Reply r1 = recognizer.reply;
        [[take valueForKey:@"windowTimer"] fire];
        deliver(r1, @"", YES);
        Reply r2 = recognizer.reply;
        [take stop];
        deliver(r2, @"", YES);
        assertEvents(take, @[
            ev(@"transcribing", @""),
            ev(@"final", @""),
        ]);
    }
}
static void checkStopDuringRollover(void) {
    // Rollover with speech in both old and next (windowTimer also clears pauseTimer).
    {
        FakeRecognizer *recognizer = nil;
        FakeRequest *req1 = nil;
        FakeEngine *engine = nil;
        Recording *take = startWorkbenchTake(@"rollover-stop", &recognizer, &req1, &engine);
        Reply r1 = recognizer.reply;
        deliver(r1, @"跨段前", NO);
        assert([take valueForKey:@"pauseTimer"] != nil);
        NSTimer *stalePause = [take valueForKey:@"pauseTimer"];
        [[take valueForKey:@"windowTimer"] fire];
        assert([take valueForKey:@"pauseTimer"] == nil);
        FakeRequest *req2 = [take valueForKey:@"request"];
        assert(req1.ended && req2 != req1);
        [stalePause fire];
        [take stop];
        [take stop];
        assert(engine.stopped && engine.tapRemoved && req2.ended);
        deliver(r1, @"跨段前。", YES);
        deliver(recognizer.reply, @"收尾后", YES);
        assertEvents(take, @[
            ev(@"partial", @"跨段前"),
            ev(@"transcribing", @""),
            ev(@"segment", @"跨段前。"),
            ev(@"final", @"收尾后"),
        ]);
    }
    // Rollover stop with no new speech (1110 on next) must not lose segment 1.
    {
        FakeRecognizer *recognizer = nil;
        FakeRequest *req1 = nil;
        FakeEngine *engine = nil;
        Recording *take = startWorkbenchTake(@"rollover-1110", &recognizer, &req1, &engine);
        Reply r1 = recognizer.reply;
        deliver(r1, @"第一段保留", NO);
        [[take valueForKey:@"pauseTimer"] fire];
        [take stop];
        deliver(r1, @"第一段保留。", YES);
        deliverError(recognizer.reply, noSpeechError());
        assertEvents(take, @[
            ev(@"partial", @"第一段保留"),
            ev(@"transcribing", @""),
            ev(@"segment", @"第一段保留。"),
            ev(@"final", @""),
        ]);
    }
    // Rollover stop with empty old and speech in next emits only final.
    {
        FakeRecognizer *recognizer = nil;
        FakeRequest *req1 = nil;
        FakeEngine *engine = nil;
        Recording *take = startWorkbenchTake(@"rollover-empty-old", &recognizer, &req1, &engine);
        Reply r1 = recognizer.reply;
        [[take valueForKey:@"windowTimer"] fire];
        [take stop];
        deliver(r1, @"", YES);
        deliver(recognizer.reply, @"只有末段", YES);
        assertEvents(take, @[
            ev(@"transcribing", @""),
            ev(@"final", @"只有末段"),
        ]);
    }
}
static void checkNoSpeechAndErrors(void) {
    NSTimeInterval pauseSeconds = (NSTimeInterval)CHONKYFISH_WORK_SEGMENT_PAUSE_MS / 1000.0;
    // Repeated 1110 keeps recording alive with fixed segmentPauseMs interval and
    // stopping during the wait drains the pending request instead of dropping audio.
    {
        FakeRecognizer *recognizer = nil;
        FakeRequest *req = nil;
        FakeEngine *engine = nil;
        Recording *take = startWorkbenchTake(@"silence-fixed", &recognizer, &req, &engine);
        NSUInteger initialTasks = recognizer.taskCount;
        Reply stale = recognizer.reply;
        deliverError(stale, noSpeechError());
        assert(!engine.stopped && recognizer.taskCount == initialTasks);
        NSTimer *retry1 = [take valueForKey:@"retryTimer"];
        assert(retry1 != nil && fabs([retry1.fireDate timeIntervalSinceNow] - pauseSeconds) < 0.25);
        // Late callback on failed generation is ignored.
        deliver(stale, @"迟到", YES);
        assertEvents(take, @[]);

        // Wait for real retry timer firing once.
        runLoopFor(pauseSeconds + 0.15);
        assert(recognizer.taskCount == initialTasks + 1 && [take valueForKey:@"retryTimer"] == nil);

        deliverError(recognizer.reply, noSpeechError());
        NSTimer *retry2 = [take valueForKey:@"retryTimer"];
        assert(retry2 != nil && fabs([retry2.fireDate timeIntervalSinceNow] - pauseSeconds) < 0.25);
        // Stale retry timer cannot fire a new task.
        NSUInteger countBeforeStale = recognizer.taskCount;
        [retry1 fire];
        assert(recognizer.taskCount == countBeforeStale);

        // User speaks right after 1110 and immediately stops: pending next request is drained.
        FakeRequest *pending = [take valueForKey:@"request"];
        [take stop];
        assert(engine.stopped && engine.tapRemoved && pending.ended && [take valueForKey:@"retryTimer"] == nil);
        assert(recognizer.taskCount == countBeforeStale + 1);
        deliver(recognizer.reply, @"等待期间说的话", YES);
        assertEvents(take, @[
            ev(@"transcribing", @""),
            ev(@"final", @"等待期间说的话"),
        ]);
    }
    // Stopping during 1110 wait with no speech drains cleanly: normal empty final
    // when prior state is clean; cancelled when prior state is incomplete.
    {
        FakeRecognizer *recognizer = nil;
        FakeRequest *req = nil;
        FakeEngine *engine = nil;
        Recording *clean = startWorkbenchTake(@"silence-stop-clean", &recognizer, &req, &engine);
        deliverError(recognizer.reply, noSpeechError());
        [clean stop];
        deliverError(recognizer.reply, noSpeechError());
        assertEvents(clean, @[
            ev(@"transcribing", @""),
            ev(@"final", @""),
        ]);

        Recording *partial = startWorkbenchTake(@"partial-1110", &recognizer, &req, &engine);
        deliver(recognizer.reply, @"先说半句", NO);
        deliverError(recognizer.reply, noSpeechError());
        assert(!engine.stopped && [partial valueForKey:@"retryTimer"] != nil);
        [partial stop];
        deliverError(recognizer.reply, noSpeechError());
        assertEvents(partial, @[
            ev(@"partial", @"先说半句"),
            ev(@"segment", @""),
            ev(@"transcribing", @""),
            ev(@"cancelled", @""),
        ]);

        Recording *partialSpoken = startWorkbenchTake(@"partial-1110-spoken", &recognizer, &req, &engine);
        deliver(recognizer.reply, @"先说半句", NO);
        deliverError(recognizer.reply, noSpeechError());
        [partialSpoken stop];
        deliver(recognizer.reply, @"后面补的话", YES);
        assertEvents(partialSpoken, @[
            ev(@"partial", @"先说半句"),
            ev(@"segment", @""),
            ev(@"transcribing", @""),
            ev(@"partial", @"后面补的话"),
            ev(@"final", @""),
        ]);
    }
    // Real error while active emits error and stops capture.
    {
        FakeRecognizer *recognizer = nil;
        FakeRequest *req = nil;
        FakeEngine *engine = nil;
        Recording *take = startWorkbenchTake(@"real-error", &recognizer, &req, &engine);
        deliver(recognizer.reply, @"保留预览", NO);
        deliverError(recognizer.reply, realError());
        assert(engine.stopped && engine.tapRemoved);
        deliver(recognizer.reply, @"迟到", YES);
        assertEvents(take, @[
            ev(@"partial", @"保留预览"),
            ev(@"error", @"语音识别中断，请检查麦克风或网络。"),
        ]);
    }
    // Real error during rotated drain preserves segment and prevents auto-send on stop.
    {
        FakeRecognizer *recognizer = nil;
        FakeRequest *req = nil;
        FakeEngine *engine = nil;
        Recording *take = startWorkbenchTake(@"rotated-error", &recognizer, &req, &engine);
        Reply r1 = recognizer.reply;
        deliver(r1, @"第一段", NO);
        [[take valueForKey:@"pauseTimer"] fire];
        deliverError(r1, realError());
        Reply r2 = recognizer.reply;
        deliver(r2, @"第二", NO);
        [take stop];
        deliver(r2, @"第二段", YES);
        assertEvents(take, @[
            ev(@"partial", @"第一段"),
            ev(@"segment", @""),
            ev(@"partial", @"第二"),
            ev(@"transcribing", @""),
            ev(@"partial", @"第二段"),
            ev(@"final", @""),
        ]);

        Recording *emptyTail = startWorkbenchTake(@"rotated-error-empty-tail", &recognizer, &req, &engine);
        Reply e1 = recognizer.reply;
        deliver(e1, @"第一段", NO);
        [[emptyTail valueForKey:@"pauseTimer"] fire];
        deliverError(e1, realError());
        Reply e2 = recognizer.reply;
        [emptyTail stop];
        deliver(e2, @"", YES);
        assertEvents(emptyTail, @[
            ev(@"partial", @"第一段"),
            ev(@"segment", @""),
            ev(@"transcribing", @""),
            ev(@"cancelled", @""),
        ]);
    }
}
static void checkRotation120(void) {
    FakeRecognizer *recognizer = nil;
    FakeRequest *request = nil;
    FakeEngine *engine = nil;
    Recording *take = startWorkbenchTake(@"take-120", &recognizer, &request, &engine);
    NSMutableArray<NSDictionary *> *expected = [NSMutableArray array];
    for (int i = 0; i < 120; ++i) {
        Reply old = recognizer.reply;
        NSString *draft = [NSString stringWithFormat:@"初%d", i];
        NSString *final = [NSString stringWithFormat:@"定稿%d", i];
        deliver(old, draft, NO);
        [expected addObject:ev(@"partial", draft)];
        FakeRequest *current = [take valueForKey:@"request"];
        if (i % 3 == 1) {
            NSTimer *window = [take valueForKey:@"windowTimer"];
            [window fire];
            assert(current.ended && current != [take valueForKey:@"request"]);
            // Duplicate stale timer fire must be ignored.
            [window fire];
        } else if (i % 3 == 2) {
            NSTimer *pause = [take valueForKey:@"pauseTimer"];
            assert(pause != nil);
            [pause fire];
            assert(current.ended && current != [take valueForKey:@"request"]);
            [pause fire];
        }
        deliver(old, final, YES);
        [expected addObject:ev(@"segment", final)];
        deliver(old, @"迟到", YES);
        deliver(old, @"迟到预览", NO);
    }
    [[take valueForKey:@"windowTimer"] fire];
    [take stop];
    [expected addObject:ev(@"transcribing", @"")];
    deliver(recognizer.reply, @"跨段", YES);
    [expected addObject:ev(@"segment", @"跨段")];
    deliver(recognizer.reply, @"结尾", YES);
    [expected addObject:ev(@"final", @"结尾")];
    deliver(recognizer.reply, @"尾后迟到", YES);
    assertEvents(take, expected);
}
int main(void) {
    @autoreleasepool {
        checkNoFullTranscriptState();
        checkCompanionTranscript();
        checkRealPauseTimerAndReset();
        checkConsecutivePausesRepeatsAndRevisions();
        checkEmptyFinalAndTruncation();
        checkStopDuringRollover();
        checkNoSpeechAndErrors();
        checkRotation120();
        for (NSString *op in @[@"record", @"cancel", @"delete"]) {
            assert(SpeakerSettingsAllowed(op, YES, NO, YES));
            assert(SpeakerSettingsAllowed(op, NO, YES, YES));
            assert(!SpeakerSettingsAllowed(op, NO, YES, NO));
            assert(!SpeakerSettingsAllowed(op, NO, NO, YES));
        }
        assert(SpeakerSettingsAllowed(@"inspect", NO, YES, NO));
        assert(!SpeakerSettingsAllowed(@"inspect", NO, NO, NO));
        for (int n = -10; n <= 10; ++n) {
            BOOL expected = n >= 1 && n <= 3;
            assert(ValidSpeakerPosition(@(n)) == expected);
            assert(ValidSpeakerPosition(@((double)n)) == expected);
            assert(!ValidSpeakerPosition(@(n + 0.5)));
        }
        for (id bad in @[@YES, @NO, NSNull.null, @"1", @(NAN), @(INFINITY)]) {
            assert(!ValidSpeakerPosition(bad));
        }
        assert(!ValidSpeakerPosition(nil));
    }
    return 0;
}
` })
  execFileSync(binary, [], { stdio: 'inherit' })
  console.log('PASS macOS settings, companion transcript, segmented pause/window rotation, 1110 wait drain, incomplete cancel, truncation guards and 120 windows')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
