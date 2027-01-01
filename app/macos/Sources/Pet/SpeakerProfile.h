#import <Foundation/Foundation.h>
#import <Security/Security.h>

NS_ASSUME_NONNULL_BEGIN

extern NSNotificationName const ChonkyFishSpeakerProfileChangedNotification;

// The workbench settings dialog can be opened directly or above the companion.
static inline BOOL SpeakerSettingsAllowed(NSString * _Nullable op, BOOL foreground, BOOL overlay, BOOL keyWindow) {
    return (foreground || overlay) && (keyWindow || [op isEqual:@"inspect"]);
}

// WebKit may pass an integer-valued JS number as a double. Exclude booleans.
static inline BOOL ValidSpeakerPosition(id _Nullable value) {
    return [value isKindOfClass:NSNumber.class] && CFGetTypeID((__bridge CFTypeRef)value) == CFNumberGetTypeID() &&
        [@[@1, @2, @3] containsObject:value];
}

@interface SpeakerProfile : NSObject
+ (instancetype)shared;
- (NSDictionary *)inspect;
- (BOOL)isModelAvailable;
- (nullable NSString *)templateForVerification:(OSStatus *)status;
- (void)cancelActiveEnrollment;
- (void)setCallActive:(BOOL)active;
- (void)handleSettingsRequest:(NSDictionary *)body reply:(void (^)(NSDictionary *result))reply;
@end

NS_ASSUME_NONNULL_END
