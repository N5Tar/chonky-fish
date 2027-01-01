#import <AVFoundation/AVFoundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface SpeakerAudioCapture : NSObject
// Duration applies only to fixed enrollment captures. Streaming captures end on stop or failure.
- (BOOL)startForDuration:(NSTimeInterval)duration streaming:(BOOL)streaming
                   chunk:(nullable void (^)(NSData *pcm16le))chunk
              completion:(void (^)(NSData * _Nullable pcm16le, NSError * _Nullable error))completion;
- (void)stop;
@end

NS_ASSUME_NONNULL_END
