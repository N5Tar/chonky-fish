#import "WorkHostProcess.h"
#import "PetBuildConfig.h"
#import "PetHostProcess.h"
#import <fcntl.h>

static dispatch_group_t ClosingHosts(void) {
    static dispatch_group_t group;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ group = dispatch_group_create(); });
    return group;
}

@implementation WorkHostProcess {
    NSTask *_task;
    dispatch_queue_t _writer;
    dispatch_semaphore_t _ended;
    NSMutableSet<NSString *> *_pending;
    NSMutableDictionary<NSString *, void (^)(NSDictionary *)> *_scheduledPending;
    NSMutableDictionary<NSString *, NSDictionary *> *_handoffPending;
    NSMutableDictionary<NSString *, void (^)(NSDictionary *)> *_reportPending;
    void (^_reply)(NSDictionary *);
}

- (instancetype)initWithReply:(void (^)(NSDictionary *))reply {
    self = [super init];
    if (self) {
        _writer = dispatch_queue_create("local.chonkyfish.work.write", DISPATCH_QUEUE_SERIAL);
        _pending = [NSMutableSet set];
        _scheduledPending = [NSMutableDictionary dictionary];
        _handoffPending = [NSMutableDictionary dictionary];
        _reportPending = [NSMutableDictionary dictionary];
        _reply = [reply copy];
    }
    return self;
}

- (void)setReplyHandler:(void (^)(NSDictionary *))reply {
    _reply = [reply copy];
}

static BOOL IsHandoffWriteOp(NSString *op) {
    return [op isEqual:@"session_create"] || [op isEqual:@"session_send"] || [op isEqual:@"session_settle"];
}

- (void)failAllHandoffs:(NSString *)reason {
    NSDictionary *scheduled = [_scheduledPending copy];
    [_scheduledPending removeAllObjects];
    for (NSString *key in scheduled) {
        void (^callback)(NSDictionary *) = scheduled[key];
        callback(@{@"type":@"scheduledWorkResult", @"requestId":key, @"ok":@NO, @"code":@"WORK_UNAVAILABLE"});
    }
    NSDictionary<NSString *, NSDictionary *> *pending = [_handoffPending copy];
    [_handoffPending removeAllObjects];
    for (NSString *identifier in pending) {
        NSDictionary *entry = pending[identifier];
        void (^callback)(NSDictionary *) = entry[@"reply"];
        if (!callback) continue;
        BOOL write = IsHandoffWriteOp(entry[@"op"]);
        NSMutableDictionary *result = [@{
            @"type": @"companionHandoffResult",
            @"requestId": identifier,
            @"ok": @NO,
            @"error": @{
                @"code": write ? @"OUTCOME_UNKNOWN" : @"WORK_DISCONNECTED",
                @"message": write ? @"工作台连接已中断，无法确认需求是否已受理。请先查询核实，不要自动重发。" : reason,
            },
        } mutableCopy];
        if (write) result[@"status"] = @"unknown";
        callback(result);
    }
}

static BOOL ValidWorkReportToken(id value, NSString *prefix) {
    if (![value isKindOfClass:NSString.class]) return NO;
    NSString *text = (NSString *)value;
    if (text.length != prefix.length + 24 || ![text hasPrefix:prefix]) return NO;
    static NSCharacterSet *nonHex;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        nonHex = [NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdef"].invertedSet;
    });
    return [[text substringFromIndex:prefix.length] rangeOfCharacterFromSet:nonHex].location == NSNotFound;
}

static BOOL ValidWorkReportEvent(NSDictionary *event) {
    if (![event isKindOfClass:NSDictionary.class] || event.count != 7) return NO;
    NSSet *allowedKeys = [NSSet setWithArray:@[@"type", @"reportRef", @"sessionKey", @"turnKey", @"itemKey", @"eventKind", @"version"]];
    for (id key in event) {
        if (![allowedKeys containsObject:key]) return NO;
    }
    if (![event[@"type"] isEqual:@"companionReportEvent"]) return NO;
    if (!ValidWorkReportToken(event[@"reportRef"], @"rr_") ||
        !ValidWorkReportToken(event[@"sessionKey"], @"sk_") ||
        !ValidWorkReportToken(event[@"turnKey"], @"tk_") ||
        !ValidWorkReportToken(event[@"itemKey"], @"ik_")) return NO;
    if (![event[@"eventKind"] isKindOfClass:NSString.class] ||
        ![CHONKYFISH_WORK_REPORT_KINDS containsObject:event[@"eventKind"]]) return NO;
    id version = event[@"version"];
    if (![version isKindOfClass:NSNumber.class] || version == (__bridge id)kCFBooleanTrue || version == (__bridge id)kCFBooleanFalse ||
        CFGetTypeID((__bridge CFTypeRef)version) != CFNumberGetTypeID() ||
        CFNumberIsFloatType((__bridge CFNumberRef)version) || [version longLongValue] < 1) return NO;
    return YES;
}

- (void)failAllReportReads:(NSString *)reason {
    NSDictionary<NSString *, void (^)(NSDictionary *)> *pending = [_reportPending copy];
    [_reportPending removeAllObjects];
    for (NSString *identifier in pending) {
        void (^callback)(NSDictionary *) = pending[identifier];
        if (!callback) continue;
        callback(@{
            @"type": @"companionReportReadResult",
            @"requestId": identifier,
            @"ok": @NO,
            @"error": @{ @"code": @"WORK_DISCONNECTED", @"message": reason },
        });
    }
}

- (void)fail:(NSString *)identifier reason:(NSString *)reason {
    if (_reply) _reply(@{@"requestId":identifier, @"ok":@NO, @"error":reason});
}

- (void)disconnected:(NSTask *)task {
    if (!task || _task != task) return;
    _task = nil;
    NSArray *pending = _pending.allObjects;
    [_pending removeAllObjects];
    [self failAllHandoffs:@"工作台连接已中断，请重试。"];
    [self failAllReportReads:@"工作台连接已中断，请重试。"];
    if (_reply) _reply(@{@"type":@"disconnected"});
    for (NSString *identifier in pending) [self fail:identifier reason:@"工作台连接已中断，请重试。"];
}

- (void)receive:(NSDictionary *)response bytes:(NSUInteger)bytes task:(NSTask *)task {
    if (!task || _task != task) return;
    if ([response[@"type"] isEqual:@"browserCancel"]) {
        NSString *identifier = response[@"id"];
        if (_browserCancel && [identifier isKindOfClass:NSString.class] && [[NSUUID alloc] initWithUUIDString:identifier]) {
            _browserCancel(identifier);
        }
        return;
    }
    if ([response[@"type"] isEqual:@"browser"]) {
        NSString *identifier = response[@"id"];
        if (!_browserRequest || ![identifier isKindOfClass:NSString.class] ||
            ![[NSUUID alloc] initWithUUIDString:identifier] || ![response[@"command"] isKindOfClass:NSDictionary.class]) return;
        __weak WorkHostProcess *weakSelf = self;
        _browserRequest(response, ^(NSDictionary *result) {
            WorkHostProcess *host = weakSelf;
            if (!host || host->_task != task) return;
            // Keep image data off the UI thread and within the existing pipe frame limit.
            dispatch_async(host->_writer, ^{
                NSData *bytes = [NSJSONSerialization isValidJSONObject:result] ?
                    [NSJSONSerialization dataWithJSONObject:result options:NSJSONWritingWithoutEscapingSlashes error:NULL] : nil;
                if (!bytes) bytes = [@"{\"error\":\"Invalid browser response\"}" dataUsingEncoding:NSUTF8StringEncoding];
                NSString *encoded = [bytes base64EncodedStringWithOptions:0];
                NSUInteger size = CHONKYFISH_WORK_MAX_REQUEST_BYTES / 2;
                for (NSUInteger offset = 0; offset < encoded.length; offset += size) {
                    NSRange range = NSMakeRange(offset, MIN(size, encoded.length - offset));
                    NSDictionary *reply = @{@"type":@"browserResult", @"id":identifier,
                        @"data":[encoded substringWithRange:range], @"more":@(NSMaxRange(range) < encoded.length)};
                    NSMutableData *chunk = [[NSJSONSerialization dataWithJSONObject:reply
                        options:NSJSONWritingWithoutEscapingSlashes error:NULL] mutableCopy];
                    [chunk appendBytes:"\n" length:1];
                    NSPipe *pipe = task.standardInput;
                    if (![pipe.fileHandleForWriting writeData:chunk error:NULL]) break;
                }
            });
        });
        return;
    }
    if (response[@"v"] || response[@"kind"]) {
        NSNumber *version = response[@"v"];
        if (!_notice || bytes > CHONKYFISH_WORK_MAX_NOTICE_BYTES || response.count != 2 ||
            ![version isKindOfClass:NSNumber.class] || CFGetTypeID((__bridge CFTypeRef)version) != CFNumberGetTypeID() ||
            CFNumberIsFloatType((__bridge CFNumberRef)version) || ![version isEqual:@1]) return;
        NSString *kind = response[@"kind"];
        if ([kind isEqual:@"needs_attention"]) _notice(WorkNoticeAttention);
        else if ([kind isEqual:@"completed"]) _notice(WorkNoticeCompleted);
        else if ([kind isEqual:@"failed"]) _notice(WorkNoticeFailed);
        return;
    }
    if ([response[@"type"] isEqual:@"scheduledWorkResult"]) {
        NSString *key = response[@"requestId"];
        void (^callback)(NSDictionary *) = [key isKindOfClass:NSString.class] ? _scheduledPending[key] : nil;
        if (!callback) return;
        [_scheduledPending removeObjectForKey:key];
        callback(response);
        return;
    }
    if ([response[@"type"] isEqual:@"companionHandoffResult"]) {
        NSString *identifier = response[@"requestId"];
        NSDictionary *entry = [identifier isKindOfClass:NSString.class] ? _handoffPending[identifier] : nil;
        if (!entry) return;
        [_handoffPending removeObjectForKey:identifier];
        void (^callback)(NSDictionary *) = entry[@"reply"];
        if (callback) callback(response);
        return;
    }
    if ([response[@"type"] isEqual:@"companionReportEvent"]) {
        if (!_companionReportEvent || bytes > CHONKYFISH_WORK_REPORT_MAX_EVENT_BYTES || !ValidWorkReportEvent(response)) return;
        _companionReportEvent(response);
        return;
    }
    if ([response[@"type"] isEqual:@"companionReportReadResult"]) {
        NSString *identifier = response[@"requestId"];
        void (^callback)(NSDictionary *) = [identifier isKindOfClass:NSString.class] ? _reportPending[identifier] : nil;
        if (!callback) return;
        [_reportPending removeObjectForKey:identifier];
        callback(response);
        return;
    }
    if ([response[@"type"] isEqual:@"update"]) {
        if (_reply && response.count == 2 && [response[@"state"] isKindOfClass:NSDictionary.class]) _reply(response);
        return;
    }
    NSString *identifier = response[@"requestId"];
    if (![identifier isKindOfClass:NSString.class] || ![_pending containsObject:identifier]) return;
    [_pending removeObject:identifier];
    if (_reply) _reply(response);
}

- (BOOL)launch {
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:@CHONKYFISH_NODE];
    task.arguments = @[@CHONKYFISH_WORK_SERVER];
    NSMutableDictionary *environment = [NSMutableDictionary dictionary];
    NSDictionary *parent = NSProcessInfo.processInfo.environment;
    // Leave login and configuration discovery to the user's installed CLI.
    for (NSString *key in @[@"HOME", @"USER", @"LOGNAME", @"PATH", @"TMPDIR", @"LANG", @"LC_ALL", @"LC_CTYPE",
                            @"CODEX_HOME", @"GROK_HOME", @"ANTIGRAVITY_DATA_DIR", @"DEEPSEEK_BASE_URL", @"DEEPSEEK_API_KEY", @"XAI_API_KEY", @"CURSOR_API_KEY", @"CURSOR_AUTH_TOKEN", @"XDG_CONFIG_HOME", @"XDG_DATA_HOME", @"XDG_CACHE_HOME", @"XDG_STATE_HOME",
                            @"SSH_AUTH_SOCK", @"HTTPS_PROXY", @"HTTP_PROXY", @"NO_PROXY", @"ALL_PROXY",
                            @"https_proxy", @"http_proxy", @"no_proxy", @"all_proxy",
                            @"DSH_HOME"]) {
        if (parent[key]) environment[key] = parent[key];
    }
    NSString *systemLocale = parent[@"CHONKYFISH_SYSTEM_LOCALE"] ?: NSLocale.preferredLanguages.firstObject;
    if (systemLocale.length) environment[@"CHONKYFISH_SYSTEM_LOCALE"] = systemLocale;
    PetHostProcess *host = PetHostProcess.shared;
    NSMutableArray *plugins = [NSMutableArray array];
    for (NSString *plugin in CHONKYFISH_WORK_FACTORIES) {
        if ([host isPluginActive:plugin]) [plugins addObject:plugin];
    }
    if ([host isPluginActive:@CHONKYFISH_PLUGIN_MODELS]) [plugins addObject:@CHONKYFISH_PLUGIN_MODELS];
    if (host.isScheduledTasksAuthorized) {
        [plugins addObject:@CHONKYFISH_PLUGIN_SCHEDULED_TASKS];
        [plugins addObject:@"companion.schedule"];
    }
    environment[@"CHONKYFISH_WORK_PLUGINS"] = [plugins componentsJoinedByString:@","];
    if ([plugins containsObject:@CHONKYFISH_PLUGIN_WORK_MEMORIES]) {
        NSURL *tool = [NSBundle.mainBundle URLForAuxiliaryExecutable:@CHONKYFISH_WORK_MEMORY_TOOL];
        if (tool) environment[@"CHONKYFISH_WORK_MEMORY"] = tool.path;
    }
    if ([plugins containsObject:@CHONKYFISH_PLUGIN_WORK_DETAILS]) {
        NSURL *tool = [NSBundle.mainBundle URLForAuxiliaryExecutable:@CHONKYFISH_WORK_PANEL_TOOL];
        if (tool) environment[@"CHONKYFISH_WORK_PANEL"] = tool.path;
    }
    if ([plugins containsObject:@CHONKYFISH_PLUGIN_WORK_BACKGROUND]) {
        NSURL *tool = [NSBundle.mainBundle URLForAuxiliaryExecutable:@CHONKYFISH_WORK_WAIT_TOOL];
        if (tool) environment[@"CHONKYFISH_WORK_WAIT"] = tool.path;
        NSURL *agent = [NSBundle.mainBundle URLForAuxiliaryExecutable:@CHONKYFISH_WORK_AGENT_TOOL];
        if (agent) environment[@"CHONKYFISH_WORK_AGENT"] = agent.path;
    }
    if ([plugins containsObject:@CHONKYFISH_PLUGIN_WORK_ISSUES]) {
        NSURL *tool = [NSBundle.mainBundle URLForAuxiliaryExecutable:@CHONKYFISH_WORK_ISSUE_TOOL];
        if (tool) environment[@"CHONKYFISH_WORK_ISSUE"] = tool.path;
    }
    if ([plugins containsObject:@CHONKYFISH_PLUGIN_WORK_AUTOMATION]) {
        NSURL *tool = [NSBundle.mainBundle URLForAuxiliaryExecutable:@CHONKYFISH_WORK_BROWSER_TOOL];
        if (tool) environment[@"CHONKYFISH_WORK_BROWSER"] = tool.path;
        NSURL *jev = [NSBundle.mainBundle URLForAuxiliaryExecutable:@CHONKYFISH_WORK_JEV_TOOL];
        if (jev) environment[@"CHONKYFISH_WORK_JEV"] = jev.path;
    }
    if ([plugins containsObject:@CHONKYFISH_PLUGIN_WORK_VISUAL]) {
        NSURL *tool = [NSBundle.mainBundle URLForAuxiliaryExecutable:@CHONKYFISH_WORK_VISUAL_TOOL];
        if (tool) environment[@"CHONKYFISH_WORK_VISUAL"] = tool.path;
    }
    NSString *bundleID = NSBundle.mainBundle.bundleIdentifier ?: NSProcessInfo.processInfo.processName;
    NSString *appSupport = [NSFileManager.defaultManager URLsForDirectory:NSApplicationSupportDirectory inDomains:NSUserDomainMask].firstObject.path;
    NSString *cachesBase = [NSFileManager.defaultManager URLsForDirectory:NSCachesDirectory inDomains:NSUserDomainMask].firstObject.path;
    NSString *libraryBase = [NSFileManager.defaultManager URLsForDirectory:NSLibraryDirectory inDomains:NSUserDomainMask].firstObject.path;
    if (appSupport.length && bundleID.length) {
        environment[@"CHONKYFISH_STORAGE_ATTACHMENTS"] = [[appSupport stringByAppendingPathComponent:bundleID]
            stringByAppendingPathComponent:@CHONKYFISH_WORK_ATTACHMENT_DIR];
    }
    NSMutableArray<NSString *> *cacheRoots = [NSMutableArray array];
    if (cachesBase.length && bundleID.length) [cacheRoots addObject:[cachesBase stringByAppendingPathComponent:bundleID]];
    if (libraryBase.length && bundleID.length) {
        [cacheRoots addObject:[[libraryBase stringByAppendingPathComponent:@"WebKit"] stringByAppendingPathComponent:bundleID]];
    }
    if (cacheRoots.count) environment[@"CHONKYFISH_STORAGE_CACHES"] = [cacheRoots componentsJoinedByString:@":"];
    environment[@"CHONKYFISH_DESKTOP_HOME"] = PetHostProcess.productRoot;
    task.environment = environment;
    task.currentDirectoryURL = [NSURL fileURLWithPath:NSTemporaryDirectory() isDirectory:YES];
    NSPipe *input = [NSPipe pipe], *output = [NSPipe pipe];
    task.standardInput = input;
    task.standardOutput = output;
    task.standardError = NSFileHandle.fileHandleWithNullDevice;
    fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1);

    __weak WorkHostProcess *weakSelf = self;
    __weak NSTask *weakTask = task;
    dispatch_semaphore_t ended = dispatch_semaphore_create(0);
    NSMutableData *buffer = [NSMutableData data];
    NSData *newline = [NSData dataWithBytes:"\n" length:1];
    output.fileHandleForReading.readabilityHandler = ^(NSFileHandle *handle) {
        NSData *chunk = handle.availableData;
        if (!chunk.length) { handle.readabilityHandler = nil; return; }
        [buffer appendData:chunk];
        while (buffer.length) {
            NSRange separator = [buffer rangeOfData:newline options:0 range:NSMakeRange(0, buffer.length)];
            NSUInteger length = separator.location == NSNotFound ? buffer.length : separator.location;
            if (length > CHONKYFISH_WORK_MAX_RESPONSE_BYTES) {
                handle.readabilityHandler = nil;
                [weakTask terminate];
                return;
            }
            if (separator.location == NSNotFound) break;
            NSData *frame = [buffer subdataWithRange:NSMakeRange(0, length)];
            [buffer replaceBytesInRange:NSMakeRange(0, NSMaxRange(separator)) withBytes:NULL length:0];
            id reply = [NSJSONSerialization JSONObjectWithData:frame options:0 error:NULL];
            if (![reply isKindOfClass:NSDictionary.class]) {
                [weakTask terminate];
                return;
            }
            dispatch_async(dispatch_get_main_queue(), ^{ [weakSelf receive:reply bytes:length task:weakTask]; });
        }
    };
    task.terminationHandler = ^(NSTask *stopped) {
        output.fileHandleForReading.readabilityHandler = nil;
        dispatch_semaphore_signal(ended);
        dispatch_async(dispatch_get_main_queue(), ^{ [weakSelf disconnected:stopped]; });
    };
    if (![task launchAndReturnError:NULL]) {
        output.fileHandleForReading.readabilityHandler = nil;
        return NO;
    }
    _task = task;
    _ended = ended;
    return YES;
}

- (void)sendScheduledWork:(NSDictionary *)request reply:(void (^)(NSDictionary *))reply {
    NSString *key = request[@"requestId"];
    NSMutableData *frame = [[NSJSONSerialization dataWithJSONObject:request options:0 error:NULL] mutableCopy];
    if (!frame || frame.length > CHONKYFISH_SCHEDULED_TASKS_MAX_BYTES ||
        ![request[@"type"] isEqual:@"scheduledWork"] || ![CHONKYFISH_SCHEDULED_WORK_OPS containsObject:request[@"op"]] ||
        !PetHostProcess.shared.isScheduledTasksAuthorized || _scheduledPending[key] || (!_task && ![self launch])) {
        reply(@{@"type":@"scheduledWorkResult", @"requestId":key, @"ok":@NO, @"code":@"WORK_UNAVAILABLE"});
        return;
    }
    _scheduledPending[key] = [reply copy];
    [frame appendBytes:"\n" length:1];
    NSTask *task = _task;
    dispatch_async(_writer, ^{
        NSPipe *input = task.standardInput;
        if (![input.fileHandleForWriting writeData:frame error:NULL]) {
            dispatch_async(dispatch_get_main_queue(), ^{ [self disconnected:task]; });
        }
    });
}

- (void)sendCompanionHandoff:(NSDictionary *)request reply:(void (^)(NSDictionary *))reply {
    NSString *identifier = [request[@"requestId"] isKindOfClass:NSString.class] ? request[@"requestId"] : nil;
    NSString *op = [request[@"op"] isKindOfClass:NSString.class] ? request[@"op"] : nil;
    NSDictionary *args = [request[@"args"] isKindOfClass:NSDictionary.class] ? request[@"args"] : nil;
    if (!identifier.length || !op || ![CHONKYFISH_WORK_HANDOFF_OPS containsObject:op] || !args) {
        if (reply) reply(@{
            @"type": @"companionHandoffResult", @"requestId": identifier ?: @"", @"ok": @NO,
            @"error": @{ @"code": @"INVALID_REQUEST", @"message": @"工作台转交请求格式无效。" },
        });
        return;
    }
    if (_handoffPending[identifier]) return;
    NSMutableDictionary *command = [@{
        @"type": @"companionHandoff",
        @"requestId": identifier,
        @"op": op,
        @"args": args,
    } mutableCopy];
    if ([request[@"origin"] isKindOfClass:NSDictionary.class]) command[@"origin"] = request[@"origin"];
    NSMutableData *frame = [[NSJSONSerialization dataWithJSONObject:command options:NSJSONWritingWithoutEscapingSlashes error:NULL] mutableCopy];
    if (!frame || frame.length > CHONKYFISH_WORK_HANDOFF_MAX_FRAME_BYTES) {
        if (reply) reply(@{
            @"type": @"companionHandoffResult", @"requestId": identifier, @"ok": @NO,
            @"error": @{ @"code": @"FRAME_TOO_LARGE", @"message": @"工作台请求过长，请缩短后重试。" },
        });
        return;
    }
    if (!_task && ![self launch]) {
        if (reply) reply(@{
            @"type": @"companionHandoffResult", @"requestId": identifier, @"ok": @NO,
            @"error": @{ @"code": @"WORK_UNAVAILABLE", @"message": @"无法启动本地工作台，请检查应用安装。" },
        });
        return;
    }
    _handoffPending[identifier] = @{ @"op": op, @"reply": [reply copy] };
    [frame appendBytes:"\n" length:1];
    NSTask *task = _task;
    dispatch_async(_writer, ^{
        NSPipe *input = task.standardInput;
        if (![input.fileHandleForWriting writeData:frame error:NULL]) {
            dispatch_async(dispatch_get_main_queue(), ^{ [self disconnected:task]; });
            if (task.running) [task terminate];
        }
    });
}

- (void)sendCompanionReportRead:(NSDictionary *)request reply:(void (^)(NSDictionary *))reply {
    NSString *identifier = [request[@"requestId"] isKindOfClass:NSString.class] ? request[@"requestId"] : nil;
    NSString *reportRef = [request[@"reportRef"] isKindOfClass:NSString.class] ? request[@"reportRef"] : nil;
    if (!identifier.length || !ValidWorkReportToken(reportRef, @"rr_")) {
        if (reply) reply(@{
            @"type": @"companionReportReadResult", @"requestId": identifier ?: @"", @"ok": @NO,
            @"error": @{ @"code": @"INVALID_REQUEST", @"message": @"汇报读取请求格式无效。" },
        });
        return;
    }
    if (_reportPending[identifier]) return;
    NSDictionary *command = @{
        @"type": @"companionReportRead",
        @"requestId": identifier,
        @"reportRef": reportRef,
    };
    NSMutableData *frame = [[NSJSONSerialization dataWithJSONObject:command options:0 error:NULL] mutableCopy];
    if (!frame || frame.length > CHONKYFISH_WORK_REPORT_MAX_EVENT_BYTES) {
        if (reply) reply(@{
            @"type": @"companionReportReadResult", @"requestId": identifier, @"ok": @NO,
            @"error": @{ @"code": @"FRAME_TOO_LARGE", @"message": @"汇报读取请求过大。" },
        });
        return;
    }
    if (!_task && ![self launch]) {
        if (reply) reply(@{
            @"type": @"companionReportReadResult", @"requestId": identifier, @"ok": @NO,
            @"error": @{ @"code": @"WORK_UNAVAILABLE", @"message": @"无法启动本地工作台，请检查应用安装。" },
        });
        return;
    }
    _reportPending[identifier] = [reply copy];
    [frame appendBytes:"\n" length:1];
    NSTask *task = _task;
    dispatch_async(_writer, ^{
        NSPipe *input = task.standardInput;
        if (![input.fileHandleForWriting writeData:frame error:NULL]) {
            dispatch_async(dispatch_get_main_queue(), ^{ [self disconnected:task]; });
            if (task.running) [task terminate];
        }
    });
}

- (void)send:(NSDictionary *)command {
    NSString *identifier = command[@"requestId"];
    if ([_pending containsObject:identifier]) return;
    NSMutableData *frame = [[NSJSONSerialization dataWithJSONObject:command options:NSJSONWritingWithoutEscapingSlashes error:NULL] mutableCopy];
    if (!frame || frame.length > CHONKYFISH_WORK_MAX_REQUEST_BYTES) {
        [self fail:identifier reason:@"请求过长，请缩短后重试。"];
        return;
    }
    if (!_task && ![self launch]) {
        [self fail:identifier reason:@"无法启动本地工作台，请检查应用安装。"];
        return;
    }
    [_pending addObject:identifier];
    [frame appendBytes:"\n" length:1];
    NSTask *task = _task;
    dispatch_async(_writer, ^{
        NSPipe *input = task.standardInput;
        if (![input.fileHandleForWriting writeData:frame error:NULL]) {
            dispatch_async(dispatch_get_main_queue(), ^{ [self disconnected:task]; });
            if (task.running) [task terminate];
        }
    });
}

- (void)stop {
    _reply = nil;
    _notice = nil;
    _companionReportEvent = nil;
    _browserRequest = nil;
    _browserCancel = nil;
    [_pending removeAllObjects];
    [self failAllHandoffs:@"工作台已关闭，未能完成请求。"];
    [self failAllReportReads:@"工作台已关闭，未能完成请求。"];
    NSTask *task = _task;
    _task = nil;
    if (!task) return;
    dispatch_semaphore_t ended = _ended;
    // Closing after queued writes is the worker's ordered shutdown signal.
    dispatch_async(_writer, ^{
        NSPipe *pipe = task.standardInput;
        [pipe.fileHandleForWriting closeAndReturnError:NULL];
    });
    dispatch_group_async(ClosingHosts(), dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        if (dispatch_semaphore_wait(ended, dispatch_time(DISPATCH_TIME_NOW, CHONKYFISH_SHUTDOWN_TIMEOUT_MS * NSEC_PER_MSEC))) {
            if (task.running) [task terminate];
        }
    });
}

+ (void)waitForShutdown {
    dispatch_group_wait(ClosingHosts(), DISPATCH_TIME_FOREVER);
}

@end
