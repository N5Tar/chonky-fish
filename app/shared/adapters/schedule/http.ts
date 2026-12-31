/**
 * 日程只读 HTTP：仅 GET / HEAD。
 */

import type { MisfirePolicy, PublicError, Recurrence, ScheduleService } from '../../../../core/modules/schedule/types.ts'

export interface ScheduleHttpItem {
  id: string
  enabled: boolean
  title: string
  prompt: string
  recurrence: Recurrence
  misfirePolicy: MisfirePolicy
  at: string
  timezone: string
  daysOfWeek: number[] | null
  nextFireAt: string | null
  lastFiredAt: string | null
  backoffUntil: string | null
  version: number
}

export type ScheduleHttpResponse =
  | { status: 200; body: { ok: true; timezoneDefault: string; items: ScheduleHttpItem[] } }
  | { status: 405; body: { ok: false; error: { code: 'METHOD_NOT_ALLOWED'; message: string } } }
  | { status: 503; body: { ok: false; error: { code: PublicError['code'] | string; message: string } } }

export interface HandleScheduleRequestOptions {
  service: Pick<ScheduleService, 'list'>
  method?: string
}

function errorFields(error: unknown): { code: string; message: string } {
  if (error && typeof error === 'object') {
    const code = 'code' in error && typeof error.code === 'string' && error.code ? error.code : 'INTERNAL'
    const message = 'message' in error && typeof error.message === 'string' && error.message ? error.message : '日程不可用'
    return { code, message }
  }
  return { code: 'INTERNAL', message: '日程不可用' }
}

export async function handleScheduleRequest({ service, method }: HandleScheduleRequestOptions): Promise<ScheduleHttpResponse> {
  if (method !== 'GET' && method !== 'HEAD') {
    return { status: 405, body: { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 GET' } } }
  }
  try {
    const listed = await service.list()
    return {
      status: 200,
      body: {
        ok: true,
        timezoneDefault: listed.timezoneDefault,
        items: listed.items.map((item) => ({
          id: item.id,
          enabled: item.enabled,
          title: item.title,
          prompt: item.prompt,
          recurrence: item.recurrence,
          misfirePolicy: item.misfirePolicy,
          at: item.at,
          timezone: item.timezone,
          daysOfWeek: Array.isArray(item.daysOfWeek) ? item.daysOfWeek : null,
          nextFireAt: item.nextFireAt ?? null,
          lastFiredAt: item.lastFiredAt ?? null,
          backoffUntil: item.backoffUntil ?? null,
          version: item.version,
        })),
      },
    }
  } catch (error) {
    return {
      status: 503,
      body: {
        ok: false,
        error: errorFields(error),
      },
    }
  }
}
