import type { MessageKey } from './zh-CN.ts'
import en from './en.json' with { type: 'json' }

type EnglishMessages = Record<MessageKey, string> & Record<Exclude<keyof typeof en, MessageKey>, never>
export default Object.freeze(en satisfies EnglishMessages)
