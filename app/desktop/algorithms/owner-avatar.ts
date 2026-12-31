/**
 * 陪伴聊天个人头像（ownerAvatar）共享安全校验与解析算法。
 */
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { imageType } from '../work/algorithms/media.ts'

export type OwnerAvatarMimeType = (typeof DESKTOP.ownerAvatar.allowedMimeTypes)[number]
export type OwnerAvatarPresetId = (typeof DESKTOP.ownerAvatar.presetIds)[number]
export interface OwnerAvatarPreset { readonly id: OwnerAvatarPresetId; readonly src: string }
export type OwnerAvatarUpdateResult =
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false; readonly error: 'invalid-owner-avatar' | 'owner-avatar-too-large' }

const ALLOWED_MIMES: ReadonlySet<string> = new Set(DESKTOP.ownerAvatar.allowedMimeTypes)
const DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const WEBP_PREFIX = 'data:image/webp;base64,'
const INVALID: OwnerAvatarUpdateResult = Object.freeze({ ok: false, error: 'invalid-owner-avatar' })
const TOO_LARGE: OwnerAvatarUpdateResult = Object.freeze({ ok: false, error: 'owner-avatar-too-large' })
// Reuse the small preset list so fresh JSON strings need no full data URL hash.
let cachedPresets: readonly OwnerAvatarPreset[] = []

function hasValidHeader(mime: OwnerAvatarMimeType, bytes: Uint8Array): boolean {
  if (mime === 'image/webp') return bytes.length >= 12
  if (mime === 'image/jpeg') return bytes.length >= 4 && bytes[3] !== 0x00 && bytes[3] !== 0xff
  if (bytes.length < 24 || bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
    return false
  }
  return (((bytes[16]! << 24) | (bytes[17]! << 16) | (bytes[18]! << 8) | bytes[19]!) >>> 0) > 0 &&
    (((bytes[20]! << 24) | (bytes[21]! << 16) | (bytes[22]! << 8) | bytes[23]!) >>> 0) > 0
}

function hasCanonicalPadding(base64: string, padLen: number): boolean {
  if (padLen === 0) return true
  const value = BASE64_ALPHABET.indexOf(base64[base64.length - padLen - 1] ?? '')
  return value >= 0 && (padLen === 1 ? (value & 0x03) === 0 : (value & 0x0f) === 0)
}

function decodeHeaderPrefix(base64: string): Uint8Array | null {
  try {
    const binary = atob(base64.slice(0, 32))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch {
    return null
  }
}

export function encodeBytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

export function detectOwnerAvatarInputMime(bytes: Uint8Array): OwnerAvatarMimeType | null {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return null
  const detected = imageType(bytes)
  if (detected !== 'image/png' && detected !== 'image/jpeg' && detected !== 'image/webp') return null
  return ALLOWED_MIMES.has(detected) && hasValidHeader(detected, bytes) ? detected : null
}

function parseValidatedDataUrl(value: string): OwnerAvatarUpdateResult {
  if (value.length === 0) return INVALID
  if (value.length > DESKTOP.ownerAvatar.maxDataUrlChars) return TOO_LARGE
  if (matchOwnerAvatarPresetId(value, cachedPresets) !== null) return { ok: true, value }
  const match = DATA_URL_RE.exec(value)
  const claimedMime = match?.[1]
  const base64 = match?.[2]
  if (!claimedMime || !base64 || base64.length % 4 !== 0) return INVALID
  const padLen = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  const expectedBytes = (base64.length / 4) * 3 - padLen
  if (expectedBytes <= 0) return INVALID
  if (expectedBytes > DESKTOP.ownerAvatar.maxBytes) return TOO_LARGE
  if (!hasCanonicalPadding(base64, padLen)) return INVALID
  const header = decodeHeaderPrefix(base64)
  return header && detectOwnerAvatarInputMime(header) === claimedMime ? { ok: true, value } : INVALID
}

export function validateOwnerAvatarDataUrl(value: unknown): string | null {
  return typeof value === 'string' && parseValidatedDataUrl(value).ok ? value : null
}

export function parseOwnerAvatarUpdate(value: unknown): OwnerAvatarUpdateResult {
  if (value === null) return { ok: true, value: null }
  return typeof value === 'string' ? parseValidatedDataUrl(value) : INVALID
}

export function resolveOwnerAvatarPresets(raw: unknown): readonly OwnerAvatarPreset[] {
  const presets: OwnerAvatarPreset[] = []
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const map = raw as Record<string, unknown>
    for (const id of DESKTOP.ownerAvatar.presetIds) {
      const candidate = Object.hasOwn(map, id) ? map[id] : undefined
      if (typeof candidate !== 'string' || !candidate.startsWith(WEBP_PREFIX)) continue
      const src = validateOwnerAvatarDataUrl(candidate)
      if (src) {
        presets.push(Object.freeze({ id, src }))
      }
    }
  }
  cachedPresets = Object.freeze(presets)
  return cachedPresets
}

export function matchOwnerAvatarPresetId(
  value: string | null | undefined,
  presets: readonly OwnerAvatarPreset[],
): OwnerAvatarPresetId | null {
  if (!value) return null
  return presets.find(preset => preset.src === value)?.id ?? null
}
