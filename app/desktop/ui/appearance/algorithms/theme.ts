import {
  avatarVariables,
  isHexColor,
  isRecord,
  isSafeKey,
  isUuid,
  sanitizeAvatarSurface,
  type AppearanceMode,
  type AvatarSurface,
  type AvatarVariablesOptions,
} from './avatars.ts'

export type ThemeMode = 'system' | AppearanceMode
export type WallpaperFit = 'cover' | 'contain' | 'auto'

export interface ThemePalette {
  canvas: string
  ink: string
  muted: string
  accent: string
  sidebar: string
  surface: string
}

export type ThemePaletteRole = keyof ThemePalette

export interface ThemeMaterial {
  fit: WallpaperFit
  tint: string
  x: number
  y: number
  opacity: number
  blur: number
  mask: number
  sidebar: number
  toolbar: number
  composer: number
  card: number
  glass: number
}

export type NumericMaterialKey = 'x' | 'y' | 'opacity' | 'blur' | 'mask' | 'sidebar' | 'toolbar' | 'composer' | 'card' | 'glass'

export interface AppearanceSpec {
  readonly scheme: string
  readonly schema: number
  readonly maxThemes: number
  readonly nameLength: number
  readonly maxBlur: number
}

export interface ThemeEntry {
  id: string
  name: string
  appearance: AppearanceMode
  light: ThemePalette
  dark: ThemePalette
  avatarSurface?: AvatarSurface
  asset?: string
  material?: ThemeMaterial
  published?: boolean
  revision?: string
}

export interface AppearanceState extends ThemeMaterial {
  version: number
  mode: ThemeMode
  light: string
  dark: string
  wallpaper: string
  custom: ThemeEntry[]
}

export interface AppearanceSnapshotInput {
  readonly state?: unknown
  readonly published?: unknown
  readonly top?: unknown
}

export interface AppearanceSnapshotResult {
  builtin: ThemeEntry[]
  state: AppearanceState
}

export interface ResolvedTheme {
  mode: AppearanceMode
  theme: ThemeEntry
  asset: string | undefined
  colors: ThemePalette
}

export interface PortableTheme {
  version: number
  name: string
  appearance: AppearanceMode
  light: ThemePalette
  dark: ThemePalette
  material: ThemeMaterial
  asset?: string
}

export type ThemeVariables = Record<string, string | number | null>

// Only data crosses the import boundary. No CSS, selectors, URLs or paths from a theme.
export const original: ThemeEntry = {
  id: 'default', name: '小鱼塘', appearance: 'light',
  light: { canvas: '#f5f8fc', ink: '#14263f', muted: '#4c6480', accent: '#0a66d6', sidebar: '#f0f5fc', surface: '#ffffff' },
  dark: { canvas: '#111922', ink: '#eaf3fe', muted: '#a7bbd2', accent: '#83bcff', sidebar: '#162130', surface: '#1f2a38' },
  avatarSurface: {
    light: { type: 'radial', x: 30, y: 24, colors: ['#ffffff', '#e1f0ff', '#c6e0fb'] },
    dark: { type: 'radial', x: 30, y: 24, colors: ['#2d4c70', '#1d314a', '#152235'] },
  },
}

export const defaults: Omit<AppearanceState, 'version' | 'custom'> = {
  mode: 'system', light: original.id, dark: original.id, wallpaper: 'theme',
  fit: 'cover', x: 50, y: 50, opacity: 100, blur: 0, mask: 55, tint: '',
  sidebar: 22, toolbar: 36, composer: 92, card: 82, glass: 12,
}

const choose = <T extends string>(value: unknown, options: readonly T[], fallback: T): T =>
  options.find(option => option === value) ?? fallback

const pickHex = (value: unknown, fallback: string): string => isHexColor(value) ? value : fallback
const clamp = (value: unknown, max: number, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(max, Math.round(value))) : fallback

const SRGB_LINEAR = new Float64Array(256)
for (let i = 0; i < 256; i += 1) {
  const n = i / 255
  SRGB_LINEAR[i] = n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4
}

function hexNibble(code: number): number {
  if (code <= 57) return code - 48
  if (code <= 70) return code - 55
  return code - 87
}

function contrast(hex: string): '#101010' | '#ffffff' {
  const r = SRGB_LINEAR[(hexNibble(hex.charCodeAt(1)) << 4) | hexNibble(hex.charCodeAt(2))]
  const g = SRGB_LINEAR[(hexNibble(hex.charCodeAt(3)) << 4) | hexNibble(hex.charCodeAt(4))]
  const b = SRGB_LINEAR[(hexNibble(hex.charCodeAt(5)) << 4) | hexNibble(hex.charCodeAt(6))]
  return r * 0.2126 + g * 0.7152 + b * 0.0722 > 0.179 ? '#101010' : '#ffffff'
}

function palette(raw: Record<string, unknown>, mode: AppearanceMode): ThemePalette {
  const base = original[mode]
  const appearance = raw.appearance || 'light'
  const variants = isRecord(raw.variants) ? raw.variants : undefined
  const candidate = raw[mode] ?? (mode === appearance ? raw.colors ?? raw : variants?.[mode])
  const src = isRecord(candidate) ? candidate : undefined
  return {
    canvas: pickHex(src?.canvas, base.canvas),
    ink: pickHex(src?.ink ?? src?.text ?? src?.foreground, base.ink),
    muted: pickHex(src?.muted ?? src?.mutedForeground, base.muted),
    accent: pickHex(src?.accent, base.accent),
    sidebar: pickHex(src?.sidebar, base.sidebar),
    surface: pickHex(src?.surface, base.surface),
  }
}

export function material(raw: Record<string, unknown>, spec: Pick<AppearanceSpec, 'maxBlur'>): ThemeMaterial {
  const maxBlur = spec.maxBlur
  return {
    fit: choose<WallpaperFit>(raw.fit, ['cover', 'contain', 'auto'], defaults.fit),
    tint: isHexColor(raw.tint) ? raw.tint : '',
    x: clamp(raw.x, 100, defaults.x),
    y: clamp(raw.y, 100, defaults.y),
    opacity: clamp(raw.opacity, 100, defaults.opacity),
    blur: clamp(raw.blur, maxBlur, defaults.blur),
    mask: clamp(raw.mask, 100, defaults.mask),
    sidebar: clamp(raw.sidebar, 100, defaults.sidebar),
    toolbar: clamp(raw.toolbar, 100, defaults.toolbar),
    composer: clamp(raw.composer, 100, defaults.composer),
    card: clamp(raw.card, 100, defaults.card),
    glass: clamp(raw.glass, maxBlur, defaults.glass),
  }
}

function hasAnchorColor(value: unknown): boolean {
  return isRecord(value) && (isHexColor(value.canvas) || isHexColor(value.accent))
}

export function parseTheme(
  raw: unknown,
  id: unknown,
  asset: unknown,
  spec: Pick<AppearanceSpec, 'nameLength' | 'maxBlur'>,
): ThemeEntry | null {
  if (!isRecord(raw) || !isSafeKey(id)) return null
  const name = raw.name ?? raw.label
  if (typeof name !== 'string' || !name.trim()) return null
  if (!hasAnchorColor(raw.light) && !hasAnchorColor(raw.dark) && !hasAnchorColor(raw.colors) && !hasAnchorColor(raw)) {
    return null
  }
  const avatarSurface = sanitizeAvatarSurface(raw.avatarSurface)
  return {
    id,
    name: name.trim().slice(0, spec.nameLength),
    appearance: raw.appearance === 'dark' ? 'dark' : 'light',
    light: palette(raw, 'light'),
    dark: palette(raw, 'dark'),
    ...(avatarSurface ? { avatarSurface } : {}),
    ...(isSafeKey(asset) ? { asset } : {}),
    ...(isRecord(raw.material) ? { material: material(raw.material, spec) } : {}),
  }
}

function normalizeBuiltin(raw: Record<string, unknown>, id: string, spec: AppearanceSpec): ThemeEntry | null {
  const parsed = parseTheme(raw, id, id, spec)
  if (!parsed) return null
  return parsed
}

export function readSnapshot(
  { state, published }: AppearanceSnapshotInput,
  catalog: readonly unknown[],
  spec: AppearanceSpec,
): AppearanceSnapshotResult {
  const builtin: ThemeEntry[] = [original]
  const ids = new Set<string>([original.id])
  if (Array.isArray(catalog)) {
    for (let i = 0; i < catalog.length; i += 1) {
      const raw = catalog[i]
      if (!isRecord(raw) || !isSafeKey(raw.id) || ids.has(raw.id)) continue
      const entry = normalizeBuiltin(raw, raw.id, spec)
      if (!entry) continue
      builtin.push(entry)
      ids.add(entry.id)
    }
  }
  if (isRecord(published)) {
    for (const [asset, item] of Object.entries(published)) {
      if (!isRecord(item) || asset !== 'published-' + item.id || !isSafeKey(asset)) continue
      const entry = parseTheme(item, asset, asset, spec)
      if (entry) {
        builtin.push({ ...entry, published: true, revision: isSafeKey(item.revision) ? item.revision : '' })
        ids.add(entry.id)
      }
    }
  }
  const raw = isRecord(state) && state.version === spec.schema ? state : {}
  const custom: ThemeEntry[] = []
  if (Array.isArray(raw.custom)) {
    for (let i = 0; i < raw.custom.length; i += 1) {
      const t = raw.custom[i]
      if (!isRecord(t) || !isUuid(t.id) || ids.has(t.id)) continue
      const theme = parseTheme(t, t.id, t.asset, spec)
      if (!theme) continue
      custom.push(theme)
      ids.add(theme.id)
      if (custom.length >= spec.maxThemes) break
    }
  }
  return {
    builtin,
    state: {
      version: spec.schema,
      mode: choose<ThemeMode>(raw.mode, ['system', 'light', 'dark'], defaults.mode),
      light: typeof raw.light === 'string' && ids.has(raw.light) ? raw.light : original.id,
      dark: typeof raw.dark === 'string' && ids.has(raw.dark) ? raw.dark : original.id,
      wallpaper: isUuid(raw.wallpaper) || raw.wallpaper === 'none' ? raw.wallpaper : 'theme',
      ...material(raw, spec),
      custom,
    },
  }
}

export function resolveTheme(state: AppearanceState, builtin: readonly ThemeEntry[], systemDark: boolean): ResolvedTheme {
  const mode: AppearanceMode = state.mode === 'system' ? (systemDark ? 'dark' : 'light') : state.mode
  const targetId = state[mode]
  let theme: ThemeEntry | undefined
  for (let i = 0; i < builtin.length; i += 1) {
    if (builtin[i].id === targetId) { theme = builtin[i]; break }
  }
  if (!theme) {
    for (let i = 0; i < state.custom.length; i += 1) {
      if (state.custom[i].id === targetId) { theme = state.custom[i]; break }
    }
  }
  const selected = theme ?? original
  const asset = state.wallpaper === 'theme' ? selected.asset : state.wallpaper === 'none' ? undefined : state.wallpaper
  return { mode, theme: selected, asset, colors: selected[mode] }
}

export function selectTheme(state: AppearanceState, theme: ThemeEntry, mode?: AppearanceMode): AppearanceState {
  const selection = mode ? { [mode]: theme.id } : { light: theme.id, dark: theme.id }
  return { ...state, ...theme.material, ...selection }
}

export function portableTheme(state: AppearanceState, resolved: ResolvedTheme, spec: AppearanceSpec): PortableTheme {
  const { theme, mode, asset } = resolved
  return {
    version: spec.schema,
    name: theme.name,
    appearance: mode,
    light: theme.light,
    dark: theme.dark,
    material: material({ ...state }, spec),
    ...(asset ? { asset } : {}),
  }
}

const mix = (c: string, p: number, other = 'transparent'): string => `color-mix(in srgb, ${c} ${p}%, ${other})`

export function variables(
  state: AppearanceState,
  resolved: ResolvedTheme,
  image: string | undefined,
  avatarOptions?: AvatarVariablesOptions,
): ThemeVariables {
  const { colors, mode, asset } = resolved
  const { canvas, ink, muted, accent, sidebar, surface } = colors
  const dark = mode === 'dark'
  return {
    'cf-bg-canvas': canvas, 'cf-ink': ink, 'cf-ink-secondary': muted, 'cf-ink-tertiary': mix(muted, 82, canvas),
    'cf-accent': accent, 'cf-accent-hover': mix(accent, 85, ink), 'cf-accent-soft': mix(accent, dark ? 20 : 11),
    'cf-pond': accent, 'fish-on-accent': contrast(accent),
    'cf-bg-sidebar': mix(sidebar, state.sidebar), 'cf-bg-toolbar': mix(canvas, state.toolbar),
    'fish-composer': mix(surface, state.composer), 'cf-surface': mix(surface, state.card),
    'cf-surface-solid': surface, 'cf-surface-elevated': mix(surface, 97), 'cf-surface-subtle': mix(ink, dark ? 8 : 5),
    'cf-ring': mix(ink, dark ? 12 : 9), 'cf-ring-strong': mix(ink, 18), 'cf-ring-hover': mix(accent, 30),
    'cf-focus-ring': mix(accent, 32), 'cf-specular': 'inset 0 1px 0 ' + mix('#ffffff', dark ? 8 : 50),
    'cf-danger': dark ? '#ff969b' : '#ba2135', 'cf-warn': dark ? '#ffd184' : '#895609',
    'cf-success': dark ? '#71d5a6' : '#186e47', 'fish-glass': state.glass + 'px',
    'fish-image': asset ? 'url("' + image + '")' : 'none', 'fish-fit': state.fit,
    'fish-position': state.x + '% ' + state.y + '%', 'fish-opacity': state.opacity / 100,
    'fish-blur': state.blur + 'px', 'fish-mask': mix(state.tint || canvas, asset ? state.mask : 0),
    ...avatarVariables(resolved, avatarOptions),
  }
}
