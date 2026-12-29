#import <Cocoa/Cocoa.h>

NS_ASSUME_NONNULL_BEGIN

NSWindow *PetPanelWindow(void);
void PetShowPanelPage(NSView *page, BOOL work);

void PetOpenMenu(NSView * _Nullable view);

void PetOpenPlugins(void);
void PetOpenScheduledTasks(void);
void PetBringCompanionForward(void);
void PetOpenCompanionChat(void);
void PetRestoreCompanionSettingsFocus(void);
BOOL PetShouldRestorePanelOnLaunch(void);
void PetClosePages(void);
void PetPluginResult(NSDictionary *result);

NS_ASSUME_NONNULL_END
