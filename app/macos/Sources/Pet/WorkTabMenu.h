#import <WebKit/WebKit.h>

@interface WorkTabMenu : NSMenu
+ (instancetype)menuFor:(NSDictionary *)body;
+ (instancetype)threadMenuFor:(NSDictionary *)body;
- (NSString *)choose:(NSDictionary *)body inView:(WKWebView *)web;
@end
