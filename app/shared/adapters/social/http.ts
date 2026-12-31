import { fail, keys, publicError } from '../../../../core/modules/social/core.ts'
import {
  hasJsonContentType,
  isCrossSiteRequest,
  isPlainObject,
  readErrorCode,
  readJsonBody,
  type HttpRequestLike,
  type HttpResponseLike,
} from '../../http/json-body.ts'

export interface SocialHttpServicePort {
  readConfig(): Promise<unknown> | unknown
  inspect(): Promise<object> | object
  listIdentityRecords(): Promise<unknown> | unknown
  updateConfig(config: unknown): Promise<unknown> | unknown
  reload(): Promise<unknown> | unknown
  issuePairingCode(input: { connectionId: unknown }): Promise<unknown> | unknown
  confirmIdentity(input: Record<string, unknown>): Promise<unknown> | unknown
}

export interface SocialBridgePort {
  inspect?(): object
  view(input: { connectionId: unknown; conversation: unknown }): Promise<unknown> | unknown
}

export interface SocialPumpPort {
  inspect?(): object
  wake?(): void
}

export interface CreateSocialHttpHandlerOptions {
  readonly service: SocialHttpServicePort
  readonly bridge?: SocialBridgePort | null
  readonly pump?: SocialPumpPort | null
  readonly maxBodyBytes?: number
}

export type SocialHttpHandler = (request: HttpRequestLike, response: HttpResponseLike) => Promise<void>

/** Local management only. No raw send/ack/agent injection endpoint. */
export function createSocialHttpHandler({
  service,
  bridge,
  pump,
  maxBodyBytes = 16384,
}: CreateSocialHttpHandlerOptions): SocialHttpHandler {
  return async function handle(request, response) {
    const reply = (status: number, value: Record<string, unknown>) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify(value))
    }
    try {
      if (request.method === 'GET' || request.method === 'HEAD') {
        // 配置损坏时仍返回状态：面板要能打开、看到错误，并保留原文件供恢复。
        let config: unknown = null
        let readError: string | null = null
        try {
          config = await service.readConfig()
        } catch (error) {
          readError = publicError(error)
        }
        const rawBridgeStatus = bridge?.inspect?.() ?? { available: false, reason: 'SOCIAL_BRIDGE_UNAVAILABLE' }
        const bridgeMode = 'mode' in rawBridgeStatus ? rawBridgeStatus.mode : undefined
        reply(200, {
          ok: true,
          ...await service.inspect(),
          inferenceOnArrival: bridgeMode === 'main-session-auto',
          ...(readError ? { configError: readError } : {}),
          config,
          identities: await service.listIdentityRecords(),
          bridge: { ...rawBridgeStatus, ...(pump?.inspect ? pump.inspect() : {}) },
        })
        return
      }
      if (request.method !== 'POST') {
        reply(405, { ok: false, error: 'SOCIAL_METHOD_NOT_ALLOWED' })
        return
      }
      let parsed: unknown
      try {
        parsed = await readJsonBody(request, maxBodyBytes, {
          empty: 'error',
          trimEmpty: false,
          fatalUtf8: false,
          onLimit: 'stop',
          tooLargeCode: 'SOCIAL_BODY_TOO_LARGE',
          invalidCode: 'SOCIAL_INVALID_INPUT',
        })
      } catch (error) {
        const code = readErrorCode(error)
        if (code === 'SOCIAL_BODY_TOO_LARGE') {
          reply(413, { ok: false, error: 'SOCIAL_BODY_TOO_LARGE' })
          return
        }
        if (code === 'SOCIAL_INVALID_INPUT') fail('SOCIAL_INVALID_INPUT')
        throw error
      }
      const input = isPlainObject(parsed) ? parsed : null
      let result: unknown
      switch (input?.action) {
        case 'configure':
          keys(input, ['action', 'config'])
          result = await service.updateConfig(input.config)
          break
        case 'reload':
          keys(input, ['action'])
          result = await service.reload()
          break
        case 'pair_owner': {
          const headers = request.headers
          if (!hasJsonContentType(headers) || isCrossSiteRequest(headers)) fail('SOCIAL_PAIRING_FORBIDDEN')
          keys(input, ['action', 'connectionId'])
          result = await service.issuePairingCode({ connectionId: input.connectionId })
          break
        }
        case 'confirm_identity':
          keys(input, ['action', 'connectionId', 'expectedProtocolUserId'])
          result = await service.confirmIdentity(input)
          break
        case 'view':
          keys(input, ['action', 'connectionId', 'conversation'])
          if (!bridge) fail('SOCIAL_BRIDGE_UNAVAILABLE')
          result = await bridge.view({ connectionId: input.connectionId, conversation: input.conversation })
          break
        default:
          fail('SOCIAL_UNKNOWN_ACTION')
      }
      reply(200, { ok: true, result: result ?? null })
    } catch (error) {
      reply(409, { ok: false, error: publicError(error) })
    }
  }
}
