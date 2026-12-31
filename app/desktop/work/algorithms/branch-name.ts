// T3 Code's static branch naming mode. NFKD alone misses some Latin letters.
const FOLDS: Readonly<Record<string, string>> = {
  ŀ: 'l', ŉ: 'n', đ: 'd', ð: 'd', ß: 'ss', ł: 'l', ø: 'o', æ: 'ae', œ: 'oe',
  þ: 'th', ħ: 'h', ı: 'i', ĸ: 'q', ŋ: 'n', ŧ: 't',
}
const LETTERS_RE = new RegExp('[' + Object.keys(FOLDS).join('') + ']', 'gui')
const COMBINING_RE = /[\u0300-\u036f]/g
const QUOTES_RE = /['"`]/g
const EDGE_RE = /^[./\s_-]+|[./\s_-]+$/g
const NON_BRANCH_RE = /[^a-z0-9/_-]+/g
const MULTI_SLASH_RE = /\/+/g
const MULTI_DASH_RE = /-+/g
const TRIM_EDGE_RE = /^[./_-]+|[./_-]+$/g
const TRIM_TAIL_RE = /[./_-]+$/g
const LONE_HIGH_SURROGATE_RE = /[\ud800-\udbff]$/
const PREFERRED_MODEL = 'gpt-6-luna'

export interface BranchModelCandidate {
  readonly id: string
  readonly isDefault?: boolean
}

export function formatBranchName(raw: string, limit: number): string {
  const fragment = raw.replace(LETTERS_RE, ch => FOLDS[ch.toLowerCase()] ?? ch)
    .normalize('NFKD').replace(COMBINING_RE, '')
    .trim().toLowerCase().replace(QUOTES_RE, '').replace(EDGE_RE, '')
    .replace(NON_BRANCH_RE, '-').replace(MULTI_SLASH_RE, '/').replace(MULTI_DASH_RE, '-')
    .replace(TRIM_EDGE_RE, '').slice(0, limit).replace(TRIM_TAIL_RE, '')
  return 't3/' + (fragment || 'update')
}

export function branchMessage(text: string, limit: number): string {
  if (text.length <= limit) return text
  return text.slice(0, limit).replace(LONE_HIGH_SURROGATE_RE, '') + '\n\n[truncated]'
}

// T3 falls back within the signed-in account's model list. Never perform a
// fresh model discovery just to name a worktree.
export function branchModel(models: readonly BranchModelCandidate[] = []): string {
  return models.find(m => m.id === PREFERRED_MODEL)?.id ??
    models.find(m => m.id === 'openai.' + PREFERRED_MODEL)?.id ??
    models.find(m => m.isDefault)?.id ?? models[0]?.id ?? PREFERRED_MODEL
}
