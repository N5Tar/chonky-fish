#import "WorkWindow.h"
#import "WorkComposer.h"
#import "WorkDetails.h"
#import "WorkApplicationIcon.h"
#import "WorkDictation.h"
#import "WorkHostProcess.h"
#import "WorkTerminal.h"
#import "WorkTabMenu.h"
#import "WorkVisualStore.h"
#import "WorkBrowser.h"
#import "WorkPreviewFiles.h"
#import "WorkFilePanel.h"
#import "PetBuildConfig.h"
#import "PetHostProcess.h"
#import "PanelAppearance.h"
#import "PanelWelcome.h"
#import "PetMenu.h"
#import "SpeakerProfile.h"
#import <WebKit/WebKit.h>
#import <Intents/Intents.h>

static BOOL WorkEnabled(void) {
    return [PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK];
}

static BOOL ValidIdentifier(id value) {
    if (![value isKindOfClass:NSString.class] || ![value length] || [value length] > CHONKYFISH_WORK_MAX_REQUEST_ID) return NO;
    static NSCharacterSet *invalid;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        invalid = [NSCharacterSet characterSetWithCharactersInString:
            @"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.:-"].invertedSet;
    });
    return [value rangeOfCharacterFromSet:invalid].location == NSNotFound;
}

// Both work projects and pre-send drafts use canonical lowercase UUIDs.
static BOOL ValidWorkUUID(id value) {
    if (![value isKindOfClass:NSString.class] || [value length] != 36) return NO;
    NSUUID *uuid = [[NSUUID alloc] initWithUUIDString:value];
    if (![uuid.UUIDString.lowercaseString isEqualToString:value]) return NO;
    uuid_t bytes;
    [uuid getUUIDBytes:bytes];
    return (bytes[6] >> 4) == 4 && (bytes[8] & 0xc0) == 0x80;
}

static BOOL ValidDraft(id value) {
    return [value isKindOfClass:NSString.class] && [value length] <= CHONKYFISH_WORK_MAX_DRAFT &&
        [value rangeOfCharacterFromSet:[NSCharacterSet characterSetWithRange:NSMakeRange(0, 1)]].location == NSNotFound &&
        [value canBeConvertedToEncoding:NSUTF8StringEncoding];
}

// An empty string selects the CLI default. The work host checks catalog membership.
static BOOL ValidModelID(id value) {
    if (![value isKindOfClass:NSString.class] || [value length] > CHONKYFISH_WORK_MAX_REQUEST_ID) return NO;
    return ![value length] || [value rangeOfString:@"\\A[A-Za-z0-9][A-Za-z0-9_.:/-]*\\z"
        options:NSRegularExpressionSearch].location == 0;
}

static BOOL ValidWorkFlag(id value) {
    return value == (__bridge id)kCFBooleanTrue || value == (__bridge id)kCFBooleanFalse;
}

static BOOL ValidMemoriesInput(NSDictionary *input) {
    NSString *action = input[@"action"];
    if (![action isKindOfClass:NSString.class]) return NO;
    if ([@[@"status", @"reset", @"importHistory"] containsObject:action]) return input.count == 1;
    if ([action isEqual:@"list"]) {
        NSNumber *offset = input[@"offset"];
        return input.count == 1 || (input.count == 2 && [offset isKindOfClass:NSNumber.class] &&
            !ValidWorkFlag(offset) && offset.intValue >= 0 && offset.doubleValue == offset.intValue);
    }
    return [action isEqual:@"setSettings"] && input.count == 2 && ValidWorkFlag(input[@"useMemories"]);
}

static BOOL ValidProviderID(id value);

static BOOL ValidAgentRolesInput(NSDictionary *input) {
    NSString *action = input[@"action"];
    if (![action isKindOfClass:NSString.class]) return NO;
    if ([@[@"read", @"reset"] containsObject:action]) return input.count == 1;
    if ([action isEqual:@"setMaxConcurrent"]) {
        NSNumber *value = input[@"maxConcurrent"];
        return input.count == 2 && [value isKindOfClass:NSNumber.class] && !ValidWorkFlag(value) &&
            value.doubleValue == value.intValue;
    }
    if ([action isEqual:@"delete"]) return input.count == 2 && ValidIdentifier(input[@"id"]);
    if (![action isEqual:@"save"] || input.count != 2 || ![input[@"role"] isKindOfClass:NSDictionary.class]) return NO;
    NSDictionary *role = input[@"role"];
    if (role.count != 6 && role.count != 7) return NO;
    NSSet *allowed = [NSSet setWithArray:@[@"id", @"title", @"providerId", @"model", @"effort", @"whenToUse", @"avatarId"]];
    for (id key in role) if (![allowed containsObject:key]) return NO;
    id avatarId = role[@"avatarId"];
    NSSet *avatars = [NSSet setWithArray:@[@"", @"starfish", @"headphones", @"whale", @"shell", @"shark", @"puffer"]];
    BOOL validAvatar = !avatarId || ([avatarId isKindOfClass:NSString.class] && [avatars containsObject:avatarId]);
    NSString *identifier = role[@"id"], *title = role[@"title"], *effort = role[@"effort"], *whenToUse = role[@"whenToUse"];
    id provider = role[@"providerId"];
    BOOL validProvider = [provider isEqual:@""] || ValidProviderID(provider);
    BOOL validEffort = [effort isKindOfClass:NSString.class] && [effort length] <= 32 &&
        (![effort length] || [effort rangeOfString:@"\\A[a-z][a-z0-9_-]*\\z" options:NSRegularExpressionSearch].location == 0);
    return [identifier isKindOfClass:NSString.class] && [identifier length] <= 32 &&
        [identifier rangeOfString:@"\\A[a-z0-9][a-z0-9_-]{0,31}\\z" options:NSRegularExpressionSearch].location == 0 &&
        [title isKindOfClass:NSString.class] && [title length] > 0 && [title length] <= CHONKYFISH_WORK_MAX_TITLE &&
        validProvider && ValidModelID(role[@"model"]) && validEffort && validAvatar &&
        [whenToUse isKindOfClass:NSString.class] && [whenToUse length] <= 500;
}

// Ref names may contain slashes and Unicode. Only the work host resolves
// them against Git and maps a selection to a checkout on disk.
static BOOL ValidBranch(id value) {
    return [value isKindOfClass:NSString.class] && [value length] <= CHONKYFISH_WORK_MAX_PATH &&
        [value canBeConvertedToEncoding:NSUTF8StringEncoding] && ![value hasPrefix:@"-"] &&
        ![value hasPrefix:@"/"] && ![value containsString:@".."] &&
        [value rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location == NSNotFound;
}

// Only registered drivers may own named provider instances.
static BOOL ValidProviderID(id value) {
    if (!ValidIdentifier(value)) return NO;
    NSString *driver = [value componentsSeparatedByString:@"."].firstObject;
    return CHONKYFISH_WORK_EXECUTORS[driver] != nil &&
        [value rangeOfString:@"\\A[a-z0-9_-]+(?:\\.[a-zA-Z0-9_-]+)?\\z" options:NSRegularExpressionSearch].location == 0;
}

static BOOL ValidAPIProviderID(id value) {
    return [value isKindOfClass:NSString.class] && [value hasPrefix:@"api."] && ValidWorkUUID([value substringFromIndex:4]);
}

static BOOL ValidConversationID(id value) {
    return ValidProviderID(value) || ValidAPIProviderID(value);
}

// Project access still uses the native chooser. The host verifies CLI signatures.
static BOOL ValidIssueMessage(NSDictionary *body) {
    NSDictionary *input = body[@"input"];
    if (![input isKindOfClass:NSDictionary.class]) return NO;
    NSString *action = input[@"action"];
    if (![action isKindOfClass:NSString.class]) return NO;
    BOOL thread = body[@"threadId"] != nil;
    if (body.count != (thread ? 4 : 3) || (thread && !ValidWorkUUID(body[@"threadId"]))) return NO;
    if ([action isEqual:@"create"] || [action isEqual:@"rename"]) {
        if (![input[@"title"] isKindOfClass:NSString.class] || [input[@"title"] length] > 2 * CHONKYFISH_WORK_MAX_TITLE)
            return NO;
        if ([action isEqual:@"create"]) return input.count == 2;
    }
    if (![input[@"issueId"] isKindOfClass:NSNumber.class]) return NO;
    if (thread) {
        if ([action isEqual:@"preview"]) return input.count == 3 && ValidWorkUUID(input[@"messageId"]);
        if ([action isEqual:@"publish"]) return ValidWorkUUID(input[@"messageId"]) &&
            (input[@"selection"] ? input.count == 4 && [input[@"selection"] isKindOfClass:NSDictionary.class] : input.count == 3);
        return input.count == 2 && [@[@"link", @"unlink"] containsObject:action];
    }
    if ([action isEqual:@"remove"] || [action isEqual:@"visuals"])
        return input.count == 3 && [input[@"noteId"] isKindOfClass:NSNumber.class];
    if ([action isEqual:@"rename"]) return input.count == 3;
    if ([action isEqual:@"read"] && input[@"cursor"])
        return input.count == 3 && ValidIdentifier(input[@"cursor"]);
    return input.count == 2 && [@[@"read", @"delete"] containsObject:action];
}

static BOOL ValidStorageInput(NSDictionary *input) {
    NSString *action = input[@"action"];
    if (![action isKindOfClass:NSString.class]) return NO;
    if ([@[@"status", @"cancel", @"clearCache"] containsObject:action]) return input.count == 1;
    if ([action isEqual:@"scan"]) {
        if (input.count == 1) return YES;
        return input.count == 2 && ValidWorkFlag(input[@"force"]);
    }
    return NO;
}

static BOOL ValidUtf8NoNul(id value) {
    return [value isKindOfClass:NSString.class] &&
        [(NSString *)value rangeOfCharacterFromSet:[NSCharacterSet characterSetWithRange:NSMakeRange(0, 1)]].location == NSNotFound &&
        [(NSString *)value canBeConvertedToEncoding:NSUTF8StringEncoding];
}

static NSUInteger SpellCodePoints(NSString *value) {
    NSUInteger count = 0;
    for (NSUInteger i = 0; i < value.length; ) {
        unichar c = [value characterAtIndex:i];
        if (CFStringIsSurrogateHighCharacter(c) && i + 1 < value.length &&
            CFStringIsSurrogateLowCharacter([value characterAtIndex:i + 1])) i += 2;
        else i += 1;
        count++;
    }
    return count;
}

static BOOL ValidSpellRevision(id value) {
    if (![value isKindOfClass:NSNumber.class] || ValidWorkFlag(value) ||
        CFGetTypeID((__bridge CFTypeRef)value) != CFNumberGetTypeID() ||
        CFNumberIsFloatType((__bridge CFNumberRef)value)) return NO;
    long long rev = [value longLongValue];
    return rev >= 0 && rev <= 9007199254740991LL;
}

static BOOL ValidSpellsInput(NSDictionary *input) {
    NSString *action = input[@"action"];
    if (![action isKindOfClass:NSString.class]) return NO;
    if ([action isEqual:@"list"]) return input.count == 1;
    if ([action isEqual:@"forget"] || [action isEqual:@"restore"]) {
        return input.count == 3 && ValidIdentifier(input[@"id"]) && ValidSpellRevision(input[@"revision"]);
    }
    if ([action isEqual:@"forge"]) {
        if (input.count != 3 && input.count != 4) return NO;
        if (!ValidWorkUUID(input[@"threadId"]) || !ValidUtf8NoNul(input[@"focus"]) ||
            SpellCodePoints(input[@"focus"]) > CHONKYFISH_WORK_SPELL_MAX_FOCUS_CHARS) return NO;
        if (input.count == 4) {
            id previous = input[@"previous"];
            if (!ValidUtf8NoNul(previous) || SpellCodePoints(previous) > CHONKYFISH_WORK_SPELL_MAX_CHARS) return NO;
        }
        return YES;
    }
    if (![action isEqual:@"save"] || (input.count != 2 && input.count != 4)) return NO;
    if (input.count == 4 && (!ValidIdentifier(input[@"id"]) || !ValidSpellRevision(input[@"revision"]))) return NO;
    NSDictionary *spell = input[@"spell"];
    if (![spell isKindOfClass:NSDictionary.class] || spell.count != 4) return NO;
    NSString *cmd = spell[@"cmd"], *hint = spell[@"hint"], *body = spell[@"body"], *category = spell[@"category"];
    if (!ValidUtf8NoNul(cmd) || cmd.length > 2 * CHONKYFISH_WORK_SPELL_MAX_NAME_CHARS || [cmd containsString:@"/"]) return NO;
    if (!ValidUtf8NoNul(hint) || SpellCodePoints(hint) > 2 * CHONKYFISH_WORK_SPELL_MAX_HINT_CHARS) return NO;
    if (!ValidUtf8NoNul(body) || SpellCodePoints(body) > 2 * CHONKYFISH_WORK_SPELL_MAX_CHARS + 64) return NO;
    return [category isKindOfClass:NSString.class] &&
        [@[@"debug", @"refactor", @"guard", @"ship", @"spark"] containsObject:category];
}

static BOOL ValidWorkMessage(NSDictionary *body) {
    NSString *type = body[@"type"];
    if (([type isEqual:@"openCompanion"] || [type isEqual:@"openScheduledTasks"]) && body.count == 1) return YES;
    if (!ValidIdentifier(body[@"requestId"])) return NO;
    if ([type isEqual:@"issues"]) return ValidIssueMessage(body);
    if ([type isEqual:@"memories"]) return body.count == 3 && [body[@"input"] isKindOfClass:NSDictionary.class] &&
        ValidMemoriesInput(body[@"input"]);
    if ([type isEqual:@"agentRoles"]) return body.count == 3 && [body[@"input"] isKindOfClass:NSDictionary.class] &&
        ValidAgentRolesInput(body[@"input"]);
    if ([type isEqual:@"storage"]) return body.count == 3 && [body[@"input"] isKindOfClass:NSDictionary.class] &&
        ValidStorageInput(body[@"input"]);
    if ([type isEqual:@"spells"]) return body.count == 3 && [body[@"input"] isKindOfClass:NSDictionary.class] &&
        ValidSpellsInput(body[@"input"]);
    if (body.count == 2) return [@[@"snapshot", @"callMonitor", @"loadModels", @"refreshModels", @"chooseProject", @"openScratch", @"openCompanion", @"openScheduledTasks", @"listWorktrees"] containsObject:type];
    // Keep the legacy request above. The shared work store validates filter keys and ranges.
    if ([type isEqual:@"callMonitor"]) {
        NSDictionary *query = body[@"input"];
        return body.count == 3 && [query isKindOfClass:NSDictionary.class] &&
            [query[@"days"] isKindOfClass:NSNumber.class] && !ValidWorkFlag(query[@"days"]);
    }
    if ([type isEqual:@"pinProject"]) return body.count == 4 && ValidWorkUUID(body[@"projectId"]) && ValidWorkFlag(body[@"pinned"]);
    if ([type isEqual:@"cleanWorktrees"]) {
        NSArray *ids = body[@"worktreeIds"];
        if (body.count != 3 || ![ids isKindOfClass:NSArray.class] || !ids.count || ids.count > CHONKYFISH_WORK_MAX_ENTRIES) return NO;
        for (id identifier in ids) if (!ValidWorkUUID(identifier)) return NO;
        return [NSSet setWithArray:ids].count == ids.count;
    }
    if ([type isEqual:@"providerSettings"]) return body.count == 3 && [body[@"input"] isKindOfClass:NSDictionary.class] &&
        [@[@"read", @"usage", @"textGenerators", @"refresh", @"interval", @"save", @"add", @"scope", @"reset", @"delete", @"login", @"logout", @"update", @"cancel"]
            containsObject:body[@"input"][@"action"]];
    if ([type isEqual:@"threadDetails"]) return body.count == 6 && ValidWorkUUID(body[@"threadId"]) &&
        ValidWorkUUID(body[@"projectId"]) && ([body[@"workspaceId"] isEqual:@""] || ValidWorkUUID(body[@"workspaceId"])) &&
        [body[@"input"] isKindOfClass:NSDictionary.class] && ValidIdentifier(body[@"input"][@"action"]);
    if ([type isEqual:@"loadRefs"]) return body.count == 3 && ValidWorkUUID(body[@"projectId"]);
    if ([type isEqual:@"removeProject"]) return body.count == 3 && ValidIdentifier(body[@"projectId"]);
    if ([type isEqual:@"deleteThread"]) return body.count == 3 && ValidIdentifier(body[@"threadId"]);
    if ([type isEqual:@"renameThread"]) return body.count == 4 && ValidWorkUUID(body[@"threadId"]) &&
        [body[@"title"] isKindOfClass:NSString.class] && [body[@"title"] length] <= 2 * CHONKYFISH_WORK_MAX_TITLE;
    if ([type isEqual:@"setSettled"]) return body.count == 4 && ValidWorkUUID(body[@"threadId"]) &&
        ValidWorkFlag(body[@"settled"]);
    if ([type isEqual:@"setSettledRetentionDays"]) {
        NSNumber *days = body[@"days"];
        return body.count == 3 && [days isKindOfClass:NSNumber.class] && !ValidWorkFlag(days) &&
            days.intValue >= 0 && days.intValue <= CHONKYFISH_WORK_MAX_SETTLED_RETENTION_DAYS &&
            days.doubleValue == days.intValue;
    }
    if ([type isEqual:@"createThread"]) return body.count == 4 && ValidIdentifier(body[@"projectId"]) &&
        ValidConversationID(body[@"provider"]);
    if ([type isEqual:@"setFollowUpMode"]) return body.count == 3 && [@[@"steer",@"queue"] containsObject:body[@"mode"]];
    if ([type isEqual:@"setNotice"]) return body.count == 3 && [@[@"off",@"attention",@"all"] containsObject:body[@"level"]];
    if ([type isEqual:@"setLocale"]) return body.count == 3 && [@[@"system",@"zh-CN",@"en"] containsObject:body[@"locale"]];
    if (!ValidIdentifier(body[@"threadId"])) return NO;
    if ([type isEqual:@"setWorkspace"] || [type isEqual:@"switchBranch"]) {
        if (!ValidWorkUUID(body[@"threadId"]) || !ValidWorkUUID(body[@"projectId"]) ||
            !ValidBranch(body[@"branch"]) || !ValidWorkFlag(body[@"isRemote"])) return NO;
        if ([type isEqual:@"switchBranch"]) return body.count == 7 &&
            [body[@"branch"] length] && ValidWorkFlag(body[@"create"]);
        return body.count == 9 && [@[@"worktree", @"local"] containsObject:body[@"envMode"]] &&
            ValidWorkFlag(body[@"startFromOrigin"]) &&
            ([body[@"previousThreadId"] isEqual:@""] || ValidWorkUUID(body[@"previousThreadId"]));
    }
    if ([type isEqual:@"moveSessionDraft"]) return body.count == 5 && ValidWorkUUID(body[@"threadId"]) &&
        ValidWorkUUID(body[@"projectId"]) && ValidWorkUUID(body[@"targetProjectId"]) &&
        ![body[@"targetProjectId"] isEqual:body[@"projectId"]];
    if ([type isEqual:@"history"] || [type isEqual:@"historyIndex"]) return body.count == 4 && [body[@"before"] isKindOfClass:NSString.class] &&
        ([body[@"before"] isEqual:@"latest"] || [[NSUUID alloc] initWithUUIDString:body[@"before"]]);
    if ([type isEqual:@"forkThread"] || [type isEqual:@"correctMessage"]) return body.count == 4 && ValidWorkUUID(body[@"threadId"]) && ValidWorkUUID(body[@"messageId"]);
    if ([type isEqual:@"stepOutput"] || [type isEqual:@"agentThread"]) return body.count == 4 && ValidWorkUUID(body[@"messageId"]);
    if ([type isEqual:@"saveSessionDraft"] || [type isEqual:@"saveDraft"]) {
        id model = body[@"model"];
        if (!ValidDraft(body[@"draft"])) return NO;
        if (model && ValidAPIProviderID(body[@"provider"])) {
            if (![model isKindOfClass:NSString.class] || [model length] > CHONKYFISH_WORK_API_MODEL_LENGTH ||
                [model rangeOfCharacterFromSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].location != NSNotFound ||
                [model rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound) return NO;
        } else if (model && !ValidModelID(model)) return NO;
        if (body[@"modelGeneration"] && ![body[@"modelGeneration"] isEqual:@""] && !ValidWorkUUID(body[@"modelGeneration"])) return NO;
        id effort = body[@"effort"];
        if (effort && (![effort isKindOfClass:NSString.class] || [effort length] > CHONKYFISH_WORK_MAX_REQUEST_ID ||
            ([effort length] && [effort rangeOfString:@"\\A[a-z][a-z0-9_-]*\\z" options:NSRegularExpressionSearch].location != 0))) return NO;
        NSUInteger fields = 4 + (body[@"modelGeneration"] != nil) + (body[@"model"] != nil) + (effort != nil);
        if ([type isEqual:@"saveSessionDraft"]) return body.count == fields + 2 && ValidWorkUUID(body[@"threadId"]) &&
            ValidWorkUUID(body[@"projectId"]) && ValidConversationID(body[@"provider"]);
        if (body[@"provider"]) return body.count == fields + 1 && body[@"model"] &&
            ValidConversationID(body[@"provider"]);
        return body.count == fields;
    }
    if ([type isEqual:@"startTurn"]) {
        id expected = body[@"expectedDraft"];
        BOOL hasExpected = expected != nil;
        if (hasExpected && !ValidDraft(expected)) return NO;
        return body.count == (hasExpected ? 6 : 5) && ValidDraft(body[@"draft"]) && [body[@"draft"] length] > 0 &&
            [body[@"inputId"] isKindOfClass:NSString.class] && [[NSUUID alloc] initWithUUIDString:body[@"inputId"]];
    }
    if (!ValidIdentifier(body[@"turnId"])) return NO;
    if ([type isEqual:@"markRead"]) return body.count == 4 && ValidWorkUUID(body[@"threadId"]) && ValidWorkUUID(body[@"turnId"]);
    if ([type isEqual:@"followUp"]) {
        id expected = body[@"expectedDraft"];
        BOOL hasExpected = expected != nil;
        if (hasExpected && !ValidDraft(expected)) return NO;
        return body.count == (hasExpected ? 8 : 7) && ValidWorkUUID(body[@"inputId"]) &&
            ValidDraft(body[@"draft"]) && [body[@"draft"] length] && [@[@"steer",@"queue"] containsObject:body[@"mode"]];
    }
    if ([type isEqual:@"manageFollowUp"]) return body.count == 6 && ValidWorkUUID(body[@"inputId"]) &&
        [@[@"promote",@"remove",@"edit",@"update",@"discard"] containsObject:body[@"action"]];
    if ([type isEqual:@"cancel"] || [type isEqual:@"stopBackground"] || [type isEqual:@"retryTurn"]) return body.count == 4;
    if ([type isEqual:@"answer"]) return body.count == 6 && ValidIdentifier(body[@"approvalId"]) && ValidIdentifier(body[@"optionId"]);
    if ([type isEqual:@"answerQuestions"]) return body.count == 6 && ValidIdentifier(body[@"approvalId"]) && [body[@"answers"] isKindOfClass:NSArray.class];
    return NO;
}

static NSString *WorkL(NSString *zh, NSString *en) {
    return PetHostProcess.shared.isEnglish ? en : zh;
}

static BOOL ConfirmWorkAction(NSString *title, NSString *detail, NSString *action, BOOL destructive) {
    NSAlert *alert = [NSAlert new];
    if (destructive) alert.alertStyle = NSAlertStyleWarning;
    alert.messageText = title;
    alert.informativeText = detail;
    [alert addButtonWithTitle:WorkL(@"取消", @"Cancel")];
    NSButton *button = [alert addButtonWithTitle:action];
    if (destructive) button.hasDestructiveAction = YES;
    return [alert runModal] == NSAlertSecondButtonReturn;
}

static BOOL ConfirmWorktreeCleanup(NSArray<NSString *> *paths) {
    NSAlert *alert = [NSAlert new];
    alert.messageText = PetHostProcess.shared.isEnglish
        ? [NSString stringWithFormat:@"Clean %lu worktree(s)?", (unsigned long)paths.count]
        : [NSString stringWithFormat:@"清理 %lu 个工作树？", (unsigned long)paths.count];
    NSString *detail = WorkL(
        @"将移除选中的工作树目录，保留 Git 分支和会话。关联的空闲会话会在下次发送时恢复工作树。",
        @"Removes the selected worktree directories while keeping Git branches and conversations. Linked idle conversations will restore their worktree on next send.");
    NSString *directories = [paths componentsJoinedByString:@"\n"];
    if (paths.count <= 3 && directories.length <= 240) {
        alert.informativeText = [NSString stringWithFormat:@"%@\n\n%@", detail, directories];
    } else {
        alert.informativeText = detail;
        NSScrollView *scroll = [NSTextView scrollableTextView];
        scroll.frame = NSMakeRect(0, 0, 420, 144);
        NSTextView *text = (NSTextView *)scroll.documentView;
        text.editable = NO;
        text.font = [NSFont monospacedSystemFontOfSize:NSFont.smallSystemFontSize weight:NSFontWeightRegular];
        text.string = directories;
        alert.accessoryView = scroll;
    }
    [alert addButtonWithTitle:WorkL(@"取消", @"Cancel")];
    [alert addButtonWithTitle:WorkL(@"清理工作树", @"Clean Worktrees")].hasDestructiveAction = YES;
    return [alert runModal] == NSAlertSecondButtonReturn;
}

@interface WorkWindowController : NSObject <WKNavigationDelegate, WKScriptMessageHandler, WKScriptMessageHandlerWithReply, NSWindowDelegate>
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, strong) WKWebView *web;
@property(nonatomic, strong) NSURL *document;
@property(nonatomic, strong) WorkHostProcess *host;
@property(nonatomic, strong) WorkVisualStore *visuals;
@property(nonatomic, strong) WorkBrowser *browser;
@property(nonatomic, strong) WorkTerminal *terminals;
@property(nonatomic, strong) WorkFilePanel *files;
@property(nonatomic, strong) WorkComposer *attachments;
@property(nonatomic, strong) WorkDictation *dictation;
@property(nonatomic) BOOL initialLoad;
@property(nonatomic) BOOL quitting;
@property(nonatomic) BOOL disconnected;
@property(nonatomic) BOOL settingsOverlay;
@property(nonatomic) BOOL pickingMigration;
@property(nonatomic, copy) NSString *pendingOverlaySection;
@property(nonatomic, copy) NSString *pendingModuleTarget;
@property(nonatomic, copy) NSDictionary *pendingScheduledJump;
@property(nonatomic, copy) void (^pendingScheduledJumpReply)(NSDictionary *);
@property(nonatomic, copy) NSNumber *revision;
@property(nonatomic, copy) NSArray<NSDictionary *> *projects;
@property(nonatomic, copy) NSArray<NSDictionary *> *threads;
@property(nonatomic, copy) NSString *noticeLevel;
@property(nonatomic, strong) NSMutableSet<NSString *> *pendingStarts;
@property(nonatomic, strong) NSMutableDictionary<NSString *, void (^)(id, NSString *)> *quickReplies;
@property(nonatomic, copy) NSString *worktreeScan;
@property(nonatomic, copy) NSString *worktreeCleanup;
@property(nonatomic, copy) NSString *memoryResetRequest;
@property(nonatomic, copy) NSDictionary<NSString *, NSString *> *cleanablePaths;
- (BOOL)hasLiveWork;
- (void)openModule:(NSString *)module;
@end

static WorkWindowController *CurrentWork;
static WorkHostProcess *SharedWorkHost;
static BOOL SharedWorkHostHasLiveWork;
static NSString *const LastWorkSelection = @"PanelWorkSelection";
static void (^NoticeHandler)(WorkNoticeKind);

static BOOL StateHasLiveWork(NSDictionary *state) {
    NSArray *threads = [state[@"threads"] isKindOfClass:NSArray.class] ? state[@"threads"] : nil;
    for (NSDictionary *thread in threads) {
        if ([thread isKindOfClass:NSDictionary.class] &&
            (thread[@"background"] || [@[@"starting", @"running", @"waiting", @"cancelling", @"background"] containsObject:thread[@"status"]])) {
            return YES;
        }
    }
    return NO;
}

static WorkHostProcess *EnsureSharedWorkHost(void) {
    if (!SharedWorkHost) {
        SharedWorkHost = [[WorkHostProcess alloc] initWithReply:^(NSDictionary *reply) {
            if ([reply[@"type"] isEqual:@"disconnected"]) {
                SharedWorkHostHasLiveWork = NO;
            } else if ([reply[@"type"] isEqual:@"update"] && [reply[@"state"] isKindOfClass:NSDictionary.class]) {
                SharedWorkHostHasLiveWork = StateHasLiveWork(reply[@"state"]);
            }
        }];
        SharedWorkHost.companionReportEvent = ^(NSDictionary *event) {
            [PetHostProcess.shared forwardWorkReportEvent:event];
        };
    }
    return SharedWorkHost;
}

@implementation WorkWindowController

- (instancetype)init {
    self = [super init];
    if (!self) return nil;
    _document = [NSBundle.mainBundle URLForResource:@"work" withExtension:@"html"];
    if (!_document) return nil;
    _window = PetPanelWindow();
    _window.delegate = self;
    _pendingStarts = [NSMutableSet set];
    _quickReplies = [NSMutableDictionary dictionary];
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    if ([PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK_VISUAL]) {
        _visuals = [[WorkVisualStore alloc] initWithDocument:_document configuration:config];
    }
    __weak WorkWindowController *weakSelf = self;
    PetHostProcess *plugins = PetHostProcess.shared;
    if ([plugins isPluginActive:@CHONKYFISH_PLUGIN_WORK_MCP]) {
        [config.userContentController addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"workMcp"];
    }
    if ([plugins isPluginActive:@CHONKYFISH_PLUGIN_WORK_CUA]) {
        [config.userContentController addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"workCua"];
    }
    [config.userContentController addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"workCompanionSettings"];
    if ([plugins isPluginActive:@CHONKYFISH_PLUGIN_WORK_ATTACHMENTS]) {
        _attachments = [WorkComposer new];
        [config.userContentController addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"workAttachments"];
    }
    if ([plugins isPluginActive:@CHONKYFISH_PLUGIN_WORK_DICTATION]) {
        _dictation = [WorkDictation new];
        [config.userContentController addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"workDictation"];
    }
    if ([plugins isPluginActive:@CHONKYFISH_PLUGIN_WORK_DETAILS]) {
        [config.userContentController addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"workDetails"];
    }
    if ([plugins isPluginActive:@CHONKYFISH_PLUGIN_WORK_CODEX] || [plugins isPluginActive:@CHONKYFISH_PLUGIN_WORK_CUA]) {
        [config.userContentController addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"workCodexAppIcon"];
    }
    BOOL inspector = [plugins isPluginActive:@CHONKYFISH_PLUGIN_WORK_INSPECTOR];
    if (inspector && [plugins isPluginActive:@CHONKYFISH_PLUGIN_WORK_TERMINAL]) {
        _terminals = [WorkTerminal new];
        [config.userContentController addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"workTerminal"];
    }
    if (inspector && [plugins isPluginActive:@CHONKYFISH_PLUGIN_WORK_FILES]) {
        _files = [[WorkFilePanel alloc] initWithConfiguration:config imageRoots:^NSArray *(WKWebView *webView) {
            WorkWindowController *work = weakSelf;
            if (!work || work != CurrentWork || work.quitting || work.disconnected || !WorkEnabled() ||
                webView != work.web || ![webView.URL isEqual:work.document]) return nil;
            NSArray *roots = work.workLinkRoots;
            return work.attachments ? [roots arrayByAddingObject:work.attachments.directory] : roots;
        } selectedThread:^NSString *{
            return [NSUserDefaults.standardUserDefaults dictionaryForKey:LastWorkSelection][@"threadId"];
        }];
        [config.userContentController addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"workFiles"];
    }
    config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
    config.preferences.javaScriptCanOpenWindowsAutomatically = NO;
    [config.userContentController addScriptMessageHandler:self name:@"work"];
    BOOL browser = inspector && [plugins isPluginActive:@CHONKYFISH_PLUGIN_WORK_BROWSER];
    BOOL automation = browser && [plugins isPluginActive:@CHONKYFISH_PLUGIN_WORK_AUTOMATION];
    // The trusted tab router also runs while the companion occupies the window.
    if (automation) config.preferences.inactiveSchedulingPolicy = WKInactiveSchedulingPolicyNone;
    [PanelAppearance configure:config window:_window];
    [PanelWelcome configure:config onChooseWork:^{}];
    _web = [[WKWebView alloc] initWithFrame:_window.contentView.bounds configuration:config];
    NSURL *appearanceDocument = _document;
    [PanelAppearance bind:_web allows:^BOOL(NSURL *url) { return [url isEqual:appearanceDocument]; }];
    [PanelWelcome bind:_web surface:@"work" allows:^BOOL(NSURL *url) { return [url isEqual:appearanceDocument]; }];
    _web.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    _web.navigationDelegate = self;
    if (browser) {
        _browser = [[WorkBrowser alloc] initWithWebView:_web automation:automation foreground:^BOOL {
            return weakSelf.window.contentView == weakSelf.web && weakSelf.window.isVisible;
        }];
        [config.userContentController addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"workBrowser"];
        if (automation) {
            [config.userContentController addScriptMessageHandlerWithReply:self
                contentWorld:WKContentWorld.pageWorld name:@"workAutomation"];
            [config.userContentController addScriptMessageHandlerWithReply:self
                contentWorld:WKContentWorld.pageWorld name:@"workQuickDecision"];
        }
    }
    if (_files || _browser || _terminals) [config.userContentController addScriptMessageHandlerWithReply:self
        contentWorld:WKContentWorld.pageWorld name:@"workTabMenu"];
    [config.userContentController addScriptMessageHandlerWithReply:self
        contentWorld:WKContentWorld.pageWorld name:@"workThreadMenu"];
    if (_files || _browser) [config.userContentController addScriptMessageHandler:self
        contentWorld:WKContentWorld.defaultClientWorld name:@"workLink"];
    _host = EnsureSharedWorkHost();
    [_host setReplyHandler:^(NSDictionary *reply) { [weakSelf receiveFromHost:reply]; }];
    SharedWorkHostHasLiveWork = NO;
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(onLocaleChanged:)
        name:ChonkyFishLocaleChangedNotification object:PetHostProcess.shared];
    if (_browser.automation) {
        _host.browserRequest = ^(NSDictionary *request, void (^finish)(NSDictionary *)) {
            WorkWindowController *work = weakSelf;
            if (!work || work != CurrentWork || !work.browser || work.quitting || work.disconnected ||
                !ValidWorkUUID(request[@"threadId"]) ||
                !ValidWorkUUID(request[@"turnId"])) {
                finish(@{@"error":@"Browser unavailable in this workbench."});
                return;
            }
            if (![work.web.URL isEqual:work.document]) {
                if (work.web.loading || work.initialLoad) finish(@{@"pending":@YES, @"retry":@YES});
                else finish(@{@"error":@"Browser unavailable in this workbench."});
                return;
            }
            [work.browser automate:request reply:finish];
        };
        _host.browserCancel = ^(NSString *identifier) {
            WorkWindowController *work = weakSelf;
            [work.browser cancelAutomation:identifier];
        };
    }
    _host.notice = ^(WorkNoticeKind kind) { [weakSelf presentNotice:kind]; };
    [self loadDocument];
    return self;
}

- (void)loadDocument {
    [_dictation cancel];
    [_files reset];
    [_visuals reset];
    _cleanablePaths = nil;
    _worktreeScan = nil;
    // Keep project and thread IDs out of the companion document, URLs and work commands.
    WKUserContentController *controller = _web.configuration.userContentController;
    [controller removeAllUserScripts];
    [PanelAppearance installScript:controller];
    [PanelWelcome installScript:controller];
    // Scripted anchor.click() can also look like link activation. Keep the
    // trusted-gesture check and its handler outside the page's script world.
    NSString *links = @"document.addEventListener('click', e => {"
        "const a = e.target.closest?.('a[href],button[data-preview-href],button[data-external-href]');"
        "if (!a || a.target || a.hasAttribute('download')) return;"
        "const external = a.matches('#inspector button[data-external-href]');"
        "if (!external && !a.closest('#messages,#agentFeed,#changes,#approvals,"
        "#issuePage .issue-note .chat-markdown,dialog.issue-dialog .chat-markdown')) return;"
        "const href = external ? a.dataset.externalHref : a.dataset.previewHref || a.getAttribute('href');"
        "if (!/^(?:https?|file):\\/\\//i.test(href)) return;"
        "e.preventDefault();"
        "if (e.isTrusted && e.button === 0) window.webkit.messageHandlers.workLink.postMessage("
        "{href,external,line:Number(a.dataset.line)||0});"
        "}, true)";
    if (_files || _browser) [controller addUserScript:[[WKUserScript alloc] initWithSource:links injectionTime:WKUserScriptInjectionTimeAtDocumentStart
        forMainFrameOnly:YES inContentWorld:WKContentWorld.defaultClientWorld]];
    if (_browser.automation) {
        [controller addUserScript:[[WKUserScript alloc] initWithSource:@"window.workBrowserMultiple = true;"
            injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
    }
    NSDictionary *saved = [NSUserDefaults.standardUserDefaults dictionaryForKey:LastWorkSelection];
    id project = saved[@"projectId"], thread = saved[@"threadId"];
    if (ValidWorkUUID(project) && (!thread || ValidWorkUUID(thread))) {
        NSDictionary *selection = @{@"projectId":project, @"threadId":thread ?: NSNull.null};
        NSData *data = [NSJSONSerialization dataWithJSONObject:selection options:0 error:NULL];
        NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        NSString *source = [@"window.initialWorkSelection = " stringByAppendingString:json];
        [controller addUserScript:[[WKUserScript alloc] initWithSource:source
            injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
    }
    _initialLoad = YES;
    [_web loadFileURL:_document allowingReadAccessToURL:_document];
}

- (void)rememberSelection:(NSDictionary *)body {
    if (body.count != 3) return;
    id project = body[@"projectId"], thread = body[@"threadId"];
    NSUserDefaults *defaults = NSUserDefaults.standardUserDefaults;
    if (project == NSNull.null && thread == NSNull.null) {
        [defaults removeObjectForKey:LastWorkSelection];
    } else if (ValidWorkUUID(project)) {
        if (thread == NSNull.null) {
            [defaults setObject:@{@"projectId":project} forKey:LastWorkSelection];
        } else if (ValidWorkUUID(thread) && [[self thread:thread][@"projectId"] isEqual:project]) {
            [defaults setObject:@{@"projectId":project, @"threadId":thread} forKey:LastWorkSelection];
        }
    }
}

- (BOOL)isForeground {
    return _window.contentView == _web && _window.isKeyWindow;
}

- (BOOL)hasLiveWork {
    if (_pendingStarts.count) return YES;
    for (NSDictionary *thread in _threads) {
        if (thread[@"background"] || [@[@"starting", @"running", @"waiting", @"cancelling", @"background"] containsObject:thread[@"status"]]) return YES;
    }
    return NO;
}

- (BOOL)windowShouldClose:(id)sender {
    (void)sender;
    if (_window.contentView == _web) [PanelWelcome clearPreStageForWindow:_window];
    [_dictation cancel];
    [SpeakerProfile.shared cancelActiveEnrollment];
    // The controller and its pipe outlive the hidden window, including any in-flight save.
    FlushWorkDrafts(^(BOOL saved) { });
    return YES;
}

- (void)show {
    [self closeSettingsOverlay];
    PetShowPanelPage(_web, YES);
}

- (BOOL)isOverlayVisible {
    return _settingsOverlay && _web.superview != nil && _web.superview == _window.contentView;
}

- (void)presentOverlayWithSection:(NSString *)section {
    if (!WorkEnabled() || _quitting || !_window || !_window.contentView || _window.contentView == _web) return;
    if (_web.loading || _initialLoad || ![_web.URL isEqual:_document]) {
        _pendingOverlaySection = section ?: @"";
        return;
    }
    _pendingOverlaySection = nil;
    _settingsOverlay = YES;
    [_web setHidden:YES];
    [_web setValue:@NO forKey:@"drawsBackground"];
    _web.frame = _window.contentView.bounds;
    _web.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    if (_web.superview != _window.contentView) [_window.contentView addSubview:_web];
    [PanelAppearance setOverlayWebView:_web];
    __weak typeof(self) weakSelf = self;
    [_web callAsyncJavaScript:@"globalThis.openWorkSettingsOverlay?.(section || undefined)"
        arguments:@{@"section": section ?: @""} inFrame:nil inContentWorld:WKContentWorld.pageWorld
        completionHandler:^(id result, NSError *error) {
            (void)result; (void)error;
            typeof(self) strongSelf = weakSelf;
            if (!strongSelf || !strongSelf.settingsOverlay || strongSelf.quitting ||
                strongSelf.web.superview != strongSelf.window.contentView || strongSelf.window.contentView == strongSelf.web) return;
            [strongSelf.web setHidden:NO];
            [strongSelf.window makeFirstResponder:strongSelf.web];
        }];
}

- (void)openScheduledRunProject:(NSString *)projectId thread:(NSString *)threadId turn:(NSString *)turnId reply:(void (^)(NSDictionary *))reply {
    if (!reply) return;
    if (!WorkEnabled() || _quitting || _disconnected || !_web) {
        reply(@{ @"ok": @NO, @"reason": @"work_unavailable", @"error": @{ @"code": @"WORK_UNAVAILABLE", @"message": @"工作台暂不可用。" } });
        return;
    }
    if (_pendingScheduledJumpReply) {
        void (^prev)(NSDictionary *) = _pendingScheduledJumpReply;
        _pendingScheduledJumpReply = nil;
        _pendingScheduledJump = nil;
        prev(@{ @"ok": @NO, @"error": @{ @"code": @"CANCELLED", @"message": @"已被新的跳转请求取代。" } });
    }
    if (_web.loading || _initialLoad || ![_web.URL isEqual:_document]) {
        _pendingScheduledJump = @{ @"projectId": projectId, @"threadId": threadId, @"turnId": turnId };
        _pendingScheduledJumpReply = [reply copy];
        return;
    }
    __weak typeof(self) weakSelf = self;
    [_web callAsyncJavaScript:@"return await globalThis.openScheduledWorkRun?.({projectId, threadId, turnId})"
        arguments:@{ @"projectId": projectId, @"threadId": threadId, @"turnId": turnId }
        inFrame:nil inContentWorld:WKContentWorld.pageWorld
        completionHandler:^(id result, NSError *error) {
            typeof(self) strongSelf = weakSelf;
            if (!strongSelf || strongSelf != CurrentWork || strongSelf.quitting || strongSelf.disconnected || !WorkEnabled()) {
                reply(@{ @"ok": @NO, @"reason": @"work_unavailable", @"error": @{ @"code": @"WORK_UNAVAILABLE", @"message": @"工作台暂不可用。" } });
                return;
            }
            if (error || ![result isKindOfClass:NSDictionary.class]) {
                reply(@{ @"ok": @NO, @"reason": @"work_unavailable", @"error": @{ @"code": @"WORK_UNAVAILABLE", @"message": @"工作台暂不可用。" } });
                return;
            }
            if ([result[@"ok"] isEqual:@YES]) {
                [strongSelf show];
                reply(@{ @"ok": @YES });
            } else {
                NSString *reason = [result[@"reason"] isKindOfClass:NSString.class] ? result[@"reason"] : @"work_thread_missing";
                NSString *code = [reason isEqual:@"work_unavailable"] ? @"WORK_UNAVAILABLE" : @"NOT_FOUND";
                reply(@{
                    @"ok": @NO,
                    @"reason": reason,
                    @"error": @{ @"code": code, @"message": @"原工作会话不可用。" },
                });
            }
        }];
}

- (void)closeSettingsOverlay {
    [SpeakerProfile.shared cancelActiveEnrollment];
    BOOL hadOverlay = _settingsOverlay || (_web.superview != nil && _window.contentView != _web);
    _settingsOverlay = NO;
    _pendingOverlaySection = nil;
    [PanelAppearance setOverlayWebView:nil];
    if (_web.superview && _window.contentView != _web) [_web removeFromSuperview];
    [_web setHidden:NO];
    [_web setValue:@YES forKey:@"drawsBackground"];
    if (hadOverlay) {
        [_web callAsyncJavaScript:@"globalThis.closeWorkSettingsOverlay?.()"
            arguments:@{} inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:nil];
        PetRestoreCompanionSettingsFocus();
    }
}

- (void)onLocaleChanged:(NSNotification *)note {
    if ([note.userInfo[@"source"] isEqual:@"companion"] && self == CurrentWork && !_disconnected && !_quitting && _host && [_web.URL isEqual:_document]) {
        [_host send:@{@"type":@"snapshot", @"requestId":[@"locale-" stringByAppendingString:NSUUID.UUID.UUIDString]}];
    }
}

- (void)invalidate {
    [SpeakerProfile.shared cancelActiveEnrollment];
    [NSNotificationCenter.defaultCenter removeObserver:self name:ChonkyFishLocaleChangedNotification object:PetHostProcess.shared];
    [_dictation cancel];
    [_files reset];
    _window.delegate = nil;
    [_browser reset];
    [_terminals reset];
    for (NSString *name in @[@"workMcp", @"workCua", @"workCompanionSettings", @"workCodexAppIcon", @"workTerminal", @"workTabMenu", @"workThreadMenu", @"workFiles", @"workBrowser", @"workAutomation", @"workQuickDecision", @"workAttachments", @"workDictation", @"workDetails"])
        [_web.configuration.userContentController removeScriptMessageHandlerForName:name];
    [PanelAppearance setOverlayWebView:nil];
    if (_pendingScheduledJumpReply) {
        void (^pendingJump)(NSDictionary *) = _pendingScheduledJumpReply;
        _pendingScheduledJumpReply = nil;
        _pendingScheduledJump = nil;
        pendingJump(@{ @"ok": @NO, @"reason": @"work_unavailable", @"error": @{ @"code": @"WORK_UNAVAILABLE", @"message": @"工作台已关闭。" } });
    }
    if (_web.superview && _window.contentView != _web) [_web removeFromSuperview];
    for (void (^pendingReply)(id, NSString *) in _quickReplies.allValues) pendingReply(nil, @"工作台已关闭。");
    [_quickReplies removeAllObjects];
    [_visuals reset];
    [_web.configuration.userContentController removeScriptMessageHandlerForName:@"workVisual"];
    [_web.configuration.userContentController removeScriptMessageHandlerForName:@"work"];
    [_web.configuration.userContentController removeScriptMessageHandlerForName:@"workLink" contentWorld:WKContentWorld.defaultClientWorld];
    [PanelWelcome detach:_web.configuration.userContentController];
    if (_window.contentView == _web || !_window.contentView) {
        [PanelWelcome clearPreStageForWindow:_window];
    }
    [_web stopLoading];
    if (_window.contentView == _web) _window.contentView = nil;
    _web = nil; // The web view configuration retains its scheme handler.
    if (SharedWorkHost == _host) SharedWorkHost = nil;
    SharedWorkHostHasLiveWork = NO;
    [_host stop];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    if (self != CurrentWork || _quitting || !WorkEnabled() || webView != _web) return;
    [SpeakerProfile.shared cancelActiveEnrollment];
    // Only the workbench process terminated. The separate website processes
    // and the live CLI may still be running.
    for (void (^pendingReply)(id, NSString *) in _quickReplies.allValues) pendingReply(nil, @"工作台已重新加载。");
    [_quickReplies removeAllObjects];
    if (_pendingScheduledJumpReply) {
        void (^pendingJump)(NSDictionary *) = _pendingScheduledJumpReply;
        _pendingScheduledJumpReply = nil;
        _pendingScheduledJump = nil;
        pendingJump(@{ @"ok": @NO, @"reason": @"work_unavailable", @"error": @{ @"code": @"WORK_UNAVAILABLE", @"message": @"工作台已重新加载。" } });
    }
    if (webView == _web && _window.contentView == _web) {
        [PanelWelcome clearPreStageForWindow:_window];
    }
    [_terminals reset]; // Terminal canvases belonged to the terminated document.
    [_browser beginReload];
    [self loadDocument];
}

- (void)webView:(WKWebView *)webView didStartProvisionalNavigation:(WKNavigation *)navigation {
    (void)navigation;
    if (webView == _web) [SpeakerProfile.shared cancelActiveEnrollment];
}

- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)navigation;
    (void)error;
    if (webView == _web && _window.contentView == _web) {
        [PanelWelcome clearPreStageForWindow:_window];
    }
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)navigation;
    (void)error;
    if (webView == _web && _window.contentView == _web) {
        [PanelWelcome clearPreStageForWindow:_window];
    }
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    (void)navigation;
    if (webView == _web) {
        [PanelWelcome finishPreStageNavigation:webView inWindow:_window];
        if (_pendingOverlaySection != nil) {
            NSString *section = _pendingOverlaySection;
            _pendingOverlaySection = nil;
            [self presentOverlayWithSection:section];
        }
        if (_pendingScheduledJump && _pendingScheduledJumpReply) {
            NSDictionary *jump = _pendingScheduledJump;
            void (^jumpReply)(NSDictionary *) = _pendingScheduledJumpReply;
            _pendingScheduledJump = nil;
            _pendingScheduledJumpReply = nil;
            [self openScheduledRunProject:jump[@"projectId"] thread:jump[@"threadId"] turn:jump[@"turnId"] reply:jumpReply];
        }
        if (_pendingModuleTarget.length) {
            NSString *target = _pendingModuleTarget;
            _pendingModuleTarget = nil;
            [_web callAsyncJavaScript:@"globalThis.openWorkModule?.(target)" arguments:@{ @"target":target }
                inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:nil];
        }
    }
}

- (void)openModule:(NSString *)module {
    if (![module isEqual:@"monitor"] && ![module isEqual:@"sessions"]) return;
    if (_web.loading || _initialLoad || ![_web.URL isEqual:_document]) {
        _pendingModuleTarget = module;
        return;
    }
    [_web callAsyncJavaScript:@"globalThis.openWorkModule?.(target)" arguments:@{ @"target":module }
        inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:nil];
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action
        decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    BOOL allowed = _initialLoad && webView == _web && action.targetFrame.isMainFrame &&
                   [action.request.URL isEqual:_document] && WorkEnabled();
    if (allowed) _initialLoad = NO;
    else if (webView == _web && !_quitting && WorkEnabled() && [_web.URL isEqual:_document])
        allowed = [_visuals allowsFrame:action];
    decisionHandler(allowed ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

// Only the pipe's reply to the outstanding scan can authorize a cleanup
// prompt. Never accept a path, a permission flag or a display name from JS.
- (void)receiveFromHost:(NSDictionary *)reply {
    NSString *reqId = [reply[@"requestId"] isKindOfClass:NSString.class] ? reply[@"requestId"] : nil;
    void (^quickReply)(id, NSString *) = reqId ? _quickReplies[reqId] : nil;
    if (quickReply) {
        [_quickReplies removeObjectForKey:reqId];
        if (reply[@"ok"] == (__bridge id)kCFBooleanTrue && [reply[@"quickDecision"] isKindOfClass:NSDictionary.class]) {
            quickReply(reply[@"quickDecision"], nil);
        } else {
            NSString *error = [reply[@"error"] isKindOfClass:NSString.class] ? reply[@"error"] : @"无法读取快速决策状态。";
            quickReply(nil, error);
        }
        return;
    }
    if ([_worktreeScan isEqual:reply[@"requestId"]]) {
        _worktreeScan = nil;
        NSArray *rows = reply[@"worktrees"];
        if (reply[@"ok"] == (__bridge id)kCFBooleanTrue && [rows isKindOfClass:NSArray.class]) {
            NSMutableDictionary *paths = [NSMutableDictionary dictionary];
            for (NSDictionary *row in rows) {
                if (![row isKindOfClass:NSDictionary.class] || row[@"canClean"] != (__bridge id)kCFBooleanTrue) continue;
                NSString *identifier = row[@"id"], *path = row[@"path"];
                if (!ValidWorkUUID(identifier) || paths[identifier] || ![path isKindOfClass:NSString.class] ||
                    !path.absolutePath || [path rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound) {
                    paths = nil;
                    break;
                }
                paths[identifier] = path;
            }
            self.cleanablePaths = paths;
        }
    }
    if ([_worktreeCleanup isEqual:reply[@"requestId"]]) _worktreeCleanup = nil;
    [self respond:reply];
}

- (void)respond:(NSDictionary *)reply {
    if (self != CurrentWork || !WorkEnabled()) return;
    if (reply[@"requestId"]) [_pendingStarts removeObject:reply[@"requestId"]];
    if ([reply[@"type"] isEqual:@"disconnected"]) {
        _disconnected = YES;
        for (void (^pendingReply)(id, NSString *) in _quickReplies.allValues) pendingReply(nil, @"工作台连接已断开");
        [_quickReplies removeAllObjects];
        [_dictation cancel];
        [_files reset];
        [_browser reset];
        [_terminals reset];
        _worktreeScan = nil;
        _worktreeCleanup = nil;
        _cleanablePaths = nil;
        _revision = nil;
        _noticeLevel = nil;
    }
    NSDictionary *state = reply[@"state"];
    if ([state isKindOfClass:NSDictionary.class] && [state[@"threads"] isKindOfClass:NSArray.class]) {
        // A buffered push can trail the reply to a newer command. Match the page's revision guard.
        NSNumber *revision = state[@"revision"];
        if ([revision isKindOfClass:NSNumber.class] && (!_revision || [revision compare:_revision] != NSOrderedAscending)) {
            _revision = revision;
            _disconnected = NO;
            _projects = [state[@"projects"] isKindOfClass:NSArray.class] ? state[@"projects"] : nil;
            _threads = state[@"threads"];
            [_files recordThreads:_threads];
            _noticeLevel = state[@"noticeEnabled"] == (__bridge id)kCFBooleanTrue ? state[@"noticeLevel"] : nil;
            NSString *resolvedLocale = state[@"resolvedLocale"];
            if ([resolvedLocale isKindOfClass:NSString.class]) {
                [PetHostProcess.shared updateLocale:resolvedLocale source:@"work"];
            }
        }
    }
    if (![_web.URL isEqual:_document]) return;
    if (_files && !_disconnected && reply[@"threadId"] && [reply[@"ok"] isEqual:@YES] && [self thread:reply[@"threadId"]]) {
        [_files recordMessages:reply[@"messages"] thread:reply[@"threadId"]];
        for (NSDictionary *agent in reply[@"agents"]) [_files recordMessages:agent[@"messages"] thread:reply[@"threadId"]];
    }
    // Marshal data as a WebKit argument. Drafts and filenames are never evaluated as JavaScript.
    [_web callAsyncJavaScript:@"window.receiveWork(response)" arguments:@{@"response":reply}
                      inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:nil];
}

- (BOOL)desktopAvailable {
    NSDictionary *session = CFBridgingRelease(CGSessionCopyCurrentDictionary());
    if (![session[(__bridge NSString *)kCGSessionOnConsoleKey] boolValue] ||
        [session[@"CGSSessionScreenIsLocked"] boolValue] || CGDisplayIsAsleep(CGMainDisplayID())) return NO;
    INFocusStatusCenter *focus = INFocusStatusCenter.defaultCenter;
    return focus.authorizationStatus != INFocusStatusAuthorizationStatusAuthorized || !focus.focusStatus.isFocused.boolValue;
}

- (BOOL)allowsNotice:(WorkNoticeKind)kind {
    if (self != CurrentWork || !NoticeHandler || self.isForeground || NSApp.modalWindow || _quitting || _disconnected) return NO;
    if (![_noticeLevel isEqual:@"all"] && !(kind == WorkNoticeAttention && [_noticeLevel isEqual:@"attention"])) return NO;
    return WorkEnabled() &&
        [PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK_NOTICE] && [self desktopAvailable];
}

- (void)presentNotice:(WorkNoticeKind)kind {
    if (![self allowsNotice:kind]) return;
    __weak WorkWindowController *weakSelf = self;
    [PetHostProcess.shared ifPetAvailable:^{
        if ([weakSelf allowsNotice:kind]) NoticeHandler(kind);
    }];
}

- (NSURL *)chooseDirectory {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.title = WorkL(@"选择工作项目", @"Choose Work Project");
    panel.prompt = WorkL(@"打开项目", @"Open Project");
    panel.canChooseDirectories = YES;
    panel.canChooseFiles = NO;
    panel.allowsMultipleSelection = NO;
    panel.canCreateDirectories = YES;
    return [panel runModal] == NSModalResponseOK ? panel.URL : nil;
}

- (NSDictionary *)thread:(NSString *)identifier {
    for (NSDictionary *thread in _threads) if ([thread[@"id"] isEqual:identifier]) return thread;
    return nil;
}

- (NSDictionary *)confirmedRemoval:(NSDictionary *)body {
    if ([body[@"type"] isEqual:@"removeProject"]) {
        return ConfirmWorkAction(
            WorkL(@"从工作台移除这个项目？", @"Remove this project from Workbench?"),
            WorkL(@"工作台会删除这个项目下的会话和草稿。项目文件和本机 CLI 登录状态不受影响，CLI 和云端历史需另行管理。",
                  @"Workbench will delete conversations and drafts under this project. Project files and local CLI logins are untouched; manage CLI/cloud history separately."),
            WorkL(@"移除项目", @"Remove Project"), NO) ? body : nil;
    }
    NSDictionary *thread = [self thread:body[@"threadId"]];
    NSString *path = thread[@"worktreePath"];
    if ([PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK_DETAILS] &&
        thread[@"canDeleteWorktree"] == (__bridge id)kCFBooleanTrue && ValidWorkUUID(thread[@"workspaceId"]) &&
        [path isKindOfClass:NSString.class] && path.absolutePath) {
        NSAlert *alert = [NSAlert new];
        alert.messageText = WorkL(@"删除这条会话时也删除工作树？", @"Also delete the worktree for this conversation?");
        alert.informativeText = PetHostProcess.shared.isEnglish
            ? [NSString stringWithFormat:@"Only this conversation uses this worktree.\n%@\n\nDeleting the worktree removes this folder while keeping the Git branch. Worktrees with uncommitted changes or other users are kept.", path]
            : [NSString stringWithFormat:@"只有这条会话使用此工作树。\n%@\n\n删除工作树会移除该目录并保留 Git 分支。若存在未提交的改动或其他会话正在使用，工作树会保留。", path];
        [alert addButtonWithTitle:WorkL(@"取消", @"Cancel")];
        [alert addButtonWithTitle:WorkL(@"只删除会话", @"Delete Conversation Only")];
        [alert addButtonWithTitle:WorkL(@"同时删除工作树", @"Delete Conversation & Worktree")].hasDestructiveAction = YES;
        NSModalResponse choice = [alert runModal];
        if (choice == NSAlertSecondButtonReturn) return body;
        if (choice != NSAlertThirdButtonReturn) return nil;
        // A snapshot can arrive while the modal is open. Authorize only the
        // binding shown in the dialog. The host checks references again.
        NSDictionary *current = [self thread:body[@"threadId"]];
        if (current[@"canDeleteWorktree"] != (__bridge id)kCFBooleanTrue ||
            ![current[@"workspaceId"] isEqual:thread[@"workspaceId"]] ||
            ![current[@"worktreePath"] isEqual:path]) return nil;
        NSMutableDictionary *command = [body mutableCopy];
        command[@"expectedWorkspaceId"] = thread[@"workspaceId"];
        command[@"deleteWorktree"] = @YES;
        return command;
    }
    if ([thread[@"isDraft"] isEqual:@YES]) {
        return ConfirmWorkAction(
            WorkL(@"丢弃这份草稿？", @"Discard this draft?"),
            WorkL(@"工作台会永久删除这份草稿。项目文件会保留。", @"Workbench will permanently delete this draft. Project files are untouched."),
            WorkL(@"丢弃草稿", @"Discard Draft"), NO) ? body : nil;
    }
    return ConfirmWorkAction(
        WorkL(@"删除这条工作会话？", @"Delete this conversation?"),
        WorkL(@"工作台会删除这条会话和草稿。项目文件和本机 CLI 登录状态不受影响，CLI 和云端历史需另行管理。",
              @"Workbench will delete this conversation and draft. Project files and local CLI logins are untouched; manage CLI/cloud history separately."),
        WorkL(@"删除会话", @"Delete Conversation"), NO) ? body : nil;
}

- (BOOL)canAnswer:(NSDictionary *)request {
    NSDictionary *thread = [self thread:request[@"threadId"]];
    if (![thread[@"status"] isEqual:@"waiting"] || ![thread[@"turnId"] isEqual:request[@"turnId"]]) return NO;
    for (NSDictionary *approval in thread[@"approvals"]) {
        if (![approval[@"id"] isEqual:request[@"approvalId"]]) continue;
        if ([request[@"type"] isEqual:@"answerQuestions"]) {
            NSArray *questions = approval[@"questions"], *answers = request[@"answers"];
            return questions.count && (!answers.count || answers.count == questions.count);
        }
        for (NSDictionary *option in approval[@"options"]) if ([option[@"id"] isEqual:request[@"optionId"]]) return YES;
    }
    return NO;
}

- (NSArray<NSString *> *)workLinkRoots {
    NSDictionary *selection = [NSUserDefaults.standardUserDefaults dictionaryForKey:LastWorkSelection];
    NSDictionary *thread = [self thread:selection[@"threadId"]];
    NSMutableArray *roots = [NSMutableArray array];
    for (NSDictionary *project in _projects) {
        if (![project[@"id"] isEqual:selection[@"projectId"]] || ![project[@"unavailable"] isEqual:@NO]) continue;
        if (project[@"path"] && ![project[@"scratch"] boolValue]) [roots addObject:project[@"path"]];
        // A checkout awaiting its first turn has a JSON null path.
        NSString *tree = thread[@"worktreePath"];
        if ([thread[@"projectId"] isEqual:project[@"id"]] && [thread[@"worktreeUnavailable"] isEqual:@NO] &&
            [thread[@"worktreeCleaned"] isEqual:@NO] && [tree isKindOfClass:NSString.class] && tree.absolutePath)
            [roots addObject:tree];
        break;
    }
    return roots;
}

- (void)activateWorkLink:(NSDictionary *)request {
    NSString *href = request[@"href"];
    if (_quitting || _disconnected || !self.isForeground || ![href isKindOfClass:NSString.class] ||
        href.length > CHONKYFISH_WORK_BROWSER_MAX_URL || !ValidWorkFlag(request[@"external"]) ||
        ![request[@"line"] isKindOfClass:NSNumber.class]) return;
    // Only a separate, explicit toolbar gesture may leave the workbench.
    BOOL file = [href hasPrefix:@"file:///"];
    if ((file && !_files) || (!file && !_browser)) return;
    if ([request[@"external"] boolValue]) {
        NSURL *url = WorkPreviewURL(href) ?: WorkLinkDestination(href, @[], NO);
        if (url.isFileURL) [NSWorkspace.sharedWorkspace activateFileViewerSelectingURLs:@[url]];
        else if (url) [NSWorkspace.sharedWorkspace openURL:url];
        return;
    }
    if (![href hasPrefix:@"file:///"] && !WorkLinkDestination(href, @[], NO)) return;
    [_web callAsyncJavaScript:@"window.openWorkPreview(href,line)" arguments:@{@"href":href,@"line":request[@"line"]}
                      inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:nil];
}

// Use the existing settings owner. Never expose its port or a general HTTP client to work.html.
- (void)settingsRequest:(NSDictionary *)body routes:(NSDictionary *)routes timeout:(NSTimeInterval)timeout
               maxBytes:(NSUInteger)maxBytes invalid:(NSString *)invalid tooLarge:(NSString *)tooLarge
            unavailable:(NSString *)unavailable reply:(void (^)(id, NSString *))reply {
    NSArray *route = routes[body[@"action"]];
    NSDictionary *input = body[@"input"];
    NSInteger port = PetHostProcess.shared.currentPort;
    if (!route || !port || ![input isKindOfClass:NSDictionary.class] || ![NSJSONSerialization isValidJSONObject:input]) {
        reply(nil, invalid);
        return;
    }
    NSString *url = [NSString stringWithFormat:@"http://127.0.0.1:%ld%@", (long)port, route[1]];
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:url]];
    request.HTTPMethod = route[0];
    request.timeoutInterval = timeout;
    if (![route[0] isEqual:@"GET"]) {
        NSData *data = [NSJSONSerialization dataWithJSONObject:input options:0 error:nil];
        if (!data || data.length > maxBytes) { reply(nil, tooLarge); return; }
        request.HTTPBody = data;
        [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    }
    [[[NSURLSession sharedSession] dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        id result = !error && data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
        dispatch_async(dispatch_get_main_queue(), ^{
            if (port == PetHostProcess.shared.currentPort && [result isKindOfClass:NSDictionary.class]) reply(result, nil);
            else reply(nil, unavailable);
        });
    }] resume];
}

- (void)quickDecisionRequest:(NSDictionary *)body reply:(void (^)(id, NSString *))reply {
    if (_disconnected || _quitting) {
        reply(nil, @"工作台连接已断开");
        return;
    }
    NSString *action = body[@"action"];
    if (![@[@"status", @"install", @"cancel", @"enable", @"disable", @"configure"] containsObject:action]) {
        reply(nil, @"快速决策请求无效。");
        return;
    }
    NSString *requestId = [NSUUID UUID].UUIDString.lowercaseString;
    NSMutableDictionary *command = [@{ @"type": @"quickDecision", @"requestId": requestId, @"action": action } mutableCopy];
    if ([action isEqual:@"configure"]) {
        if ([body[@"mode"] isKindOfClass:NSString.class]) command[@"mode"] = body[@"mode"];
        if ([body[@"idleMinutes"] isKindOfClass:NSNumber.class]) command[@"idleMinutes"] = body[@"idleMinutes"];
        if ([body[@"parallelism"] isKindOfClass:NSNumber.class]) command[@"parallelism"] = body[@"parallelism"];
    }
    _quickReplies[requestId] = [reply copy];
    [_host send:command];
}

- (void)companionHttpRequest:(NSArray *)route input:(id)input expectedRevision:(NSString *)revision reply:(void (^)(id, NSString *))reply {
    NSInteger port = PetHostProcess.shared.currentPort;
    if (!route || !port) {
        reply(@{@"ok": @NO, @"status": @0, @"error": @"陪伴服务暂不可用"}, nil);
        return;
    }
    NSString *method = route[0];
    NSString *path = route[1];
    NSString *url = [NSString stringWithFormat:@"http://127.0.0.1:%ld%@", (long)port, path];
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:url]];
    request.HTTPMethod = method;
    request.timeoutInterval = CHONKYFISH_MCP_SETTINGS_TIMEOUT;
    if (revision.length == 64) {
        NSCharacterSet *nonHex = [NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdefABCDEF"].invertedSet;
        if ([revision rangeOfCharacterFromSet:nonHex].location == NSNotFound) {
            [request setValue:revision forHTTPHeaderField:@"x-config-revision"];
        }
    }
    if (![method isEqual:@"GET"] && ![method isEqual:@"HEAD"]) {
        id payload = input ?: @{};
        if (![NSJSONSerialization isValidJSONObject:payload]) {
            reply(@{@"ok": @NO, @"status": @400, @"error": @"无效的设置请求"}, nil);
            return;
        }
        NSData *data = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];
        if (!data || data.length > CHONKYFISH_WORK_MAX_REQUEST_BYTES) {
            reply(@{@"ok": @NO, @"status": @413, @"error": @"设置数据过大"}, nil);
            return;
        }
        request.HTTPBody = data;
        [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    }
    [[[NSURLSession sharedSession] dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        NSInteger status = [response isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)response).statusCode : 0;
        id result = !error && data.length ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
        dispatch_async(dispatch_get_main_queue(), ^{
            if (port != PetHostProcess.shared.currentPort) {
                reply(@{@"ok": @NO, @"status": @0, @"error": @"陪伴服务已变化"}, nil);
                return;
            }
            BOOL ok = !error && status >= 200 && status < 300;
            reply(@{@"ok": @(ok), @"status": @(status), @"data": [result isKindOfClass:NSDictionary.class] ? result : NSNull.null}, nil);
        });
    }] resume];
}

- (void)companionSettingsMeta:(void (^)(id, NSString *))reply {
    PetHostProcess *host = PetHostProcess.shared;
    NSDictionary *active = @{
        @"state": @([host isPluginActive:@"companion.state"]),
        @"preferences": @([host isPluginActive:@CHONKYFISH_PLUGIN_PREFERENCES]),
        @"proactive": @([host isPluginActive:@"companion.proactive"]),
        @"diary": @([host isPluginActive:@"companion.diary"]),
        @"skills": @([host isPluginActive:@"companion.skills"]),
        @"perception": @([host isPluginActive:@"companion.perception"]),
        @"memory": @([host isPluginActive:@"companion.memory"]),
        @"voice": @([host isPluginActive:@"companion.voice"]),
        @"schedule": @([host isPluginActive:@"companion.schedule"]),
        @"migration": @([host isPluginActive:@"desktop.migration"]),
        @"mcp": @([host isPluginActive:@"connections.mcp"]),
        @"cua": @([host isPluginActive:@"connections.cua"]),
    };
    NSInteger port = host.currentPort;
    if (!port || ![host isPluginActive:@"companion.state"]) {
        reply(@{@"ok": @YES, @"petName": @"", @"active": active}, nil);
        return;
    }
    NSString *url = [NSString stringWithFormat:@"http://127.0.0.1:%ld%@", (long)port, @CHONKYFISH_ROUTE_STATE];
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:url]];
    req.timeoutInterval = 3.0;
    [[[NSURLSession sharedSession] dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        // Strictly extract only the display name; never forward balance, ledger, persona prompt or paths.
        NSString *safeName = @"";
        id json = !error && data.length ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
        id rawName = [json isKindOfClass:NSDictionary.class] && [json[@"state"] isKindOfClass:NSDictionary.class] ? json[@"state"][@"name"] : nil;
        if ([rawName isKindOfClass:NSString.class]) {
            NSString *cleaned = [[rawName componentsSeparatedByCharactersInSet:NSCharacterSet.controlCharacterSet] componentsJoinedByString:@""];
            cleaned = [cleaned stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
            if (cleaned.length > 32) cleaned = [cleaned substringToIndex:32];
            safeName = cleaned;
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            reply(@{@"ok": @YES, @"petName": safeName, @"active": active}, nil);
        });
    }] resume];
}

- (void)companionSettingsRequest:(NSDictionary *)body reply:(void (^)(id, NSString *))reply {
    NSString *action = body[@"action"];
    if ([action isEqual:@"closeOverlay"]) {
        [self closeSettingsOverlay];
        reply(@{@"ok": @YES}, nil);
        return;
    }
    if ([action isEqual:@"meta"]) {
        [self companionSettingsMeta:reply];
        return;
    }
    if ([action isEqual:@"speakerProfile"]) {
        NSString *op = [body[@"op"] isKindOfClass:NSString.class] ? body[@"op"] : nil;
        BOOL mutating = op && [@[@"record", @"cancel", @"delete"] containsObject:op];
        BOOL trustedSurface = self.isForeground || self.isOverlayVisible;
        if (!trustedSurface || (mutating && (!self.isOverlayVisible || !_window.isKeyWindow))) {
            reply(@{@"status": @"error", @"enrolled": @NO, @"available": @NO, @"code": @"invalid"}, nil);
            return;
        }
        if (![PetHostProcess.shared isPluginActive:@"companion.voice"]) {
            reply(@{@"status": @"error", @"enrolled": @NO, @"available": @NO, @"code": @"invalid"}, nil);
            return;
        }
        [[SpeakerProfile shared] handleSettingsRequest:body reply:^(NSDictionary *result) { reply(result, nil); }];
        return;
    }
    if ([action isEqual:@"http"]) {
        NSString *op = body[@"op"];
        NSDictionary *routes = CHONKYFISH_COMPANION_SETTINGS_ROUTES;
        NSArray *route = [op isKindOfClass:NSString.class] ? routes[op] : nil;
        if (!route) { reply(@{@"ok": @NO, @"status": @400, @"error": @"无效的陪伴设置请求"}, nil); return; }
        if ([op isEqual:@"migrationStatus"] && body[@"input"] && body[@"input"] != NSNull.null) {
            NSDictionary *input = [body[@"input"] isKindOfClass:NSDictionary.class] ? body[@"input"] : nil;
            if (!input || (input.count && (![route[0] isEqual:@"GET"] || input.count != 1 || !ValidWorkUUID(input[@"id"])))) {
                reply(@{@"ok": @NO, @"status": @400, @"error": @"无效的陪伴设置请求"}, nil);
                return;
            }
            if (input.count) route = @[route[0], [route[1] stringByAppendingFormat:@"?id=%@", input[@"id"]]];
        }
        NSString *rev = [body[@"expectedRevision"] isKindOfClass:NSString.class] ? body[@"expectedRevision"] : nil;
        [self companionHttpRequest:route input:body[@"input"] expectedRevision:rev reply:reply];
        return;
    }
    if ([action isEqual:@"mcp"] || [action isEqual:@"cua"]) {
        BOOL isMcp = [action isEqual:@"mcp"];
        if (![PetHostProcess.shared isPluginActive:isMcp ? @"connections.mcp" : @"connections.cua"]) {
            reply(nil, isMcp ? @"陪伴 MCP 插件未启用" : @"陪伴桌面操控插件未启用");
            return;
        }
        NSDictionary *routes = isMcp ? CHONKYFISH_COMPANION_MCP_ROUTES : CHONKYFISH_COMPANION_CUA_ROUTES;
        NSString *op = body[@"op"];
        NSArray *route = [op isKindOfClass:NSString.class] ? routes[op] : nil;
        if (!route || ![body[@"input"] isKindOfClass:NSDictionary.class]) {
            reply(nil, isMcp ? @"无效的 MCP 设置请求" : @"无效的桌面操控设置请求");
            return;
        }
        [self companionHttpRequest:route input:body[@"input"] expectedRevision:nil reply:^(id wrapped, NSString *err) {
            if (err) { reply(nil, err); return; }
            id payload = [wrapped isKindOfClass:NSDictionary.class] ? wrapped[@"data"] : nil;
            if ([payload isKindOfClass:NSDictionary.class]) reply(payload, nil);
            else reply(nil, isMcp ? @"MCP 服务管理暂不可用" : @"桌面操控服务管理暂不可用");
        }];
        return;
    }
    if ([action isEqual:@"voiceSynthesize"]) {
        PetHostProcess *host = PetHostProcess.shared;
        NSInteger port = host.currentPort;
        if (![host isPluginActive:@"companion.voice"] || !port) {
            reply(@{@"ok": @NO, @"status": @403, @"error": @"语音插件未启用。"}, nil);
            return;
        }
        NSDictionary *input = [body[@"input"] isKindOfClass:NSDictionary.class] ? body[@"input"] : nil;
        if (!input || ![input[@"action"] isEqual:@"synthesize"] || ![NSJSONSerialization isValidJSONObject:input]) {
            reply(@{@"ok": @NO, @"status": @400, @"error": @"无效的试听请求。"}, nil);
            return;
        }
        NSData *payload = [NSJSONSerialization dataWithJSONObject:input options:0 error:nil];
        if (!payload || payload.length > CHONKYFISH_WORK_MAX_REQUEST_BYTES) {
            reply(@{@"ok": @NO, @"status": @413, @"error": @"试听请求过大。"}, nil);
            return;
        }
        NSString *url = [NSString stringWithFormat:@"http://127.0.0.1:%ld%@", (long)port, @CHONKYFISH_ROUTE_VOICE_PREVIEW];
        NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:url]];
        req.HTTPMethod = @"POST";
        req.timeoutInterval = 30.0;
        req.HTTPBody = payload;
        [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
        [[[NSURLSession sharedSession] dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
            NSInteger status = [resp isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)resp).statusCode : 0;
            NSString *contentType = [resp isKindOfClass:NSHTTPURLResponse.class] ? ([(NSHTTPURLResponse *)resp valueForHTTPHeaderField:@"Content-Type"] ?: @"") : @"";
            if (err || status < 200 || status >= 300 || ![contentType.lowercaseString containsString:@"text/event-stream"]) {
                id json = !err && data.length ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
                dispatch_async(dispatch_get_main_queue(), ^{
                    if (port != PetHostProcess.shared.currentPort) {
                        reply(@{@"ok": @NO, @"status": @0, @"error": @"陪伴服务已变化"}, nil);
                        return;
                    }
                    reply(@{@"ok": @NO, @"status": @(status), @"data": [json isKindOfClass:NSDictionary.class] ? json : NSNull.null}, nil);
                });
                return;
            }
            NSUInteger maxStreamBytes = (NSUInteger)CHONKYFISH_VOICE_WAV_BYTES * 2 + 1024 * 1024;
            if (data.length > maxStreamBytes) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    reply(@{@"ok": @NO, @"status": @413, @"error": @"试听音频超过大小限制。"}, nil);
                });
                return;
            }
            NSString *text = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"";
            text = [text stringByReplacingOccurrencesOfString:@"\r\n" withString:@"\n"];
            NSMutableData *wav = [NSMutableData data];
            NSString *errorCode = nil;
            BOOL overflow = NO;
            for (NSString *block in [text componentsSeparatedByString:@"\n\n"]) {
                for (NSString *line in [block componentsSeparatedByString:@"\n"]) {
                    if (![line hasPrefix:@"data:"]) continue;
                    NSString *jsonStr = [[line substringFromIndex:5] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
                    NSData *lineData = [jsonStr dataUsingEncoding:NSUTF8StringEncoding];
                    id evt = lineData ? [NSJSONSerialization JSONObjectWithData:lineData options:0 error:nil] : nil;
                    if (![evt isKindOfClass:NSDictionary.class]) continue;
                    NSString *evType = evt[@"type"];
                    if ([evType isEqual:@"audio"] && [evt[@"format"] isKindOfClass:NSDictionary.class] &&
                        [evt[@"format"][@"codec"] isEqual:@"wav"] && [evt[@"data"] isKindOfClass:NSString.class]) {
                        NSData *chunk = [[NSData alloc] initWithBase64EncodedString:evt[@"data"] options:0];
                        if (chunk) {
                            if (wav.length + chunk.length > CHONKYFISH_VOICE_WAV_BYTES) { overflow = YES; break; }
                            [wav appendData:chunk];
                        }
                    } else if ([evType isEqual:@"error"]) {
                        errorCode = [evt[@"code"] isKindOfClass:NSString.class] ? evt[@"code"] : @"TTS_FAILED";
                    }
                }
                if (overflow) break;
            }
            dispatch_async(dispatch_get_main_queue(), ^{
                if (port != PetHostProcess.shared.currentPort) {
                    reply(@{@"ok": @NO, @"status": @0, @"error": @"陪伴服务已变化"}, nil);
                    return;
                }
                if (overflow) {
                    reply(@{@"ok": @NO, @"status": @413, @"error": @"试听音频超过大小限制。"}, nil);
                    return;
                }
                reply(@{
                    @"ok": errorCode == nil ? @YES : @NO,
                    @"status": @(status),
                    @"wavBase64": wav.length ? [wav base64EncodedStringWithOptions:0] : NSNull.null,
                    @"error": errorCode ?: NSNull.null,
                }, nil);
            });
        }] resume];
        return;
    }
    if ([action isEqual:@"migrationDownload"]) {
        PetHostProcess *host = PetHostProcess.shared;
        if (![host isPluginActive:@"desktop.migration"]) {
            reply(@{@"ok": @NO, @"error": @"迁移插件未启用"}, nil);
            return;
        }
        NSString *exportId = body[@"id"];
        NSCharacterSet *invalid = [NSCharacterSet characterSetWithCharactersInString:@"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-"].invertedSet;
        if (![exportId isKindOfClass:NSString.class] || !exportId.length || exportId.length > 128 ||
            [exportId rangeOfCharacterFromSet:invalid].location != NSNotFound || _pickingMigration) {
            reply(@{@"ok": @NO, @"error": @"导出编号无效"}, nil);
            return;
        }
        NSSavePanel *panel = [NSSavePanel savePanel];
        panel.nameFieldStringValue = @"chonkyfish.fishpack";
        _pickingMigration = YES;
        [panel beginSheetModalForWindow:_window completionHandler:^(NSModalResponse result) {
            self->_pickingMigration = NO;
            if (result != NSModalResponseOK) { reply(@{@"ok": @NO, @"cancelled": @YES}, nil); return; }
            NSURL *dest = panel.URL;
            NSInteger port = PetHostProcess.shared.currentPort;
            if (!port) { reply(@{@"ok": @NO, @"error": @"陪伴服务暂不可用"}, nil); return; }
            NSString *url = [NSString stringWithFormat:@"http://127.0.0.1:%ld%@?id=%@", (long)port, @CHONKYFISH_ROUTE_MIGRATION_EXPORT, exportId];
            [[[NSURLSession sharedSession] dataTaskWithURL:[NSURL URLWithString:url] completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
                NSInteger status = [resp isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)resp).statusCode : 0;
                BOOL validSize = data && data.length <= CHONKYFISH_MIGRATION_MAX_BYTES;
                BOOL ok = !err && status == 200 && validSize && [data writeToURL:dest options:NSDataWritingAtomic error:nil];
                dispatch_async(dispatch_get_main_queue(), ^{
                    if (port != PetHostProcess.shared.currentPort) {
                        reply(@{@"ok": @NO, @"error": @"陪伴服务已变化"}, nil);
                        return;
                    }
                    reply(@{@"ok": @(ok)}, ok ? nil : @"下载资料包失败");
                });
            }] resume];
        }];
        return;
    }
    if ([action isEqual:@"migrationInspectPick"]) {
        PetHostProcess *host = PetHostProcess.shared;
        if (![host isPluginActive:@"desktop.migration"]) {
            reply(@{@"ok": @NO, @"error": @"迁移插件未启用"}, nil);
            return;
        }
        if (_pickingMigration) { reply(@{@"ok": @NO, @"cancelled": @YES}, nil); return; }
        NSOpenPanel *panel = [NSOpenPanel openPanel];
        panel.canChooseDirectories = NO;
        panel.allowsMultipleSelection = NO;
        _pickingMigration = YES;
        [panel beginSheetModalForWindow:_window completionHandler:^(NSModalResponse result) {
            self->_pickingMigration = NO;
            if (result != NSModalResponseOK) { reply(@{@"ok": @NO, @"cancelled": @YES}, nil); return; }
            NSURL *src = panel.URL;
            NSNumber *size = nil;
            [src getResourceValue:&size forKey:NSURLFileSizeKey error:nil];
            if (size.unsignedLongLongValue > CHONKYFISH_MIGRATION_MAX_BYTES) {
                reply(@{@"ok": @NO, @"error": @"资料包超过大小限制。"}, nil);
                return;
            }
            NSInteger port = PetHostProcess.shared.currentPort;
            if (!port) { reply(@{@"ok": @NO, @"error": @"陪伴服务暂不可用"}, nil); return; }
            NSString *url = [NSString stringWithFormat:@"http://127.0.0.1:%ld%@", (long)port, @CHONKYFISH_ROUTE_MIGRATION_INSPECT];
            NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:url]];
            req.HTTPMethod = @"POST";
            [req setValue:@"application/zip" forHTTPHeaderField:@"Content-Type"];
            [[[NSURLSession sharedSession] uploadTaskWithRequest:req fromFile:src completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
                NSInteger status = [resp isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)resp).statusCode : 0;
                id json = !err && data.length ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
                dispatch_async(dispatch_get_main_queue(), ^{
                    if (port != PetHostProcess.shared.currentPort) {
                        reply(@{@"ok": @NO, @"status": @0, @"error": @"陪伴服务已变化"}, nil);
                        return;
                    }
                    reply(@{@"ok": @(!err && status >= 200 && status < 300), @"status": @(status),
                            @"data": [json isKindOfClass:NSDictionary.class] ? json : NSNull.null}, nil);
                });
            }] resume];
        }];
        return;
    }
    reply(@{@"ok": @NO, @"error": @"未识别的陪伴设置操作"}, nil);
}

// Files and network pages share a tab strip, never a WebKit configuration.
// This handler is installed on the trusted workbench document only.
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id, NSString *))reply {
    NSDictionary *body = message.body;
    if (self != CurrentWork || _quitting || _disconnected || !WorkEnabled() ||
        message.webView != _web || !message.frameInfo.isMainFrame ||
        ![message.frameInfo.request.URL isEqual:_document] || ![_web.URL isEqual:_document] ||
        ![body isKindOfClass:NSDictionary.class] || ![body[@"action"] isKindOfClass:NSString.class]) {
        reply(nil, @"工作台已断开。");
        return;
    }
    BOOL settingsSurface = self.isForeground || self.isOverlayVisible;
    if ([message.name isEqual:@"workCompanionSettings"] && settingsSurface) {
        [self companionSettingsRequest:body reply:reply];
    } else if ([message.name isEqual:@"workMcp"] && [PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK_MCP] &&
        settingsSurface) {
        [self settingsRequest:body routes:CHONKYFISH_WORK_MCP_ROUTES timeout:CHONKYFISH_MCP_SETTINGS_TIMEOUT
                     maxBytes:CHONKYFISH_MCP_REQUEST_BYTES invalid:@"无效的 MCP 设置请求"
                     tooLarge:@"MCP 配置过大" unavailable:@"MCP 服务管理暂不可用" reply:reply];
    } else if ([message.name isEqual:@"workCua"] && [PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK_CUA] &&
        settingsSurface) {
        [self settingsRequest:body routes:CHONKYFISH_WORK_CUA_ROUTES timeout:CHONKYFISH_CUA_SETTINGS_TIMEOUT
                     maxBytes:CHONKYFISH_CUA_REQUEST_BYTES invalid:@"无效的桌面操控设置请求"
                     tooLarge:@"桌面操控配置过大" unavailable:@"桌面操控服务管理暂不可用" reply:reply];
    } else if ([message.name isEqual:@"workCodexAppIcon"] && [body[@"action"] isEqual:@"icon"] &&
        ([PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK_CODEX] ||
         [PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK_CUA])) {
        reply(WorkComputerApplication(body), nil);
    } else if ([message.name isEqual:@"workDetails"] && [PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK_DETAILS] &&
        (settingsSurface || [body[@"action"] isEqual:@"settings"])) {
        [WorkDetails handle:body directory:self.workLinkRoots.lastObject reply:reply];
    } else if ([message.name isEqual:@"workAttachments"] && _attachments && self.isForeground) {
        [_attachments handle:body window:_window roots:self.workLinkRoots
            builtinSkills:[PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK_BACKGROUND] reply:reply];
    } else if ([message.name isEqual:@"workDictation"] && _dictation && (self.isForeground || ![body[@"action"] isEqual:@"start"])) {
        [_dictation handle:body web:_web reply:reply];
    } else if ([message.name isEqual:@"workThreadMenu"] && self.isForeground) {
        reply([[WorkTabMenu threadMenuFor:body] choose:body inView:_web], nil);
    } else if ([message.name isEqual:@"workTabMenu"] && self.isForeground) {
        reply([[WorkTabMenu menuFor:body] choose:body inView:_web], nil);
    } else if ([message.name isEqual:@"workTerminal"] && _terminals &&
               (self.isForeground || [@[@"close", @"resize"] containsObject:body[@"action"]])) {
        if ([body[@"action"] isEqual:@"confirmClose"] && [body[@"count"] isKindOfClass:NSNumber.class]) {
            double rawCount = [body[@"count"] doubleValue];
            NSString *title = PetHostProcess.shared.isEnglish
                ? [NSString stringWithFormat:(rawCount == 1.0 ? @"Close %@ terminal?" : @"Close %@ terminals?"), body[@"count"]]
                : [NSString stringWithFormat:@"关闭 %@ 个终端？", body[@"count"]];
            reply(@(ConfirmWorkAction(title, WorkL(@"关闭将断开终端，正在运行的命令可能会停止。", @"Closing disconnects the terminal and may stop running commands."), WorkL(@"关闭", @"Close"), NO)), nil);
        } else {
            NSString *directory = [body[@"action"] isEqual:@"open"] ? self.workLinkRoots.lastObject : nil;
            [_terminals handle:body web:_web directory:directory reply:reply];
        }
    } else if ([message.name isEqual:@"workQuickDecision"] && _browser.automation &&
               (settingsSurface || [body[@"action"] isEqual:@"status"])) {
        [self quickDecisionRequest:body reply:reply];
    } else if ([message.name isEqual:@"workFiles"] && _files) {
        [_files handle:body inView:_web below:_browser.floatingView foreground:self.isForeground reply:reply];
    } else if (_browser && ([WorkBrowser requiresAutomation:body]
        ? _browser.automation && [message.name isEqual:@"workAutomation"]
        : [message.name isEqual:@"workBrowser"])) {
        [_browser handle:body reply:reply];
    } else reply(nil, @"插件未启用。");
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    if (self != CurrentWork || !WorkEnabled() ||
        message.webView != _web || !message.frameInfo.isMainFrame ||
        ![message.frameInfo.request.URL isEqual:_document] || ![_web.URL isEqual:_document]) return;
    if ([message.name isEqual:@"workLink"] && message.world == WKContentWorld.defaultClientWorld &&
        [message.body isKindOfClass:NSDictionary.class]) {
        [self activateWorkLink:message.body];
        return;
    }
    if (![message.name isEqual:@"work"]) return;
    NSDictionary *body = message.body;
    if (![body isKindOfClass:NSDictionary.class] || ![body[@"type"] isKindOfClass:NSString.class]) return;
    if ([body[@"type"] isEqual:@"rememberSelection"]) {
        if (!self.isOverlayVisible) [self rememberSelection:body];
        return;
    }
    NSString *identifier = body[@"requestId"];
    if (!ValidWorkMessage(body)) {
        if (ValidIdentifier(identifier)) [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"工作台请求无效。"}];
        return;
    }
    NSString *type = body[@"type"];
    if ([type isEqual:@"openCompanion"]) {
        if (self.isForeground && !_quitting) { [_dictation cancel]; PetOpenCompanionChat(); }
        return;
    }
    if ([type isEqual:@"openScheduledTasks"]) {
        if (self.isForeground && !_quitting) { [_dictation cancel]; PetOpenScheduledTasks(); }
        return;
    }
    BOOL scan = [type isEqual:@"listWorktrees"], clean = [type isEqual:@"cleanWorktrees"];
    BOOL readDetails = NO;
    if ([type isEqual:@"markRead"]) {
        NSDictionary *selected = [NSUserDefaults.standardUserDefaults dictionaryForKey:LastWorkSelection];
        if (![selected[@"threadId"] isEqual:body[@"threadId"]]) {
            [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"会话已切换。"}];
            return;
        }
    }
    if ([type isEqual:@"issues"]) {
        NSString *thread = body[@"threadId"];
        NSDictionary *selected = [NSUserDefaults.standardUserDefaults dictionaryForKey:LastWorkSelection];
        if (![PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK_ISSUES] ||
            (thread && (![selected[@"threadId"] isEqual:thread] || ![self thread:thread]))) {
            [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"会话已切换或议题插件未启用。"}];
            return;
        }
    }
    NSDictionary *input = [body[@"input"] isKindOfClass:NSDictionary.class] ? body[@"input"] : nil;
    BOOL memoryStatus = [type isEqual:@"memories"] && [input[@"action"] isEqual:@"status"];
    if ([type isEqual:@"memories"] && !memoryStatus &&
        ![PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK_MEMORIES]) {
        [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"工作台记忆插件未启用。"}];
        return;
    }
    if ([type isEqual:@"threadDetails"]) {
        NSDictionary *selected = [NSUserDefaults.standardUserDefaults dictionaryForKey:LastWorkSelection];
        if (![PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK_DETAILS] ||
            ![selected[@"projectId"] isEqual:body[@"projectId"]] ||
            (selected[@"threadId"] && ![selected[@"threadId"] isEqual:body[@"threadId"]])) {
            [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"会话已切换或插件未启用。"}];
            return;
        }
        readDetails = [@[@"info", @"patch", @"runtime", @"shortcuts"] containsObject:input[@"action"]];
    }
    if ([type isEqual:@"stopBackground"] && ![PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK_BACKGROUND]) {
        [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"后台任务插件未启用。"}];
        return;
    }
    if ([type isEqual:@"providerSettings"] && [input[@"action"] isEqual:@"usage"] &&
        ![PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK_USAGE]) {
        [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"用量插件未启用。"}];
        return;
    }
    BOOL worktreeAction = scan || clean || [type isEqual:@"loadRefs"] || [type isEqual:@"setWorkspace"] ||
        [type isEqual:@"switchBranch"] || [body[@"deleteWorktree"] isEqual:@YES];
    if (worktreeAction && ![PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK_DETAILS]) {
        [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"会话详情与项目操作插件未启用。"}];
        return;
    }
    BOOL readProviders = [type isEqual:@"providerSettings"] && [@[@"read", @"usage"] containsObject:input[@"action"]];
    BOOL readStorage = [type isEqual:@"storage"] && [@[@"status", @"scan", @"cancel"] containsObject:input[@"action"]];
    // A draft save may finish after the user switches windows.
    BOOL starting = [type isEqual:@"startTurn"] || [type isEqual:@"retryTurn"];
    BOOL delivery = starting || [@[@"followUp", @"cancel", @"stopBackground"] containsObject:type];
    BOOL readAgentRoles = [type isEqual:@"agentRoles"] && [input[@"action"] isEqual:@"read"];
    BOOL readSpells = [type isEqual:@"spells"] && [input[@"action"] isEqual:@"list"];
    BOOL spellSettings = [type isEqual:@"spells"] && ![input[@"action"] isEqual:@"forge"];
    BOOL settingsAction = spellSettings || [@[@"setFollowUpMode", @"setLocale", @"setNotice", @"setSettledRetentionDays",
        @"providerSettings", @"agentRoles", @"memories", @"storage", @"listWorktrees", @"cleanWorktrees",
        @"callMonitor", @"snapshot"] containsObject:type];
    BOOL activeSurface = self.isForeground || (self.isOverlayVisible && settingsAction);
    BOOL passive = readProviders || readStorage || readDetails || scan || [type isEqual:@"callMonitor"] || memoryStatus || readAgentRoles || readSpells || [type isEqual:@"snapshot"] || [type isEqual:@"loadRefs"] || [type isEqual:@"loadModels"] || [type isEqual:@"refreshModels"] || [type isEqual:@"saveSessionDraft"] ||
        [type isEqual:@"saveDraft"] || [type isEqual:@"history"] || [type isEqual:@"stepOutput"] || [type isEqual:@"agentThread"];
    // While the settings overlay floats over Companion, only settings actions and in-flight
    // draft flushes are allowed; turn delivery and unrelated workspace mutations are blocked.
    BOOL blocked = self.isOverlayVisible
        ? (_quitting || !(settingsAction || [type isEqual:@"saveDraft"] || [type isEqual:@"saveSessionDraft"]))
        : (!passive && (_quitting || (!delivery && !self.isForeground)));
    if ((_disconnected && ![type isEqual:@"snapshot"]) || blocked) {
        [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":_disconnected ? @"请先重新连接工作台。" : @"请在工作台前台操作。"}];
        return;
    }
    BOOL choose = [type isEqual:@"chooseProject"];
    BOOL remove = [type isEqual:@"removeProject"];
    BOOL allowed = YES;
    if ((scan || clean) && (_worktreeScan || _worktreeCleanup)) {
        [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"工作树正在更新，请稍后重试。"}];
        return;
    }
    if (scan) {
        _cleanablePaths = nil;
        _worktreeScan = identifier;
    } else if (clean) {
        NSDictionary *current = _cleanablePaths;
        NSMutableArray *paths = [NSMutableArray array];
        for (NSString *key in body[@"worktreeIds"]) {
            if (!current[key]) {
                [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"工作树不可清理或列表已过期，请刷新后重新选择。"}];
                return;
            }
            [paths addObject:current[key]];
        }
        // runModal spins the event loop. Reject another scan or cleanup while
        // this dialog is open and consume the selection only after consent.
        _worktreeCleanup = identifier;
        allowed = ConfirmWorktreeCleanup(paths) && current == _cleanablePaths;
        if (allowed && activeSurface && !_quitting && !_disconnected) _cleanablePaths = nil;
        else _worktreeCleanup = nil;
    } else if (choose) {
        NSURL *folder = [self chooseDirectory];
        allowed = folder.isFileURL;
        if (allowed) body = @{@"requestId":identifier, @"type":@"openProject", @"path":folder.path};
    } else if ([type isEqual:@"memories"] && [input[@"action"] isEqual:@"reset"]) {
        if (_memoryResetRequest) {
            [self respond:@{@"requestId":identifier, @"ok":@NO, @"cancelled":@YES}];
            return;
        }
        _memoryResetRequest = identifier;
        WorkHostProcess *host = _host;
        WKWebView *webView = _web;
        BOOL confirmed = ConfirmWorkAction(
            WorkL(@"重置全部工作台记忆？", @"Reset all Workbench memories?"),
            WorkL(@"这会永久清空所有项目的工作台长期记忆。原始会话、角色设置和桌宠记忆会保留。",
                  @"This permanently clears Workbench memories for all projects. Conversations, role settings and companion memories are kept."),
            WorkL(@"重置记忆", @"Reset Memories"), YES);
        BOOL current = self == CurrentWork && host == _host && webView == _web && WorkEnabled() &&
            [PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK_MEMORIES] &&
            activeSurface && !_quitting && !_disconnected && [webView.URL isEqual:_document] &&
            [_memoryResetRequest isEqual:identifier];
        _memoryResetRequest = nil;
        allowed = confirmed && current;
        if (allowed) {
            NSMutableDictionary *confirmedBody = [body mutableCopy];
            confirmedBody[@"nativeConfirmedReset"] = @YES;
            body = confirmedBody;
        }
    } else if (remove || [type isEqual:@"deleteThread"]) {
        body = [self confirmedRemoval:body];
        allowed = body != nil;
    } else if ([type isEqual:@"renameThread"]) {
        if ([self thread:body[@"threadId"]][@"isDraft"] != (__bridge id)kCFBooleanFalse) {
            [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"会话已不存在或尚未发送。"}];
            return;
        }
    } else if ([type isEqual:@"setSettled"]) {
        NSDictionary *thread = [self thread:body[@"threadId"]];
        if (thread[@"isDraft"] != (__bridge id)kCFBooleanFalse || !ValidWorkUUID(thread[@"turnId"]) ||
            ![@[@"idle", @"completed", @"failed", @"cancelled", @"unknown"] containsObject:thread[@"status"]]) {
            [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"只能收尾或恢复已发送且空闲的会话。"}];
            return;
        }
    } else if ([type isEqual:@"setWorkspace"] || [type isEqual:@"switchBranch"]) {
        NSDictionary *thread = [self thread:body[@"threadId"]];
        NSString *previous = body[@"previousThreadId"];
        if (![thread[@"projectId"] isEqual:body[@"projectId"]] ||
            (previous.length && ![[self thread:previous][@"projectId"] isEqual:body[@"projectId"]])) {
            [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"工作区已变化，请重新选择。"}];
            return;
        }
    } else if ([type isEqual:@"moveSessionDraft"]) {
        NSDictionary *draft = [self thread:body[@"threadId"]];
        if (![draft[@"isDraft"] isEqual:@YES] || ![draft[@"projectId"] isEqual:body[@"projectId"]]) {
            [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"草稿已变化，请重新选择。"}];
            return;
        }
    } else if (starting) {
        NSDictionary *thread = [self thread:body[@"threadId"]];
        NSString *provider = thread[@"provider"];
        if (!ValidWorkUUID(thread[@"projectId"])) {
            [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"无法确认工作项目，请刷新后重试。"}];
            return;
        }
        NSString *driver = [provider componentsSeparatedByString:@"."].firstObject;
        NSString *plugin = [driver isEqual:@"api"] ? @CHONKYFISH_PLUGIN_MODELS : CHONKYFISH_WORK_EXECUTORS[driver];
        if (!plugin || ![PetHostProcess.shared isPluginActive:plugin]) {
            [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"该执行器未启用，请在插件管理中检查。"}];
            return;
        }
        // Bind the send to the native snapshot. The host rejects stale selections.
        NSMutableDictionary *turn = [body mutableCopy];
        turn[@"expectedProvider"] = provider;
        turn[@"expectedProjectId"] = thread[@"projectId"];
        turn[@"expectedModel"] = thread[@"model"] ?: @"";
        turn[@"expectedEffort"] = thread[@"effort"] ?: @"";
        if (ValidWorkUUID(thread[@"workspaceId"])) turn[@"expectedWorkspaceId"] = thread[@"workspaceId"];
        body = turn;
    } else if (([type isEqual:@"answer"] || [type isEqual:@"answerQuestions"]) && ![self canAnswer:body]) {
        [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"这项确认已失效，请刷新工作台。"}];
        return;
    } else if ([type isEqual:@"setNotice"] && ![body[@"level"] isEqual:@"off"]) {
        if (![PetHostProcess.shared isPluginActive:@CHONKYFISH_PLUGIN_WORK_NOTICE]) {
            [self respond:@{@"requestId":identifier, @"ok":@NO, @"error":@"当前无法启用工作提醒。"}];
            return;
        }
        if ([NSBundle.mainBundle objectForInfoDictionaryKey:@"NSFocusStatusUsageDescription"] &&
            INFocusStatusCenter.defaultCenter.authorizationStatus == INFocusStatusAuthorizationStatusNotDetermined) {
            [INFocusStatusCenter.defaultCenter requestAuthorizationWithCompletionHandler:nil];
        }
    }
    if (!allowed || (!passive && (_quitting || _disconnected || (!delivery && !activeSurface)))) {
        [self respond:@{@"requestId":identifier, @"ok":@NO, @"cancelled":@YES, @"error":@"已取消操作"}];
        return;
    }
    if (self == CurrentWork && WorkEnabled() && [_web.URL isEqual:_document]) {
        if (starting) [_pendingStarts addObject:identifier];
        [_host send:body];
    }
}

@end

void OpenWorkWindow(void) {
    if (!WorkEnabled()) return;
    if (!CurrentWork) CurrentWork = [WorkWindowController new];
    if (!CurrentWork) {
        [PanelWelcome clearPreStageForWindow:nil];
        NSAlert *alert = [NSAlert new];
        alert.messageText = WorkL(@"找不到工作台页面，请重新构建大肥鱼。", @"Workbench page not found. Please rebuild ChonkyFish.");
        [alert runModal];
        return;
    }
    [CurrentWork show];
}

void OpenWorkWindowForModule(NSString *module) {
    if (![module isEqual:@"monitor"] && ![module isEqual:@"sessions"]) return;
    if (!WorkEnabled()) return;
    OpenWorkWindow();
    [CurrentWork openModule:module];
}

void OpenWorkScheduledRun(NSString *projectId, NSString *threadId, NSString *turnId, void (^reply)(NSDictionary *result)) {
    if (!reply) return;
    if (!WorkEnabled()) {
        reply(@{ @"ok": @NO, @"reason": @"work_disabled", @"error": @{ @"code": @"DISABLED", @"message": @"工作台插件未启用。" } });
        return;
    }
    if (!ValidIdentifier(projectId) || !ValidIdentifier(threadId) || !ValidIdentifier(turnId)) {
        reply(@{ @"ok": @NO, @"reason": @"work_thread_missing", @"error": @{ @"code": @"VALIDATION", @"message": @"工作会话标识无效。" } });
        return;
    }
    if (!CurrentWork) CurrentWork = [WorkWindowController new];
    if (!CurrentWork) {
        reply(@{ @"ok": @NO, @"reason": @"work_unavailable", @"error": @{ @"code": @"WORK_UNAVAILABLE", @"message": @"工作台暂不可用。" } });
        return;
    }
    [CurrentWork openScheduledRunProject:projectId thread:threadId turn:turnId reply:reply];
}

void OpenWorkSettingsOverlay(NSString *section) {
    if (!WorkEnabled()) return;
    if (!CurrentWork) CurrentWork = [WorkWindowController new];
    if (!CurrentWork) return;
    [CurrentWork presentOverlayWithSection:section];
}

void CloseWorkSettingsOverlay(void) {
    [CurrentWork closeSettingsOverlay];
}

void CloseWorkWindow(void) {
    [CurrentWork invalidate];
    CurrentWork = nil;
    if (SharedWorkHost) {
        [SharedWorkHost stop];
        SharedWorkHost = nil;
    }
    SharedWorkHostHasLiveWork = NO;
}

BOOL ConfirmWorkQuit(void) {
    if ((CurrentWork ? [CurrentWork hasLiveWork] : SharedWorkHostHasLiveWork) &&
        !ConfirmWorkAction(
            WorkL(@"还有工作正在进行", @"Tasks are still running"),
            WorkL(@"退出会请求停止所有工作，未发送的输入框内容不会保存。未确认停止的任务会显示为「结果未知」。",
                  @"Quitting requests all running tasks to stop; unsent composer text is not saved. Unconfirmed tasks will appear as Unknown."),
            WorkL(@"停止工作并退出", @"Stop & Quit"), NO)) return NO;
    CurrentWork.quitting = YES;
    return YES;
}

void CancelWorkQuit(void) {
    CurrentWork.quitting = NO;
}

void SetWorkNoticeHandler(void (^handler)(WorkNoticeKind)) {
    NoticeHandler = [handler copy];
}

void ForwardScheduledWork(NSDictionary *request, void (^reply)(NSDictionary *result)) {
    WorkHostProcess *host = nil;
    if (WorkEnabled() && PetHostProcess.shared.isScheduledTasksAuthorized && !CurrentWork.quitting && !CurrentWork.disconnected) {
        host = CurrentWork ? CurrentWork.host : EnsureSharedWorkHost();
    }
    if (!host) {
        reply(@{@"type":@"scheduledWorkResult", @"requestId":request[@"requestId"], @"ok":@NO, @"code":@"WORK_UNAVAILABLE"});
        return;
    }
    [host sendScheduledWork:request reply:reply];
}

void ForwardWorkHandoff(NSDictionary *request, void (^reply)(NSDictionary *result)) {
    NSString *requestId = [request[@"requestId"] isKindOfClass:NSString.class] ? request[@"requestId"] : @"";
    if (!reply) return;
    PetHostProcess *companion = PetHostProcess.shared;
    if (!WorkEnabled() ||
        ![companion isPluginActive:@CHONKYFISH_PLUGIN_WORK_HANDOFF] ||
        ![companion isPluginActive:@CHONKYFISH_PLUGIN_CHAT]) {
        reply(@{
            @"type": @"work.handoff.result", @"requestId": requestId, @"ok": @NO,
            @"error": @{ @"code": @"HANDOFF_DISABLED", @"message": @"桌宠访问工作台未授权或已停用。" },
        });
        return;
    }
    if (CurrentWork && CurrentWork.quitting) {
        reply(@{
            @"type": @"work.handoff.result", @"requestId": requestId, @"ok": @NO,
            @"error": @{ @"code": @"WORK_UNAVAILABLE", @"message": @"工作台正在退出，暂不可用。" },
        });
        return;
    }
    if (CurrentWork && CurrentWork.disconnected) {
        reply(@{
            @"type": @"work.handoff.result", @"requestId": requestId, @"ok": @NO,
            @"error": @{ @"code": @"WORK_DISCONNECTED", @"message": @"工作台连接已断开，请先在工作台重连。" },
        });
        return;
    }
    WorkHostProcess *host = CurrentWork ? CurrentWork.host : EnsureSharedWorkHost();
    [host sendCompanionHandoff:request reply:^(NSDictionary *result) {
        NSMutableDictionary *wrapped = [@{
            @"type": @"work.handoff.result",
            @"requestId": [result[@"requestId"] isKindOfClass:NSString.class] ? result[@"requestId"] : requestId,
            @"ok": result[@"ok"] ?: @NO,
        } mutableCopy];
        if (result[@"status"]) wrapped[@"status"] = result[@"status"];
        if (result[@"data"]) wrapped[@"data"] = result[@"data"];
        if ([result[@"meta"] isKindOfClass:NSDictionary.class]) wrapped[@"meta"] = result[@"meta"];
        if (result[@"error"]) wrapped[@"error"] = result[@"error"];
        reply(wrapped);
    }];
}

void ForwardWorkReportRead(NSDictionary *request, void (^reply)(NSDictionary *result)) {
    NSString *requestId = [request[@"requestId"] isKindOfClass:NSString.class] ? request[@"requestId"] : @"";
    if (!reply) return;
    PetHostProcess *companion = PetHostProcess.shared;
    if (!WorkEnabled() ||
        ![companion isPluginActive:@CHONKYFISH_PLUGIN_WORK_HANDOFF] ||
        ![companion isPluginActive:@CHONKYFISH_PLUGIN_WORK_HANDOFF_REPORT] ||
        ![companion isPluginActive:@CHONKYFISH_PLUGIN_CHAT]) {
        reply(@{
            @"type": @"work.report.read.result", @"requestId": requestId, @"ok": @NO,
            @"error": @{ @"code": @"REPORT_DISABLED", @"message": @"工作结果主动汇报未授权或已停用。" },
        });
        return;
    }
    if (CurrentWork && CurrentWork.quitting) {
        reply(@{
            @"type": @"work.report.read.result", @"requestId": requestId, @"ok": @NO,
            @"error": @{ @"code": @"WORK_UNAVAILABLE", @"message": @"工作台正在退出，暂不可用。" },
        });
        return;
    }
    if (CurrentWork && CurrentWork.disconnected) {
        reply(@{
            @"type": @"work.report.read.result", @"requestId": requestId, @"ok": @NO,
            @"error": @{ @"code": @"WORK_DISCONNECTED", @"message": @"工作台连接已断开，请先在工作台重连。" },
        });
        return;
    }
    WorkHostProcess *host = CurrentWork ? CurrentWork.host : EnsureSharedWorkHost();
    [host sendCompanionReportRead:request reply:^(NSDictionary *result) {
        NSMutableDictionary *wrapped = [@{
            @"type": @"work.report.read.result",
            @"requestId": [result[@"requestId"] isKindOfClass:NSString.class] ? result[@"requestId"] : requestId,
            @"ok": result[@"ok"] ?: @NO,
        } mutableCopy];
        if (result[@"data"]) wrapped[@"data"] = result[@"data"];
        if (result[@"error"]) wrapped[@"error"] = result[@"error"];
        reply(wrapped);
    }];
}

void FlushWorkDrafts(void (^completion)(BOOL)) {
    if (!CurrentWork) { completion(YES); return; }
    __block BOOL finished = NO;
    void (^finish)(BOOL) = ^(BOOL saved) {
        if (finished) return;
        finished = YES;
        completion(saved);
    };
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, CHONKYFISH_SHUTDOWN_TIMEOUT_MS * NSEC_PER_MSEC),
                   dispatch_get_main_queue(), ^{ finish(NO); });
    [CurrentWork.web callAsyncJavaScript:@"return window.flushWorkDrafts ? await window.flushWorkDrafts() : true"
        arguments:@{} inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:^(id result, NSError *error) {
            finish(!error && [result isEqual:@YES]);
        }];
}
