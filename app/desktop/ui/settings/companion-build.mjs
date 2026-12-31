/**
 * Build the self-contained Companion unified settings script served from DESKTOP.routes.uiSettingsJs.
 * Loaded on all companion pages regardless of whether desktop.appearance or work.workspace is enabled.
 */
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { resolveOwnerAvatarPresets } from '../../algorithms/owner-avatar.ts'
import { buildSync } from 'esbuild'

const DEFAULT_OWNER_AVATARS_DIR = fileURLToPath(
  new URL(`../../../../${DESKTOP.ownerAvatar.presetDir}`, import.meta.url),
)
const SAFE_PRESET_ID = /^[a-z0-9][a-z0-9_-]*$/
const ownerAvatarPresetsCache = new Map()

let cachedBundle = null
let cachedBundlePresets = null

/**
 * Read, validate, and cache the built-in owner avatar WebP presets as data URLs.
 * Cache is isolated per canonical directory and invalidated when any file stat changes.
 */
export function readDefaultOwnerAvatarPresets({
  presetsDir = DEFAULT_OWNER_AVATARS_DIR,
  refresh = false,
} = {}) {
  const baseReal = realpathSync(presetsDir)
  const entries = []
  for (const id of DESKTOP.ownerAvatar.presetIds) {
    if (!SAFE_PRESET_ID.test(id)) {
      throw new Error(`默认个人头像 ID 无效 (${id})`)
    }
    const candidate = join(presetsDir, `${id}.webp`)
    let stat
    try {
      stat = lstatSync(candidate)
    } catch {
      throw new Error(`默认个人头像不可用 (${id}: missing-file)`)
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`默认个人头像不可用 (${id}: symlink)`)
    }
    if (!stat.isFile()) {
      throw new Error(`默认个人头像不可用 (${id}: invalid-type)`)
    }
    if (stat.size <= 0 || stat.size > DESKTOP.ownerAvatar.maxBytes) {
      throw new Error(`默认个人头像大小无效 (${id}: ${stat.size})`)
    }
    const real = realpathSync(candidate)
    if (!real.startsWith(baseReal + sep)) {
      throw new Error(`默认个人头像路径越界 (${id})`)
    }
    entries.push({
      id,
      real,
      sig: `${id}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`,
    })
  }
  const signature = entries.map(entry => entry.sig).join('|')
  const cached = ownerAvatarPresetsCache.get(baseReal)
  if (!refresh && cached && cached.signature === signature) {
    return cached.presets
  }
  const rawPresets = {}
  for (const entry of entries) {
    const raw = readFileSync(entry.real)
    if (raw.length <= 0 || raw.length > DESKTOP.ownerAvatar.maxBytes) {
      throw new Error(`默认个人头像大小无效 (${entry.id}: ${raw.length})`)
    }
    rawPresets[entry.id] = `data:image/webp;base64,${raw.toString('base64')}`
  }
  const resolved = resolveOwnerAvatarPresets(rawPresets)
  if (resolved.length !== entries.length) {
    const validIds = new Set(resolved.map(item => item.id))
    const badId = entries.find(entry => !validIds.has(entry.id))?.id ?? 'unknown'
    throw new Error(`默认个人头像格式无效 (${badId})`)
  }
  const frozen = Object.freeze(Object.fromEntries(resolved.map(item => [item.id, item.src])))
  ownerAvatarPresetsCache.set(baseReal, { signature, presets: frozen })
  return frozen
}

export function ownerAvatarPresetsDefine(options) {
  return {
    __OWNER_AVATAR_PRESETS__: JSON.stringify(readDefaultOwnerAvatarPresets(options)),
  }
}

export function buildCompanionSettingsBundle({ refresh = false } = {}) {
  const presets = readDefaultOwnerAvatarPresets({ refresh })
  if (cachedBundle && cachedBundlePresets === presets && !refresh) return cachedBundle
  const result = buildSync({
    entryPoints: [fileURLToPath(new URL('./companion-client.ts', import.meta.url))],
    bundle: true,
    write: false,
    minify: true,
    platform: 'browser',
    format: 'iife',
    target: 'safari16',
    charset: 'utf8',
    loader: { '.css': 'text', '.svg': 'dataurl' },
    define: {
      __PROVIDER_ID_LENGTH__: String(DESKTOP.work.providerSettings.name),
      __PROVIDER_COLOR__: JSON.stringify(DESKTOP.work.providerSettings.accent),
      __PROVIDER_REFRESH_MS__: String(DESKTOP.work.providerSettings.refreshMs),
      __OWNER_AVATAR_PRESETS__: JSON.stringify(presets),
    },
  })
  cachedBundle = result.outputFiles[0].text
  cachedBundlePresets = presets
  return cachedBundle
}
