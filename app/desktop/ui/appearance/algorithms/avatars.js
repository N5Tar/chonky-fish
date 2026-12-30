// Pure theme avatar helpers shared between browser runtime and offline build.
import { AGENT_AVATAR_IDS, isFixedAgentAvatarId } from '../../../work/algorithms/agent-avatars.js'

export { AGENT_AVATAR_IDS, isFixedAgentAvatarId as isAvatarSlotId }

export const AVATAR_ASSET_PREFIX = 'cf-avatar-'
export const DEFAULT_AVATAR_KEYS = Object.freeze(
  Object.fromEntries(AGENT_AVATAR_IDS.map(id => [id, `${AVATAR_ASSET_PREFIX}default-${id}`])),
)

const HEX_COLOR = /^#[\da-f]{6}$/i
const KEY_PATTERN = /^[a-z0-9_-]{1,96}$/
const UUID_PATTERN = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*$/i
const BLOCKED_SCHEMES = new Set(['javascript', 'data', 'vbscript', 'blob', 'file', 'about', 'http', 'https', 'ws', 'wss'])
const MODES = Object.freeze(['light', 'dark'])

export function isSafeAvatarAssetKey(key) {
  return typeof key === 'string'
    && KEY_PATTERN.test(key)
    && !UUID_PATTERN.test(key)
    && !key.startsWith('published-')
}

export function isSafeScheme(scheme) {
  return typeof scheme === 'string' && SCHEME_PATTERN.test(scheme) && !BLOCKED_SCHEMES.has(scheme.toLowerCase())
}

const isHex = value => typeof value === 'string' && HEX_COLOR.test(value)
const clampInt = (value, min, max, fallback) =>
  Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback

function sanitizeSurfaceSpec(raw) {
  if (isHex(raw)) return raw.toLowerCase()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  if (raw.type !== 'linear' && raw.type !== 'radial') return undefined
  if (!Array.isArray(raw.colors) || raw.colors.length < 2 || raw.colors.length > 4) return undefined
  if (!raw.colors.every(isHex)) return undefined
  const colors = raw.colors.map(c => c.toLowerCase())
  if (raw.type === 'linear') {
    return { type: 'linear', angle: clampInt(raw.angle, 0, 360, 135), colors }
  }
  return {
    type: 'radial',
    x: clampInt(raw.x, 0, 100, 35),
    y: clampInt(raw.y, 0, 100, 28),
    colors,
  }
}

export function sanitizeAvatarSurface(raw) {
  const direct = sanitizeSurfaceSpec(raw)
  if (direct !== undefined) return direct
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out = {}
  for (const mode of MODES) {
    if (!Object.hasOwn(raw, mode)) continue
    const spec = sanitizeSurfaceSpec(raw[mode])
    if (spec !== undefined) out[mode] = spec
  }
  return out.light !== undefined || out.dark !== undefined ? out : undefined
}

export function resolveAvatarSurfaceSpec(theme, mode) {
  const surface = sanitizeAvatarSurface(theme?.avatarSurface)
  if (!surface) return undefined
  if (typeof surface === 'string' || surface.type) return surface
  return surface[mode === 'dark' ? 'dark' : 'light'] ?? surface.light ?? surface.dark
}

function formatStops(colors) {
  const last = colors.length - 1
  return colors.map((color, index) => `${color} ${Math.round((index / last) * 100)}%`).join(', ')
}

export function formatAvatarSurfaceCss(spec, colors = {}, mode = 'light') {
  const clean = sanitizeSurfaceSpec(spec)
  if (typeof clean === 'string') return clean
  if (clean?.type === 'linear') {
    return `linear-gradient(${clean.angle}deg, ${formatStops(clean.colors)})`
  }
  if (clean?.type === 'radial') {
    return `radial-gradient(circle at ${clean.x}% ${clean.y}%, ${formatStops(clean.colors)})`
  }
  const dark = mode === 'dark'
  const accent = isHex(colors.accent) ? colors.accent : (dark ? '#83bcff' : '#0a66d6')
  const surface = isHex(colors.surface) ? colors.surface : (dark ? '#1f2a38' : '#ffffff')
  const canvas = isHex(colors.canvas) ? colors.canvas : (dark ? '#111922' : '#f5f8fc')
  const mix = (a, p, b) => `color-mix(in srgb, ${a} ${p}%, ${b})`
  return `radial-gradient(circle at 35% 30%, ${mix(accent, dark ? 24 : 18, surface)} 0%, ${mix(accent, dark ? 10 : 8, canvas)} 100%)`
}

export function sanitizeAvatarManifest(raw) {
  const themes = {}
  const rawThemes = raw?.themes
  if (rawThemes && typeof rawThemes === 'object' && !Array.isArray(rawThemes)) {
    for (const [themeId, entry] of Object.entries(rawThemes)) {
      if (!isSafeAvatarAssetKey(themeId) || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const modes = {}
      for (const mode of MODES) {
        if (!Object.hasOwn(entry, mode)) continue
        const rawSlots = entry[mode]
        if (!rawSlots || typeof rawSlots !== 'object' || Array.isArray(rawSlots)) continue
        const slots = {}
        for (const id of AGENT_AVATAR_IDS) {
          if (!Object.hasOwn(rawSlots, id)) continue
          const assetKey = rawSlots[id]
          if (isSafeAvatarAssetKey(assetKey)) slots[id] = assetKey
        }
        if (Object.keys(slots).length > 0) modes[mode] = slots
      }
      if (Object.keys(modes).length > 0) themes[themeId] = modes
    }
  }
  return { themes }
}

export function resolveThemeAvatarKeys(themeId, mode, manifest) {
  const resolvedMode = mode === 'dark' ? 'dark' : 'light'
  const themeEntry = typeof themeId === 'string' && manifest?.themes && Object.hasOwn(manifest.themes, themeId)
    ? manifest.themes[themeId]
    : null
  const modeEntry = themeEntry && Object.hasOwn(themeEntry, resolvedMode) ? themeEntry[resolvedMode] : null
  const result = {}
  for (const id of AGENT_AVATAR_IDS) {
    const candidate = modeEntry && Object.hasOwn(modeEntry, id) ? modeEntry[id] : null
    if (isSafeAvatarAssetKey(candidate)) {
      result[id] = { key: candidate, isDefault: false }
    } else {
      result[id] = { key: DEFAULT_AVATAR_KEYS[id], isDefault: true }
    }
  }
  return result
}

export function avatarAssetUrl(scheme, key) {
  if (!isSafeScheme(scheme) || !isSafeAvatarAssetKey(key)) return ''
  return `${scheme}://image/${key}`
}

export function defaultAvatarLayerCss(scheme, keys = DEFAULT_AVATAR_KEYS) {
  if (!isSafeScheme(scheme)) return ''
  const decls = []
  for (const id of AGENT_AVATAR_IDS) {
    const key = keys && Object.hasOwn(keys, id) && isSafeAvatarAssetKey(keys[id])
      ? keys[id]
      : DEFAULT_AVATAR_KEYS[id]
    const url = avatarAssetUrl(scheme, key)
    if (url) decls.push(`--agent-avatar-${id}:url("${url}");`)
  }
  return decls.length ? `@layer cf-avatar-defaults{:root{${decls.join('')}}}` : ''
}

export function avatarVariables(resolved, { avatars, scheme, avatarUrl, omitDefaultAvatars = false } = {}) {
  const mode = resolved?.mode === 'dark' ? 'dark' : 'light'
  const theme = resolved?.theme
  const colors = resolved?.colors ?? theme?.[mode]
  const vars = {
    'fish-avatar-surface': formatAvatarSurfaceCss(resolveAvatarSurfaceSpec(theme, mode), colors, mode),
  }
  const toUrl = typeof avatarUrl === 'function'
    ? key => (isSafeAvatarAssetKey(key) ? avatarUrl(key) : '')
    : key => (isSafeScheme(scheme) ? avatarAssetUrl(scheme, key) : '')
  if (typeof avatarUrl === 'function' || isSafeScheme(scheme)) {
    const slots = resolveThemeAvatarKeys(theme?.id, mode, avatars)
    for (const id of AGENT_AVATAR_IDS) {
      const slot = slots[id]
      if (slot.isDefault && omitDefaultAvatars) {
        vars[`agent-avatar-${id}`] = null
      } else {
        const url = toUrl(slot.key)
        vars[`agent-avatar-${id}`] = url ? `url("${url}")` : null
      }
    }
  }
  return vars
}
