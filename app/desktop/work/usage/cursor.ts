// Cursor CLI handles work authentication. The dashboard is opt-in and uses
// explicitly configured Cursor credentials, never another app's keychain.
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { cursorLimits } from './algorithms/limits.ts'
import type { QuotaNotice, QuotaWindow } from './algorithms/limits.ts'
import { cursorEvents } from './algorithms/cursor.ts'
import type { CursorUsageEvent } from './algorithms/cursor.ts'
import type { UsageRecord } from './algorithms/pricing.ts'

export interface UsageRuntime {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly homePath?: string; readonly binaryPath?: string; readonly args?: readonly string[]
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object'
const usage = DESKTOP.work.usage
const field = (runtime: UsageRuntime, key: string): string | undefined => runtime.env?.[key] ?? process.env[key]
export const hasCursorAccess = (runtime: UsageRuntime): boolean => Boolean(field(runtime, 'CURSOR_API_KEY') || field(runtime, 'CURSOR_AUTH_TOKEN'))

async function dashboard(runtime: UsageRuntime, signal?: AbortSignal): Promise<(method: string, body?: object) => Promise<Record<string, unknown>>> {
  async function post(url: string, bearer: string, params: object): Promise<Record<string, unknown>> {
    const response = await fetch(url, {
      signal, redirect: 'error', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', Authorization: 'Bearer ' + bearer },
      body: JSON.stringify(params),
    })
    if (!response.ok) throw new Error()
    const data: unknown = await response.json()
    if (!isRecord(data) || data.error || data.message || data.code) throw new Error()
    return data
  }
  const key = field(runtime, 'CURSOR_API_KEY')
  const token = key ? (await post(usage.cursorExchange, key, {})).accessToken : field(runtime, 'CURSOR_AUTH_TOKEN')
  if (!token || typeof token !== 'string') throw new Error()
  return (method, body = {}) => post(usage.cursorDashboard + method, token, body)
}

export async function readCursorQuota(runtime: UsageRuntime, signal?: AbortSignal): Promise<{ windows: QuotaWindow[] } | QuotaNotice> {
  if (!hasCursorAccess(runtime)) return { notice: '请在 Cursor 提供方环境变量中配置 CURSOR_API_KEY 以查询账号用量。' }
  const read = await dashboard(runtime, signal)
  return { windows: cursorLimits(await read('GetCurrentPeriodUsage')) }
}

export async function cursorHistory(runtime: UsageRuntime, since: number, until: number, signal?: AbortSignal): Promise<UsageRecord[]> {
  const read = await dashboard(runtime, signal)
  const [me, teamData] = await Promise.all([read('GetMe'), read('GetTeams')])
  const userId = me.userId, rawTeams = teamData.teams === undefined ? [] : teamData.teams
  if (!Array.isArray(rawTeams) || typeof userId !== 'number' || !Number.isSafeInteger(userId) || userId <= 0) throw new Error()
  const ids = [...new Set(rawTeams.map(team => {
    if (!isRecord(team) || typeof team.id !== 'number' || !Number.isSafeInteger(team.id) || team.id <= 0) throw new Error()
    return team.id
  }))]
  const records: UsageRecord[] = []
  for (const teamId of [undefined, ...ids]) {
    const pages: CursorUsageEvent[][] = [], pageSize = usage.cursorPageSize
    let total: number | undefined
    for (let page = 1; ; page++) {
      if (page > usage.cursorMaxPages) throw new Error()
      const data = await read('GetFilteredUsageEvents', {
        page, pageSize, startDate: String(since), endDate: String(until), ...(teamId && { teamId, userId }),
      })
      const count = data.totalUsageEventsCount
      if (count != null && (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || (total != null && total !== count))) throw new Error()
      if (total == null && typeof count === 'number') total = count
      const events = data.usageEventsDisplay ?? []
      if (!Array.isArray(events) || events.length > pageSize) throw new Error()
      pages.push(events as CursorUsageEvent[])
      if (events.length < pageSize) break
    }
    records.push(...cursorEvents(pages, total, userId + ':' + (teamId ?? 'personal'), since, until))
  }
  return records
}
