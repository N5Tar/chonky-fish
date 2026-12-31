import { rejectModel, type TranslateFn } from './errors.ts'
import { runPiCompletion } from '../pi-direct.ts'
import { decodeDraft, promptText } from '../work/algorithms/composer.ts'
import { supportsTextOnly } from '../work/algorithms/follow-up.ts'
import type { ReadReply } from '../work/composer-types.ts'

export interface ResolvedApiProvider {
  id: string
  model: string
  name: string
  generation: string
  contextWindow?: number
  kind: string
  baseUrl: string
  apiKey: string
}

export interface ApiDraftInfo {
  readonly models?: readonly { readonly id: string }[]
}

export interface RunWorkApiOptions {
  resolve: (instanceId: string, model: string, generation: string) => ResolvedApiProvider
  instanceId: string
  model: string
  generation: string
  signal: AbortSignal
  handoff?: string
  text: string
  readReply?: ReadReply
  onEvent: (event: { type: 'delta'; text: string }) => void
  onUsage: (usage: { used: number; size: number | undefined }) => void
  translate: TranslateFn
}

export type RunWorkApiResult =
  | { status: 'completed' }
  | { status: 'cancelled' }
  | { status: 'failed'; error: string }

export function validateApiDraft(text: string, model: string | undefined, info: ApiDraftInfo): void {
  if (!model || !info.models?.some(row => row.id === model)) rejectModel('pick')
  const draft = decodeDraft(text)
  if (!supportsTextOnly(draft)) rejectModel('textOnly')
}

// Stateless completion. The timeline supplies bounded visible history, never
// a CLI session, a project directory, account environment or work tools.
export async function runWorkApi({
  resolve, instanceId, model, generation, signal, handoff, text, readReply, onEvent, onUsage, translate,
}: RunWorkApiOptions): Promise<RunWorkApiResult> {
  try {
    const provider = resolve(instanceId, model, generation)
    const messages: { role: 'system' | 'user'; content: string }[] = []
    if (handoff) messages.push({ role: 'system', content: handoff })
    messages.push({ role: 'user', content: promptText(text, readReply) })
    const result = await runPiCompletion({
      provider,
      messages,
      signal,
      fetchImpl(url: Parameters<typeof fetch>[0], init?: RequestInit) {
        signal.throwIfAborted()
        resolve(instanceId, model, generation)
        return fetch(url, { ...init, redirect: 'error' })
      },
      onDelta: (delta: string) => onEvent({ type: 'delta', text: delta }),
    })
    if (result.finishReason === 'length') return { status: 'failed', error: translate('models.error.truncated') }
    if (!result.content?.trim() || result.toolCalls?.length) return { status: 'failed', error: translate('models.error.reply') }
    if (result.promptTokens) onUsage({ used: result.promptTokens, size: provider.contextWindow })
    return { status: 'completed' }
  } catch {
    return signal.aborted
      ? { status: 'cancelled' }
      : { status: 'failed', error: translate('models.error.request') }
  }
}
