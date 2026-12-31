// Pure theme avatar helpers shared between browser runtime and offline build.
import { AGENT_AVATAR_IDS, isFixedAgentAvatarId, type AgentAvatarId } from '../../../work/algorithms/agent-avatars.ts'

export { AGENT_AVATAR_IDS, isFixedAgentAvatarId as isAvatarSlotId }
export type { AgentAvatarId }

export type AppearanceMode = 'light' | 'dark'

export interface LinearSurfaceSpec {
  readonly type: 'linear'
  readonly angle: number
  readonly colors: readonly string[]
}

export interface RadialSurfaceSpec {
  readonly type: 'radial'
  readonly x: number
  readonly y: number
  readonly colors: readonly string[]
}

export type AvatarSurfaceSpec = string | LinearSurfaceSpec | RadialSurfaceSpec

export interface AvatarSurfaceByMode {
  light?: AvatarSurfaceSpec
  dark?: AvatarSurfaceSpec
}

export type AvatarSurface = AvatarSurfaceSpec | AvatarSurfaceByMode

export type AvatarSlotMap = Partial<Record<AgentAvatarId, string>>
export type AvatarModeMap = Partial<Record<AppearanceMode, AvatarSlotMap>>

export interface AvatarManifest {
  themes: Record<string, AvatarModeMap>
}

export interface ResolvedAvatarKey {
  readonly key: string
  readonly isDefault: boolean
}

export interface AvatarSurfaceColors {
  readonly accent?: string
  readonly surface?: string
  readonly canvas?: string
}

export interface AvatarVariablesInput {
  readonly mode?: string
  readonly theme?: {
    readonly id?: string
    readonly avatarSurface?: unknown
    readonly light?: AvatarSurfaceColors
    readonly dark?: AvatarSurfaceColors
  } | null
  readonly colors?: AvatarSurfaceColors
}

export interface AvatarVariablesOptions {
  readonly avatars?: unknown
  readonly scheme?: string
  readonly avatarUrl?: (key: string) => string
  readonly omitDefaultAvatars?: boolean
}

export type AvatarCssVariables = Record<string, string | null>

export const AVATAR_ASSET_PREFIX = 'cf-avatar-'
export const DEFAULT_AVATAR_KEYS: Readonly<Record<AgentAvatarId, string>> = Object.freeze({
  starfish: `${AVATAR_ASSET_PREFIX}default-starfish`,
  headphones: `${AVATAR_ASSET_PREFIX}default-headphones`,
  whale: `${AVATAR_ASSET_PREFIX}default-whale`,
  shell: `${AVATAR_ASSET_PREFIX}default-shell`,
  shark: `${AVATAR_ASSET_PREFIX}default-shark`,
  puffer: `${AVATAR_ASSET_PREFIX}default-puffer`,
})

const HEX_COLOR = /^#[\da-f]{6}$/i
const KEY_PATTERN = /^[a-z0-9_-]{1,96}$/
const UUID_PATTERN = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*$/i
const BLOCKED_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
const BLOCKED_SCHEMES: ReadonlySet<string> = new Set([
  'javascript', 'data', 'vbscript', 'blob', 'file', 'about', 'http', 'https', 'ws', 'wss',
])
const MODES: readonly AppearanceMode[] = Object.freeze(['light', 'dark'])

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR.test(value)
}

export function isSafeKey(value: unknown): value is string {
  return typeof value === 'string' && KEY_PATTERN.test(value)
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

export function isSafeAvatarAssetKey(key: unknown): key is string {
  return isSafeKey(key) && !UUID_PATTERN.test(key) && !key.startsWith('published-')
}

export function isSafeScheme(scheme: unknown): scheme is string {
  return typeof scheme === 'string' && SCHEME_PATTERN.test(scheme) && !BLOCKED_SCHEMES.has(scheme.toLowerCase())
}

const clampInt = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback

function sanitizeSurfaceSpec(raw: unknown): AvatarSurfaceSpec | undefined {
  if (isHexColor(raw)) return raw.toLowerCase()
  if (!isRecord(raw)) return undefined
  if (raw.type !== 'linear' && raw.type !== 'radial') return undefined
  const rawColors = raw.colors
  if (!Array.isArray(rawColors) || rawColors.length < 2 || rawColors.length > 4) return undefined
  const colors: string[] = []
  for (let i = 0; i < rawColors.length; i += 1) {
    const entry = rawColors[i]
    if (!isHexColor(entry)) return undefined
    colors.push(entry.toLowerCase())
  }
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

export function sanitizeAvatarSurface(raw: unknown): AvatarSurface | undefined {
  const direct = sanitizeSurfaceSpec(raw)
  if (direct !== undefined) return direct
  if (!isRecord(raw)) return undefined
  const out: AvatarSurfaceByMode = {}
  for (const mode of MODES) {
    if (!Object.hasOwn(raw, mode)) continue
    const spec = sanitizeSurfaceSpec(raw[mode])
    if (spec !== undefined) out[mode] = spec
  }
  return out.light !== undefined || out.dark !== undefined ? out : undefined
}

export function resolveAvatarSurfaceSpec(
  theme: { readonly avatarSurface?: unknown } | null | undefined,
  mode?: string,
): AvatarSurfaceSpec | undefined {
  const surface = sanitizeAvatarSurface(theme?.avatarSurface)
  if (!surface) return undefined
  if (typeof surface === 'string' || 'type' in surface) return surface
  return surface[mode === 'dark' ? 'dark' : 'light'] ?? surface.light ?? surface.dark
}

function formatStops(colors: readonly string[]): string {
  const last = colors.length - 1
  let out = `${colors[0]} 0%`
  for (let i = 1; i < colors.length; i += 1) {
    out += `, ${colors[i]} ${Math.round((i / last) * 100)}%`
  }
  return out
}

function formatSanitizedSurfaceCss(
  clean: AvatarSurfaceSpec | undefined,
  colors: AvatarSurfaceColors = {},
  mode: string = 'light',
): string {
  if (typeof clean === 'string') return clean
  if (clean?.type === 'linear') {
    return `linear-gradient(${clean.angle}deg, ${formatStops(clean.colors)})`
  }
  if (clean?.type === 'radial') {
    return `radial-gradient(circle at ${clean.x}% ${clean.y}%, ${formatStops(clean.colors)})`
  }
  const dark = mode === 'dark'
  const accent = isHexColor(colors.accent) ? colors.accent : (dark ? '#83bcff' : '#0a66d6')
  const surface = isHexColor(colors.surface) ? colors.surface : (dark ? '#1f2a38' : '#ffffff')
  const canvas = isHexColor(colors.canvas) ? colors.canvas : (dark ? '#111922' : '#f5f8fc')
  return `radial-gradient(circle at 35% 30%, color-mix(in srgb, ${accent} ${dark ? 24 : 18}%, ${surface}) 0%, color-mix(in srgb, ${accent} ${dark ? 10 : 8}%, ${canvas}) 100%)`
}

export function formatAvatarSurfaceCss(
  spec: unknown,
  colors: AvatarSurfaceColors = {},
  mode: string = 'light',
): string {
  return formatSanitizedSurfaceCss(sanitizeSurfaceSpec(spec), colors, mode)
}

export function sanitizeAvatarManifest(raw: unknown): AvatarManifest {
  const themes: Record<string, AvatarModeMap> = {}
  const rawThemes = isRecord(raw) ? raw.themes : undefined
  if (isRecord(rawThemes)) {
    for (const [themeId, entry] of Object.entries(rawThemes)) {
      if (!isSafeAvatarAssetKey(themeId) || BLOCKED_OBJECT_KEYS.has(themeId) || !isRecord(entry)) continue
      const modes: AvatarModeMap = {}
      let hasMode = false
      for (const mode of MODES) {
        if (!Object.hasOwn(entry, mode)) continue
        const rawSlots = entry[mode]
        if (!isRecord(rawSlots)) continue
        const slots: AvatarSlotMap = {}
        let hasSlot = false
        for (const id of AGENT_AVATAR_IDS) {
          if (!Object.hasOwn(rawSlots, id)) continue
          const assetKey = rawSlots[id]
          if (isSafeAvatarAssetKey(assetKey)) {
            slots[id] = assetKey
            hasSlot = true
          }
        }
        if (hasSlot) {
          modes[mode] = slots
          hasMode = true
        }
      }
      if (hasMode) themes[themeId] = modes
    }
  }
  return { themes }
}

function readModeEntry(
  themeId: unknown,
  mode: AppearanceMode,
  manifest: unknown,
): Record<string, unknown> | null {
  if (typeof themeId !== 'string' || BLOCKED_OBJECT_KEYS.has(themeId) || !isRecord(manifest) || !isRecord(manifest.themes)) return null
  if (!Object.hasOwn(manifest.themes, themeId)) return null
  const themeEntry = manifest.themes[themeId]
  if (!isRecord(themeEntry) || !Object.hasOwn(themeEntry, mode)) return null
  const modeEntry = themeEntry[mode]
  return isRecord(modeEntry) ? modeEntry : null
}

function resolveSlot(modeEntry: Record<string, unknown> | null, id: AgentAvatarId): ResolvedAvatarKey {
  const candidate = modeEntry && Object.hasOwn(modeEntry, id) ? modeEntry[id] : null
  return isSafeAvatarAssetKey(candidate)
    ? { key: candidate, isDefault: false }
    : { key: DEFAULT_AVATAR_KEYS[id], isDefault: true }
}

export function resolveThemeAvatarKeys(
  themeId: unknown,
  mode: string | undefined,
  manifest: unknown,
): Record<AgentAvatarId, ResolvedAvatarKey> {
  const resolvedMode: AppearanceMode = mode === 'dark' ? 'dark' : 'light'
  const modeEntry = readModeEntry(themeId, resolvedMode, manifest)
  return {
    starfish: resolveSlot(modeEntry, 'starfish'),
    headphones: resolveSlot(modeEntry, 'headphones'),
    whale: resolveSlot(modeEntry, 'whale'),
    shell: resolveSlot(modeEntry, 'shell'),
    shark: resolveSlot(modeEntry, 'shark'),
    puffer: resolveSlot(modeEntry, 'puffer'),
  }
}

export function avatarAssetUrl(scheme: unknown, key: unknown): string {
  if (!isSafeScheme(scheme) || !isSafeAvatarAssetKey(key)) return ''
  return `${scheme}://image/${key}`
}

export function defaultAvatarLayerCss(
  scheme: unknown,
  keys: Partial<Record<AgentAvatarId, unknown>> | null | undefined = DEFAULT_AVATAR_KEYS,
): string {
  if (!isSafeScheme(scheme)) return ''
  let decls = ''
  for (const id of AGENT_AVATAR_IDS) {
    const candidate = keys && Object.hasOwn(keys, id) && isSafeAvatarAssetKey(keys[id])
      ? keys[id]
      : DEFAULT_AVATAR_KEYS[id]
    const url = avatarAssetUrl(scheme, candidate)
    if (url) decls += `--agent-avatar-${id}:url("${url}");`
  }
  return decls ? `@layer cf-avatar-defaults{:root{${decls}}}` : ''
}

export function avatarVariables(
  resolved: AvatarVariablesInput | null | undefined,
  { avatars, scheme, avatarUrl, omitDefaultAvatars = false }: AvatarVariablesOptions = {},
): AvatarCssVariables {
  const mode: AppearanceMode = resolved?.mode === 'dark' ? 'dark' : 'light'
  const theme = resolved?.theme
  const colors = resolved?.colors ?? theme?.[mode]
  const vars: AvatarCssVariables = {
    'fish-avatar-surface': formatSanitizedSurfaceCss(resolveAvatarSurfaceSpec(theme, mode), colors, mode),
  }
  const hasUrlFn = typeof avatarUrl === 'function'
  const safeScheme = !hasUrlFn && isSafeScheme(scheme) ? scheme : ''
  if (hasUrlFn || safeScheme) {
    const modeEntry = readModeEntry(theme?.id, mode, avatars)
    for (const id of AGENT_AVATAR_IDS) {
      const candidate = modeEntry && Object.hasOwn(modeEntry, id) ? modeEntry[id] : null
      const isDefault = !isSafeAvatarAssetKey(candidate)
      if (isDefault && omitDefaultAvatars) {
        vars[`agent-avatar-${id}`] = null
      } else {
        const key = isDefault ? DEFAULT_AVATAR_KEYS[id] : candidate
        const url = hasUrlFn ? avatarUrl(key) : `${safeScheme}://image/${key}`
        vars[`agent-avatar-${id}`] = url ? `url("${url}")` : null
      }
    }
  }
  return vars
}
