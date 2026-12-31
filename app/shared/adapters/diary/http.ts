/**
 * 大肥鱼 · 日记模块（Host 侧）· 面板只读 HTTP 接口。
 *
 * 面板「日记」弹窗用这一条本地路由读日记：
 *
 *   GET /chonkyfish/diary?limit=60          → { ok:true, action:'list', dates:[...] }
 *   GET /chonkyfish/diary?date=2026-10-28   → { ok:true, action:'read', date, content }
 *
 * 只读；写入仍然只能由鱼鱼通过 `diary` 工具完成。错误沿用 Tool 的稳定错误码。
 */
import { DiaryError, toPublicError, type PublicDiaryError } from '../../../../core/modules/diary/errors.ts'

/** list 的默认条数，与工具一致。 */
export const DIARY_HTTP_DEFAULT_LIMIT = 30
/** 面板一次最多列出的日期数，避免弹窗太大。 */
export const DIARY_HTTP_MAX_LIMIT = 365

export interface DiaryServicePort {
  run(args: { action: 'read'; date: string } | { action: 'list'; limit: number }): Promise<Record<string, unknown>>
}

export interface HandleDiaryRequestOptions {
  readonly service: DiaryServicePort
  readonly url: string | undefined
}

export type DiaryHttpResult =
  | { readonly status: number; readonly body: Record<string, unknown> }
  | { readonly status: number; readonly body: { readonly ok: false; readonly error: PublicDiaryError } }

function reply(status: number, body: Record<string, unknown>): DiaryHttpResult {
  return { status, body }
}

export async function handleDiaryRequest({ service, url }: HandleDiaryRequestOptions): Promise<DiaryHttpResult> {
  let parsed: URL
  try {
    parsed = new URL(url || '/', 'http://chonkyfish.local')
  } catch {
    return reply(400, { ok: false, error: { code: 'INVALID_ARGUMENT', message: '请求地址不合法' } })
  }

  const date = parsed.searchParams.get('date')
  if (date !== null) {
    try {
      return reply(200, await service.run({ action: 'read', date }))
    } catch (error) {
      const publicError = toPublicError(error)
      const status = error instanceof DiaryError
        ? error.code === 'DIARY_NOT_FOUND'
          ? 404
          : error.code === 'DIARY_STORAGE_ERROR'
            ? 500
            : 400
        : 500
      return reply(status, { ok: false, error: publicError })
    }
  }

  const rawLimit = parsed.searchParams.get('limit')
  let limit = DIARY_HTTP_DEFAULT_LIMIT
  if (rawLimit !== null) {
    limit = Number(rawLimit)
    if (!Number.isInteger(limit) || limit < 1 || limit > DIARY_HTTP_MAX_LIMIT) {
      return reply(400, { ok: false, error: { code: 'INVALID_LIMIT', message: 'limit 必须是 1~365 的整数' } })
    }
  }

  try {
    return reply(200, await service.run({ action: 'list', limit }))
  } catch (error) {
    return reply(500, { ok: false, error: toPublicError(error) })
  }
}
