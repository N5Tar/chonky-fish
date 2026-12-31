// Keep native message routing and the store's argument checks in sync.
const COMMAND_ENTRIES = [
  ['snapshot', []], ['callMonitor', []], ['loadModels', []], ['refreshModels', []], ['history', ['threadId', 'before']],
  ['historyIndex', ['threadId', 'before']],
  ['stepOutput', ['threadId', 'messageId']], ['agentThread', ['threadId', 'messageId']],
  ['openProject', ['path']], ['removeProject', ['projectId']],
  ['openScratch', []], ['pinProject', ['projectId', 'pinned']],
  ['loadRefs', ['projectId']],
  ['providerSettings', ['input']],
  ['agentRoles', ['input']],
  ['memories', ['input']],
  ['storage', ['input']],
  ['quickDecision', ['action', 'mode', 'idleMinutes', 'parallelism']],
  ['issues', ['input']],
  ['spells', ['input']],
  ['threadDetails', ['threadId', 'projectId', 'workspaceId', 'input']],
  ['listWorktrees', []], ['cleanWorktrees', ['worktreeIds']],
  ['setWorkspace', ['threadId', 'projectId', 'envMode', 'branch', 'isRemote', 'startFromOrigin', 'previousThreadId']],
  ['switchBranch', ['threadId', 'projectId', 'branch', 'isRemote', 'create']],
  ['forkThread', ['threadId', 'messageId']],
  ['correctMessage', ['threadId', 'messageId']],
  ['renameThread', ['threadId', 'title']],
  ['markRead', ['threadId', 'turnId']],
  ['createThread', ['projectId', 'provider']], ['deleteThread', ['threadId']], ['setSettled', ['threadId', 'settled']],
  ['setSettledRetentionDays', ['days']],
  ['saveSessionDraft', ['threadId', 'projectId', 'provider', 'draft']],
  ['moveSessionDraft', ['threadId', 'projectId', 'targetProjectId']],
  ['saveDraft', ['threadId', 'draft']], ['startTurn', ['threadId', 'inputId', 'draft']],
  ['retryTurn', ['threadId', 'turnId']],
  ['setFollowUpMode', ['mode']], ['followUp', ['threadId', 'turnId', 'inputId', 'draft', 'mode']],
  ['manageFollowUp', ['threadId', 'turnId', 'inputId', 'action']],
  ['stopBackground', ['threadId', 'turnId']], ['cancel', ['threadId', 'turnId']], ['answer', ['threadId', 'turnId', 'approvalId', 'optionId']],
  ['answerQuestions', ['threadId', 'turnId', 'approvalId', 'answers']],
  ['setNotice', ['level']], ['setLocale', ['locale']],
] as const

export type WorkCommandType = (typeof COMMAND_ENTRIES)[number][0]

export const commands: ReadonlyMap<WorkCommandType, readonly string[]> = new Map<WorkCommandType, readonly string[]>(COMMAND_ENTRIES)
