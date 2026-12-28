#import <WebKit/WebKit.h>

@interface CompanionVoice : NSObject
- (void)handle:(NSDictionary *)body web:(WKWebView *)web isChatAllowed:(BOOL)chatAllowed;
- (void)stop;
@end
