#import <Speech/Speech.h>
#include <math.h>

// Apple may revise the current range or roll forward to a later time range.
// Preserve only words that ended before the new range, never append two
// overlapping hypotheses. A fresh block belongs to one recognition request.
typedef NSString *(^SpeechTranscript)(SFTranscription *);

static inline NSString *JoinSpeechText(NSString *left, NSString *right) {
    if (!left.length) return right ?: @"";
    if (!right.length) return left;
    unichar a = [left characterAtIndex:left.length - 1], b = [right characterAtIndex:0];
    BOOL space = a < 128 && b < 128 && [[NSCharacterSet alphanumericCharacterSet] characterIsMember:b]
        && ![[NSCharacterSet whitespaceAndNewlineCharacterSet] characterIsMember:a];
    return [left stringByAppendingString:space ? [@" " stringByAppendingString:right] : right];
}

static inline BOOL SpeechWordTimed(SFTranscriptionSegment *word) {
    return word && word.timestamp >= 0 && isfinite(word.timestamp) &&
        word.duration > 0 && isfinite(word.duration);
}

static inline SpeechTranscript NewSpeechTranscript(void) {
    NSMutableArray<SFTranscription *> *windows = [NSMutableArray array];
    return ^NSString *(SFTranscription *current) {
        NSString *text = current.formattedString;
        if (!text.length) return @"";
        SFTranscriptionSegment *first = current.segments.firstObject;
        // Untimed previews can change spelling and punctuation at finalization.
        // Show them, but never use them as evidence of an earlier audio range.
        if (!SpeechWordTimed(first)) return text;
        // A revision may reach back across more than one earlier partial.
        while (windows.count &&
            windows.lastObject.segments.firstObject.timestamp >= first.timestamp) {
            [windows removeLastObject];
        }
        [windows addObject:current];
        NSString *combined = @"";
        for (NSUInteger i = 0; i + 1 < windows.count; ++i) {
            SFTranscription *prior = windows[i];
            NSTimeInterval boundary = windows[i + 1].segments.firstObject.timestamp;
            NSUInteger end = 0;
            for (SFTranscriptionSegment *word in prior.segments) {
                if (!SpeechWordTimed(word) || word.timestamp >= boundary ||
                    word.timestamp + word.duration > boundary + 0.01) break;
                end = NSMaxRange(word.substringRange);
            }
            if (end && end <= prior.formattedString.length) {
                combined = JoinSpeechText(combined, [prior.formattedString substringToIndex:end]);
            }
        }
        return JoinSpeechText(combined, text);
    };
}
