#import "PetHostProcess.h"
#import "PetPowerGuard.h"
#import "PetBuildConfig.h"
#import <fcntl.h>
#import <signal.h>

NSNotificationName const ChonkyFishHostReadyNotification = @"ChonkyFishHostReadyNotification";
NSNotificationName const ChonkyFishHostStoppedNotification = @"ChonkyFishHostStoppedNotification";
NSNotificationName const ChonkyFishPluginResultNotification = @"ChonkyFishPluginResultNotification";
NSNotificationName const ChonkyFishLocaleChangedNotification = @"ChonkyFishLocaleChangedNotification";

static NSDictionary *ReadObject(NSString *line, NSString *prefix) {
    NSData *payload = [[line substringFromIndex:prefix.length] dataUsingEncoding:NSUTF8StringEncoding];
    id object = [NSJSONSerialization JSONObjectWithData:payload options:0 error:NULL];
    return [object isKindOfClass:NSDictionary.class] ? object : nil;
}

static BOOL SendCommand(NSTask *task, NSDictionary *command) {
    if (!task.running) return NO;
    NSMutableData *frame = [[NSJSONSerialization dataWithJSONObject:command options:0 error:NULL] mutableCopy];
    if (!frame) return NO;
    [frame appendBytes:"\n" length:1];
    NSPipe *pipe = task.standardInput;
    return [pipe.fileHandleForWriting writeData:frame error:NULL];
}

static BOOL ValidHandoffId(id value) {
    if (![value isKindOfClass:NSString.class] || ![value length] || [value length] > 128) return NO;
    static NSCharacterSet *invalid;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        invalid = [NSCharacterSet characterSetWithCharactersInString:
            @"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.:-"].invertedSet;
    });
    return [value rangeOfCharacterFromSet:invalid].location == NSNotFound;
}

static BOOL IsPluginEnabledInCatalog(NSDictionary *catalog, NSString *identifier) {
    for (id item in catalog[@"plugins"]) {
        if ([item isKindOfClass:NSDictionary.class] && [item[@"id"] isEqual:identifier]) {
            return item[@"enabled"] == (__bridge id)kCFBooleanTrue;
        }
    }
    return NO;
}

static NSDictionary *CatalogPluginEntry(NSDictionary *catalog, NSString *identifier) {
    for (id item in catalog[@"plugins"]) {
        if ([item isKindOfClass:NSDictionary.class] && [item[@"id"] isEqual:identifier]) {
            return item;
        }
    }
    return nil;
}

static BOOL ValidScheduledTaskId(id value) {
    if (![value isKindOfClass:NSString.class] || ![value length] || [value length] > CHONKYFISH_SCHEDULED_TASKS_MAX_REQUEST_ID) return NO;
    static NSCharacterSet *invalid;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        invalid = [NSCharacterSet characterSetWithCharactersInString:
            @"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.:-"].invertedSet;
    });
    return [value rangeOfCharacterFromSet:invalid].location == NSNotFound;
}

static NSDictionary *ScheduledTaskFailure(id requestId, NSString *code, NSString *message) {
    return @{
        @"requestId": [requestId isKindOfClass:NSString.class] ? requestId : NSNull.null,
        @"ok": @NO,
        @"error": @{ @"code": code, @"message": message },
    };
}

static NSDictionary *HandoffFailure(NSString *requestId, NSString *code, NSString *message) {
    return @{
        @"type": @"work.handoff.result",
        @"requestId": requestId ?: @"",
        @"ok": @NO,
        @"error": @{ @"code": code, @"message": message },
    };
}

static BOOL ValidReportToken(id value, NSString *prefix) {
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

static BOOL ValidReportEventObject(NSDictionary *event) {
    if (![event isKindOfClass:NSDictionary.class] || event.count != 7) return NO;
    NSSet *allowedKeys = [NSSet setWithArray:@[@"type", @"reportRef", @"sessionKey", @"turnKey", @"itemKey", @"eventKind", @"version"]];
    for (id key in event) {
        if (![allowedKeys containsObject:key]) return NO;
    }
    NSString *type = event[@"type"];
    if (![type isEqual:@"companionReportEvent"] && ![type isEqual:@"work.report.event"]) return NO;
    if (!ValidReportToken(event[@"reportRef"], @"rr_") ||
        !ValidReportToken(event[@"sessionKey"], @"sk_") ||
        !ValidReportToken(event[@"turnKey"], @"tk_") ||
        !ValidReportToken(event[@"itemKey"], @"ik_")) return NO;
    if (![event[@"eventKind"] isKindOfClass:NSString.class] ||
        ![CHONKYFISH_WORK_REPORT_KINDS containsObject:event[@"eventKind"]]) return NO;
    id version = event[@"version"];
    if (![version isKindOfClass:NSNumber.class] || version == (__bridge id)kCFBooleanTrue || version == (__bridge id)kCFBooleanFalse ||
        CFGetTypeID((__bridge CFTypeRef)version) != CFNumberGetTypeID() ||
        CFNumberIsFloatType((__bridge CFNumberRef)version) || [version longLongValue] < 1) return NO;
    return YES;
}

static NSDictionary *ReportReadFailure(NSString *requestId, NSString *code, NSString *message) {
    return @{
        @"type": @"work.report.read.result",
        @"requestId": requestId ?: @"",
        @"ok": @NO,
        @"error": @{ @"code": code, @"message": message },
    };
}

static NSSet<NSString *> *ActivePlugins(NSDictionary *catalog) {
    NSDictionary *factories = CHONKYFISH_NATIVE_FACTORIES;
    NSMutableSet *active = [NSMutableSet set];
    for (NSDictionary *row in catalog[@"plugins"]) {
        if (![row isKindOfClass:NSDictionary.class] || ![row[@"id"] isKindOfClass:NSString.class]) continue;
        NSString *identifier = row[@"id"];
        NSArray *binding = factories[identifier];
        if (![catalog[@"active"] containsObject:identifier]) continue;
        if (!binding && row[@"native"]) continue;
        if (binding && (![binding[0] isEqual:row[@"native"]] || ![binding[1] isEqual:row[@"version"]])) continue;
        [active addObject:identifier];
    }
    // The JS catalog predates native version checks. Removing one mismatched
    // factory can also invalidate its owner and transitive dependents.
    NSUInteger previous;
    do {
        previous = active.count;
        for (NSString *identifier in active.allObjects) {
            NSArray *binding = factories[identifier];
            for (NSString *dependency in binding[2]) {
                if ([active containsObject:dependency]) continue;
                [active removeObject:identifier];
                break;
            }
        }
    } while (active.count != previous);
    return active;
}

@implementation PetHostProcess {
    dispatch_queue_t _lifecycleQueue;
    NSObject *_stateLock;
    NSTask *_task;
    dispatch_semaphore_t _ended;
    NSInteger _port;
    NSMutableData *_stdoutBuffer;
    NSDictionary *_catalog;
    NSSet<NSString *> *_active;
    BOOL _changePending;
    BOOL _shuttingDown;
    NSString *_currentLocale;
    NSString *_availabilityID;
    void (^_whenAvailable)(void);
    void (^_scheduledWorkHandler)(NSDictionary *request, void (^reply)(NSDictionary *result));
    void (^_workHandoffHandler)(NSDictionary *request, void (^reply)(NSDictionary *result));
    void (^_workReportReadHandler)(NSDictionary *request, void (^reply)(NSDictionary *result));
    NSMutableDictionary<NSString *, void (^)(NSDictionary *)> *_scheduledTaskReplies;
}

+ (NSString *)productRoot {
    NSDictionary *env = NSProcessInfo.processInfo.environment;
    NSString *override = [env[@"CHONKYFISH_DESKTOP_HOME"] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (override.length) return override;
    NSString *home = env[@"HOME"];
    return [(home.length ? home : NSHomeDirectory()) stringByAppendingPathComponent:@CHONKYFISH_PRODUCT_DIR];
}

+ (instancetype)shared {
    static PetHostProcess *host;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        host = [[PetHostProcess alloc] init];
    });
    return host;
}

- (instancetype)init {
    self = [super init];
    if (self) {
        _lifecycleQueue = dispatch_queue_create("local.chonkyfish.pet.host-process", DISPATCH_QUEUE_SERIAL);
        _stateLock = [NSObject new];
        _stdoutBuffer = [NSMutableData data];
        _scheduledTaskReplies = [NSMutableDictionary dictionary];
        _currentLocale = @"zh-CN";
    }
    return self;
}

- (void)post:(NSNotificationName)name task:(NSTask *)task info:(NSDictionary *)info {
    dispatch_async(dispatch_get_main_queue(), ^{
        @synchronized (self->_stateLock) {
            // Deliver teardown before any later host's ready notification, even on an immediate retry.
            if (self->_shuttingDown || (task && self->_task != task)) return;
        }
        [[NSNotificationCenter defaultCenter] postNotificationName:name object:self userInfo:info];
    });
}

// Split complete byte frames before decoding. A UTF-8 plugin title may span pipe reads.
- (void)consume:(NSData *)chunk task:(NSTask *)task ready:(dispatch_semaphore_t)ready {
    @synchronized (_stateLock) {
        if (_task != task || _shuttingDown) return;
        [_stdoutBuffer appendData:chunk];
        NSData *newline = [NSData dataWithBytes:"\n" length:1];
        while (_stdoutBuffer.length) {
            NSRange nl = [_stdoutBuffer rangeOfData:newline options:0 range:NSMakeRange(0, _stdoutBuffer.length)];
            if (nl.location == NSNotFound) break;
            NSString *line = [[NSString alloc] initWithBytes:_stdoutBuffer.bytes length:nl.location encoding:NSUTF8StringEncoding];
            [_stdoutBuffer replaceBytesInRange:NSMakeRange(0, NSMaxRange(nl)) withBytes:NULL length:0];
            if ([line hasPrefix:@"PLUGINS="]) {
                NSDictionary *catalog = ReadObject(line, @"PLUGINS=");
                if (![catalog[@"active"] isKindOfClass:NSArray.class] ||
                    ![catalog[@"revision"] isKindOfClass:NSString.class] ||
                    ![catalog[@"plugins"] isKindOfClass:NSArray.class]) continue;
                _catalog = catalog;
                // Only the launch handshake activates native factories. Later snapshots are pending changes.
                if (!_port) _active = ActivePlugins(catalog);
            } else if ([line hasPrefix:@"PORT="] && _active && !_port) {
                NSString *value = [line substringFromIndex:@"PORT=".length];
                NSInteger port = value.integerValue;
                if (port < 1 || port > UINT16_MAX || ![value isEqual:@(port).stringValue]) continue;
                _port = port;
                [self post:ChonkyFishHostReadyNotification task:task info:@{@"port": @(port)}];
                dispatch_semaphore_signal(ready);
            } else if ([line hasPrefix:@"PREF:preventIdleSleep="] && _port && [_active containsObject:@CHONKYFISH_PLUGIN_PREFERENCES]) {
                [PetPowerGuard.shared setPreventIdleSleep:[[line substringFromIndex:@"PREF:preventIdleSleep=".length] boolValue]];
            } else if ([line hasPrefix:@"PREF:locale="]) {
                NSString *loc = [line substringFromIndex:@"PREF:locale=".length];
                if ([loc isEqual:@"zh-CN"] || [loc isEqual:@"en"]) {
                    if (![_currentLocale isEqual:loc]) {
                        _currentLocale = [loc copy];
                        [self post:ChonkyFishLocaleChangedNotification task:task info:@{@"locale": _currentLocale, @"source": @"companion"}];
                    }
                }
            } else if ([line hasPrefix:@"PET_AVAILABILITY="] && _availabilityID) {
                NSDictionary *answer = ReadObject(line, @"PET_AVAILABILITY=");
                if (![_availabilityID isEqual:answer[@"requestId"]]) continue;
                void (^show)(void) = _whenAvailable;
                _availabilityID = nil;
                _whenAvailable = nil;
                if (answer.count == 2 && answer[@"available"] == (__bridge id)kCFBooleanTrue) {
                    dispatch_async(dispatch_get_main_queue(), ^{
                        @synchronized (self->_stateLock) {
                            if (self->_task != task || self->_shuttingDown) return;
                        }
                        show();
                    });
                }
            } else if ([line hasPrefix:@"SCHEDULED_WORK="]) {
                if (nl.location > CHONKYFISH_SCHEDULED_TASKS_MAX_BYTES + @"SCHEDULED_WORK=".length) continue;
                NSDictionary *request = ReadObject(line, @"SCHEDULED_WORK=");
                NSString *identifier = request[@"requestId"];
                if (!ValidHandoffId(identifier) || request.count != 4 || ![request[@"type"] isEqual:@"scheduledWork"] ||
                    ![request[@"args"] isKindOfClass:NSDictionary.class] || ![CHONKYFISH_SCHEDULED_WORK_OPS containsObject:request[@"op"]]) continue;
                dispatch_async(dispatch_get_main_queue(), ^{
                    void (^handler)(NSDictionary *, void (^)(NSDictionary *));
                    @synchronized (self->_stateLock) {
                        if (self->_task != task || self->_shuttingDown) return;
                        BOOL allowed = [self isScheduledTasksAuthorizedLocked] &&
                            [self->_active containsObject:@CHONKYFISH_PLUGIN_WORK] &&
                            IsPluginEnabledInCatalog(self->_catalog, @CHONKYFISH_PLUGIN_WORK);
                        if ([request[@"op"] isEqual:@"delegate"]) allowed = allowed &&
                            [self->_active containsObject:@CHONKYFISH_PLUGIN_WORK_HANDOFF] &&
                            IsPluginEnabledInCatalog(self->_catalog, @CHONKYFISH_PLUGIN_WORK_HANDOFF);
                        handler = allowed ? self->_scheduledWorkHandler : nil;
                        if (!handler) {
                            SendCommand(task, @{@"type":@"scheduledWorkResult", @"requestId":identifier, @"ok":@NO, @"code":@"DISABLED"});
                            return;
                        }
                    }
                    handler(request, ^(NSDictionary *result) {
                        @synchronized (self->_stateLock) {
                            if (self->_task == task && !self->_shuttingDown && [result[@"type"] isEqual:@"scheduledWorkResult"] &&
                                [result[@"requestId"] isEqual:identifier]) SendCommand(task, result);
                        }
                    });
                });
            } else if ([line hasPrefix:@"WORK_HANDOFF="]) {
                NSUInteger payloadBytes = nl.location - @"WORK_HANDOFF=".length;
                NSDictionary *request = payloadBytes <= CHONKYFISH_WORK_HANDOFF_MAX_FRAME_BYTES
                    ? ReadObject(line, @"WORK_HANDOFF=")
                    : nil;
                NSString *requestId = [request[@"requestId"] isKindOfClass:NSString.class] ? request[@"requestId"] : nil;
                if (!ValidHandoffId(requestId)) continue;
                BOOL allowed = _port &&
                    [_active containsObject:@CHONKYFISH_PLUGIN_WORK_HANDOFF] &&
                    [_active containsObject:@CHONKYFISH_PLUGIN_WORK] &&
                    [_active containsObject:@CHONKYFISH_PLUGIN_CHAT] &&
                    IsPluginEnabledInCatalog(_catalog, @CHONKYFISH_PLUGIN_WORK_HANDOFF);
                NSSet *allowedKeys = [NSSet setWithArray:@[@"requestId", @"op", @"args", @"origin"]];
                BOOL validShape = request != nil &&
                    [request[@"op"] isKindOfClass:NSString.class] &&
                    [CHONKYFISH_WORK_HANDOFF_OPS containsObject:request[@"op"]] &&
                    [request[@"args"] isKindOfClass:NSDictionary.class] &&
                    (!request[@"origin"] || [request[@"origin"] isKindOfClass:NSDictionary.class]);
                if (validShape) {
                    for (id key in request) {
                        if (![allowedKeys containsObject:key]) { validShape = NO; break; }
                    }
                }
                void (^handler)(NSDictionary *, void (^)(NSDictionary *)) = _workHandoffHandler;
                if (!allowed) {
                    SendCommand(task, HandoffFailure(requestId, @"HANDOFF_DISABLED", @"桌宠访问工作台未授权或已停用。"));
                } else if (!validShape) {
                    SendCommand(task, HandoffFailure(requestId, @"INVALID_REQUEST", @"工作台转交请求格式无效。"));
                } else if (!handler) {
                    SendCommand(task, HandoffFailure(requestId, @"WORK_UNAVAILABLE", @"工作台桥接尚未就绪。"));
                } else {
                    dispatch_async(dispatch_get_main_queue(), ^{
                        @synchronized (self->_stateLock) {
                            if (self->_task != task || self->_shuttingDown) return;
                        }
                        handler(request, ^(NSDictionary *result) {
                            if (![result isKindOfClass:NSDictionary.class]) return;
                            @synchronized (self->_stateLock) {
                                if (self->_task != task || self->_shuttingDown) return;
                                SendCommand(task, result);
                            }
                        });
                    });
                }
            } else if ([line hasPrefix:@"WORK_REPORT_READ="]) {
                NSUInteger payloadBytes = nl.location - @"WORK_REPORT_READ=".length;
                NSDictionary *request = payloadBytes <= CHONKYFISH_WORK_REPORT_MAX_EVENT_BYTES
                    ? ReadObject(line, @"WORK_REPORT_READ=")
                    : nil;
                NSString *requestId = [request[@"requestId"] isKindOfClass:NSString.class] ? request[@"requestId"] : nil;
                if (!ValidHandoffId(requestId)) continue;
                BOOL allowed = _port &&
                    [_active containsObject:@CHONKYFISH_PLUGIN_WORK_HANDOFF_REPORT] &&
                    [_active containsObject:@CHONKYFISH_PLUGIN_WORK_HANDOFF] &&
                    [_active containsObject:@CHONKYFISH_PLUGIN_WORK] &&
                    [_active containsObject:@CHONKYFISH_PLUGIN_CHAT] &&
                    IsPluginEnabledInCatalog(_catalog, @CHONKYFISH_PLUGIN_WORK_HANDOFF_REPORT) &&
                    IsPluginEnabledInCatalog(_catalog, @CHONKYFISH_PLUGIN_WORK_HANDOFF);
                BOOL validShape = request != nil && request.count == 2 && ValidReportToken(request[@"reportRef"], @"rr_");
                void (^handler)(NSDictionary *, void (^)(NSDictionary *)) = _workReportReadHandler;
                if (!allowed) {
                    SendCommand(task, ReportReadFailure(requestId, @"REPORT_DISABLED", @"工作结果主动汇报未授权或已停用。"));
                } else if (!validShape) {
                    SendCommand(task, ReportReadFailure(requestId, @"INVALID_REQUEST", @"汇报读取请求格式无效。"));
                } else if (!handler) {
                    SendCommand(task, ReportReadFailure(requestId, @"WORK_UNAVAILABLE", @"工作台桥接尚未就绪。"));
                } else {
                    dispatch_async(dispatch_get_main_queue(), ^{
                        @synchronized (self->_stateLock) {
                            if (self->_task != task || self->_shuttingDown) return;
                        }
                        handler(request, ^(NSDictionary *result) {
                            if (![result isKindOfClass:NSDictionary.class]) return;
                            @synchronized (self->_stateLock) {
                                if (self->_task != task || self->_shuttingDown) return;
                                SendCommand(task, result);
                            }
                        });
                    });
                }
            } else if ([line hasPrefix:@CHONKYFISH_SCHEDULED_TASKS_REPLY "="]) {
                NSDictionary *result = ReadObject(line, @CHONKYFISH_SCHEDULED_TASKS_REPLY "=");
                NSString *requestId = [result[@"requestId"] isKindOfClass:NSString.class] ? result[@"requestId"] : nil;
                void (^reply)(NSDictionary *) = requestId ? _scheduledTaskReplies[requestId] : nil;
                if (!reply) continue;
                [_scheduledTaskReplies removeObjectForKey:requestId];
                dispatch_async(dispatch_get_main_queue(), ^{
                    reply(result);
                });
            } else if ([line hasPrefix:@"PLUGIN_RESULT="] && _changePending) {
                _changePending = NO;
                NSDictionary *result = ReadObject(line, @"PLUGIN_RESULT=");
                [self post:ChonkyFishPluginResultNotification task:task info:result ?: @{@"ok":@NO}];
            }
        }
    }
}

- (NSInteger)ensureRunningOnLifecycleQueue {
    @synchronized (_stateLock) {
        if (_shuttingDown) return 0;
        if (_task) return _task.running ? _port : 0;
    }
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:@CHONKYFISH_NODE];
#ifdef CHONKYFISH_NODE_COMPILE_CACHE_PRELOAD
    task.arguments = @[@"--import", @CHONKYFISH_NODE_COMPILE_CACHE_PRELOAD, @CHONKYFISH_PAGE_SERVER];
#else
    task.arguments = @[@CHONKYFISH_PAGE_SERVER];
#endif
    NSMutableDictionary *environment = [NSProcessInfo.processInfo.environment mutableCopy];
    environment[@"CHONKYFISH_DESKTOP_HOME"] = PetHostProcess.productRoot;
    environment[@"CHONKYFISH_DESKTOP_PARENT"] = @"1";
    NSString *systemLocale = environment[@"CHONKYFISH_SYSTEM_LOCALE"] ?: NSLocale.preferredLanguages.firstObject;
    if (systemLocale.length) environment[@"CHONKYFISH_SYSTEM_LOCALE"] = systemLocale;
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
    task.environment = environment;
    NSPipe *output = [NSPipe pipe];
    NSPipe *input = [NSPipe pipe];
    task.standardOutput = output;
    task.standardInput = input;
    fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1);

    dispatch_semaphore_t ready = dispatch_semaphore_create(0);
    dispatch_semaphore_t ended = dispatch_semaphore_create(0);
    __weak NSTask *weakTask = task;
    __weak PetHostProcess *weakSelf = self;
    output.fileHandleForReading.readabilityHandler = ^(NSFileHandle *handle) {
        NSData *data = handle.availableData;
        if (data.length) [weakSelf consume:data task:weakTask ready:ready];
        else handle.readabilityHandler = nil;
    };
    task.terminationHandler = ^(NSTask *stopped) {
        output.fileHandleForReading.readabilityHandler = nil;
        PetHostProcess *host = weakSelf;
        if (host) {
            @synchronized (host->_stateLock) {
                if (host->_task == stopped) {
                    host->_task = nil;
                    host->_port = 0;
                    host->_active = nil;
                    host->_catalog = nil;
                    host->_availabilityID = nil;
                    host->_whenAvailable = nil;
                    host->_scheduledWorkHandler = nil;
                    host->_workHandoffHandler = nil;
                    host->_workReportReadHandler = nil;
                    NSArray *pendingReplies = host->_scheduledTaskReplies.allValues;
                    [host->_scheduledTaskReplies removeAllObjects];
                    if (pendingReplies.count) {
                        NSDictionary *cancelled = ScheduledTaskFailure(nil, @"CANCELLED", @"宿主连接已断开。");
                        dispatch_async(dispatch_get_main_queue(), ^{
                            for (void (^pending)(NSDictionary *) in pendingReplies) pending(cancelled);
                        });
                    }
                    [PetPowerGuard.shared releaseAssertion];
                    [host post:ChonkyFishHostStoppedNotification task:nil info:@{@"pending":@(host->_changePending)}];
                    host->_changePending = NO;
                }
            }
        }
        dispatch_semaphore_signal(ended);
        dispatch_semaphore_signal(ready);
    };

    @synchronized (_stateLock) {
        if (_shuttingDown || ![task launchAndReturnError:NULL]) {
            output.fileHandleForReading.readabilityHandler = nil;
            return 0;
        }
        [_stdoutBuffer setLength:0];
        _catalog = nil;
        _active = nil;
        _port = 0;
        _ended = ended;
        _task = task;
    }
    if (dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, CHONKYFISH_STARTUP_TIMEOUT_MS * NSEC_PER_MSEC))) {
        if (task.running) [task terminate];
        return 0;
    }
    return [self currentPort];
}

- (NSInteger)currentPort {
    @synchronized (_stateLock) {
        return !_shuttingDown && _task.running ? _port : 0;
    }
}

- (void)startInBackground {
    dispatch_async(_lifecycleQueue, ^{ [self ensureRunningOnLifecycleQueue]; });
}

- (void)prepareWithCompletion:(void (^)(NSInteger))completion {
    dispatch_async(_lifecycleQueue, ^{
        NSInteger port = [self ensureRunningOnLifecycleQueue];
        dispatch_async(dispatch_get_main_queue(), ^{
            @synchronized (self->_stateLock) {
                if (self->_shuttingDown) return;
            }
            completion(port);
        });
    });
}

- (NSInteger)ensureRunningPort {
    __block NSInteger port = 0;
    dispatch_sync(_lifecycleQueue, ^{ port = [self ensureRunningOnLifecycleQueue]; });
    return port;
}

- (BOOL)isPluginActive:(NSString *)identifier {
    @synchronized (_stateLock) {
        return [self currentPort] && [_active containsObject:identifier];
    }
}

- (NSString *)currentLocale {
    @synchronized (_stateLock) {
        return _currentLocale ?: @"zh-CN";
    }
}

- (BOOL)isEnglish {
    return [[self currentLocale] isEqual:@"en"];
}

- (void)updateLocale:(NSString *)locale source:(NSString *)source {
    if (![locale isEqual:@"zh-CN"] && ![locale isEqual:@"en"]) return;
    BOOL changed = NO;
    @synchronized (_stateLock) {
        if (![_currentLocale isEqual:locale]) {
            _currentLocale = [locale copy];
            changed = YES;
        }
    }
    if (changed) {
        [self post:ChonkyFishLocaleChangedNotification task:nil info:@{@"locale": locale, @"source": source ?: @""}];
    }
}

// Query only a one-bit quiet/busy decision. The request ID is independent of all work IDs.
- (void)ifPetAvailable:(void (^)(void))show {
    NSString *token = NSUUID.UUID.UUIDString;
    @synchronized (_stateLock) {
        if (_availabilityID || ![self isPluginActive:@CHONKYFISH_PLUGIN_WORK_NOTICE]) return;
        if (!SendCommand(_task, @{@"type":@"pet.availability", @"requestId":token})) return;
        _availabilityID = token;
        _whenAvailable = [show copy];
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, CHONKYFISH_WORK_AVAILABILITY_TIMEOUT_MS * NSEC_PER_MSEC),
                   dispatch_get_main_queue(), ^{
        @synchronized (self->_stateLock) {
            if (![self->_availabilityID isEqual:token]) return;
            self->_availabilityID = nil;
            self->_whenAvailable = nil;
        }
    });
}

- (void)setScheduledWorkHandler:(nullable void (^)(NSDictionary *request, void (^reply)(NSDictionary *result)))handler {
    @synchronized (_stateLock) {
        _scheduledWorkHandler = [handler copy];
        if (handler && [self isScheduledTasksAuthorizedLocked]) SendCommand(_task, @{@"type":@"scheduledWorkReady"});
    }
}

- (void)setWorkHandoffHandler:(nullable void (^)(NSDictionary *request, void (^reply)(NSDictionary *result)))handler {
    @synchronized (_stateLock) {
        _workHandoffHandler = [handler copy];
    }
}

- (void)setWorkReportReadHandler:(nullable void (^)(NSDictionary *request, void (^reply)(NSDictionary *result)))handler {
    @synchronized (_stateLock) {
        _workReportReadHandler = [handler copy];
    }
}

- (void)forwardWorkReportEvent:(NSDictionary *)event {
    if (!ValidReportEventObject(event)) return;
    NSDictionary *frame = @{
        @"type": @"work.report.event",
        @"reportRef": event[@"reportRef"],
        @"sessionKey": event[@"sessionKey"],
        @"turnKey": event[@"turnKey"],
        @"itemKey": event[@"itemKey"],
        @"eventKind": event[@"eventKind"],
        @"version": event[@"version"],
    };
    NSData *encoded = [NSJSONSerialization dataWithJSONObject:frame options:0 error:NULL];
    if (!encoded || encoded.length > CHONKYFISH_WORK_REPORT_MAX_EVENT_BYTES) return;
    @synchronized (_stateLock) {
        if (_shuttingDown || !_task.running || !_port) return;
        if (![_active containsObject:@CHONKYFISH_PLUGIN_WORK_HANDOFF_REPORT] ||
            ![_active containsObject:@CHONKYFISH_PLUGIN_WORK_HANDOFF] ||
            ![_active containsObject:@CHONKYFISH_PLUGIN_WORK] ||
            ![_active containsObject:@CHONKYFISH_PLUGIN_CHAT] ||
            !IsPluginEnabledInCatalog(_catalog, @CHONKYFISH_PLUGIN_WORK_HANDOFF_REPORT) ||
            !IsPluginEnabledInCatalog(_catalog, @CHONKYFISH_PLUGIN_WORK_HANDOFF)) return;
        SendCommand(_task, frame);
    }
}

- (NSDictionary *)plugin:(NSString *)identifier revision:(NSString *)revision {
    @synchronized (_stateLock) {
        if (![self currentPort] || _changePending || ![_catalog[@"revision"] isEqual:revision]) return nil;
        for (id plugin in _catalog[@"plugins"]) {
            if ([plugin isKindOfClass:NSDictionary.class] && [plugin[@"id"] isEqual:identifier]) return plugin;
        }
        return nil;
    }
}

// Only use the catalog received from our child. Include transitive dependencies selected for next launch.
- (NSArray<NSDictionary *> *)dependentsOf:(NSString *)identifier revision:(NSString *)revision {
    @synchronized (_stateLock) {
        if (![self plugin:identifier revision:revision]) return @[];
        NSMutableArray<NSString *> *queue = [NSMutableArray arrayWithObject:identifier];
        NSMutableArray *affected = [NSMutableArray array];
        for (NSUInteger index = 0; index < queue.count; index++) {
            for (NSDictionary *row in _catalog[@"plugins"]) {
                if (![row isKindOfClass:NSDictionary.class] || ![row[@"enabled"] isEqual:@YES] ||
                    ![row[@"id"] isKindOfClass:NSString.class] || [queue containsObject:row[@"id"]] ||
                    ![row[@"requires"] isKindOfClass:NSArray.class] || ![row[@"requires"] containsObject:queue[index]]) continue;
                [queue addObject:row[@"id"]];
                [affected addObject:row];
            }
        }
        return affected;
    }
}

- (BOOL)requestPlugin:(NSString *)identifier enabled:(BOOL)enabled revision:(NSString *)revision {
    @synchronized (_stateLock) {
        if (![self plugin:identifier revision:revision]) return NO;
        _changePending = SendCommand(_task, @{@"type":@"plugins.set", @"id":identifier,
                                              @"enabled":@(enabled), @"revision":revision});
        return _changePending;
    }
}

- (BOOL)isScheduledTasksAuthorizedLocked {
    if (_shuttingDown || !_task.running || !_port) return NO;
    if (![_active containsObject:@CHONKYFISH_PLUGIN_SCHEDULED_TASKS] ||
        ![_active containsObject:@"companion.schedule"]) return NO;
    NSDictionary *manager = CatalogPluginEntry(_catalog, @CHONKYFISH_PLUGIN_SCHEDULED_TASKS);
    NSDictionary *schedule = CatalogPluginEntry(_catalog, @"companion.schedule");
    NSArray *perms = [manager[@"permissions"] isKindOfClass:NSArray.class] ? manager[@"permissions"] : nil;
    return manager[@"enabled"] == (__bridge id)kCFBooleanTrue &&
        [manager[@"status"] isEqual:@"active"] &&
        [perms containsObject:@"schedule.manage"] &&
        schedule[@"enabled"] == (__bridge id)kCFBooleanTrue &&
        [schedule[@"status"] isEqual:@"active"];
}

- (BOOL)isScheduledTasksAuthorized {
    @synchronized (_stateLock) {
        return [self isScheduledTasksAuthorizedLocked];
    }
}

- (void)requestScheduledTask:(NSDictionary *)request reply:(void (^)(NSDictionary *))reply {
    if (!reply) return;
    void (^fail)(id, NSString *, NSString *) = ^(id requestId, NSString *code, NSString *message) {
        NSDictionary *payload = ScheduledTaskFailure(requestId, code, message);
        dispatch_async(dispatch_get_main_queue(), ^{ reply(payload); });
    };
    if (![request isKindOfClass:NSDictionary.class]) {
        fail(nil, @"VALIDATION", @"定时任务请求格式无效。");
        return;
    }
    id rawId = request[@"requestId"];
    if (!ValidScheduledTaskId(rawId)) {
        fail(nil, @"VALIDATION", @"请求编号无效。");
        return;
    }
    NSString *requestId = (NSString *)rawId;
    if (request.count != 4) {
        fail(requestId, @"VALIDATION", @"定时任务请求字段不完整。");
        return;
    }
    NSSet *allowedKeys = [NSSet setWithArray:@[@"type", @"requestId", @"revision", @"input"]];
    for (id key in request) {
        if (![allowedKeys containsObject:key]) {
            fail(requestId, @"VALIDATION", @"定时任务请求包含未允许字段。");
            return;
        }
    }
    if (![request[@"type"] isEqual:@CHONKYFISH_SCHEDULED_TASKS_COMMAND]) {
        fail(requestId, @"VALIDATION", @"不支持的控制命令。");
        return;
    }
    id revision = request[@"revision"];
    id input = request[@"input"];
    if (![revision isKindOfClass:NSString.class] || ![revision length] || ![input isKindOfClass:NSDictionary.class]) {
        fail(requestId, @"VALIDATION", @"定时任务参数无效。");
        return;
    }
    id action = input[@"action"];
    if (![action isKindOfClass:NSString.class] || ![CHONKYFISH_SCHEDULED_TASKS_ACTIONS containsObject:action]) {
        fail(requestId, @"VALIDATION", @"不支持的定时任务操作。");
        return;
    }
    NSDictionary *frame = @{
        @"type": @CHONKYFISH_SCHEDULED_TASKS_COMMAND,
        @"requestId": requestId,
        @"revision": revision,
        @"input": input,
    };
    if (![NSJSONSerialization isValidJSONObject:frame]) {
        fail(requestId, @"VALIDATION", @"定时任务请求无法序列化。");
        return;
    }
    NSData *encoded = [NSJSONSerialization dataWithJSONObject:frame options:0 error:NULL];
    if (!encoded || encoded.length > CHONKYFISH_SCHEDULED_TASKS_MAX_BYTES) {
        fail(requestId, @"VALIDATION", @"定时任务请求超过大小限制。");
        return;
    }
    if ([encoded rangeOfData:[NSData dataWithBytes:"\n" length:1] options:0 range:NSMakeRange(0, encoded.length)].location != NSNotFound ||
        [encoded rangeOfData:[NSData dataWithBytes:"\r" length:1] options:0 range:NSMakeRange(0, encoded.length)].location != NSNotFound) {
        fail(requestId, @"VALIDATION", @"定时任务请求包含非法换行。");
        return;
    }
    @synchronized (_stateLock) {
        if (![self isScheduledTasksAuthorizedLocked]) {
            fail(requestId, @"DISABLED", @"定时任务管理未授权或已停用。");
            return;
        }
        if (![_catalog[@"revision"] isEqual:revision]) {
            fail(requestId, @"VERSION_CONFLICT", @"插件状态已变更，请刷新页面。");
            return;
        }
        if (_scheduledTaskReplies[requestId]) {
            fail(requestId, @"VALIDATION", @"重复的请求编号。");
            return;
        }
        _scheduledTaskReplies[requestId] = [reply copy];
        if (!SendCommand(_task, frame)) {
            [_scheduledTaskReplies removeObjectForKey:requestId];
            fail(requestId, @"DISABLED", @"桌面宿主管道不可用。");
        }
    }
}

- (void)cancelAllScheduledTaskRequests {
    NSArray *pendingReplies = nil;
    @synchronized (_stateLock) {
        if (_scheduledTaskReplies.count) {
            pendingReplies = _scheduledTaskReplies.allValues;
            [_scheduledTaskReplies removeAllObjects];
        }
    }
    if (pendingReplies.count) {
        NSDictionary *cancelled = ScheduledTaskFailure(nil, @"CANCELLED", @"页面已切换或连接中断，请求已取消。");
        dispatch_async(dispatch_get_main_queue(), ^{
            for (void (^pending)(NSDictionary *) in pendingReplies) pending(cancelled);
        });
    }
}

- (void)syncPreventIdleSleepPreference:(BOOL)enabled {
    if (![self isPluginActive:@CHONKYFISH_PLUGIN_PREFERENCES]) return;
    NSInteger port = [self currentPort];
    if (port <= 0) return;
    NSString *urlText = [NSString stringWithFormat:@"http://127.0.0.1:%ld%@", (long)port, @CHONKYFISH_ROUTE_PREFERENCES];
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:urlText]];
    req.HTTPMethod = @"PUT";
    [req setValue:@"application/json" forHTTPHeaderField:@"content-type"];
    req.HTTPBody = [NSJSONSerialization dataWithJSONObject:@{@"preventIdleSleep":@(enabled)} options:0 error:NULL];
    // The host echoes successfully persisted values over the launch pipe.
    [[[NSURLSession sharedSession] dataTaskWithRequest:req] resume];
}

- (void)shutdown {
    NSTask *task;
    dispatch_semaphore_t ended;
    @synchronized (_stateLock) {
        if (_shuttingDown) return;
        _shuttingDown = YES;
        _availabilityID = nil;
        _whenAvailable = nil;
        _scheduledWorkHandler = nil;
        _workHandoffHandler = nil;
        _workReportReadHandler = nil;
        NSArray *pendingReplies = _scheduledTaskReplies.allValues;
        [_scheduledTaskReplies removeAllObjects];
        _port = 0;
        task = _task;
        ended = _ended;
        if (task.running) {
            SendCommand(task, @{@"type":@"shutdown"});
            NSPipe *input = task.standardInput;
            [input.fileHandleForWriting closeAndReturnError:NULL];
        }
        if (pendingReplies.count) {
            NSDictionary *cancelled = ScheduledTaskFailure(nil, @"CANCELLED", @"桌面宿主正在关闭。");
            dispatch_async(dispatch_get_main_queue(), ^{
                for (void (^pending)(NSDictionary *) in pendingReplies) pending(cancelled);
            });
        }
    }
    [PetPowerGuard.shared releaseAssertion];
    if (!task || !ended) return;
    if (dispatch_semaphore_wait(ended, dispatch_time(DISPATCH_TIME_NOW, CHONKYFISH_SHUTDOWN_TIMEOUT_MS * NSEC_PER_MSEC))) {
        if (task.running) [task terminate];
    }
}

@end
