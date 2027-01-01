import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'darwin') {
  console.log('SKIP isolated macOS speaker keychain stubs')
  process.exit(0)
}

const temp = mkdtempSync(join(tmpdir(), 'cf-speaker-keychain-'))
const home = join(temp, 'home')
const childEnv = { ...process.env, HOME: home, CFFIXED_USER_HOME: home, TMPDIR: temp + '/', CHONKYFISH_DESKTOP_HOME: join(temp, 'desktop') }
try {
  const src = fileURLToPath(new URL('../Sources/Pet/', import.meta.url))
  const model = join(temp, 'fake-model.bin')
  writeFileSync(model, Buffer.from([1]))
  writeFileSync(join(temp, 'PetBuildConfig.h'), `#define CHONKYFISH_SPEAKER_MODEL ${JSON.stringify(model)}\n`)
  const binary = join(temp, 'check')
  execFileSync('clang', ['-fobjc-arc', '-Wall', '-Werror', '-Wno-incomplete-implementation', '-framework', 'Foundation', '-framework', 'Security',
    '-framework', 'LocalAuthentication', '-framework', 'AVFoundation', '-framework', 'WebKit', '-framework', 'Speech',
    '-framework', 'Accelerate', '-I', temp, '-I', src, '-x', 'objective-c', '-', '-o', binary], {
    env: childEnv,
    input: `
#import <Foundation/Foundation.h>
#import <Security/Security.h>
static OSStatus FakeCopy(CFDictionaryRef query, CFTypeRef *result);
static OSStatus FakeUpdate(CFDictionaryRef query, CFDictionaryRef values);
static OSStatus FakeAdd(CFDictionaryRef query, CFTypeRef *result);
static OSStatus FakeDelete(CFDictionaryRef query);
#define SecItemCopyMatching FakeCopy
#define SecItemUpdate FakeUpdate
#define SecItemAdd FakeAdd
#define SecItemDelete FakeDelete
#import "SpeakerProfile.m"
#import "CompanionVoice.m"
#include <assert.h>

static NSUInteger copyCount;
static NSUInteger dataReadCount;
static OSStatus copyStatus = errSecSuccess;
static NSData *storedData;
static OSStatus FakeCopy(CFDictionaryRef rawQuery, CFTypeRef *result) {
    copyCount++;
    NSDictionary *query = (__bridge NSDictionary *)rawQuery;
    LAContext *context = query[(__bridge id)kSecUseAuthenticationContext];
    assert(context.interactionNotAllowed);
    BOOL asksForData = [query[(__bridge id)kSecReturnData] boolValue];
    if (asksForData) {
        dataReadCount++;
        assert(result != NULL);
        if (copyStatus == errSecSuccess && result) *result = CFBridgingRetain(storedData);
    } else {
        assert(result == NULL);
    }
    return copyStatus;
}
static OSStatus FakeUpdate(CFDictionaryRef query, CFDictionaryRef values) { (void)query; (void)values; return errSecSuccess; }
static OSStatus FakeAdd(CFDictionaryRef query, CFTypeRef *result) { (void)query; (void)result; return errSecSuccess; }
static OSStatus FakeDelete(CFDictionaryRef query) { (void)query; return errSecSuccess; }

@implementation PetHostProcess
+ (NSString *)productRoot { return @"isolated-test-root"; }
@end
@implementation SpeakerWorkerSession
- (BOOL)start { return YES; }
- (void)send:(NSDictionary *)request timeout:(NSTimeInterval)timeout reply:(void (^)(NSDictionary *))reply { (void)request; (void)timeout; (void)reply; }
- (void)stop {}
@end
@implementation SpeakerAudioCapture
- (BOOL)startForDuration:(NSTimeInterval)duration streaming:(BOOL)streaming chunk:(void (^)(NSData *))chunk completion:(void (^)(NSData *, NSError *))completion { (void)duration; (void)streaming; (void)chunk; (void)completion; return NO; }
- (void)stop {}
@end
@interface CompanionVoice (TestHooks)
- (void)requestAccessForCall:(NSString *)callId requestId:(NSString *)requestId;
- (void)post:(NSDictionary *)payload toWeb:(WKWebView *)web;
- (void)handleInspect:(NSString *)requestId web:(WKWebView *)web;
@end
@interface TestVoice : CompanionVoice
@end
@implementation TestVoice
- (void)requestAccessForCall:(NSString *)callId requestId:(NSString *)requestId {
    (void)callId; (void)requestId;
    [self setValue:@YES forKey:@"running"];
    [self setValue:@YES forKey:@"didStart"];
}
- (void)post:(NSDictionary *)payload { (void)payload; }
- (void)post:(NSDictionary *)payload toWeb:(WKWebView *)web { (void)payload; (void)web; }
- (void)handleInspect:(NSString *)requestId web:(WKWebView *)web { (void)requestId; (void)web; }
@end

static NSData *validTemplate(void) {
    NSMutableArray *embedding = [NSMutableArray array];
    for (NSUInteger i = 0; i < 192; i++) [embedding addObject:@0.0];
    NSDictionary *value = @{@"modelId": @"ecapa-700b63064ee98981", @"embedding": embedding};
    return [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
}
int main(void) {
    @autoreleasepool {
        SpeakerProfile *profile = SpeakerProfile.shared;
        copyStatus = errSecSuccess;
        copyCount = dataReadCount = 0;
        NSDictionary *state = [profile inspect];
        assert([state[@"status"] isEqual:@"ready"] && [state[@"enrolled"] boolValue]);
        assert(copyCount == 1 && dataReadCount == 0);
        assert([profile isModelAvailable] == YES);

        storedData = validTemplate();
        OSStatus status = errSecSuccess;
        copyCount = dataReadCount = 0;
        assert([[profile templateForVerification:&status] length] > 0 && status == errSecSuccess);
        assert(copyCount == 1 && dataReadCount == 1);

        copyStatus = errSecInteractionNotAllowed;
        state = [profile inspect];
        assert([state[@"status"] isEqual:@"error"] && [state[@"code"] isEqual:@"storage"]);
        status = errSecSuccess;
        assert([profile templateForVerification:&status] == nil && status == errSecInteractionNotAllowed);

        copyStatus = errSecSuccess;
        storedData = [@"not-json" dataUsingEncoding:NSUTF8StringEncoding];
        assert([profile templateForVerification:&status] == nil && status == errSecDecode);

        assert(ValidSpeakerResume(@"old", @"template", @"new", @"old", @YES));
        assert(!ValidSpeakerResume(@"old", @"template", @"old", @"old", @YES));
        assert(!ValidSpeakerResume(@"old", @"template", @"new", @"other", @YES));
        assert(!ValidSpeakerResume(@"old", @"template", @"new", @"old", @NO));

        TestVoice *guarded = [TestVoice new];
        copyCount = dataReadCount = 0;
        copyStatus = errSecInteractionNotAllowed;
        [guarded handle:@{@"action": @"start", @"callId": @"denied", @"requireSpeaker": @NO} web:nil isChatAllowed:YES];
        assert([guarded valueForKey:@"callId"] == nil && copyCount == 1 && dataReadCount == 1);
        copyStatus = errSecSuccess;
        storedData = [@"broken" dataUsingEncoding:NSUTF8StringEncoding];
        copyCount = dataReadCount = 0;
        [guarded handle:@{@"action": @"start", @"callId": @"damaged", @"requireSpeaker": @NO} web:nil isChatAllowed:YES];
        assert([guarded valueForKey:@"callId"] == nil && copyCount == 1 && dataReadCount == 1);
        copyStatus = errSecItemNotFound;
        copyCount = dataReadCount = 0;
        [guarded handle:@{@"action": @"start", @"callId": @"required", @"requireSpeaker": @YES} web:nil isChatAllowed:YES];
        assert([guarded valueForKey:@"callId"] == nil && copyCount == 1 && dataReadCount == 1);

        TestVoice *voice = [TestVoice new];
        id source = [NSObject new];
        id otherSource = [NSObject new];
        copyStatus = errSecSuccess;
        storedData = validTemplate();
        copyCount = dataReadCount = 0;
        [voice handle:@{@"action": @"start", @"callId": @"segment-0", @"requireSpeaker": @YES} web:(id)source isChatAllowed:YES];
        assert([[voice valueForKey:@"callId"] isEqual:@"segment-0"]);
        assert([[voice valueForKey:@"speakerProtected"] boolValue]);
        assert(copyCount == 1 && dataReadCount == 1);
        for (NSUInteger index = 0; index < 10; index++) {
            NSString *previous = [NSString stringWithFormat:@"segment-%lu", (unsigned long)index];
            NSString *next = [NSString stringWithFormat:@"segment-%lu", (unsigned long)index + 1];
            [voice handle:@{@"action": @"stop", @"callId": previous, @"pauseSpeaker": @YES} web:(id)source isChatAllowed:YES];
            assert([voice valueForKey:@"callId"] == nil);
            assert([[voice valueForKey:@"pausedCallId"] isEqual:previous]);
            assert([[profile valueForKey:@"callActive"] boolValue]);
            [voice handle:@{@"action": @"start", @"callId": next, @"requireSpeaker": @YES, @"resumeFrom": previous} web:(id)source isChatAllowed:YES];
            assert([[voice valueForKey:@"callId"] isEqual:next]);
            assert([voice valueForKey:@"pausedCallId"] == nil);
            assert(copyCount == 1 && dataReadCount == 1);
            [voice handle:@{@"action": @"stop", @"callId": previous} web:(id)source isChatAllowed:YES];
            assert([[voice valueForKey:@"callId"] isEqual:next]);
        }
        NSString *last = @"segment-10";
        [voice handle:@{@"action": @"stop", @"callId": last} web:(id)source isChatAllowed:YES];
        assert([voice valueForKey:@"callId"] == nil);
        [voice handle:@{@"action": @"start", @"callId": @"expired", @"requireSpeaker": @YES, @"resumeFrom": last} web:(id)source isChatAllowed:YES];
        assert([voice valueForKey:@"callId"] == nil && dataReadCount == 1);

        [voice handle:@{@"action": @"start", @"callId": @"segment-11", @"requireSpeaker": @YES} web:(id)source isChatAllowed:YES];
        assert([[voice valueForKey:@"callId"] isEqual:@"segment-11"]);
        assert(copyCount == 2 && dataReadCount == 2);
        [voice handle:@{@"action": @"stop", @"callId": @"segment-11", @"pauseSpeaker": @YES} web:(id)source isChatAllowed:YES];
        [voice handle:@{@"action": @"inspect"} web:(id)otherSource isChatAllowed:YES];
        assert([voice valueForKey:@"web"] == source && [[voice valueForKey:@"pausedCallId"] isEqual:@"segment-11"]);
        [voice handle:@{@"action": @"start", @"callId": @"segment-12", @"requireSpeaker": @YES, @"resumeFrom": @"segment-11"} web:(id)source isChatAllowed:YES];
        assert([[voice valueForKey:@"callId"] isEqual:@"segment-12"] && dataReadCount == 2);
        [voice handle:@{@"action": @"stop", @"callId": @"segment-12", @"pauseSpeaker": @YES} web:(id)source isChatAllowed:YES];
        [voice handle:@{@"action": @"start", @"callId": @"foreign", @"requireSpeaker": @YES, @"resumeFrom": @"segment-12"} web:(id)otherSource isChatAllowed:YES];
        assert([voice valueForKey:@"callId"] == nil && [voice valueForKey:@"pausedCallId"] == nil);
        assert(dataReadCount == 2);
        [voice handle:@{@"action": @"start", @"callId": @"stale", @"requireSpeaker": @YES, @"resumeFrom": @"segment-12"} web:(id)source isChatAllowed:YES];
        assert([voice valueForKey:@"callId"] == nil && dataReadCount == 2);
    }
    return 0;
}
`
  })
  execFileSync(binary, [], { env: childEnv, stdio: 'inherit' })
  execFileSync('clang', ['-fobjc-arc', '-Wall', '-Werror', '-fsyntax-only', '-I', temp, '-I', src,
    join(src, 'CompanionVoice.m')], { env: childEnv, stdio: 'inherit' })
  console.log('PASS isolated keychain stubs, 10 pause/resume cycles, source binding and fail-closed reads')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
