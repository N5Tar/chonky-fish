import { join } from 'node:path'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { home, privateFile, value, deepseekKey } from '../provider-credentials.ts'
import { hasRpcStdio, launchCli, providerCommand } from '../cli.ts'
import { Connection } from '../protocol/rpc.ts'
import { readCursorQuota } from './cursor.ts'
import type { UsageRuntime } from './cursor.ts'
import { agyLimits, grokLimits, codexLimits, prepaid } from './algorithms/limits.ts'
import type { QuotaResult } from './algorithms/limits.ts'

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object'
const { files, work: { usage } } = DESKTOP

async function query(url: string, token: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { signal, redirect: 'error', headers: { Authorization: 'Bearer ' + token } })
  if (!response.ok) throw new Error()
  return response.json()
}

async function grok(runtime: UsageRuntime, signal: AbortSignal): Promise<QuotaResult> {
  // Prefer the CLI's own resolver. Older builds only expose /usage through
  // a running leader. Use T3's official-account fallback in that case.
  try {
    const windows = grokLimits(JSON.parse(await providerCommand('grok', runtime, 'usage', signal)))
    if (windows.length) return { windows }
  } catch { signal.throwIfAborted() }
  if (value(runtime, 'XAI_API_KEY') || [...Object.keys(process.env), ...Object.keys(runtime.env || {})].some(
    k => /^GROK_(OIDC|OAUTH2|AUTH_PROVIDER|LOCAL_AUTH|CLI_CHAT_PROXY|MODELS_BASE|CONFIG)/.test(k) && value(runtime, k))) {
    return { notice: '当前 Grok 登录方式不提供订阅额度。' }
  }
  const dir = home(runtime, 'GROK_HOME', files.grokHome)
  const paths = [join(dir, files.grokConfig), ...files.grokPolicy.flatMap(name => [join(dir, name), join(files.grokSystem, name)])]
  const custom = /^\s*(?:\[\[?\s*)?["']?(?:auth|grok_com_config|endpoints)["']?\s*[.\]=]/m
  if (paths.some(path => custom.test(privateFile(path, false)))) return { notice: '自定义服务请通过 Grok CLI 查询。' }
  const auth: unknown = JSON.parse(value(runtime, 'GROK_AUTH') || privateFile(join(dir, files.grokAuth)) || '{}')
  const authRecord = isRecord(auth) ? auth : {}
  const account = authRecord['https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828'] ?? authRecord['https://accounts.x.ai/sign-in']
  if (!isRecord(account) || !account.key || typeof account.key !== 'string' || account.auth_mode === 'api_key') {
    return { notice: '未检测到 Grok 订阅登录，请在终端运行 ~/.grok/bin/grok login。' }
  }
  return { windows: grokLimits(await query(usage.grokBilling, account.key, signal)) }
}

export async function readLimits(driver: string, runtime: UsageRuntime, signal: AbortSignal): Promise<QuotaResult> {
  if (driver === 'cursor') return readCursorQuota(runtime, signal)
  if (driver === 'dsh') {
    const key = deepseekKey(runtime)
    if (!key) return { notice: '未找到 DeepSeek 官方凭证，请检查 DSH 的 DEEPSEEK_API_KEY。' }
    return prepaid(await query(usage.deepseekBalance, key, signal))
  }
  if (driver === 'agy') return { windows: agyLimits(JSON.parse(await providerCommand(driver, runtime, 'usage', signal))) }
  if (driver === 'grok') return grok(runtime, signal)
  const { initializeCodex } = await import('../protocol/codex.ts')
  const cli = launchCli('codex', '/', signal, undefined, { ...runtime, args: [] })
  try {
    if (!hasRpcStdio(cli.child)) throw new Error('无法打开本机执行器管道。')
    const result = await new Connection({ provider: 'codex', child: cli.child, signal })
      .run(async rpc => {
        await initializeCodex(rpc)
        return { windows: codexLimits(await rpc.setup('account/rateLimits/read', {})) }
      })
    if ('status' in result || !Array.isArray(result.windows)) throw new Error()
    return { windows: result.windows }
  } finally { await cli.close() }
}
