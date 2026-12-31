import { isAbsolute } from 'node:path'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { drivers } from '../drivers.ts'
import type { DriverId } from '../drivers.ts'
import { Connection, isReference, isToken } from './rpc.ts'
import type { ConnectionOptions, RpcDriver, TurnResult } from './rpc-types.ts'

const isDriverId = (value: unknown): value is DriverId =>
  typeof value === 'string' && Object.hasOwn(drivers, value)

/** Drive one verified CLI child. No launching, provider discovery or retries. */
export async function runTurn(options: ConnectionOptions): Promise<TurnResult> {
  const { provider, sessionId, model, child, text, cwd } = options
  if (!isDriverId(provider) ||
      !child?.stdin || !child.stdout || typeof cwd !== 'string' || !isAbsolute(cwd) ||
      typeof text !== 'string' || !text.trim() || text.length > DESKTOP.work.maxDraftChars ||
      (sessionId != null && sessionId !== '' && !isReference(sessionId)) ||
      (model != null && model !== '' && !isToken(model))) {
    return { status: 'failed', error: '执行器或会话参数无效。' }
  }
  let driver: RpcDriver
  try {
    driver = drivers[provider].protocol === 'codex'
      ? (await import('./codex.ts')).codex
      : (await import('./agy.ts')).agy
  } catch {
    return { status: 'failed', error: '无法加载执行器适配器。' }
  }
  return new Connection({ ...options, cwd, text }).run(driver)
}
