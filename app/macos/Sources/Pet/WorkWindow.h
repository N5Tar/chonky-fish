#import <Cocoa/Cocoa.h>
#import "WorkNotice.h"

void OpenWorkWindow(void);
void OpenWorkWindowForModule(NSString *module);
void OpenWorkScheduledRun(NSString *projectId, NSString *threadId, NSString *turnId, void (^reply)(NSDictionary *result));
void OpenWorkSettingsOverlay(NSString *section);
void CloseWorkSettingsOverlay(void);
void CloseWorkWindow(void);
BOOL ConfirmWorkQuit(void);
void CancelWorkQuit(void);
void SetWorkNoticeHandler(void (^handler)(WorkNoticeKind));
void ForwardWorkHandoff(NSDictionary *request, void (^reply)(NSDictionary *result));
void ForwardScheduledWork(NSDictionary *request, void (^reply)(NSDictionary *result));
void ForwardWorkReportRead(NSDictionary *request, void (^reply)(NSDictionary *result));
void FlushWorkDrafts(void (^completion)(BOOL saved));
