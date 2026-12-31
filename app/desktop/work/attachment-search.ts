import { lstat, opendir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP } from '../../../core/contracts/spec.ts'

export interface AttachmentSearchQuery {
  readonly query: string
  readonly trigger: '@' | '$'
}

export interface AttachmentSearchOptions {
  readonly builtinSkills?: boolean
}

export interface AttachmentSuggestion {
  readonly label: string
  readonly path: string
  readonly kind: 'skill' | 'folder' | 'image' | 'file'
}

const { work, files } = DESKTOP
const IGNORED = new Set(['.git', 'node_modules', 'target', '.build', '.cache', '.venv', '__pycache__'])
const CONTROL_RE = /[\x00-\x1f\x7f]/
const IMAGE_RE = /\.(?:png|jpe?g|gif|webp)$/i
const plain = (name: string): boolean => !CONTROL_RE.test(name)

async function openDirectory(path: string) {
  if (!(await lstat(path)).isDirectory()) throw new Error()
  return opendir(path)
}

// Search names only. The caller supplies a verified project root, never a path
// from a message. Cancellation and the traversal budget also cover skill roots.
export async function attachmentSuggestions(
  root: string,
  { query, trigger }: AttachmentSearchQuery,
  signal: AbortSignal,
  { builtinSkills = false }: AttachmentSearchOptions = {},
): Promise<AttachmentSuggestion[]> {
  if (typeof query !== 'string' || query.length > work.maxPathChars || (trigger !== '@' && trigger !== '$')) {
    throw new Error()
  }
  const term = query.toLowerCase()
  const rows: AttachmentSuggestion[] = []
  let remaining = work.composer.searchEntries
  const full = (): boolean => signal.aborted || remaining <= 0 || rows.length >= work.composer.maxSuggestions

  if (trigger === '$') {
    const skills = files.workSkills
    const seen = new Set<string>()
    const home = homedir()
    async function scanSkills(folder: string): Promise<void> {
      try {
        for await (const item of await openDirectory(folder)) {
          if (full()) break
          remaining--
          const label = item.name
          if (!item.isDirectory() || !plain(label) || seen.has(label) || !label.toLowerCase().includes(term)) continue
          const path = join(folder, label, skills.entry)
          if (path.length > work.maxPathChars || !await lstat(path).then(s => s.isFile(), () => false)) continue
          rows.push({ label, path, kind: 'skill' })
          seen.add(label)
        }
      } catch { /* Optional or absent skills directory. */ }
    }
    for (const base of [root, home]) {
      for (const dir of skills.roots) {
        if (full()) return rows
        const parent = base === home && dir === files.codexHome && isAbsolute(process.env.CODEX_HOME || '')
          ? process.env.CODEX_HOME! : join(base, dir)
        try {
          if (!(await lstat(parent)).isDirectory()) continue
          await scanSkills(join(parent, skills.directory))
        } catch { /* Optional local skills directory. */ }
      }
    }
    if (builtinSkills && !full()) {
      await scanSkills(fileURLToPath(new URL('./skills', import.meta.url)))
    }
    return rows
  }

  const dirs: string[] = [root]
  for (let i = 0; i < dirs.length && !full(); i++) {
    const dir = dirs[i]!
    try {
      for await (const item of await openDirectory(dir)) {
        if (full()) break
        remaining--
        if ((!item.isDirectory() && !item.isFile()) || IGNORED.has(item.name) || !plain(item.name)) continue
        const path = join(dir, item.name)
        if (path.length > work.maxPathChars) continue
        if (item.isDirectory()) dirs.push(path)
        const label = relative(root, path).replaceAll('\\', '/')
        if (label.toLowerCase().includes(term)) {
          rows.push({
            path, label,
            kind: item.isDirectory() ? 'folder' : IMAGE_RE.test(path) ? 'image' : 'file',
          })
        }
      }
    } catch { /* Skip unreadable subdirectories. */ }
  }
  return rows
}
