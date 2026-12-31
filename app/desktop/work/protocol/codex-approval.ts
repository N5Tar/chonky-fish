// Codex owns the permission policy. Handle requests only from the active turn.
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { computerAccess, isComputerServer } from '../algorithms/codex-computer.ts'
import { isRecord, isToken } from './rpc.ts'
import type { ApprovalOption, ApprovalRequestHost, RpcMessage } from './rpc-types.ts'

type JsonRecord = Record<string, unknown>
type ApprovalChoice = readonly [id: string, label: string, response: JsonRecord, note?: string]
interface ApprovalDescription {
  readonly title: string
  readonly lines: string[]
  readonly choices: readonly ApprovalChoice[]
}
type ApprovalDescriber = (p: JsonRecord, rpc: ApprovalRequestHost) => ApprovalDescription | undefined

const limits = DESKTOP.work
const decline: JsonRecord = { decision: 'decline' }
const noPermissions: JsonRecord = { permissions: {}, scope: 'turn' }
const declineMcp: JsonRecord = { action: 'decline', content: null }
const buttons: Readonly<Record<string, string>> = { accept: '允许本次', acceptForSession: '本会话允许', decline: '拒绝', cancel: '停止本轮' }
const commandKinds: Readonly<Record<string, string>> = { command: '执行命令', writeStdin: '向终端输入', humanCommand: '人工确认命令' }
const CONTROL_BIDI_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u

const requests: Readonly<Record<string, readonly [ApprovalDescriber, JsonRecord]>> = {
  'item/commandExecution/requestApproval': [command, decline],
  'item/fileChange/requestApproval': [fileChange, decline],
  'item/permissions/requestApproval': [permissions, noPermissions],
  'mcpServer/elicitation/request': [mcp, declineMcp],
}

// A file approval references the patch by item ID. Keep the live preview scoped
// to its connection, thread and turn, including when subagents reuse item IDs.
const previews = new WeakMap<object, Map<string, string>>()
const key = (p: JsonRecord, id: unknown): string => JSON.stringify([p.threadId, p.turnId, id])

function observe(rpc: ApprovalRequestHost, method: string, p: JsonRecord): void {
  const update = method === 'item/fileChange/patchUpdated'
  if (!update && method !== 'item/started' && method !== 'item/completed') return
  const item = isRecord(p.item) ? p.item : undefined
  const id = update ? p.itemId : item?.id
  if (!isToken(id)) return
  const existing = previews.get(rpc)
  const dropOnly = method === 'item/completed' || (!update && item?.type !== 'fileChange')
  if (!existing && dropOnly) return
  const cache = existing ?? new Map<string, string>()
  const index = key(p, id)
  cache.delete(index)
  if (dropOnly) return
  const changes = update ? p.changes : item?.changes
  if (!Array.isArray(changes) || !changes.length) return
  const preview = changes.map(raw => {
    const change = isRecord(raw) ? raw : {}
    const { path, diff } = change
    if (typeof path !== 'string' || typeof diff !== 'string') return ''
    const kind = isRecord(change.kind) ? change.kind : undefined
    const move = kind?.move_path ? ' → ' + JSON.stringify(kind.move_path) : ''
    return String(kind?.type ?? '修改') + ' ' + JSON.stringify(path) + move + '\n' + diff
  }).join('\n')
  if (cache.size >= limits.maxPending) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(index, preview.length <= limits.maxApprovalChars ? preview : '变更预览过大，请先核对文件。')
  previews.set(rpc, cache)
}

function commandChoices(p: JsonRecord, kind: string): ApprovalChoice[] {
  const decisions = p.availableDecisions ?? ['accept', 'decline', 'cancel']
  if (!Array.isArray(decisions) || !decisions.length || decisions.length > limits.maxApprovalOptions) return []
  const netCtx = isRecord(p.networkApprovalContext) ? p.networkApprovalContext : undefined
  const choices: ApprovalChoice[] = []
  for (const decision of decisions) {
    if (typeof decision === 'string' && Object.hasOwn(buttons, decision)) {
      if (kind !== 'humanCommand' || decision !== 'acceptForSession') {
        choices.push([decision, buttons[decision], { decision }])
      }
      continue
    }
    if (kind !== 'command' || !isRecord(decision) || Object.keys(decision).length !== 1) continue
    // Persistent rules are distinct choices with their exact scope shown. Do
    // not reconstruct them from command text, or echo fields outside the schema.
    const execWrapper = isRecord(decision.acceptWithExecpolicyAmendment) ? decision.acceptWithExecpolicyAmendment : undefined
    const netWrapper = isRecord(decision.applyNetworkPolicyAmendment) ? decision.applyNetworkPolicyAmendment : undefined
    const prefix = execWrapper?.execpolicy_amendment
    const rule = isRecord(netWrapper?.network_policy_amendment) ? netWrapper.network_policy_amendment : undefined
    if (Array.isArray(prefix) && prefix.length && prefix.every(arg => typeof arg === 'string') && !p.networkApprovalContext) {
      choices.push(['execPolicy', '允许并保存命令规则', { decision: {
        acceptWithExecpolicyAmendment: { execpolicy_amendment: prefix },
      } }, '保存规则将允许以下命令前缀\n' + JSON.stringify(prefix)])
    } else if (rule && isToken(rule.host) && rule.host === netCtx?.host && (rule.action === 'allow' || rule.action === 'deny')) {
      const { host, action } = rule
      choices.push([action, action === 'allow' ? '始终允许该主机' : '始终拒绝该主机', { decision: {
        applyNetworkPolicyAmendment: { network_policy_amendment: { host, action } },
      } }])
    }
  }
  return choices
}

function command(p: JsonRecord): ApprovalDescription | undefined {
  const kind = p.kind ?? 'command'
  const network = p.networkApprovalContext == null ? undefined : (isRecord(p.networkApprovalContext) ? p.networkApprovalContext : null)
  if (typeof kind !== 'string' || !Object.hasOwn(commandKinds, kind)) return
  if (network === null) return
  if (network && (!isToken(network.host) || !['http', 'https', 'socks5Tcp', 'socks5Udp'].includes(String(network.protocol)))) return
  if (!network && (typeof p.command !== 'string' || !p.command.length)) return
  const choices = commandChoices(p, kind)
  const lines: string[] = []
  if (network) lines.push('目标主机　' + String(network.host), '协议　' + String(network.protocol))
  if (typeof p.command === 'string') lines.push(commandKinds[kind] + '\n' + p.command)
  if (p.additionalPermissions) lines.push('附加权限\n' + JSON.stringify(p.additionalPermissions, null, 2))
  for (const choice of choices) if (choice[3]) lines.push(choice[3])
  return { title: network ? '访问网络' : commandKinds[kind], lines, choices }
}

function fileChange(p: JsonRecord, rpc: ApprovalRequestHost): ApprovalDescription {
  const lines: string[] = []
  if (p.grantRoot) lines.push('请求在本会话中写入目录　' + String(p.grantRoot))
  const preview = previews.get(rpc)?.get(key(p, p.itemId))
  lines.push(preview || 'Codex 未提供变更预览。操作标识　' + String(p.itemId))
  const choices: ApprovalChoice[] = Object.entries(buttons).map(([id, label]) => [id, label, { decision: id }])
  return { title: '修改文件', lines, choices }
}

function validFiles(files: unknown): boolean {
  if (!isRecord(files) || Object.keys(files).some(k => k !== 'read' && k !== 'write' && k !== 'entries' && k !== 'globScanMaxDepth')) return false
  for (const paths of [files.read, files.write]) {
    if (paths != null && (!Array.isArray(paths) || paths.some(path => typeof path !== 'string' || !path))) return false
  }
  if (files.entries != null && (!Array.isArray(files.entries) || files.entries.some(raw => {
    const entry = isRecord(raw) ? raw : undefined
    const path = isRecord(entry?.path) ? entry.path : undefined
    return !entry || (entry.access !== 'read' && entry.access !== 'write' && entry.access !== 'deny') ||
      (path?.type !== 'path' && path?.type !== 'special' && path?.type !== 'glob_pattern')
  }))) return false
  const hasRead = Array.isArray(files.read) && files.read.length > 0
  const hasWrite = Array.isArray(files.write) && files.write.length > 0
  const hasEntries = Array.isArray(files.entries) && files.entries.length > 0
  return hasRead || hasWrite || hasEntries
}

function permissions(p: JsonRecord): ApprovalDescription | undefined {
  const profile = p.permissions
  if (!isRecord(profile) || Object.keys(profile).some(k => k !== 'network' && k !== 'fileSystem')) return
  const { network, fileSystem } = profile
  if ((network != null && (!isRecord(network) || network.enabled !== true || Object.keys(network).length !== 1)) ||
      (fileSystem != null && !validFiles(fileSystem)) || (!network && !fileSystem)) return
  const lines: string[] = []
  if (network) lines.push('允许网络访问')
  if (fileSystem) lines.push('文件系统权限\n' + JSON.stringify(fileSystem, null, 2))
  return { title: '申请额外权限', lines, choices: [
    ['turn', '允许本轮', { permissions: profile, scope: 'turn' }],
    ['session', '本会话允许', { permissions: profile, scope: 'session' }],
    ['decline', '拒绝', noPermissions],
  ] }
}

function mcp(p: JsonRecord): ApprovalDescription | undefined {
  // A button cannot supply form values, authenticate a URL, or provide device proof.
  const schema = isRecord(p.requestedSchema) ? p.requestedSchema : undefined
  const props = isRecord(schema?.properties) ? schema.properties : undefined
  if (!isToken(p.serverName) || typeof p.message !== 'string' || !p.message.trim() ||
      p.mode !== 'form' || schema?.type !== 'object' || !props ||
      Object.keys(props).length || (Array.isArray(schema.required) && schema.required.length)) return
  const lines = ['MCP 服务　' + p.serverName]
  const choices: ApprovalChoice[] = [['accept', '允许本次', { action: 'accept', content: {} }]]
  const meta = isRecord(p._meta) ? p._meta : undefined
  if (meta?.codex_approval_kind === 'mcp_tool_call') {
    if (!isToken(meta.tool_name)) return
    lines.push('工具　' + meta.tool_name)
    if (meta.tool_params != null) lines.push('参数\n' + JSON.stringify(meta.tool_params, null, 2))
    const scopes = Array.isArray(meta.persist) ? meta.persist : [meta.persist]
    for (const persist of ['session', 'always']) {
      if (scopes.includes(persist)) choices.push([persist, persist === 'session' ? '本会话允许' : '始终允许此工具',
        { action: 'accept', content: {}, _meta: { persist } }])
    }
  }
  lines.push(p.message)
  choices.push(['decline', '拒绝', declineMcp], ['cancel', '取消请求', { action: 'cancel', content: null }])
  return { title: '确认 MCP 请求', lines, choices }
}

export function handleCodexApproval(rpc: ApprovalRequestHost, msg: RpcMessage, matches: boolean | undefined): boolean {
  const { method, params: p, id } = msg
  if (id == null) {
    if (matches && method && isRecord(p)) observe(rpc, method, p)
    return false
  }
  if (!method || !Object.hasOwn(requests, method)) return false
  const [describe, fallback] = requests[method]
  const computer = describe === mcp && isComputerServer(p?.serverName)
  // Decline can persist a denial for the entire thread. Unsupported requests
  // must leave the user's decision unset.
  const denied: JsonRecord = computer ? { action: 'cancel' } : fallback
  rpc.handle({ id }, { result: denied }, async () => {
    if (!matches || !isRecord(p) || !isToken(p.threadId)) return denied
    if (computer) return rpc.options.canApprove?.() === false ? denied : computerAccess(p) ?? denied
    if (!rpc.options.approve) return denied
    if (describe !== mcp && (!isToken(p.itemId) || !isToken(p.turnId))) return denied
    const prompt = describe(p, rpc)
    if (!prompt?.choices.length) return denied
    const { title, lines, choices } = prompt
    if (p.cwd) lines.unshift('工作目录　' + String(p.cwd))
    if (p.environmentId) lines.unshift('环境　' + String(p.environmentId))
    if (rpc.identity?.sessionId && p.threadId !== rpc.identity.sessionId) lines.unshift('子智能体　' + p.threadId)
    if (p.reason) lines.push('原因　' + String(p.reason))
    const detail = lines.join('\n').replaceAll('\r', '\\r')
    if (title.length + detail.length > limits.maxApprovalChars || CONTROL_BIDI_RE.test(title + detail)) return denied
    const options: ApprovalOption[] = choices.map(([choiceId, label]) => ({ id: choiceId, label }))
    if (new Set(options.map(option => option.id)).size !== options.length) return denied
    const choice = await rpc.options.approve({ id: String(id), title, detail, options })
    return choices.find(([value]) => value === choice)?.[2] ?? denied
  })
  return true
}
