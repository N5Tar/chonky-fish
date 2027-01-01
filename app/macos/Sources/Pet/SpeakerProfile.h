#import <Foundation/Foundation.h>
#import <Security/Security.h>

NS_ASSUME_NONNULL_BEGIN

extern NSNotificationName const ChonkyFishSpeakerProfileChangedNotification;

@interface SpeakerProfile : NSObject
+ (instancetype)shared;
- (NSDictionary *)inspect;
- (nullable NSString *)templateForVerification:(OSStatus *)status;
- (void)cancelActiveEnrollment;
- (void)setCallActive:(BOOL)active;
- (void)handleSettingsRequest:(NSDictionary *)body reply:(void (^)(NSDictionary *result))reply;
@end

NS_ASSUME_NONNULL_END
