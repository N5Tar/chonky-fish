import { homedir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { readFileSync, openSync, fstatSync, constants, closeSync } from 'node:fs'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { requireWindowsPrivateFile } from '../../shared/platform/windows-work-security.ts'
import type { CliRuntime } from './executor-types.ts'

const { files, work: { usage } } = DESKTOP
const KEY_LINE_RE = /^\s*DEEPSEEK_API_KEY:\s*['"]?([\w.-]+)['"]?\s*(?:#.*)?$/
const TOP_LEVEL_RE = /^\S/
const REFS_SECTION_RE = /^refs:\s*(?:#.*)?$/
const INDENTED_RE = /^\s/
const LINE_SPLIT_RE = /\r?\n/
const DEEPSEEK_ORIGIN = new URL(usage.deepseekBalance).origin

export const value = (runtime: Pick<CliRuntime, 'env'>, key: string): string | undefined =>
  runtime.env?.[key] ?? process.env[key]

export function home(runtime: Pick<CliRuntime, 'env'>, key: string, fallback: string): string {
  const dir = value(runtime, key)
  return dir && isAbsolute(dir) ? dir : join(homedir(), fallback)
}

export function privateFile(path: string, strict = true): string {
  let fd: number | undefined
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    fd = openSync(path, flags)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > usage.maxLineBytes) throw new Error()
    if (process.platform === 'win32') {
      requireWindowsPrivateFile(path, stat)
    } else {
      const uid = process.getuid?.()
      if (uid === undefined || (stat.mode & 0o022) ||
          (strict ? stat.uid !== uid || (stat.mode & 0o077) : stat.uid !== 0 && stat.uid !== uid)) {
        throw new Error()
      }
    }
    return readFileSync(fd, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// Resolve only the official, named credential. Never use a project .env,
// arbitrary endpoint or redirect, and never send the credential to WebKit.
export function deepseekKey(runtime: Pick<CliRuntime, 'env'>): string | undefined {
  const endpoint = value(runtime, 'DEEPSEEK_BASE_URL')
  if (endpoint && new URL(endpoint).origin !== DEEPSEEK_ORIGIN) return
  const text = privateFile(join(home(runtime, 'DSH_HOME', files.dshHome), files.dshCredentials))
  let refs = false
  for (const line of text.split(LINE_SPLIT_RE)) {
    const trimmed = line.trimStart()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (TOP_LEVEL_RE.test(line)) refs = REFS_SECTION_RE.test(line)
    if (refs || !INDENTED_RE.test(line)) {
      const match = KEY_LINE_RE.exec(line)
      if (match) return match[1]
    }
  }
  return value(runtime, 'DEEPSEEK_API_KEY')
}

export function hasDeepseekKey(runtime: Pick<CliRuntime, 'env'>): boolean {
  return !!deepseekKey(runtime)
}
