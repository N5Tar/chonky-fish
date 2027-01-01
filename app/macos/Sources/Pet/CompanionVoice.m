#import "CompanionVoice.h"
#import <AVFoundation/AVFoundation.h>
#import <Speech/Speech.h>
#import <Accelerate/Accelerate.h>
#import "SpeakerProfile.h"
#import "SpeakerWorkerSession.h"
#import "SpeakerAudioCapture.h"
#import "algorithms/SpeechTranscript.h"

// 桌宠持续语音通话的原生识别桥（与工作台 WorkDictation 独立）。
// inspect 仅读取现有授权与可用状态，不弹窗；仅在用户主动 start 时请求授权。
// 每句定稿或停顿达到 endSilenceMs 后自动轮转识别任务，避免触发 Apple ~60s 任务上限。
static BOOL ValidSpeakerResume(NSString *pausedCallId, NSString *pausedTemplate, NSString *callId, id resumeFrom, id requireSpeaker) {
    return pausedCallId.length && pausedTemplate.length && callId.length &&
        [resumeFrom isKindOfClass:NSString.class] && [resumeFrom isEqual:pausedCallId] &&
        requireSpeaker == (__bridge id)kCFBooleanTrue && ![callId isEqual:pausedCallId];
}

@implementation CompanionVoice {
    __weak WKWebView *_web;
    __weak WKWebView *_pausedWeb;
    NSString *_callId;
    NSInteger _endSilenceMs;
    BOOL _running;
    BOOL _speaking;
    BOOL _tapped;
    NSInteger _segmentGeneration;
    NSInteger _utteranceSeq;
    NSString *_lastPartial;
    CFAbsoluteTime _lastLevelAt;
    SFSpeechRecognizer *_recognizer;
    SFSpeechAudioBufferRecognitionRequest *_request;
    SFSpeechRecognitionTask *_task;
    AVAudioEngine *_engine;
    NSTimer *_silenceTimer;
    BOOL _speakerProtected;
    BOOL _didStart;
    BOOL _protectedRecognizing;
    NSString *_speakerTemplate;
    NSString *_pausedCallId;
    NSString *_pausedSpeakerTemplate;
    SpeakerWorkerSession *_speakerWorker;
    SpeakerAudioCapture *_speakerCapture;
    NSMutableArray<NSDictionary *> *_protectedQueue;
    NSMutableString *_pendingTranscript;
}

- (void)post:(NSDictionary *)payload toWeb:(WKWebView *)web {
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

- (void)post:(NSDictionary *)payload {
    [self post:payload toWeb:_web];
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
    [_speakerCapture stop];
    _speakerCapture = nil;
    [_speakerWorker stop];
    _speakerWorker = nil;
    for (NSDictionary *entry in _protectedQueue) {
        NSMutableData *pcm = entry[@"pcm"];
        [pcm resetBytesInRange:NSMakeRange(0, pcm.length)];
    }
    _pendingTranscript = nil;
    _protectedQueue = nil;
    _protectedRecognizing = NO;
    _speakerProtected = NO;
    _didStart = NO;
    _speakerTemplate = nil;
    _pausedCallId = nil;
    _pausedSpeakerTemplate = nil;
    _pausedWeb = nil;
    [SpeakerProfile.shared setCallActive:NO];
}

- (BOOL)pauseProtectedCall:(NSString *)callId {
    if (!_running || !_didStart || !_speakerProtected || !_speakerTemplate.length || ![_callId isEqual:callId]) return NO;
    NSString *template = [_speakerTemplate copy];
    NSString *pausedCallId = [_callId copy];
    WKWebView *pausedWeb = _web;
    [self releaseAudio];
    _pausedSpeakerTemplate = template;
    _pausedCallId = pausedCallId;
    _pausedWeb = pausedWeb;
    _callId = nil;
    [SpeakerProfile.shared setCallActive:YES];
    return YES;
}

- (void)clearPausedCall {
    if ((!_pausedCallId && !_pausedSpeakerTemplate) || (_callId && _running)) return;
    _pausedSpeakerTemplate = nil;
    _pausedCallId = nil;
    _pausedWeb = nil;
    [SpeakerProfile.shared setCallActive:NO];
}

- (void)stop {
    NSString *callId = _callId;
    _callId = nil;
    [self releaseAudio];
    if (callId) {
        [self post:@{@"event": @"stopped", @"callId": callId, @"ok": @YES}];
    }
}

- (void)handleInspect:(NSString *)requestId web:(WKWebView *)web {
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
        } toWeb:web];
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
        } toWeb:web];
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
    [self post:payload toWeb:web];
}

- (void)finishSegmentAndRotate:(NSString *)callId text:(NSString *)text {
    if (!_running || ![_callId isEqual:callId]) return;
    NSString *trimmed = [text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    BOOL hadSpeech = _speaking;
    [self endTaskOnly];
    if (trimmed.length) {
        _utteranceSeq += 1;
        [self post:@{@"event": @"utterance", @"callId": callId, @"utteranceSeq": @(_utteranceSeq), @"text": trimmed}];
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
    SpeechTranscript transcript = NewSpeechTranscript();
    _task = [_recognizer recognitionTaskWithRequest:_request resultHandler:^(SFSpeechRecognitionResult *result, NSError *error) {
        CompanionVoice *owner = weakSelf;
        if (!owner || !owner->_running || owner->_segmentGeneration != gen || ![owner->_callId isEqual:callId]) return;
        NSString *text = transcript(result.bestTranscription);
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

- (void)failProtectedCall:(NSString *)callId requestId:(NSString *)requestId code:(NSString *)code message:(NSString *)message {
    if (![_callId isEqual:callId]) return;
    _callId = nil;
    [self releaseAudio];
    [self postError:requestId callId:callId code:code message:message];
}

- (void)startProtectedRecognitionNext:(NSString *)callId {
    if (!_running || ![_callId isEqual:callId] || _protectedRecognizing || !_protectedQueue.count) return;
    NSDictionary *entry = _protectedQueue.firstObject;
    NSMutableData *pcm = entry[@"pcm"];
    NSMutableString *prefix = entry[@"prefix"];
    BOOL more = [entry[@"more"] boolValue];
    [_protectedQueue removeObjectAtIndex:0];
    AVAudioFormat *format = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatFloat32 sampleRate:16000 channels:1 interleaved:NO];
    AVAudioPCMBuffer *buffer = [[AVAudioPCMBuffer alloc] initWithPCMFormat:format frameCapacity:(AVAudioFrameCount)(pcm.length / sizeof(int16_t))];
    if (!buffer || !buffer.floatChannelData || pcm.length < 2 || (pcm.length & 1)) {
        [pcm resetBytesInRange:NSMakeRange(0, pcm.length)];
        [self failProtectedCall:callId requestId:nil code:@"VOICE_SPEAKER_VERIFICATION_UNAVAILABLE" message:@"主人声纹验证暂不可用，通话已停止。"];
        return;
    }
    buffer.frameLength = (AVAudioFrameCount)(pcm.length / sizeof(int16_t));
    const int16_t *samples = pcm.bytes;
    for (AVAudioFrameCount index = 0; index < buffer.frameLength; index++) buffer.floatChannelData[0][index] = samples[index] / 32768.0f;
    [pcm resetBytesInRange:NSMakeRange(0, pcm.length)];
    NSUInteger generation = ++_segmentGeneration;
    _protectedRecognizing = YES;
    _request = [SFSpeechAudioBufferRecognitionRequest new];
    _request.shouldReportPartialResults = YES;
    _request.requiresOnDeviceRecognition = _recognizer.supportsOnDeviceRecognition;
    _request.addsPunctuation = YES;
    [_request appendAudioPCMBuffer:buffer];
    [_request endAudio];
    __weak CompanionVoice *weakSelf = self;
    SpeechTranscript transcript = NewSpeechTranscript();
    _task = [_recognizer recognitionTaskWithRequest:_request resultHandler:^(SFSpeechRecognitionResult *result, NSError *error) {
        CompanionVoice *owner = weakSelf;
        if (!owner || !owner->_running || owner->_segmentGeneration != generation || ![owner->_callId isEqual:callId]) return;
        NSString *text = [transcript(result.bestTranscription) stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        if (!result.final && !error) return;
        owner->_segmentGeneration++;
        [owner->_request endAudio];
        owner->_request = nil;
        [owner->_task cancel];
        owner->_task = nil;
        owner->_protectedRecognizing = NO;
        if (!result.final || error || !text.length) {
            if (more || prefix.length) {
                [owner failProtectedCall:callId requestId:nil code:@"VOICE_RECOGNITION_UNAVAILABLE" message:@"长句转写不完整，未发送，请重试。"];
                return;
            }
        } else if (more) {
            [prefix setString:JoinSpeechText(prefix, text)];
        } else {
            owner->_utteranceSeq += 1;
            [owner post:@{@"event": @"utterance", @"callId": callId, @"utteranceSeq": @(owner->_utteranceSeq),
                          @"speakerVerified": @YES, @"text": JoinSpeechText(prefix, text)}];
        }
        [owner startProtectedRecognitionNext:callId];
    }];
}

- (void)handleSpeakerWorkerReply:(NSDictionary *)response callId:(NSString *)callId requestId:(NSString *)requestId {
    if (!_running || !_speakerProtected || ![_callId isEqual:callId]) return;
    NSString *status = [response[@"status"] isKindOfClass:NSString.class] ? response[@"status"] : nil;
    if (!status || [status isEqual:@"error"]) {
        [self failProtectedCall:callId requestId:requestId code:@"VOICE_SPEAKER_VERIFICATION_UNAVAILABLE" message:@"主人声纹验证失败，通话已停止。"];
        return;
    }
    if ([status isEqual:@"listening"]) return;
    if ([status isEqual:@"reject"] || [status isEqual:@"uncertain"]) {
        _pendingTranscript = nil;
        return;
    }
    BOOL more = [status isEqual:@"part"];
    if (!more && ![status isEqual:@"match"]) {
        [self failProtectedCall:callId requestId:requestId code:@"VOICE_SPEAKER_VERIFICATION_UNAVAILABLE" message:@"主人声纹验证返回无效结果，通话已停止。"];
        return;
    }
    NSString *encoded = [response[@"pcm"] isKindOfClass:NSString.class] ? response[@"pcm"] : nil;
    NSMutableData *decoded = encoded.length && encoded.length <= 700000 ? [[NSMutableData alloc] initWithBase64EncodedString:encoded options:0] : nil;
    if (!decoded.length || decoded.length > 15 * 16000 * 2 || (decoded.length & 1) ||
        ![[decoded base64EncodedStringWithOptions:0] isEqual:encoded] || (_protectedQueue.count >= 3)) {
        if (decoded.length) [decoded resetBytesInRange:NSMakeRange(0, decoded.length)];
        [self failProtectedCall:callId requestId:nil code:@"VOICE_RECOGNITION_UNAVAILABLE" message:@"语音转写缓冲不可用，未发送，请重试。"];
        return;
    }
    if (!_protectedQueue) _protectedQueue = [NSMutableArray array];
    // Queue entries retain their own turn even when a newer turn starts
    // before recognition finishes. A rejected turn never gets a final entry.
    if (!_pendingTranscript) _pendingTranscript = [NSMutableString string];
    [_protectedQueue addObject:@{@"pcm": decoded, @"prefix": _pendingTranscript, @"more": @(more)}];
    if (!more) _pendingTranscript = nil;
    [self startProtectedRecognitionNext:callId];
}

- (BOOL)startProtectedCapture:(NSString *)callId requestId:(NSString *)requestId {
    if (!_running || ![_callId isEqual:callId] || !_speakerProtected) return NO;
    _speakerCapture = [SpeakerAudioCapture new];
    SpeakerWorkerSession *worker = _speakerWorker;
    __weak CompanionVoice *weakSelf = self;
    return [_speakerCapture startForDuration:0.0 streaming:YES chunk:^(NSData *pcm) {
        NSMutableData *chunk = [pcm mutableCopy];
        NSString *encoded = [chunk base64EncodedStringWithOptions:0];
        if (chunk.length) [chunk resetBytesInRange:NSMakeRange(0, chunk.length)];
        [worker send:@{@"op": @"chunk", @"pcm": encoded} timeout:10 reply:^(NSDictionary *response) {
            CompanionVoice *inner = weakSelf;
            if (inner) [inner handleSpeakerWorkerReply:response callId:callId requestId:requestId];
        }];
    } completion:^(NSData *pcm, NSError *error) {
        (void)pcm;
        CompanionVoice *owner = weakSelf;
        if (!owner || !owner->_running || ![owner->_callId isEqual:callId]) return;
        owner->_speakerCapture = nil;
        if (error) {
            [owner failProtectedCall:callId requestId:requestId code:@"VOICE_CAPTURE_START_FAILED" message:@"麦克风采集失败，受保护通话已停止。"];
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
    if (_speakerProtected) {
        if (!_speakerWorker || ![_speakerWorker start]) {
            [self failProtectedCall:callId requestId:requestId code:@"VOICE_SPEAKER_VERIFICATION_UNAVAILABLE" message:@"主人声纹验证不可用，通话未启动。"];
            return;
        }
        _running = YES;
        NSInteger generation = _segmentGeneration;
        __weak CompanionVoice *weakSelf = self;
        [_speakerWorker send:@{@"op": @"init", @"mode": @"verify", @"template": _speakerTemplate ?: @"",
                               @"endSilenceMs": @(_endSilenceMs)} timeout:30 reply:^(NSDictionary *response) {
            CompanionVoice *owner = weakSelf;
            if (!owner || !owner->_running || owner->_segmentGeneration != generation || ![owner->_callId isEqual:callId]) return;
            if (![response[@"status"] isEqual:@"ready"]) {
                [owner failProtectedCall:callId requestId:requestId code:@"VOICE_SPEAKER_VERIFICATION_UNAVAILABLE" message:@"主人声纹模型或模板不可用，通话未启动。"];
                return;
            }
            if (![owner startProtectedCapture:callId requestId:requestId]) return;
            owner->_didStart = YES;
            [owner post:@{@"event": @"started", @"requestId": requestId ?: @"", @"callId": callId, @"ok": @YES,
                          @"speakerProtected": @YES, @"language": owner->_recognizer.locale.localeIdentifier ?: @"zh-CN",
                          @"backend": @"macos-sf-speech"}];
        }];
        return;
    }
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
    _didStart = YES;
    [self startRecognitionSegment:callId];
    [self post:@{
        @"event": @"started",
        @"requestId": requestId ?: @"",
        @"callId": callId,
        @"ok": @YES,
        @"language": _recognizer.locale.localeIdentifier ?: @"zh-CN",
        @"backend": @"macos-sf-speech",
        @"speakerProtected": @NO,
    }];
}

- (void)requestAccessForCall:(NSString *)callId requestId:(NSString *)requestId {
    __weak CompanionVoice *weakSelf = self;
    [SFSpeechRecognizer requestAuthorization:^(SFSpeechRecognizerAuthorizationStatus status) {
        dispatch_async(dispatch_get_main_queue(), ^{
            CompanionVoice *owner = weakSelf;
            if (!owner || ![owner->_callId isEqual:callId]) return;
            if (status != SFSpeechRecognizerAuthorizationStatusAuthorized) {
                owner->_callId = nil;
                [owner releaseAudio];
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
                        [inner releaseAudio];
                        [inner postError:requestId callId:callId code:@"VOICE_MIC_PERMISSION" message:@"请在系统设置的「隐私与安全性 → 麦克风」中允许大肥鱼使用麦克风。"];
                    }
                });
            }];
        });
    }];
}

- (void)handle:(NSDictionary *)body web:(WKWebView *)web isChatAllowed:(BOOL)chatAllowed {
    NSString *action = body[@"action"];
    NSString *requestId = [body[@"requestId"] isKindOfClass:NSString.class] ? body[@"requestId"] : nil;
    BOOL hasPausedCall = _pausedCallId || _pausedSpeakerTemplate;
    BOOL samePausedSource = !hasPausedCall || web == _pausedWeb;
    if (hasPausedCall && !samePausedSource) {
        if ([action isEqual:@"inspect"]) {
            [self handleInspect:requestId web:web];
            return;
        }
        if ([action isEqual:@"start"]) {
            [self clearPausedCall];
            _web = web;
            [self postError:requestId callId:[body[@"callId"] isKindOfClass:NSString.class] ? body[@"callId"] : nil
                       code:@"VOICE_SPEAKER_RESUME_INVALID" message:@"受保护通话来源已失效，无法恢复。"];
            return;
        }
        [self post:@{@"event": @"stopped", @"requestId": requestId ?: @"", @"callId": @"", @"ok": @YES} toWeb:web];
        return;
    }
    _web = web;
    if (![action isKindOfClass:NSString.class]) {
        [self postError:requestId callId:_callId code:@"INVALID_ARGUMENT" message:@"语音请求无效。"];
        return;
    }
    if ([action isEqual:@"inspect"]) {
        [self handleInspect:requestId web:web];
        return;
    }
    if ([action isEqual:@"stop"]) {
        id rawCallId = body[@"callId"];
        if (rawCallId && ![rawCallId isKindOfClass:NSString.class]) {
            [self postError:requestId callId:_callId code:@"INVALID_ARGUMENT" message:@"语音请求无效。"];
            return;
        }
        NSString *callId = [rawCallId isKindOfClass:NSString.class] ? rawCallId : _callId;
        id pauseValue = body[@"pauseSpeaker"];
        if (pauseValue && CFGetTypeID((__bridge CFTypeRef)pauseValue) != CFBooleanGetTypeID()) {
            [self postError:requestId callId:callId code:@"INVALID_ARGUMENT" message:@"语音请求无效。"];
            return;
        }
        BOOL pauseSpeaker = pauseValue == (__bridge id)kCFBooleanTrue;
        if (pauseSpeaker && callId && [self pauseProtectedCall:callId]) {
            [self post:@{@"event": @"stopped", @"requestId": requestId ?: @"", @"callId": callId, @"ok": @YES}];
            return;
        }
        if (_pausedCallId) {
            if (!callId || [callId isEqual:_pausedCallId]) [self clearPausedCall];
            else {
                [self post:@{@"event": @"stopped", @"requestId": requestId ?: @"", @"callId": callId ?: @"", @"ok": @YES}];
                return;
            }
        }
        if (!callId || (_callId && [callId isEqual:_callId])) {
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
        [self clearPausedCall];
        [self postError:requestId callId:nil code:@"VOICE_TARGET_NOT_CANONICAL" message:@"仅在悄悄话聊天页且已启用语音插件时可用。"];
        return;
    }
    NSString *callId = body[@"callId"];
    if (![callId isKindOfClass:NSString.class] || !callId.length || callId.length > 128) {
        [self clearPausedCall];
        [self postError:requestId callId:nil code:@"INVALID_ARGUMENT" message:@"语音通话标识无效。"];
        return;
    }
    id requireSpeaker = body[@"requireSpeaker"];
    if (requireSpeaker && requireSpeaker != (__bridge id)kCFBooleanTrue && requireSpeaker != (__bridge id)kCFBooleanFalse) {
        [self clearPausedCall];
        [self postError:requestId callId:callId code:@"INVALID_ARGUMENT" message:@"语音请求无效。"];
        return;
    }
    id resumeFromValue = body[@"resumeFrom"];
    if (resumeFromValue && ![resumeFromValue isKindOfClass:NSString.class]) {
        [self clearPausedCall];
        [self postError:requestId callId:callId code:@"INVALID_ARGUMENT" message:@"语音请求无效。"];
        return;
    }
    BOOL requireProtected = requireSpeaker == (__bridge id)kCFBooleanTrue;
    BOOL speakerEnrolled = NO;
    NSString *speakerTemplate = nil;
    if (_pausedCallId || _pausedSpeakerTemplate) {
        BOOL resumeMatches = ValidSpeakerResume(_pausedCallId, _pausedSpeakerTemplate, callId, resumeFromValue, requireSpeaker);
        if (!resumeMatches) {
            [self clearPausedCall];
            [self postError:requestId callId:callId code:@"VOICE_SPEAKER_RESUME_INVALID" message:@"受保护通话恢复请求无效，通话未启动。"];
            return;
        }
        speakerTemplate = [_pausedSpeakerTemplate copy];
        [self clearPausedCall];
        speakerEnrolled = YES;
    } else {
        if (resumeFromValue) {
            [self postError:requestId callId:callId code:@"VOICE_SPEAKER_RESUME_INVALID" message:@"受保护通话恢复状态已失效，通话未启动。"];
            return;
        }
        OSStatus templateStatus = errSecSuccess;
        speakerTemplate = [SpeakerProfile.shared templateForVerification:&templateStatus];
        if (templateStatus == errSecSuccess && speakerTemplate.length) {
            speakerEnrolled = YES;
            if (![SpeakerProfile.shared isModelAvailable]) {
                [self postError:requestId callId:callId code:@"VOICE_SPEAKER_MODEL" message:@"主人声纹本地模型不可用，通话未启动。"];
                return;
            }
        } else if (templateStatus == errSecItemNotFound) {
            if (requireProtected) {
                [self postError:requestId callId:callId code:@"VOICE_SPEAKER_REQUIRED" message:@"需要先登记主人声纹才能开始受保护通话。"];
                return;
            }
        } else {
            [self postError:requestId callId:callId code:@"VOICE_SPEAKER_STORAGE" message:@"无法安全读取主人声纹模板，通话未启动。"];
            return;
        }
    }
    NSNumber *silence = [body[@"endSilenceMs"] isKindOfClass:NSNumber.class] ? body[@"endSilenceMs"] : @1200;
    _endSilenceMs = [@[@800, @1200, @1800] containsObject:silence] ? silence.integerValue : 1200;
    [self releaseAudio];
    _callId = [callId copy];
    [SpeakerProfile.shared setCallActive:YES];
    _utteranceSeq = 0;
    _speakerProtected = speakerEnrolled;
    _speakerTemplate = [speakerTemplate copy];
    _speakerWorker = speakerEnrolled ? [SpeakerWorkerSession new] : nil;
    _protectedQueue = [NSMutableArray array];
    [self requestAccessForCall:callId requestId:requestId];
}

@end
