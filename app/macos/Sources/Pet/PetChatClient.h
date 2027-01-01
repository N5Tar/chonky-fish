#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

typedef NS_ENUM(NSInteger, PetChatSendError) {
    PetChatSendErrorHostUnavailable = 1,
    PetChatSendErrorFailed = 2,
};

@class PetChatClient;

@protocol PetChatClientDelegate <NSObject>
- (void)petChatClient:(PetChatClient *)client didReceiveSnapshot:(NSDictionary *)snapshot;
- (void)petChatClient:(PetChatClient *)client didFailToSend:(NSString *)message;
@optional
- (void)petChatClient:(PetChatClient *)client didFailToSendLocalError:(PetChatSendError)error;
@end

@interface PetChatClient : NSObject
@property (nonatomic, weak, nullable) id<PetChatClientDelegate> delegate;
- (void)start;
- (void)stop;
- (void)sendText:(NSString *)text;
- (void)stopGeneration;
@end

NS_ASSUME_NONNULL_END
