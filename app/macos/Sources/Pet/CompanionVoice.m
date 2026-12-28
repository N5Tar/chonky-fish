#import "CompanionVoice.h"
#import <AVFoundation/AVFoundation.h>
#import <Speech/Speech.h>
#import <Accelerate/Accelerate.h>

// 桌宠持续语音通话的原生识别桥（与工作台 WorkDictation 独立）。
// inspect 仅读取现有授权与可用状态，不弹窗；仅在用户主动 start 时请求授权。
// 每句定稿或停顿达到 endSilenceMs 后自动轮转识别任务，避免触发 Apple ~60s 任务上限。
@implementation CompanionVoice {
    __weak WKWebView *_web;
    NSString *_callId;
    NSInteger _endSilenceMs;
    BOOL _running;
    BOOL _speaking;
    BOOL _tapped;
    NSInteger _segmentGeneration;
    NSString *_lastPartial;
    CFAbsoluteTime _lastLevelAt;
    SFSpeechRecognizer *_recognizer;
    SFSpeechAudioBufferRecognitionRequest *_request;
    SFSpeechRecognitionTask *_task;
    AVAudioEngine *_engine;
    NSTimer *_silenceTimer;
}

- (void)post:(NSDictionary *)payload {
    WKWebView *web = _web;
    if (!web) return;
    NSMutableDictionary *event = [payload mutableCopy];
    event[@"type"] = @"companion.voice";
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!web) return;
        [web callAsyncJavaScript:@"window.__chonkyfishNativeVoiceEvent?.(event)"
                       arguments:@{@"event": event}
                         inFrame:nil
                  inContentWorld:WKContentWorld.pageWorld
               completionHandler:nil];
    });
}

- (void)postError:(NSString *)requestId callId:(NSString *)callId code:(NSString *)code message:(NSString *)message {
    NSMutableDictionary *payload = [NSMutableDictionary dictionaryWithDictionary:@{
        @"event": @"error",
        @"ok": @NO,
        @"code": code ?: @"VOICE_RECOGNITION_UNAVAILABLE",
        @"message": message ?: @"语音识别不可用。",
    }];
    if (requestId) payload[@"requestId"] = requestId;
    if (callId) payload[@"callId"] = callId;
    [self post:payload];
}

- (void)invalidateSilenceTimer {
    [_silenceTimer invalidate];
    _silenceTimer = nil;
}

- (void)endTaskOnly {
    [self invalidateSilenceTimer];
    [_request endAudio];
    _request = nil;
    [_task cancel];
    _task = nil;
    _speaking = NO;
    _lastPartial = nil;
}

- (void)releaseAudio {
    _segmentGeneration += 1;
    _running = NO;
    [self endTaskOnly];
    if (_tapped) {
        [_engine.inputNode removeTapOnBus:0];
        _tapped = NO;
    }
    [_engine stop];
    _engine = nil;
    _recognizer = nil;
}

- (void)stop {
    NSString *callId = _callId;
    _callId = nil;
    [self releaseAudio];
    if (callId) {
        [self post:@{@"event": @"stopped", @"callId": callId, @"ok": @YES}];
    }
}

- (void)handleInspect:(NSString *)requestId {
    SFSpeechRecognizerAuthorizationStatus speechAuth = [SFSpeechRecognizer authorizationStatus];
    AVAuthorizationStatus micAuth = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
    if (speechAuth == SFSpeechRecognizerAuthorizationStatusDenied || speechAuth == SFSpeechRecognizerAuthorizationStatusRestricted) {
        [self post:@{
            @"event": @"status",
            @"requestId": requestId ?: @"",
            @"available": @NO,
            @"reason": @"VOICE_MIC_PERMISSION",
            @"message": @"请在系统设置的「隐私与安全性 → 语音识别」中允许大肥鱼使用语音识别。",
            @"backend": @"macos-sf-speech",
        }];
        return;
    }
    if (micAuth == AVAuthorizationStatusDenied || micAuth == AVAuthorizationStatusRestricted) {
        [self post:@{
            @"event": @"status",
            @"requestId": requestId ?: @"",
            @"available": @NO,
            @"reason": @"VOICE_MIC_PERMISSION",
            @"message": @"请在系统设置的「隐私与安全性 → 麦克风」中允许大肥鱼使用麦克风。",
            @"backend": @"macos-sf-speech",
        }];
        return;
    }
    SFSpeechRecognizer *probe = [[SFSpeechRecognizer alloc] initWithLocale:NSLocale.currentLocale];
    BOOL available = probe.available;
    NSMutableDictionary *payload = [NSMutableDictionary dictionaryWithDictionary:@{
        @"event": @"status",
        @"requestId": requestId ?: @"",
        @"available": @(available),
        @"language": probe.locale.localeIdentifier ?: NSLocale.currentLocale.localeIdentifier ?: @"zh-CN",
        @"backend": @"macos-sf-speech",
    }];
    if (!available) {
        payload[@"reason"] = @"VOICE_RECOGNITION_UNAVAILABLE";
        payload[@"message"] = @"当前语言的语音识别服务不可用。";
    }
    [self post:payload];
}

- (void)finishSegmentAndRotate:(NSString *)callId text:(NSString *)text {
    if (!_running || ![_callId isEqual:callId]) return;
    NSString *trimmed = [text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    BOOL hadSpeech = _speaking;
    [self endTaskOnly];
    if (trimmed.length) {
        [self post:@{@"event": @"utterance", @"callId": callId, @"text": trimmed}];
    } else if (hadSpeech) {
        [self post:@{@"event": @"speech-end", @"callId": callId}];
    }
    if (_running && [_callId isEqual:callId]) {
        [self startRecognitionSegment:callId];
    }
}

- (void)scheduleSilenceTimer:(NSString *)callId generation:(NSInteger)gen {
    [self invalidateSilenceTimer];
    NSTimeInterval interval = (NSTimeInterval)_endSilenceMs / 1000.0;
    __weak CompanionVoice *weakSelf = self;
    _silenceTimer = [NSTimer scheduledTimerWithTimeInterval:interval repeats:NO block:^(NSTimer *timer) {
        (void)timer;
        CompanionVoice *owner = weakSelf;
        if (!owner || !owner->_running || owner->_segmentGeneration != gen || ![owner->_callId isEqual:callId]) return;
        [owner finishSegmentAndRotate:callId text:owner->_lastPartial ?: @""];
    }];
}

- (void)startRecognitionSegment:(NSString *)callId {
    if (!_running || ![_callId isEqual:callId] || !_recognizer) return;
    NSInteger gen = ++_segmentGeneration;
    _speaking = NO;
    _lastPartial = nil;
    _request = [SFSpeechAudioBufferRecognitionRequest new];
    _request.shouldReportPartialResults = YES;
    _request.requiresOnDeviceRecognition = _recognizer.supportsOnDeviceRecognition;
    _request.addsPunctuation = YES;
    __weak CompanionVoice *weakSelf = self;
    _task = [_recognizer recognitionTaskWithRequest:_request resultHandler:^(SFSpeechRecognitionResult *result, NSError *error) {
        CompanionVoice *owner = weakSelf;
        if (!owner || !owner->_running || owner->_segmentGeneration != gen || ![owner->_callId isEqual:callId]) return;
        NSString *text = result.bestTranscription.formattedString ?: @"";
        if (result.final) {
            [owner finishSegmentAndRotate:callId text:text.length ? text : (owner->_lastPartial ?: @"")];
            return;
        }
        if (error) {
            // 取消或无语音超时均平滑轮转，不中断整通持续对话。
            NSString *pending = owner->_lastPartial ?: @"";
            if (pending.length) {
                [owner finishSegmentAndRotate:callId text:pending];
            } else {
                [owner endTaskOnly];
                if (owner->_running && [owner->_callId isEqual:callId]) {
                    [owner startRecognitionSegment:callId];
                }
            }
            return;
        }
        NSString *trimmed = [text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        if (trimmed.length) {
            if (!owner->_speaking) {
                owner->_speaking = YES;
                [owner post:@{@"event": @"speech-start", @"callId": callId, @"at": @((long long)(NSDate.date.timeIntervalSince1970 * 1000.0))}];
            }
            if (![trimmed isEqual:owner->_lastPartial]) {
                owner->_lastPartial = trimmed;
                [owner post:@{@"event": @"partial", @"callId": callId, @"text": trimmed}];
                [owner scheduleSilenceTimer:callId generation:gen];
            }
        }
    }];
}

- (void)beginEngine:(NSString *)requestId callId:(NSString *)callId {
    if (![_callId isEqual:callId]) return;
    _recognizer = [[SFSpeechRecognizer alloc] initWithLocale:NSLocale.currentLocale];
    if (!_recognizer.available) {
        _callId = nil;
        [self releaseAudio];
        [self postError:requestId callId:callId code:@"VOICE_RECOGNITION_UNAVAILABLE" message:@"当前语言的语音识别服务不可用。"];
        return;
    }
    _recognizer.queue = NSOperationQueue.mainQueue;
    _engine = [AVAudioEngine new];
    AVAudioInputNode *input = _engine.inputNode;
    AVAudioFormat *format = [input outputFormatForBus:0];
    if (!format.channelCount || !format.sampleRate) {
        _callId = nil;
        [self releaseAudio];
        [self postError:requestId callId:callId code:@"VOICE_MIC_UNAVAILABLE" message:@"没有可用的麦克风。"];
        return;
    }
    __weak CompanionVoice *weakSelf = self;
    @try {
        [input installTapOnBus:0 bufferSize:1024 format:format block:^(AVAudioPCMBuffer *buffer, AVAudioTime *time) {
            (void)time;
            CompanionVoice *owner = weakSelf;
            if (!owner || !owner->_running) return;
            SFSpeechAudioBufferRecognitionRequest *req = owner->_request;
            if (req) [req appendAudioPCMBuffer:buffer];
            if (!buffer.floatChannelData || !buffer.frameLength) return;
            CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
            if (now - owner->_lastLevelAt < 0.12) return;
            owner->_lastLevelAt = now;
            float rms = 0;
            vDSP_rmsqv(buffer.floatChannelData[0], buffer.stride, &rms, buffer.frameLength);
            [owner post:@{@"event": @"level", @"callId": callId, @"level": @(MIN(1.0, MAX(0.0, rms)))}];
        }];
        _tapped = YES;
        [_engine prepare];
        NSError *startError = nil;
        if (![_engine startAndReturnError:&startError]) {
            _callId = nil;
            [self releaseAudio];
            [self postError:requestId callId:callId code:@"VOICE_CAPTURE_START_FAILED" message:startError.localizedDescription ?: @"无法启动麦克风。"];
            return;
        }
    } @catch (NSException *exception) {
        (void)exception;
        _callId = nil;
        [self releaseAudio];
        [self postError:requestId callId:callId code:@"VOICE_MIC_DISCONNECTED" message:@"麦克风设备已变更，请重试。"];
        return;
    }
    _running = YES;
    [self startRecognitionSegment:callId];
    [self post:@{
        @"event": @"started",
        @"requestId": requestId ?: @"",
        @"callId": callId,
        @"ok": @YES,
        @"language": _recognizer.locale.localeIdentifier ?: @"zh-CN",
        @"backend": @"macos-sf-speech",
    }];
}

- (void)handle:(NSDictionary *)body web:(WKWebView *)web isChatAllowed:(BOOL)chatAllowed {
    _web = web;
    NSString *action = body[@"action"];
    NSString *requestId = [body[@"requestId"] isKindOfClass:NSString.class] ? body[@"requestId"] : nil;
    if (![action isKindOfClass:NSString.class]) {
        [self postError:requestId callId:_callId code:@"INVALID_ARGUMENT" message:@"语音请求无效。"];
        return;
    }
    if ([action isEqual:@"inspect"]) {
        [self handleInspect:requestId];
        return;
    }
    if ([action isEqual:@"stop"]) {
        NSString *callId = [body[@"callId"] isKindOfClass:NSString.class] ? body[@"callId"] : _callId;
        if (!callId || !_callId || [callId isEqual:_callId]) {
            [self releaseAudio];
            _callId = nil;
        }
        [self post:@{@"event": @"stopped", @"requestId": requestId ?: @"", @"callId": callId ?: @"", @"ok": @YES}];
        return;
    }
    if (![action isEqual:@"start"]) {
        [self postError:requestId callId:_callId code:@"INVALID_ARGUMENT" message:@"不支持的语音操作。"];
        return;
    }
    if (!chatAllowed) {
        [self postError:requestId callId:nil code:@"VOICE_TARGET_NOT_CANONICAL" message:@"仅在悄悄话聊天页且已启用语音插件时可用。"];
        return;
    }
    NSString *callId = body[@"callId"];
    if (![callId isKindOfClass:NSString.class] || !callId.length || callId.length > 128) {
        [self postError:requestId callId:nil code:@"INVALID_ARGUMENT" message:@"语音通话标识无效。"];
        return;
    }
    NSNumber *silence = [body[@"endSilenceMs"] isKindOfClass:NSNumber.class] ? body[@"endSilenceMs"] : @1200;
    _endSilenceMs = MAX(800, MIN(1800, silence.integerValue));
    [self releaseAudio];
    _callId = [callId copy];
    __weak CompanionVoice *weakSelf = self;
    [SFSpeechRecognizer requestAuthorization:^(SFSpeechRecognizerAuthorizationStatus status) {
        dispatch_async(dispatch_get_main_queue(), ^{
            CompanionVoice *owner = weakSelf;
            if (!owner || ![owner->_callId isEqual:callId]) return;
            if (status != SFSpeechRecognizerAuthorizationStatusAuthorized) {
                owner->_callId = nil;
                [owner postError:requestId callId:callId code:@"VOICE_MIC_PERMISSION" message:@"请在系统设置的「隐私与安全性 → 语音识别」中允许大肥鱼使用语音识别。"];
                return;
            }
            [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL granted) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    CompanionVoice *inner = weakSelf;
                    if (!inner || ![inner->_callId isEqual:callId]) return;
                    if (granted) [inner beginEngine:requestId callId:callId];
                    else {
                        inner->_callId = nil;
                        [inner postError:requestId callId:callId code:@"VOICE_MIC_PERMISSION" message:@"请在系统设置的「隐私与安全性 → 麦克风」中允许大肥鱼使用麦克风。"];
                    }
                });
            }];
        });
    }];
}

@end
