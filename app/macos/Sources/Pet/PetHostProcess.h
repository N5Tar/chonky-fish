#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

extern NSNotificationName const ChonkyFishHostReadyNotification;
extern NSNotificationName const ChonkyFishHostStoppedNotification;
extern NSNotificationName const ChonkyFishPluginResultNotification;
extern NSNotificationName const ChonkyFishLocaleChangedNotification;

@interface PetHostProcess : NSObject
+ (instancetype)shared;
+ (NSString *)productRoot;
- (void)startInBackground;
- (NSInteger)currentPort;
- (NSInteger)ensureRunningPort;
- (void)prepareWithCompletion:(void (^)(NSInteger port))completion;
- (BOOL)isPluginActive:(NSString *)identifier;
- (NSString *)currentLocale;
- (BOOL)isEnglish;
- (void)updateLocale:(NSString *)locale source:(NSString *)source;
- (void)ifPetAvailable:(void (^)(void))show;
- (void)setWorkHandoffHandler:(nullable void (^)(NSDictionary *request, void (^reply)(NSDictionary *result)))handler;
- (void)setScheduledWorkHandler:(nullable void (^)(NSDictionary *request, void (^reply)(NSDictionary *result)))handler;
- (void)setWorkReportReadHandler:(nullable void (^)(NSDictionary *request, void (^reply)(NSDictionary *result)))handler;
- (void)forwardWorkReportEvent:(NSDictionary *)event;
- (nullable NSDictionary *)plugin:(NSString *)identifier revision:(NSString *)revision;
- (NSArray<NSDictionary *> *)dependentsOf:(NSString *)identifier revision:(NSString *)revision;
- (BOOL)requestPlugin:(NSString *)identifier enabled:(BOOL)enabled revision:(NSString *)revision;
- (BOOL)isScheduledTasksAuthorized;
- (void)requestScheduledTask:(NSDictionary *)request reply:(void (^)(NSDictionary *result))reply;
- (void)cancelAllScheduledTaskRequests;
- (void)syncPreventIdleSleepPreference:(BOOL)enabled;
- (void)shutdown;
@end

NS_ASSUME_NONNULL_END
