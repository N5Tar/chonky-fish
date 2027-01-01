#import "SpeakerProfile.h"
#import "PetHostProcess.h"
#import "PetBuildConfig.h"
#import "SpeakerWorkerSession.h"
#import "SpeakerAudioCapture.h"
#import <AVFoundation/AVFoundation.h>
#import <Security/Security.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <CommonCrypto/CommonDigest.h>

@interface SpeakerProfile ()
- (NSString *)templateWithStatus:(OSStatus *)outStatus;
@end

NSNotificationName const ChonkyFishSpeakerProfileChangedNotification = @"ChonkyFishSpeakerProfileChangedNotification";

static NSString * const ProfileService = @"local.chonkyfish.pet.speaker-profile.v1";
static NSString * const ProfileModelID = @"ecapa-700b63064ee98981";
static const NSUInteger ProfileEmbeddingDimensions = 192;

static BOOL ValidSpeakerTemplate(id value) {
    if (![value isKindOfClass:NSDictionary.class] || [value count] != 2 ||
        ![value[@"modelId"] isEqual:ProfileModelID] || ![value[@"embedding"] isKindOfClass:NSArray.class] ||
        [value[@"embedding"] count] != ProfileEmbeddingDimensions) return NO;
    for (id component in value[@"embedding"]) {
        if (![component isKindOfClass:NSNumber.class] || CFGetTypeID((__bridge CFTypeRef)component) != CFNumberGetTypeID() ||
            !isfinite([component doubleValue])) return NO;
    }
    return YES;
}

static BOOL ValidSpeakerPosition(id value) {
    return [value isKindOfClass:NSNumber.class] && CFGetTypeID((__bridge CFTypeRef)value) == CFNumberGetTypeID() &&
        !CFNumberIsFloatType((__bridge CFNumberRef)value) && [@[@1, @2, @3] containsObject:value];
}

@implementation SpeakerProfile
{
    NSString *_activeSessionID;
    NSUInteger _expectedPosition;
    NSUInteger _generation;
    SpeakerWorkerSession *_worker;
    SpeakerAudioCapture *_capture;
    BOOL _callActive;
    void (^_activeReply)(NSDictionary *);
}

+ (instancetype)shared {
    static SpeakerProfile *profile;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ profile = [SpeakerProfile new]; });
    return profile;
}

- (NSString *)account {
    NSData *root = [PetHostProcess.productRoot dataUsingEncoding:NSUTF8StringEncoding];
    uint8_t digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(root.bytes, (CC_LONG)root.length, digest);
    NSMutableString *hex = [NSMutableString stringWithCapacity:CC_SHA256_DIGEST_LENGTH * 2];
    for (NSUInteger index = 0; index < sizeof(digest); index++) [hex appendFormat:@"%02x", digest[index]];
    return hex;
}

- (NSMutableDictionary *)keychainQuery {
    return [@{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: ProfileService,
        (__bridge id)kSecAttrAccount: [self account],
        (__bridge id)kSecAttrSynchronizable: @NO,
    } mutableCopy];
}

- (NSDictionary *)inspect {
    OSStatus status = errSecSuccess;
    (void)[self templateForVerification:&status];
    BOOL enrolled = status == errSecSuccess;
    BOOL storageOK = enrolled || status == errSecItemNotFound;
    NSDictionary *modelAttributes = [NSFileManager.defaultManager attributesOfItemAtPath:@CHONKYFISH_SPEAKER_MODEL error:nil];
    BOOL available = [modelAttributes[NSFileType] isEqual:NSFileTypeRegular] && [modelAttributes[NSFileSize] unsignedLongLongValue] > 0;
    NSMutableDictionary *result = [@{
        @"status": storageOK ? @"ready" : @"error",
        @"enrolled": @(enrolled),
        @"available": @(available),
    } mutableCopy];
    if (!storageOK) result[@"code"] = @"storage";
    return result;
}

- (NSString *)templateWithStatus:(OSStatus *)outStatus {
    NSMutableDictionary *query = [self keychainQuery];
    query[(__bridge id)kSecReturnData] = @YES;
    query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;
    LAContext *context = [LAContext new];
    context.interactionNotAllowed = YES;
    query[(__bridge id)kSecUseAuthenticationContext] = context;
    CFTypeRef value = NULL;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &value);
    NSString *template = nil;
    if (status == errSecSuccess && value && CFGetTypeID(value) == CFDataGetTypeID() && CFDataGetLength(value) <= 16384) {
        NSData *data = CFBridgingRelease(value);
        template = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        id json = template.length && template.length <= 16384
            ? [NSJSONSerialization JSONObjectWithData:[template dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil] : nil;
        if (!ValidSpeakerTemplate(json)) { template = nil; status = errSecDecode; }
    } else {
        if (value) CFRelease(value);
        if (status == errSecSuccess) status = errSecDecode;
    }
    if (outStatus) *outStatus = status;
    return template;
}

- (NSString *)templateForVerification:(OSStatus *)status {
    return [self templateWithStatus:status];
}

- (BOOL)storeTemplate:(NSString *)template {
    NSData *data = [template dataUsingEncoding:NSUTF8StringEncoding];
    id json = data.length && data.length <= 16384 ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    if (!ValidSpeakerTemplate(json)) return NO;
    NSDictionary *update = @{(__bridge id)kSecValueData: data};
    OSStatus status = SecItemUpdate((__bridge CFDictionaryRef)[self keychainQuery], (__bridge CFDictionaryRef)update);
    if (status == errSecItemNotFound) {
        NSMutableDictionary *add = [self keychainQuery];
        add[(__bridge id)kSecValueData] = data;
        add[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;
        status = SecItemAdd((__bridge CFDictionaryRef)add, NULL);
        if (status == errSecDuplicateItem) status = SecItemUpdate((__bridge CFDictionaryRef)[self keychainQuery], (__bridge CFDictionaryRef)update);
    }
    return status == errSecSuccess;
}

- (void)finishEnrollment {
    [_capture stop]; _capture = nil;
    [_worker stop]; _worker = nil;
    _activeSessionID = nil;
    _expectedPosition = 0;
    _activeReply = nil;
    _generation++;
}

- (void)cancelActiveEnrollment {
    if (!_activeSessionID) return;
    void (^reply)(NSDictionary *) = _activeReply;
    NSDictionary *state = [self inspect];
    [self finishEnrollment];
    if (reply) reply(@{@"status": @"cancelled", @"enrolled": state[@"enrolled"], @"available": state[@"available"]});
}

- (void)setCallActive:(BOOL)active {
    if (active && _activeSessionID) [self cancelActiveEnrollment];
    _callActive = active;
}

- (void)recordSession:(NSString *)sessionID position:(NSUInteger)position reply:(void (^)(NSDictionary *))reply {
    if (_callActive) {
        NSDictionary *state = [self inspect];
        reply(@{@"status": @"error", @"enrolled": state[@"enrolled"], @"available": state[@"available"], @"code": @"busy"}); return;
    }
    NSDictionary *profileState = [self inspect];
    if (![profileState[@"status"] isEqual:@"ready"]) {
        reply(@{@"status": @"error", @"enrolled": @NO, @"available": profileState[@"available"], @"code": @"storage"}); return;
    }
    if (![profileState[@"available"] boolValue]) {
        reply(@{@"status": @"error", @"enrolled": profileState[@"enrolled"], @"available": @NO, @"code": @"model"}); return;
    }
    if (_activeSessionID && ![_activeSessionID isEqual:sessionID]) {
        reply(@{@"status": @"error", @"enrolled": [self inspect][@"enrolled"], @"available": @YES, @"code": @"busy"}); return;
    }
    if (_activeReply) {
        NSDictionary *state = [self inspect];
        reply(@{@"status": @"error", @"enrolled": state[@"enrolled"], @"available": state[@"available"], @"code": @"busy"}); return;
    }
    if (!_activeSessionID && position != 1) {
        reply(@{@"status": @"error", @"enrolled": [self inspect][@"enrolled"], @"available": @YES, @"code": @"invalid"}); return;
    }
    if (_activeSessionID && position != _expectedPosition) {
        reply(@{@"status": @"error", @"enrolled": [self inspect][@"enrolled"], @"available": @YES, @"code": @"invalid"}); return;
    }
    _activeSessionID = [sessionID copy];
    _activeReply = [reply copy];
    NSUInteger generation = ++_generation;
    __weak SpeakerProfile *weakSelf = self;
    void (^capture)(void) = ^{
        SpeakerProfile *owner = weakSelf;
        if (!owner || owner->_generation != generation || ![owner->_activeSessionID isEqual:sessionID]) return;
        if (!owner->_worker) {
            owner->_worker = [SpeakerWorkerSession new];
            if (![owner->_worker start]) { [owner finishEnrollment]; reply(@{@"status": @"error", @"enrolled": [owner inspect][@"enrolled"], @"available": @YES, @"code": @"model"}); return; }
            [owner->_worker send:@{@"op": @"init", @"mode": @"enroll"} timeout:30 reply:^(NSDictionary *ready) {
                if (owner->_generation != generation || ![owner->_activeSessionID isEqual:sessionID]) return;
                if (![ready[@"status"] isEqual:@"ready"]) { [owner finishEnrollment]; reply(@{@"status": @"error", @"enrolled": [owner inspect][@"enrolled"], @"available": @YES, @"code": @"model"}); return; }
                [owner captureEnrollment:sessionID position:position generation:generation reply:reply];
            }];
        } else [owner captureEnrollment:sessionID position:position generation:generation reply:reply];
    };
    AVAuthorizationStatus auth = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
    if (auth == AVAuthorizationStatusAuthorized) capture();
    else if (auth == AVAuthorizationStatusDenied || auth == AVAuthorizationStatusRestricted) {
        [self finishEnrollment]; reply(@{@"status": @"error", @"enrolled": [self inspect][@"enrolled"], @"available": @YES, @"code": @"permission"});
    } else [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL granted) {
        dispatch_async(dispatch_get_main_queue(), ^{
            SpeakerProfile *owner = weakSelf;
            if (!owner || owner->_generation != generation || ![owner->_activeSessionID isEqual:sessionID]) return;
            if (granted) capture();
            else { [owner finishEnrollment]; reply(@{@"status": @"error", @"enrolled": [owner inspect][@"enrolled"], @"available": @YES, @"code": @"permission"}); }
        });
    }];
}

- (void)captureEnrollment:(NSString *)sessionID position:(NSUInteger)position generation:(NSUInteger)generation reply:(void (^)(NSDictionary *))reply {
    _capture = [SpeakerAudioCapture new];
    __weak SpeakerProfile *weakSelf = self;
    [_capture startForDuration:5.0 streaming:NO chunk:NULL completion:^(NSData *pcm, NSError *error) {
        SpeakerProfile *owner = weakSelf;
        if (!owner || owner->_generation != generation || ![owner->_activeSessionID isEqual:sessionID]) return;
        owner->_capture = nil;
        if (error || !pcm.length) { [owner finishEnrollment]; reply(@{@"status": @"error", @"enrolled": [owner inspect][@"enrolled"], @"available": @YES, @"code": @"capture"}); return; }
        NSString *encoded = [pcm base64EncodedStringWithOptions:0];
        [owner->_worker send:@{@"op": @"enroll", @"position": @(position), @"pcm": encoded} timeout:30 reply:^(NSDictionary *response) {
            if (owner->_generation != generation || ![owner->_activeSessionID isEqual:sessionID]) return;
            NSString *status = [response[@"status"] isKindOfClass:NSString.class] ? response[@"status"] : @"error";
            NSMutableDictionary *result = [@{@"status": status, @"enrolled": [owner inspect][@"enrolled"], @"available": @YES} mutableCopy];
            if ([status isEqual:@"next"]) {
                NSNumber *next = response[@"position"];
                if (!ValidSpeakerPosition(next)) status = @"error";
                else { owner->_expectedPosition = next.unsignedIntegerValue; result[@"position"] = next; }
            } else if ([status isEqual:@"retake"]) {
                NSArray *positions = [response[@"positions"] isKindOfClass:NSArray.class] ? response[@"positions"] : nil;
                NSMutableSet *uniquePositions = [NSMutableSet set];
                BOOL validPositions = positions.count > 0 && positions.count <= 3;
                for (id item in positions) {
                    if (!ValidSpeakerPosition(item)) { validPositions = NO; break; }
                    [uniquePositions addObject:item];
                }
                if (!validPositions || uniquePositions.count != positions.count) status = @"error";
                else { owner->_expectedPosition = [positions.firstObject unsignedIntegerValue]; result[@"positions"] = positions; }
            } else if ([status isEqual:@"enrolled"]) {
                NSString *template = [response[@"template"] isKindOfClass:NSString.class] ? response[@"template"] : nil;
                if (!template || ![owner storeTemplate:template]) { status = @"error"; result[@"code"] = @"storage"; }
                else { result[@"enrolled"] = @YES; [[NSNotificationCenter defaultCenter] postNotificationName:ChonkyFishSpeakerProfileChangedNotification object:owner]; }
                [owner finishEnrollment];
            } else {
                result[@"code"] = [status isEqual:@"error"] ? @"model" : @"capture";
                [owner finishEnrollment];
                status = @"error";
            }
            result[@"status"] = status;
            if ([status isEqual:@"error"] && !result[@"code"]) { result[@"code"] = @"capture"; [owner finishEnrollment]; }
            else if ([status isEqual:@"next"] || [status isEqual:@"retake"]) owner->_activeReply = nil;
            reply(result);
        }];
    }];
}

- (void)handleSettingsRequest:(NSDictionary *)body reply:(void (^)(NSDictionary *))reply {
    NSString *op = [body[@"op"] isKindOfClass:NSString.class] ? body[@"op"] : nil;
    BOOL validInspect = [op isEqual:@"inspect"] && body.count == 2 && [body[@"action"] isEqual:@"speakerProfile"];
    BOOL validDelete = [op isEqual:@"delete"] && body.count == 2 && [body[@"action"] isEqual:@"speakerProfile"];
    NSString *sessionId = [body[@"sessionId"] isKindOfClass:NSString.class] ? body[@"sessionId"] : nil;
    BOOL validUUID = sessionId.length == 36 && [[[NSUUID alloc] initWithUUIDString:sessionId].UUIDString.lowercaseString isEqual:sessionId];
    id position = body[@"position"];
    BOOL validPosition = ValidSpeakerPosition(position);
    BOOL validRecord = [op isEqual:@"record"] && body.count == 4 &&
        [body[@"action"] isEqual:@"speakerProfile"] && validUUID && validPosition;
    BOOL validCancel = [op isEqual:@"cancel"] && body.count == 3 &&
        [body[@"action"] isEqual:@"speakerProfile"] && validUUID;
    if (validInspect) { reply([self inspect]); return; }
    if (validCancel) {
        if ([_activeSessionID isEqual:sessionId]) [self cancelActiveEnrollment];
        NSDictionary *state = [self inspect];
        reply(@{@"status": @"cancelled", @"enrolled": state[@"enrolled"], @"available": state[@"available"]});
        return;
    }
    if (validDelete) {
        [self cancelActiveEnrollment];
        OSStatus status = SecItemDelete((__bridge CFDictionaryRef)[self keychainQuery]);
        if (status == errSecSuccess || status == errSecItemNotFound) {
            [[NSNotificationCenter defaultCenter] postNotificationName:ChonkyFishSpeakerProfileChangedNotification object:self];
            reply(@{@"status": @"deleted", @"enrolled": @NO, @"available": [self inspect][@"available"]});
        } else {
            NSDictionary *state = [self inspect];
            reply(@{@"status": @"error", @"enrolled": state[@"enrolled"], @"available": state[@"available"], @"code": @"storage"});
        }
        return;
    }
    if (validRecord) {
        [self recordSession:sessionId position:[position unsignedIntegerValue] reply:reply];
        return;
    }
    reply(@{@"status": @"error", @"enrolled": @NO, @"available": @NO, @"code": @"invalid"});
}

@end
