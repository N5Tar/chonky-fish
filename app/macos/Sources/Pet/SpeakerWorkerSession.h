#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface SpeakerWorkerSession : NSObject
- (BOOL)start;
- (void)send:(NSDictionary *)request timeout:(NSTimeInterval)timeout reply:(void (^)(NSDictionary * _Nullable response))reply;
- (void)stop;
@end

NS_ASSUME_NONNULL_END
