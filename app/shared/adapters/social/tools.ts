import { digest, fail, keys, publicError, text } from '../../../../core/modules/social/core.ts'

export interface SocialScopeLike {
  readonly sessionId?: string
  readonly sessionKey?: string
  readonly identityRevision?: string
  readonly connectionId?: string
  readonly conversation?: unknown
}

export interface SocialOwnerSendServicePort {
  sendOwner(input: { operationId: string; text: string }): Promise<{ readonly status?: string; readonly errorCode?: string }>
}

export interface SocialToolsServicePort {
  scopedIdentity(scope: SocialScopeLike): Promise<unknown> | unknown
  scopedNotices(scope: SocialScopeLike): Promise<unknown> | unknown
  readBatch(scope: SocialScopeLike, args: Record<string, unknown>): Promise<unknown> | unknown
  send(
    scope: SocialScopeLike,
    args: {
      operationId: string
      connectionId: unknown
      conversation: unknown
      text: unknown
      replyToMessageId: unknown
    },
  ): Promise<unknown> | unknown
}

export interface SocialToolExecContext {
  readonly agent?: unknown
}

export interface SocialToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: {
    readonly type: 'object'
    readonly additionalProperties: false
    readonly properties: Readonly<Record<string, Record<string, unknown>>>
    readonly required?: readonly string[]
  }
  readonly output: typeof OUTPUT
  execute(args: unknown, exec?: SocialToolExecContext): Promise<Record<string, unknown>>
}

const OUTPUT = {
  schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: true },
  render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
} as const

/** One model-facing capability: the fish may initiate a message to the owner's own
 * DingTalk direct chat. Targets and transports stay private inside the Host. */
export function createOwnerSendTool({ service }: { readonly service: SocialOwnerSendServicePort }): SocialToolDefinition {
  return {
    name: 'social_send_owner_message',
    description: '通过钉钉单聊主动给主人发一条文本消息。想找主人聊两句、分享近况或轻量提醒时可以用；不要用它代替对当前对话的正常回复，也不要刷屏。发送结果 unknown 表示可能已送达，禁止换 operationId 重试。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        operationId: { type: 'string', minLength: 1, maxLength: 128, description: '本次主动发送的稳定唯一标识；同一发送不得换标识重试。' },
        text: { type: 'string', minLength: 1, maxLength: 8000 },
      },
      required: ['operationId', 'text'],
    },
    output: OUTPUT,
    async execute(args) {
      try {
        keys(args, ['operationId', 'text'])
        if (!text(args.operationId, 128) || !text(args.text, 8000)) fail('SOCIAL_INVALID_SEND')
        const result = await service.sendOwner({ operationId: args.operationId, text: args.text })
        return {
          ok: result.status === 'accepted',
          status: result.status,
          ...(result.errorCode ? { error: result.errorCode } : {}),
        }
      } catch (error) {
        return { ok: false, error: publicError(error) }
      }
    },
  }
}

/** Resolve the current target from host exec.agent identity, never args.sessionId. */
export function createSocialTools({
  service,
  scopeForAgent,
}: {
  readonly service: SocialToolsServicePort
  readonly scopeForAgent: (agent: unknown) => SocialScopeLike | null | undefined
}): SocialToolDefinition[] {
  const tool = (
    name: string,
    description: string,
    parameters: SocialToolDefinition['parameters'],
    run: (args: Record<string, unknown>, scope: SocialScopeLike, exec?: SocialToolExecContext) => Promise<unknown> | unknown,
  ): SocialToolDefinition => ({
    name,
    description,
    parameters,
    output: OUTPUT,
    async execute(args, exec) {
      try {
        keys(args, Object.keys(parameters.properties))
        const scope = scopeForAgent(exec?.agent)
        if (!scope) fail('SOCIAL_TARGET_UNBOUND')
        return { ok: true, result: await run(args, scope, exec) }
      } catch (error) {
        return { ok: false, error: publicError(error) }
      }
    },
  })

  const empty: SocialToolDefinition['parameters'] = { type: 'object', properties: {}, additionalProperties: false }
  return [
    tool('social_list_identities', '查询当前外部消息批次所用社交账号的身份，不返回凭证。', empty, (_args, scope) => service.scopedIdentity(scope)),
    tool('social_list_inbox', '查询当前外部消息来源的未投递通知，不返回正文。', empty, (_args, scope) => service.scopedNotices(scope)),
    tool('social_read_messages', '预览当前来源尚未投递的消息；不推进游标。已投递内容见主会话中的外部消息批次。', {
      type: 'object',
      additionalProperties: false,
      properties: {
        maxMessages: { type: 'integer', minimum: 1, maximum: 100 },
        maxChars: { type: 'integer', minimum: 1, maximum: 32000 },
      },
    }, (args, scope) => service.readBatch(scope, args)),
    tool('social_send_message', '向当前外部批次的原会话发送文本；可不回复。unknown 表示可能已发送，禁止换 operationId 重试。不能换目标或发送主会话隐私。', {
      type: 'object',
      additionalProperties: false,
      properties: {
        operationId: { type: 'string', maxLength: 128, description: '本次发送的稳定唯一标识；同一发送不得换标识重试。' },
        text: { type: 'string', minLength: 1, maxLength: 8000 },
        replyToMessageId: { type: 'string', maxLength: 256 },
      },
      required: ['operationId', 'text'],
    }, (args, scope) => {
      if (!text(args.operationId, 128)) fail('SOCIAL_INVALID_SEND')
      return service.send(scope, {
        operationId: digest(JSON.stringify([scope.sessionId, scope.sessionKey, scope.identityRevision, args.operationId])),
        connectionId: scope.connectionId,
        conversation: scope.conversation,
        text: args.text,
        replyToMessageId: args.replyToMessageId,
      })
    }),
  ]
}
