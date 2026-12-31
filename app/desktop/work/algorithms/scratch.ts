// T3 Code ManagedProjectFolders.folderForThread (MIT, see app/desktop/ui/work/T3-LICENSE.txt).
import { DESKTOP } from '../../../../core/contracts/spec.ts'

const COMBINING_RE = /\p{M}/gu
const NON_ALNUM_RUN_RE = /[^a-z0-9]+/
const NON_ALNUM_RE = /[^a-z0-9]/g
const TRAILING_DASH_RE = /-+$/

export function scratchNames(text: string, threadId: string, date: Date): [string, string] {
  const limits = DESKTOP.work.scratch
  const words = text.normalize('NFD').replace(COMBINING_RE, '').toLowerCase().split(NON_ALNUM_RUN_RE)
    .filter(Boolean).slice(0, limits.words).join('-').slice(0, limits.nameChars).replace(TRAILING_DASH_RE, '')
  const id = threadId.toLowerCase().replace(NON_ALNUM_RE, '')
  const day = date.toISOString().slice(0, 10)
  const name = (suffix: string): string => [day, words, suffix].filter(Boolean).join('-')
  return [name(id.slice(-limits.shortIdChars)), name(id)]
}
