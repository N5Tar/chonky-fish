import { createI18n } from '../../shared/i18n/index.ts'
import { WorkError } from '../work/database.ts'

export type TranslateFn = (key: string, values?: Record<string, string | number>) => string

export interface ModelErrorMeta {
  readonly key: string
  readonly values?: Record<string, string | number>
}

class ModelWorkError extends WorkError {
  readonly modelMessage: ModelErrorMeta
  constructor(message: string, modelMessage: ModelErrorMeta) {
    super(message)
    this.modelMessage = modelMessage
  }
}

const { t } = createI18n()

// Translate at the host boundary. Never include input fields, raw transport
// errors or response bodies in a connection error returned to a renderer.
export function rejectModel(name: string, values?: Record<string, string | number>): never {
  const key = 'models.error.' + name
  throw new ModelWorkError(t(key, values), { key, values })
}

export function modelMessage(error: unknown, translate: TranslateFn, fallback?: string): string {
  if (!(error instanceof WorkError)) return translate('models.error.' + fallback)
  if (error instanceof ModelWorkError) return translate(error.modelMessage.key, error.modelMessage.values)
  const meta = (error as { modelMessage?: ModelErrorMeta }).modelMessage
  return meta ? translate(meta.key, meta.values) : error.message
}
