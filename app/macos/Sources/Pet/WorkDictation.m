#import "WorkDictation.h"
#import "PetBuildConfig.h"
#import <AVFoundation/AVFoundation.h>
#import <Speech/Speech.h>
#import <Accelerate/Accelerate.h>

static NSTimeInterval SegmentPauseSeconds(void) {
    return (NSTimeInterval)CHONKYFISH_WORK_SEGMENT_PAUSE_MS / 1000.0;
}

static BOOL SpeechHasVisibleText(NSString *text) {
    return [text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].length > 0;
}

static BOOL IsNoSpeechError(NSError *error) {
    return error && [error.domain isEqualToString:@"kAFAssistantErrorDomain"] && error.code == 1110;
}

static NSString *StripSpeechNoise(NSString *text) {
    static NSCharacterSet *ignored;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSMutableCharacterSet *set = [NSMutableCharacterSet whitespaceAndNewlineCharacterSet];
        [set formUnionWithCharacterSet:NSCharacterSet.punctuationCharacterSet];
        ignored = [set copy];
    });
    return [[text componentsSeparatedByCharactersInSet:ignored] componentsJoinedByString:@""];
}

static BOOL IsTruncatedSegmentFinal(NSString *partial, NSString *text) {
    if (!partial.length || !text.length) return NO;
    NSString *visible = StripSpeechNoise(partial);
    NSString *core = StripSpeechNoise(text);
    if (!visible.length) return NO;
    if (!core.length) return YES;
    return core.length < visible.length && ([visible hasPrefix:core] || [visible hasSuffix:core]);
}

@implementation WorkDictation {
    __weak WKWebView *_web;
    NSString *_token;
    SFSpeechRecognizer *_recognizer;
    SFSpeechAudioBufferRecognitionRequest *_request;
    SFSpeechRecognitionTask *_task;
    AVAudioEngine *_engine;
    BOOL _tapped;
    NSUInteger _generation;
    NSTimer *_windowTimer;
    NSTimer *_pauseTimer;
    NSTimer *_retryTimer;
    NSString *_segmentPartial;
    BOOL _incomplete;
}

- (void)emit:(NSString *)phase text:(NSString *)text {
    if (!_token) return;
    [_web callAsyncJavaScript:@"window.workSpeechEvent?.(event)" arguments:@{@"event":@{
        @"id":_token, @"phase":phase, @"text":text ?: @""}}
        inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:nil];
}

- (void)invalidateTimers {
    [_windowTimer invalidate];
    _windowTimer = nil;
    [_pauseTimer invalidate];
    _pauseTimer = nil;
    [_retryTimer invalidate];
    _retryTimer = nil;
}

- (void)endAudio {
    if (_tapped) {
        [_engine.inputNode removeTapOnBus:0];
        _tapped = NO;
    }
    [_engine stop];
    [self invalidateTimers];
    @synchronized (self) { _engine = nil; [_request endAudio]; }
}

- (void)cancel {
    [self emit:@"cancelled" text:nil];
    _token = nil;
    [self endAudio];
    ++_generation;
    _request = nil;
    _segmentPartial = nil;
    _incomplete = NO;
    SFSpeechRecognitionTask *task = _task;
    _task = nil;
    _recognizer = nil;
    [task cancel];
}

- (void)finish:(NSString *)text error:(NSString *)error {
    [self emit:error ? @"error" : @"final" text:error ?: text];
    _token = nil;
    [self cancel];
}

- (void)stop {
    if (!_engine) return;
    BOOL waitingRetry = _retryTimer != nil;
    NSString *token = _token;
    [self endAudio];
    [self emit:@"transcribing" text:nil];
    __weak WorkDictation *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, CHONKYFISH_WORK_FINAL_SECONDS * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        WorkDictation *owner = weakSelf;
        if (owner && owner->_token == token) [owner finish:nil error:@"等待语音转写超时，请重试。"];
    });
    if (waitingRetry) [self recognize:token];
}

- (SFSpeechAudioBufferRecognitionRequest *)newRequest {
    SFSpeechAudioBufferRecognitionRequest *request = [SFSpeechAudioBufferRecognitionRequest new];
    request.shouldReportPartialResults = YES;
    request.requiresOnDeviceRecognition = _recognizer.supportsOnDeviceRecognition;
    request.addsPunctuation = YES;
    return request;
}

- (SFSpeechAudioBufferRecognitionRequest *)swapRequest {
    SFSpeechAudioBufferRecognitionRequest *next = [self newRequest];
    @synchronized (self) { _request = next; }
    return next;
}

- (void)rotateRequest:(SFSpeechAudioBufferRecognitionRequest *)request
                token:(NSString *)token
           generation:(NSUInteger)generation {
    if (!_tapped || _token != token || _generation != generation || _request != request) return;
    [self invalidateTimers];
    [self swapRequest];
    [request endAudio];
    __weak WorkDictation *weakSelf = self;
    // Bound only a stalled recognizer, never the duration of a take.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, CHONKYFISH_WORK_FINAL_SECONDS * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        WorkDictation *active = weakSelf;
        if (!active || active->_generation != generation || active->_token != token) return;
        BOOL hadPartial = active->_segmentPartial.length > 0;
        ++active->_generation;
        SFSpeechRecognitionTask *task = active->_task;
        active->_task = nil;
        [task cancel];
        if (hadPartial) {
            active->_incomplete = YES;
            [active emit:@"segment" text:@""];
        }
        [active recognize:token];
    });
}

- (void)schedulePauseTimer:(NSString *)token
                generation:(NSUInteger)generation
                   request:(SFSpeechAudioBufferRecognitionRequest *)request {
    [_pauseTimer invalidate];
    _pauseTimer = nil;
    if (!_tapped) return;
    NSTimeInterval interval = SegmentPauseSeconds();
    __weak WorkDictation *weakSelf = self;
    _pauseTimer = [NSTimer scheduledTimerWithTimeInterval:interval repeats:NO block:^(NSTimer *timer) {
        (void)timer;
        WorkDictation *owner = weakSelf;
        [owner rotateRequest:request token:token generation:generation];
    }];
}

- (void)scheduleRetryTimer:(NSString *)token {
    [self invalidateTimers];
    if (!_tapped) return;
    NSUInteger retryGen = ++_generation;
    _task = nil;
    _segmentPartial = nil;
    SFSpeechAudioBufferRecognitionRequest *next = [self swapRequest];
    __weak WorkDictation *weakSelf = self;
    _retryTimer = [NSTimer scheduledTimerWithTimeInterval:SegmentPauseSeconds() repeats:NO block:^(NSTimer *timer) {
        (void)timer;
        WorkDictation *owner = weakSelf;
        if (!owner || !owner->_tapped || owner->_token != token ||
            owner->_generation != retryGen || owner->_request != next) return;
        owner->_retryTimer = nil;
        [owner recognize:token];
    }];
}

// Each recognition request owns one independent segment. Hand off the tap
// before draining the old request so even a slow final cannot leave a gap.
- (void)recognize:(NSString *)token {
    NSUInteger generation = ++_generation;
    SFSpeechAudioBufferRecognitionRequest *request = _request;
    _segmentPartial = nil;
    __weak WorkDictation *weakSelf = self;
    _task = [_recognizer recognitionTaskWithRequest:request resultHandler:^(SFSpeechRecognitionResult *result, NSError *error) {
        WorkDictation *owner = weakSelf;
        if (!owner || owner->_token != token || owner->_generation != generation) return;
        NSString *text = result.bestTranscription.formattedString ?: @"";
        BOOL hasText = SpeechHasVisibleText(text);
        BOOL isFinal = result.final;
        if (!isFinal && !error) {
            if (hasText && ![text isEqual:owner->_segmentPartial]) {
                owner->_segmentPartial = text;
                [owner emit:@"partial" text:text];
                if (owner->_tapped && owner->_request == request) {
                    [owner schedulePauseTimer:token generation:generation request:request];
                }
            }
            return;
        }

        BOOL rotated = owner->_request != request;
        if (!rotated) [owner invalidateTimers];
        BOOL noSpeech = IsNoSpeechError(error);
        if (error && !noSpeech && !rotated) {
            [owner finish:nil error:@"语音识别中断，请检查麦克风或网络。"];
            return;
        }
        BOOL hadVisible = owner->_segmentPartial.length > 0;
        BOOL truncated = isFinal && IsTruncatedSegmentFinal(owner->_segmentPartial, text);
        BOOL usableFinal = !error && isFinal && hasText && !truncated;
        if ((error && !noSpeech) || truncated || (!usableFinal && hadVisible)) {
            owner->_incomplete = YES;
        }

        if (!rotated && !owner->_tapped) {
            // Preserve any unconfirmed draft instead of allowing auto-send.
            if (owner->_incomplete) {
                if (usableFinal && ![text isEqual:owner->_segmentPartial]) {
                    [owner emit:@"partial" text:text];
                }
                if (hadVisible || usableFinal) [owner finish:@"" error:nil];
                else [owner cancel];
            } else {
                [owner finish:usableFinal ? text : @"" error:nil];
            }
            return;
        }
        if (usableFinal) [owner emit:@"segment" text:text];
        else if (hadVisible) [owner emit:@"segment" text:@""];

        if (!rotated && (noSpeech || (!usableFinal && !hadVisible))) {
            [owner scheduleRetryTimer:token];
            return;
        }
        if (!rotated) [owner swapRequest];
        [owner recognize:token];
    }];
    if (!_tapped) return; // Stop arrived while the previous request was draining.
    _windowTimer = [NSTimer scheduledTimerWithTimeInterval:CHONKYFISH_WORK_RECOGNITION_WINDOW_SECONDS
        repeats:NO block:^(NSTimer *timer) {
            (void)timer;
            WorkDictation *owner = weakSelf;
            [owner rotateRequest:request token:token generation:generation];
        }];
}

- (void)listen:(NSString *)token {
    if (_token != token) return;
    if (!_web.window || _web.window.contentView != _web || !_web.window.visible) { [self cancel]; return; }
    _recognizer = [[SFSpeechRecognizer alloc] initWithLocale:NSLocale.currentLocale];
    if (!_recognizer.available) { [self finish:nil error:@"当前语言的语音识别服务不可用。"]; return; }
    _recognizer.queue = NSOperationQueue.mainQueue;
    @synchronized (self) {
        _request = [self newRequest];
        _engine = [AVAudioEngine new];
    }
    AVAudioInputNode *input = _engine.inputNode;
    AVAudioFormat *format = [input outputFormatForBus:0];
    if (!format.channelCount || !format.sampleRate) { [self finish:nil error:@"没有可用的麦克风。"]; return; }
    __weak WorkDictation *weakSelf = self;
    __weak AVAudioEngine *capture = _engine;
    @try {
        [input installTapOnBus:0 bufferSize:1024 format:format block:^(AVAudioPCMBuffer *buffer, AVAudioTime *time) {
            WorkDictation *source = weakSelf;
            if (!source) return;
            @synchronized (source) {
                if (!source->_engine || source->_engine != capture) return;
                [source->_request appendAudioPCMBuffer:buffer];
            }
            if (!buffer.floatChannelData || !buffer.frameLength) return;
            float rms;
            vDSP_rmsqv(buffer.floatChannelData[0], buffer.stride, &rms, buffer.frameLength);
            dispatch_async(dispatch_get_main_queue(), ^{
                WorkDictation *owner = weakSelf;
                if (!owner || owner->_token != token || !owner->_tapped) return;
                if (owner->_web.window.contentView != owner->_web) { [owner cancel]; return; }
                [owner->_web callAsyncJavaScript:@"window.workSpeechEvent?.(event)"
                    arguments:@{@"event":@{@"id":token, @"phase":@"level", @"level":@(rms)}}
                    inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:nil];
            });
        }];
        _tapped = YES;
        [_engine prepare];
        if (![_engine startAndReturnError:nil]) { [self finish:nil error:@"无法启动麦克风。"]; return; }
    } @catch (NSException *exception) {
        [self finish:nil error:@"麦克风设备已变更，请重试。"]; return;
    }
    [self emit:@"recording" text:nil];
    [self recognize:token];
}

- (void)handle:(NSDictionary *)body web:(WKWebView *)web reply:(void (^)(id, NSString *))reply {
    NSString *token = body[@"id"], *action = body[@"action"];
    if (![token isKindOfClass:NSString.class] || !token.length) { reply(nil, @"语音请求无效。"); return; }
    if ([action isEqual:@"start"] && !_token) {
        _web = web;
        _token = token;
        [SFSpeechRecognizer requestAuthorization:^(SFSpeechRecognizerAuthorizationStatus status) {
            dispatch_async(dispatch_get_main_queue(), ^{
                if (self->_token != token) return;
                if (status != SFSpeechRecognizerAuthorizationStatusAuthorized) {
                    [self finish:nil error:@"请在系统设置的「隐私与安全性 → 语音识别」中允许大肥鱼使用语音识别。"];
                    return;
                }
                [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL granted) {
                    dispatch_async(dispatch_get_main_queue(), ^{
                        if (self->_token != token) return;
                        if (granted) [self listen:token];
                        else [self finish:nil error:@"请在系统设置的「隐私与安全性 → 麦克风」中允许大肥鱼使用麦克风。"];
                    });
                }];
            });
        }];
    } else if ([token isEqual:_token] && [action isEqual:@"stop"]) [self stop];
    else if ([token isEqual:_token] && [action isEqual:@"cancel"]) [self cancel];
    else { reply(nil, @"语音输入已结束。"); return; }
    reply(@YES, nil);
}
@end
