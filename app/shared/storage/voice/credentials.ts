import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface CreateVoiceCredentialsOptions {
  path?: string
  env?: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>>
}

export interface VoiceCredentialStatus {
  configured: boolean
  source: 'local' | 'environment' | null
  error?: 'VOICE_CREDENTIAL_STORE_UNAVAILABLE'
}

export interface VoiceCredentialsStore {
  get(region: string): string | null
  inspect(region: string): VoiceCredentialStatus
  save(input: { region: string; apiKey: string }): { configured: true; source: 'local' }
}

const REGIONS = new Set(['cn-beijing', 'ap-southeast-1'])
const API_KEY_RE = /^sk-[A-Za-z0-9_-]{8,1020}$/

const fail = (code: string): Error & { code: string } => Object.assign(new Error(code), { code })

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyTrimmed(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

/** Host-only credentials, outside config.json and the migration export allowlist. */
export function createVoiceCredentials({ path, env = process.env }: CreateVoiceCredentialsOptions = {}): VoiceCredentialsStore {
  function read(): Record<string, unknown> {
    if (!path) return {}
    try {
      const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (!isRecord(value) || value.version !== 1 || !isRecord(value.keys)) {
        throw fail('VOICE_CREDENTIAL_STORE_UNAVAILABLE')
      }
      return value.keys
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return {}
      throw fail('VOICE_CREDENTIAL_STORE_UNAVAILABLE')
    }
  }

  function resolve(region: string, keys: Record<string, unknown>): { value: string | null; source: 'local' | 'environment' | null } {
    if (!REGIONS.has(region)) return { value: null, source: null }
    const saved = Object.hasOwn(keys, region) ? keys[region] : undefined
    if (typeof saved === 'string' && saved.trim()) return { value: saved, source: 'local' }
    const fromEnv = nonEmptyTrimmed(env.DASHSCOPE_API_KEY)
    return fromEnv ? { value: fromEnv, source: 'environment' } : { value: null, source: null }
  }

  return {
    get(region: string): string | null {
      if (!REGIONS.has(region)) return null
      return resolve(region, read()).value
    },
    inspect(region: string): VoiceCredentialStatus {
      try {
        const result = resolve(region, read())
        return { configured: result.value !== null, source: result.source }
      } catch {
        return { configured: false, source: null, error: 'VOICE_CREDENTIAL_STORE_UNAVAILABLE' }
      }
    },
    save({ region, apiKey }: { region: string; apiKey: string }): { configured: true; source: 'local' } {
      const trimmed = typeof apiKey === 'string' ? apiKey.trim() : ''
      if (!REGIONS.has(region) || !API_KEY_RE.test(trimmed)) {
        throw fail('VOICE_CREDENTIAL_INVALID')
      }
      if (!path) throw fail('VOICE_CREDENTIAL_STORE_UNAVAILABLE')
      const keys = { ...read(), [region]: trimmed }
      const temporary = `${path}.${randomUUID()}.tmp`
      let renamed = false
      try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        writeFileSync(temporary, JSON.stringify({ version: 1, keys }) + '\n', { mode: 0o600, flag: 'wx' })
        renameSync(temporary, path)
        renamed = true
      } catch {
        throw fail('VOICE_CREDENTIAL_STORE_UNAVAILABLE')
      } finally {
        if (!renamed) rmSync(temporary, { force: true })
      }
      return { configured: true, source: 'local' }
    },
  }
}
