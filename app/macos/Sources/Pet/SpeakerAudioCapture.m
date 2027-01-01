#import "SpeakerAudioCapture.h"

static const double SpeakerRate = 16000.0;
static const NSUInteger VerifyChunkBytes = 3200;

@implementation SpeakerAudioCapture {
    AVAudioEngine *_engine;
    AVAudioConverter *_converter;
    AVAudioFormat *_targetFormat;
    dispatch_queue_t _queue;
    NSMutableData *_pending;
    NSMutableData *_collected;
    void (^_chunk)(NSData *);
    void (^_completion)(NSData *, NSError *);
    BOOL _streaming;
    BOOL _finished;
    BOOL _tapped;
    NSUInteger _maximumBytes;
}

- (BOOL)startForDuration:(NSTimeInterval)duration streaming:(BOOL)streaming
                   chunk:(void (^)(NSData *))chunk completion:(void (^)(NSData *, NSError *))completion {
    if (_engine) { if (completion) completion(nil, [NSError errorWithDomain:@"SpeakerCapture" code:1 userInfo:nil]); return NO; }
    _engine = [AVAudioEngine new];
    _queue = dispatch_queue_create("local.chonkyfish.speaker-audio", DISPATCH_QUEUE_SERIAL);
    _pending = [NSMutableData data];
    _collected = [NSMutableData data];
    _chunk = [chunk copy];
    _completion = [completion copy];
    _streaming = streaming;
    _maximumBytes = streaming ? NSUIntegerMax : (NSUInteger)(MAX(0.1, MIN(duration, 8.0)) * SpeakerRate * 2.0);
    AVAudioInputNode *input = _engine.inputNode;
    AVAudioFormat *source = [input outputFormatForBus:0];
    _targetFormat = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatInt16 sampleRate:SpeakerRate channels:1 interleaved:NO];
    _converter = source.channelCount && source.sampleRate ? [[AVAudioConverter alloc] initFromFormat:source toFormat:_targetFormat] : nil;
    if (!_converter) {
        dispatch_async(_queue, ^{ [self finish:nil error:[NSError errorWithDomain:@"SpeakerCapture" code:2 userInfo:nil]]; });
        return NO;
    }
    __weak SpeakerAudioCapture *weakSelf = self;
    @try {
        [input installTapOnBus:0 bufferSize:2048 format:source block:^(AVAudioPCMBuffer *buffer, AVAudioTime *time) {
            (void)time;
            SpeakerAudioCapture *owner = weakSelf;
            if (!owner) return;
            @synchronized (owner) { if (owner->_finished) return; }
            dispatch_async(owner->_queue, ^{ [owner convert:buffer]; });
        }];
        _tapped = YES;
        [_engine prepare];
        NSError *error = nil;
        if (![_engine startAndReturnError:&error]) {
            dispatch_async(_queue, ^{ [self finish:nil error:error]; });
            return NO;
        }
    } @catch (NSException *exception) {
        (void)exception;
        dispatch_async(_queue, ^{ [self finish:nil error:[NSError errorWithDomain:@"SpeakerCapture" code:3 userInfo:nil]]; });
        return NO;
    }
    if (!_streaming) {
        __weak SpeakerAudioCapture *weakSelf = self;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(MAX(0.1, MIN(duration, 8.0)) * NSEC_PER_SEC)), _queue, ^{
            SpeakerAudioCapture *owner = weakSelf;
            if (owner) [owner finish:[owner->_collected copy] error:nil];
        });
    }
    return YES;
}

- (void)convert:(AVAudioPCMBuffer *)source {
    @synchronized (self) { if (_finished) return; }
    if (!source.frameLength) return;
    AVAudioFrameCount capacity = (AVAudioFrameCount)ceil(source.frameLength * SpeakerRate / source.format.sampleRate) + 64;
    AVAudioPCMBuffer *output = [[AVAudioPCMBuffer alloc] initWithPCMFormat:_targetFormat frameCapacity:capacity];
    __block BOOL supplied = NO;
    NSError *error = nil;
    AVAudioConverterOutputStatus status = [_converter convertToBuffer:output error:&error withInputFromBlock:^AVAudioBuffer *(AVAudioPacketCount packets, AVAudioConverterInputStatus *inputStatus) {
        (void)packets;
        if (supplied) { *inputStatus = AVAudioConverterInputStatus_NoDataNow; return nil; }
        supplied = YES; *inputStatus = AVAudioConverterInputStatus_HaveData; return source;
    }];
    if (status == AVAudioConverterOutputStatus_Error || error || !output.frameLength || !output.int16ChannelData) { [self finish:nil error:error ?: [NSError errorWithDomain:@"SpeakerCapture" code:4 userInfo:nil]]; return; }
    NSData *bytes = [NSData dataWithBytes:output.int16ChannelData[0] length:output.frameLength * sizeof(int16_t)];
    if (_streaming) {
        [_pending appendData:bytes];
        while (_pending.length >= VerifyChunkBytes) {
            NSData *part = [_pending subdataWithRange:NSMakeRange(0, VerifyChunkBytes)];
            [_pending replaceBytesInRange:NSMakeRange(0, VerifyChunkBytes) withBytes:NULL length:0];
            if (_chunk) _chunk(part);
        }
    } else {
        NSUInteger remaining = _maximumBytes - MIN(_maximumBytes, _collected.length);
        NSUInteger accepted = MIN(remaining, bytes.length);
        if (accepted) [_collected appendBytes:bytes.bytes length:accepted];
        if (_collected.length >= _maximumBytes) [self finish:[_collected copy] error:nil];
    }
}

- (void)finish:(NSData *)data error:(NSError *)error {
    @synchronized (self) {
        if (_finished) return;
        _finished = YES;
    }
    if (_engine) {
        if (_tapped) [_engine.inputNode removeTapOnBus:0];
        _tapped = NO;
        [_engine stop];
    }
    void (^completion)(NSData *, NSError *) = _completion;
    _completion = nil;
    if (_collected.length) [_collected resetBytesInRange:NSMakeRange(0, _collected.length)];
    if (_pending.length) [_pending resetBytesInRange:NSMakeRange(0, _pending.length)];
    _collected = nil;
    _pending = nil;
    _chunk = nil;
    _converter = nil;
    _targetFormat = nil;
    _engine = nil;
    if (completion) dispatch_async(dispatch_get_main_queue(), ^{ completion(data, error); });
}

- (void)stop {
    dispatch_async(_queue ?: dispatch_get_main_queue(), ^{ [self finish:nil error:[NSError errorWithDomain:@"SpeakerCapture" code:6 userInfo:nil]]; });
}

@end
