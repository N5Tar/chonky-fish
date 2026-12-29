import { createI18n } from '../../shared/i18n/index.js'
import { WorkError } from '../work/database.js'

const { t } = createI18n()

// Translate at the host boundary. Never include input fields, raw transport
// errors or response bodies in a connection error returned to a renderer.
export function rejectModel(name, values) {
  const key = 'models.error.' + name
  const error = new WorkError(t(key, values))
  error.modelMessage = { key, values }
  throw error
}

export function modelMessage(error, translate, fallback) {
  if (!(error instanceof WorkError)) return translate('models.error.' + fallback)
  const message = error.modelMessage
  return message ? translate(message.key, message.values) : error.message
}
