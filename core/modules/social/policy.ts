import { conversation, fail, plain, sessionKey, text, type Conversation } from './core.ts'

export const SOCIAL_TOOL_NAMES = Object.freeze([
  'social_list_identities',
  'social_list_inbox',
  'social_read_messages',
  'social_send_message',
] as const)

export interface SocialScope {
  readonly sessionId: string
  readonly connectionId: string
  readonly identityRevision: string
  readonly sessionKey: string
  readonly conversation: Readonly<Conversation>
}

export interface ScopeAuthority {
  issue(input: {
    readonly sessionId: unknown
    readonly platform: string
    readonly connectionId: string
    readonly conversation: unknown
    readonly identityRevision: unknown
  }): SocialScope
  check(scope: unknown): SocialScope
  revoke(scope: unknown): void
}

/** Conversational input is the owner typing or one channel delivery. The host may inject
 * runtime-context/time-context as user-role messages, which are not extra requests. */
export function isConversationalUserMessage(message: unknown): boolean {
  // Unknown user-role input is not safe to
  // silently mix into an externally routed reply; exempt only known context.
  if (!plain(message) || message.role !== 'user') return false
  if (!plain(message.source)) return true
  const kind = message.source.kind
  return kind !== 'runtime-context' && kind !== 'time-context'
}

/** Extract concatenated text blocks from an assistant message content array;
 * returns null if any block is a tool call. */
export function extractAssistantText(content: readonly unknown[]): string | null {
  let out = ''
  for (const block of content) {
    if (!plain(block)) continue
    if (block.type === 'tool-call') return null
    if (block.type === 'text' && typeof block.text === 'string') out += block.text
  }
  return out
}

/** 连接配置好就接收它的消息：只做来源校验，过滤自身回声和机器人。 */
export function acceptMessage(
  config: { readonly id: string; readonly platform: string; readonly provider: string },
  identity: { readonly protocolUserId: string },
  message: Record<string, unknown>,
  maxChars = 32000,
): boolean {
  if (message.connectionId !== config.id || message.platform !== config.platform || message.provider !== config.provider) {
    fail('SOCIAL_MESSAGE_SOURCE_MISMATCH')
  }
  if (!plain(message.self) || message.self.protocolUserId !== identity.protocolUserId) {
    fail('SOCIAL_EVENT_IDENTITY_MISMATCH')
  }
  if (!text(message.messageId) || !plain(message.sender) || !text(message.sender.id) || !text(message.text, maxChars)) {
    return false
  }
  if (message.sender.id === identity.protocolUserId || message.sender.isBot === true) return false
  conversation(message.conversation)
  return true
}

/** Scope objects are host-created capabilities, not caller-supplied JSON. */
export function createScopeAuthority(): ScopeAuthority {
  const scopes = new WeakMap<object, SocialScope>()
  return {
    issue({ sessionId, platform, connectionId, conversation: target, identityRevision }) {
      if (!text(sessionId) || !text(identityRevision)) fail('SOCIAL_SCOPE_INVALID')
      const scope: SocialScope = Object.freeze({
        sessionId,
        connectionId,
        identityRevision,
        sessionKey: sessionKey(platform, connectionId, target),
        conversation: Object.freeze(conversation(target)),
      })
      scopes.set(scope, scope)
      return scope
    },
    check(scope) {
      const valid = typeof scope === 'object' && scope !== null ? scopes.get(scope) : undefined
      if (!valid) fail('SOCIAL_TARGET_UNBOUND')
      return valid
    },
    revoke(scope) {
      if (typeof scope === 'object' && scope !== null) scopes.delete(scope)
    },
  }
}
