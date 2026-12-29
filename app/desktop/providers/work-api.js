import { rejectModel } from './errors.js'
import { runPiCompletion } from '../pi-direct.js'
import { decodeDraft, promptText } from '../work/algorithms/composer.js'
import { supportsTextOnly } from '../work/algorithms/follow-up.js'

export function validateApiDraft(text, model, info) {
  if (!model || !info.models?.some(row => row.id === model)) rejectModel('pick')
  const draft = decodeDraft(text)
  if (!supportsTextOnly(draft)) {
    rejectModel('textOnly')
  }
}

// Stateless completion. The timeline supplies bounded visible history, never
// a CLI session, a project directory, account environment or work tools.
export async function runWorkApi({ resolve, instanceId, model, generation, signal, handoff, text, readReply, onEvent, onUsage, translate }) {
  try {
    const provider = resolve(instanceId, model, generation)
    const messages = []
    if (handoff) messages.push({ role: 'system', content: handoff })
    messages.push({ role: 'user', content: promptText(text, readReply) })
    const result = await runPiCompletion({ provider, messages, signal,
      fetchImpl(url, init) {
        signal.throwIfAborted()
        resolve(instanceId, model, generation)
        return fetch(url, { ...init, redirect: 'error' })
      },
      onDelta: text => onEvent({ type: 'delta', text }),
    })
    if (result.finishReason === 'length') return { status: 'failed', error: translate('models.error.truncated') }
    if (!result.content?.trim() || result.toolCalls?.length) return { status: 'failed', error: translate('models.error.reply') }
    if (result.promptTokens) onUsage({ used: result.promptTokens, size: provider.contextWindow })
    return { status: 'completed' }
  } catch {
    return signal.aborted ? { status: 'cancelled' } :
      { status: 'failed', error: translate('models.error.request') }
  }
}
