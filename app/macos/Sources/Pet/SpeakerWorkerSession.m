#import "SpeakerWorkerSession.h"
#import "PetBuildConfig.h"
#import "PetHostProcess.h"

static const NSUInteger WorkerLineLimit = 700000;
static const NSUInteger WorkerQueueLimit = 80;

@interface SpeakerWorkerRequest : NSObject
@property(nonatomic) NSUInteger identifier;
@property(nonatomic, copy) void (^reply)(NSDictionary * _Nullable);
@end
@implementation SpeakerWorkerRequest
@end

@implementation SpeakerWorkerSession {
    NSTask *_task;
    NSPipe *_input;
    NSPipe *_output;
    dispatch_queue_t _queue;
    dispatch_queue_t _writeQueue;
    NSMutableData *_buffer;
    NSMutableDictionary<NSNumber *, SpeakerWorkerRequest *> *_pending;
    NSUInteger _nextID;
    BOOL _stopped;
}

- (instancetype)init {
    self = [super init];
    if (self) {
        _queue = dispatch_queue_create("local.chonkyfish.speaker-worker", DISPATCH_QUEUE_SERIAL);
        _writeQueue = dispatch_queue_create("local.chonkyfish.speaker-worker-write", DISPATCH_QUEUE_SERIAL);
        _buffer = [NSMutableData data];
        _pending = [NSMutableDictionary dictionary];
    }
    return self;
}

- (BOOL)start {
    @synchronized (self) {
        if (_task) return _task.running;
        NSTask *task = [NSTask new];
        NSPipe *input = [NSPipe pipe], *output = [NSPipe pipe];
        task.executableURL = [NSURL fileURLWithPath:@CHONKYFISH_NODE];
        task.arguments = @[@CHONKYFISH_SPEAKER_WORKER];
        task.currentDirectoryURL = [NSURL fileURLWithPath:[[@CHONKYFISH_SPEAKER_WORKER stringByDeletingLastPathComponent] stringByStandardizingPath] isDirectory:YES];
        task.environment = @{
            @"HOME": PetHostProcess.productRoot,
            @"TMPDIR": NSTemporaryDirectory(),
            @"LANG": @"en_US.UTF-8",
        };
        task.standardInput = input;
        task.standardOutput = output;
        task.standardError = NSFileHandle.fileHandleWithNullDevice;
        _task = task;
        _input = input;
        _output = output;
        __weak SpeakerWorkerSession *weakSelf = self;
        output.fileHandleForReading.readabilityHandler = ^(NSFileHandle *handle) {
            NSData *data = handle.availableData;
            SpeakerWorkerSession *owner = weakSelf;
            if (!owner) return;
            if (!data.length) { dispatch_async(owner->_queue, ^{ [owner failAll]; }); return; }
            dispatch_async(owner->_queue, ^{ [owner consume:data]; });
        };
        @try {
            NSError *launchError = nil;
            if (![task launchAndReturnError:&launchError]) {
                (void)launchError;
                output.fileHandleForReading.readabilityHandler = nil;
                _task = nil; _input = nil; _output = nil;
                return NO;
            }
        } @catch (NSException *exception) {
            (void)exception;
            _task = nil; _input = nil; _output = nil;
            return NO;
        }
        return YES;
    }
}

- (void)send:(NSDictionary *)request timeout:(NSTimeInterval)timeout reply:(void (^)(NSDictionary *))reply {
    dispatch_async(_queue, ^{
        if (self->_stopped || !self->_task.running || self->_pending.count >= WorkerQueueLimit || self->_nextID >= 9007199254740991ULL) {
            if (reply) dispatch_async(dispatch_get_main_queue(), ^{ reply(nil); });
            return;
        }
        NSUInteger identifier = ++self->_nextID;
        NSMutableDictionary *message = [request mutableCopy];
        message[@"id"] = @(identifier);
        NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:message options:NSJSONWritingWithoutEscapingSlashes error:nil] mutableCopy];
        NSData *json = line;
        if (!json || json.length + 1 > WorkerLineLimit) {
            if (reply) dispatch_async(dispatch_get_main_queue(), ^{ reply(nil); });
            return;
        }
        [line appendBytes:"\n" length:1];
        SpeakerWorkerRequest *entry = [SpeakerWorkerRequest new];
        entry.identifier = identifier;
        entry.reply = reply;
        self->_pending[@(identifier)] = entry;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(MAX(0.1, MIN(timeout, 30.0)) * NSEC_PER_SEC)), self->_queue, ^{
            if (!self->_pending[@(identifier)]) return;
            [self failAll];
        });
        NSFileHandle *handle = self->_input.fileHandleForWriting;
        dispatch_async(self->_writeQueue, ^{
            @try { [handle writeData:line]; }
            @catch (NSException *exception) {
                (void)exception;
                dispatch_async(self->_queue, ^{ [self failAll]; });
            }
            if (line.length) [line resetBytesInRange:NSMakeRange(0, line.length)];
        });
    });
}

- (void)consume:(NSData *)data {
    if (_stopped) return;
    const uint8_t *bytes = data.bytes;
    NSUInteger start = 0;
    for (NSUInteger index = 0; index < data.length; index++) {
        if (bytes[index] != '\n') continue;
        NSUInteger partLength = index - start;
        if (_buffer.length + partLength > WorkerLineLimit) { [self failAll]; return; }
        if (partLength) [_buffer appendBytes:bytes + start length:partLength];
        NSData *line = [_buffer copy];
        id object = [NSJSONSerialization JSONObjectWithData:line options:0 error:nil];
        if (![object isKindOfClass:NSDictionary.class] || ![object[@"id"] isKindOfClass:NSNumber.class] ||
            CFGetTypeID((__bridge CFTypeRef)object[@"id"]) != CFNumberGetTypeID() ||
            CFNumberIsFloatType((__bridge CFNumberRef)object[@"id"]) || [object[@"id"] unsignedLongLongValue] == 0 ||
            [object[@"id"] unsignedLongLongValue] > 9007199254740991ULL) { [self failAll]; return; }
        NSNumber *key = object[@"id"];
        SpeakerWorkerRequest *request = _pending[key];
        if (!request) { [self failAll]; return; }
        [_pending removeObjectForKey:key];
        void (^reply)(NSDictionary *) = request.reply;
        if (reply) dispatch_async(dispatch_get_main_queue(), ^{ reply(object); });
        [_buffer resetBytesInRange:NSMakeRange(0, _buffer.length)];
        [_buffer setLength:0];
        start = index + 1;
    }
    if (start < data.length) {
        NSUInteger remaining = data.length - start;
        if (_buffer.length + remaining > WorkerLineLimit) { [self failAll]; return; }
        [_buffer appendBytes:bytes + start length:remaining];
    }
}

- (void)failAll {
    if (_stopped) return;
    _stopped = YES;
    NSArray *entries = _pending.allValues;
    [_pending removeAllObjects];
    for (SpeakerWorkerRequest *entry in entries) {
        void (^reply)(NSDictionary *) = entry.reply;
        if (reply) dispatch_async(dispatch_get_main_queue(), ^{ reply(nil); });
    }
    [self terminateTask];
}

- (void)terminateTask {
    _output.fileHandleForReading.readabilityHandler = nil;
    @try { [_input.fileHandleForWriting closeAndReturnError:nil]; } @catch (NSException *exception) { (void)exception; }
    if (_task.running) [_task terminate];
    _task = nil; _input = nil; _output = nil;
    [_buffer resetBytesInRange:NSMakeRange(0, _buffer.length)];
    [_buffer setLength:0];
}

- (void)stop {
    dispatch_async(_queue, ^{ [self failAll]; });
}

@end
