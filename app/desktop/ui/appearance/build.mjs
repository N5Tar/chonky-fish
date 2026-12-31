import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import {
  AGENT_AVATAR_IDS,
  AVATAR_ASSET_PREFIX,
  DEFAULT_AVATAR_KEYS,
  formatAvatarSurfaceCss,
  isSafeAvatarAssetKey,
  resolveAvatarSurfaceSpec,
  sanitizeAvatarSurface,
} from './algorithms/avatars.ts'
import { original } from './algorithms/theme.ts'

const source = path => fileURLToPath(new URL(path, import.meta.url))
const DEFAULT_THEMES_DIR = source('../../../../assets/themes')
const DEFAULT_AVATARS_DIR = source('../../../../assets/agent-avatars')
const RELATIVE_WEBP_PATH = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*\.webp$/i
const MODES = ['light', 'dark']

const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex')

function isValidWebp(bytes, maxBytes) {
  return Buffer.isBuffer(bytes)
    && bytes.length >= 12
    && bytes.length <= maxBytes
    && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WEBP'
}

function resolveSafeWebpFile(baseDir, relativePath) {
  if (typeof relativePath !== 'string' || !RELATIVE_WEBP_PATH.test(relativePath)) {
    return { ok: false, reason: 'invalid-path' }
  }
  const segments = relativePath.split('/')
  let baseReal
  try {
    baseReal = realpathSync(baseDir)
  } catch {
    return { ok: false, reason: 'missing-base' }
  }
  let current = baseDir
  for (let i = 0; i < segments.length; i++) {
    current = join(current, segments[i])
    let stat
    try {
      stat = lstatSync(current)
    } catch {
      return { ok: false, reason: 'missing-file' }
    }
    if (stat.isSymbolicLink()) return { ok: false, reason: 'symlink' }
    const isLast = i === segments.length - 1
    if (isLast ? !stat.isFile() : !stat.isDirectory()) return { ok: false, reason: 'invalid-type' }
  }
  let real
  try {
    real = realpathSync(current)
  } catch {
    return { ok: false, reason: 'missing-file' }
  }
  if (!real.startsWith(baseReal + sep)) return { ok: false, reason: 'escape' }
  return { ok: true, path: real }
}

function readDefaultAvatars(defaultsDir = DEFAULT_AVATARS_DIR, maxBytes = DESKTOP.appearance.maxBytes) {
  const defaults = {}
  for (const id of AGENT_AVATAR_IDS) {
    const safe = resolveSafeWebpFile(defaultsDir, `${id}.webp`)
    if (!safe.ok) throw new Error(`共享默认头像不可用 (${id}: ${safe.reason})`)
    const bytes = readFileSync(safe.path)
    if (!isValidWebp(bytes, maxBytes)) throw new Error(`共享默认头像格式无效 (${id})`)
    defaults[id] = { key: DEFAULT_AVATAR_KEYS[id], bytes, sha256: sha256Hex(bytes) }
  }
  return defaults
}

function readThemeWebp(themesDir, relativePath, maxBytes, cache) {
  const cacheKey = resolve(themesDir) + '\0' + relativePath
  if (cache.has(cacheKey)) return cache.get(cacheKey)
  const safe = resolveSafeWebpFile(themesDir, relativePath)
  let result
  if (!safe.ok) {
    result = safe
  } else {
    try {
      const bytes = readFileSync(safe.path)
      result = isValidWebp(bytes, maxBytes)
        ? { ok: true, bytes, sha256: sha256Hex(bytes) }
        : { ok: false, reason: 'invalid-webp' }
    } catch {
      result = { ok: false, reason: 'read-error' }
    }
  }
  cache.set(cacheKey, result)
  return result
}

function sanitizeCatalogEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  if (!isSafeAvatarAssetKey(entry.id) || entry.id === original.id) return null
  const { avatars: _avatars, avatarSurface: rawSurface, ...rest } = entry
  const avatarSurface = sanitizeAvatarSurface(rawSurface)
  return { ...rest, ...(avatarSurface ? { avatarSurface } : {}) }
}

export function collectThemeAvatars({
  themesDir = DEFAULT_THEMES_DIR,
  defaultsDir = DEFAULT_AVATARS_DIR,
  catalog = [],
  defaultTheme = null,
  maxBytes = DESKTOP.appearance.maxBytes,
} = {}) {
  const defaults = readDefaultAvatars(defaultsDir, maxBytes)
  const fileCache = new Map()
  const uniqueFiles = new Map()
  const files = []
  for (const id of AGENT_AVATAR_IDS) {
    const entry = defaults[id]
    files.push({ key: entry.key, filename: `${entry.key}.webp`, bytes: entry.bytes })
  }

  const warnings = []
  const themes = {}
  const defaultEntry = defaultTheme && typeof defaultTheme === 'object'
    ? { ...original, ...defaultTheme, id: original.id }
    : original
  const entries = [defaultEntry]
  const seenIds = new Set([original.id])
  for (const raw of Array.isArray(catalog) ? catalog : []) {
    if (!raw || typeof raw !== 'object' || !isSafeAvatarAssetKey(raw.id) || seenIds.has(raw.id)) continue
    seenIds.add(raw.id)
    entries.push(raw)
  }

  for (const theme of entries) {
    const rawAvatars = theme.avatars && typeof theme.avatars === 'object' && !Array.isArray(theme.avatars)
      ? theme.avatars
      : null
    const modeMap = {}
    for (const mode of MODES) {
      const modeOverrides = rawAvatars && Object.hasOwn(rawAvatars, mode)
        && rawAvatars[mode] && typeof rawAvatars[mode] === 'object' && !Array.isArray(rawAvatars[mode])
        ? rawAvatars[mode]
        : null
      const slots = {}
      for (const slotId of AGENT_AVATAR_IDS) {
        const hasExplicitMode = Boolean(modeOverrides && Object.hasOwn(modeOverrides, slotId))
        const hasExplicitShared = Boolean(rawAvatars && Object.hasOwn(rawAvatars, slotId))
        const candidates = []
        if (hasExplicitMode || hasExplicitShared) {
          if (hasExplicitMode) candidates.push({ path: modeOverrides[slotId], explicit: true })
          if (hasExplicitShared) candidates.push({ path: rawAvatars[slotId], explicit: true })
        } else {
          candidates.push({ path: `${theme.id}/avatars/${mode}/${slotId}.webp`, explicit: false })
          candidates.push({ path: `${theme.id}/avatars/${slotId}.webp`, explicit: false })
        }

        let resolved = null
        for (const candidate of candidates) {
          const read = readThemeWebp(themesDir, candidate.path, maxBytes, fileCache)
          if (read.ok) {
            resolved = read
            break
          }
          if (candidate.explicit) {
            warnings.push({ themeId: theme.id, mode, slotId, path: candidate.path, reason: read.reason })
          }
        }
        if (!resolved || resolved.sha256 === defaults[slotId].sha256) continue
        const key = `${AVATAR_ASSET_PREFIX}img-${resolved.sha256.slice(0, 16)}`
        if (!uniqueFiles.has(key)) {
          uniqueFiles.set(key, true)
          files.push({ key, filename: `${key}.webp`, bytes: resolved.bytes })
        }
        slots[slotId] = key
      }
      if (Object.keys(slots).length > 0) modeMap[mode] = slots
    }
    if (Object.keys(modeMap).length > 0) themes[theme.id] = modeMap
  }

  return { defaults, files, manifest: { themes }, warnings }
}

export function buildDefaultAgentAvatarCss({
  defaultsDir = DEFAULT_AVATARS_DIR,
  includeSurface = true,
  maxBytes = DESKTOP.appearance.maxBytes,
} = {}) {
  const defaults = readDefaultAvatars(defaultsDir, maxBytes)
  const decls = AGENT_AVATAR_IDS.map(
    id => `--agent-avatar-${id}:url("data:image/webp;base64,${defaults[id].bytes.toString('base64')}");`,
  )
  if (includeSurface) {
    decls.push(`--fish-avatar-surface:${formatAvatarSurfaceCss(resolveAvatarSurfaceSpec(original, 'light'), original.light, 'light')};`)
  }
  return `:root{${decls.join('')}}`
}

export function buildAppearance(resources, bridge = '', options = {}) {
  const spec = DESKTOP.appearance
  const dir = join(resources, spec.resources)
  const themesDir = options.themesDir ?? DEFAULT_THEMES_DIR
  const defaultsDir = options.defaultsDir ?? DEFAULT_AVATARS_DIR
  mkdirSync(dir, { recursive: true })
  const catalog = options.catalog ?? JSON.parse(readFileSync(join(themesDir, 'catalog.json'), 'utf8'))
  const sanitizedCatalog = []
  const fileCache = new Map()
  for (const theme of Array.isArray(catalog) ? catalog : []) {
    const clean = sanitizeCatalogEntry(theme)
    if (!clean) continue
    const filename = `${clean.id}.webp`
    const wallpaper = readThemeWebp(themesDir, filename, spec.maxBytes, fileCache)
    if (!wallpaper.ok) throw new Error(`主题壁纸不可用 (${clean.id}: ${wallpaper.reason})`)
    writeFileSync(join(dir, filename), wallpaper.bytes)
    sanitizedCatalog.push(clean)
  }
  const avatars = collectThemeAvatars({
    themesDir,
    defaultsDir,
    catalog,
    defaultTheme: options.defaultTheme ?? null,
    maxBytes: spec.maxBytes,
  })
  for (const file of avatars.files) {
    writeFileSync(join(dir, file.filename), file.bytes)
  }
  buildSync({
    entryPoints: [source('./client.ts')], outfile: join(dir, spec.script),
    ...(bridge && { banner: { js: bridge } }),
    bundle: true, format: 'iife', target: 'safari17', charset: 'utf8', minify: true,
    loader: { '.css': 'text' },
    define: {
      __APPEARANCE__: JSON.stringify(spec),
      __APPEARANCE_CATALOG__: JSON.stringify(sanitizedCatalog),
      __APPEARANCE_AVATARS__: JSON.stringify(avatars.manifest),
    },
  })
  return { dir, manifest: avatars.manifest, files: avatars.files.map(f => f.filename), warnings: avatars.warnings }
}
