import { DESKTOP } from '../../../../core/contracts/spec.ts'
import {
  detectOwnerAvatarInputMime,
  encodeBytesToBase64,
  matchOwnerAvatarPresetId,
  resolveOwnerAvatarPresets,
  validateOwnerAvatarDataUrl,
  type OwnerAvatarMimeType,
  type OwnerAvatarPresetId,
} from '../../algorithms/owner-avatar.ts'
import { createOwnerAvatarIcon } from '../conversation/row.ts'
import { onLocaleChange, t } from '../i18n.ts'
import { mountStorageSettings, type StorageRequest } from '../work/storage-settings.tsx'
import { mountSpeakerProfileCard, type SpeakerProfileFn } from './speaker-profile.ts'

// Shared companion settings panels mounted both inside Workbench's unified #workSettings
// (via the allowlisted workCompanionSettings native bridge) and inside Companion's
// fallback dialog when Workbench is disabled (via same-origin HTTP).
// Uses pure DOM construction so it passes strict workbench CSP and security checks.

export interface CompanionApiResult {
  readonly ok: boolean
  readonly status?: number
  readonly data?: Record<string, unknown> | null
  readonly error?: string
  readonly cancelled?: boolean
  readonly wavBase64?: string
}

export interface CompanionSettingsApi {
  http(op: string, input?: unknown, extra?: { readonly expectedRevision?: string }): Promise<unknown>
  migrationDownload?(exportId: string): Promise<unknown>
  migrationInspectPick?(): Promise<unknown>
  voiceSynthesize?(input: unknown, signal?: AbortSignal): Promise<unknown>
  speakerProfile?: SpeakerProfileFn
}

export interface CompanionPanelHandle {
  load(): void | Promise<void>
}

export interface CompanionFeaturesHandle extends CompanionPanelHandle {
  updateContext(next?: { readonly active?: Readonly<Record<string, unknown>> }): void
}

export interface CompanionVoiceHandle extends CompanionPanelHandle {
  stopPreview(): void
}

export interface CompanionStorageHandle {
  load(): void
  hide(): void
}

export interface CompanionLocaleCardOptions {
  readonly initialLocale?: string
  readonly onChanged?: (data: Record<string, unknown>) => void
}

export interface CompanionKeepAwakeOptions {
  readonly sleepDescription?: string
}

export interface CompanionOwnerAvatarOptions {
  readonly onChanged?: (ownerAvatar: string | null) => void
  readonly encodeFile?: (file: File) => Promise<string>
}

export interface CompanionFeaturesOptions {
  readonly active?: Readonly<Record<string, unknown>>
}

interface VoiceTtsDraft {
  providerId: string
  modelId: string
  region: string
  workspaceId: string
  voiceId: string | null
  rate: number
  credentialRef: string | null
}

interface VoiceCatalogEntry {
  readonly voiceId: string
  readonly id: string
  readonly name: string
  readonly label: string
  readonly language: string
  readonly description: string
  readonly searchText: string
}

interface VoiceSettingsPayload {
  readonly tts: Partial<VoiceTtsDraft>
  readonly capabilities?: { readonly audioOutput?: string }
  readonly credentialConfigured?: boolean
}

interface VoiceCredentialsPayload {
  readonly regions: Partial<Record<VoiceRegion, VoiceRegionCredentialStatus>>
}

type VoiceRegion = (typeof VOICE_REGIONS)[number]
type VoiceCredentialSource = 'local' | 'environment' | null

interface VoiceRegionCredentialStatus {
  readonly configured: boolean
  readonly source: VoiceCredentialSource
  readonly error?: string
}

interface VoiceNoticeState {
  readonly key: string
  readonly params?: Readonly<Record<string, string>>
  readonly isErr?: boolean
  readonly code?: string
  readonly requestId?: string
}

interface VoiceCapabilitiesPayload {
  readonly synthesis?: {
    readonly credentialConfigured?: boolean
    readonly voices?: readonly VoiceCatalogEntry[]
  }
}

interface TransferPreview {
  readonly exportId?: string
  readonly importId?: string
  readonly bytes?: number | string
  readonly sections?: Readonly<Record<string, unknown>>
  readonly warnings?: readonly string[]
}

interface TransferStatusView {
  kind: keyof typeof TRANSFER_STATUS_MAP
  customDetail: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseApiResult(raw: unknown): CompanionApiResult | null {
  if (!isRecord(raw)) return null
  return {
    ok: raw.ok === true,
    status: typeof raw.status === 'number' ? raw.status : undefined,
    data: isRecord(raw.data) ? raw.data : null,
    error: typeof raw.error === 'string' ? raw.error : undefined,
    cancelled: raw.cancelled === true,
    wavBase64: typeof raw.wavBase64 === 'string' ? raw.wavBase64 : undefined,
  }
}

function el(tag: string, cls = '', text = ''): HTMLElement {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== '') node.textContent = text
  return node
}

function makeSwitch(
  label: string,
  checked: boolean,
  disabled: boolean,
  onChange: (checked: boolean, input: HTMLInputElement) => void | Promise<void>,
): { wrap: HTMLLabelElement; input: HTMLInputElement } {
  const wrap = document.createElement('label')
  wrap.className = 'cf-switch cp-switch-wrap'
  const input = document.createElement('input')
  input.type = 'checkbox'
  input.setAttribute('role', 'switch')
  input.setAttribute('aria-label', label)
  input.checked = Boolean(checked)
  input.disabled = Boolean(disabled)
  input.addEventListener('change', () => { void onChange(input.checked, input) })
  const track = el('span', 'cf-switch-track')
  track.append(el('span', 'cf-switch-knob'))
  wrap.append(input, track)
  return { wrap, input }
}

function errorText(result: CompanionApiResult | null, fallback: string): string {
  const payload = result?.data
  const err = payload?.error
  if (typeof err === 'string') return err
  if (isRecord(err)) {
    if (typeof err.message === 'string') return err.message
    if (typeof err.code === 'string') return `${fallback} (${err.code})`
  }
  if (typeof result?.error === 'string' && result.error) return result.error
  return fallback
}

function makeButton(
  label: string,
  onClick: ((event: MouseEvent) => void | Promise<void>) | null,
  options: { cls?: string; disabled?: boolean } = {},
): HTMLButtonElement {
  const button = document.createElement('button')
  button.className = options.cls ?? 'cf-btn is-ghost is-sm'
  if (label !== '') button.textContent = label
  button.type = 'button'
  button.disabled = Boolean(options.disabled)
  if (onClick) button.addEventListener('click', event => { void onClick(event) })
  return button
}

function makeNotice(cls = 'cp-error', role = 'alert'): HTMLParagraphElement {
  const node = document.createElement('p')
  node.className = cls
  node.hidden = true
  node.setAttribute('role', role)
  return node
}

function setNotice(node: HTMLElement, text = ''): void {
  node.textContent = text
  node.hidden = !text
}

function setFeedback(errBox: HTMLElement, noteBox: HTMLElement, text = '', isErr = false): void {
  setNotice(errBox, isErr ? text : '')
  setNotice(noteBox, isErr ? '' : text)
}

function makeSelect(
  options: readonly (readonly [string, string])[],
  value: string,
  config: {
    cls?: string
    id?: string
    ariaLabel?: string
    disabled?: boolean
    onChange?: (value: string, select: HTMLSelectElement) => void
  } = {},
): HTMLSelectElement {
  const select = document.createElement('select')
  if (config.cls) select.className = config.cls
  if (config.id) select.id = config.id
  if (config.ariaLabel) select.setAttribute('aria-label', config.ariaLabel)
  select.disabled = Boolean(config.disabled)
  for (const [optValue, label] of options) {
    const option = document.createElement('option')
    option.value = optValue
    option.textContent = label
    select.append(option)
  }
  select.value = value
  if (config.onChange) {
    const handler = config.onChange
    select.addEventListener('change', () => handler(select.value, select))
  }
  return select
}

function makeControl<K extends 'input' | 'textarea'>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]>,
  onInput?: (value: string, node: HTMLElementTagNameMap[K]) => void,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  Object.assign(node, props)
  if (onInput) node.addEventListener('input', () => onInput(node.value, node))
  return node
}

function makeField(label: string | Node, control: Node, help = ''): HTMLLabelElement {
  const wrap = document.createElement('label')
  wrap.className = 'cp-field'
  wrap.append(typeof label === 'string' ? el('span', '', label) : label, control)
  if (help) wrap.append(el('small', '', help))
  return wrap
}

function makeCopy(
  title: string,
  desc: string,
  options: { cls?: string; descTag?: string } = {},
): { wrap: HTMLElement; titleNode: HTMLElement; descNode: HTMLElement } {
  const wrap = el('div', options.cls ?? 'cp-copy')
  const titleNode = el('strong', '', title)
  const descNode = el(options.descTag ?? 'span', '', desc)
  wrap.append(titleNode, descNode)
  return { wrap, titleNode, descNode }
}

const LOCALE_OPTIONS: readonly (readonly [string, string])[] = [
  ['system', 'settings.general.language.system'],
  ['zh-CN', 'settings.general.language.zh-CN'],
  ['en', 'settings.general.language.en'],
]

export function mountCompanionLocaleCard(
  container: HTMLElement | null | undefined,
  api: CompanionSettingsApi,
  { initialLocale = 'system', onChanged }: CompanionLocaleCardOptions = {},
): CompanionPanelHandle {
  if (!container) return { load() {} }
  const group = el('div', 'prefs-group')
  const heading = el('h2', '', t('settings.general.languageHeading'))
  const card = document.createElement('label')
  const copy = el('span')
  const title = el('span', '', t('settings.general.languageLabel'))
  const help = el('small', '', t('settings.general.languageHelp'))
  copy.append(title, help)
  const select = makeSelect(
    LOCALE_OPTIONS.map(([value, key]) => [value, t(key)]),
    initialLocale || 'system',
    { id: 'companionSettingsLanguage', ariaLabel: t('settings.general.languageLabel') },
  )
  const note = makeNotice()
  card.append(copy, select)
  group.append(heading, card, note)
  container.replaceChildren(group)

  select.addEventListener('change', async () => {
    setNotice(note)
    select.disabled = true
    try {
      const result = parseApiResult(await api.http('localeWrite', { locale: select.value }))
      if (!result?.ok || result.data?.ok !== true) {
        setNotice(note, errorText(result, t('companion.settings.languageSaveFailed')))
        return
      }
      onChanged?.(result.data)
    } catch {
      setNotice(note, t('companion.settings.languageSaveFailed'))
    } finally {
      select.disabled = false
    }
  })

  onLocaleChange(() => {
    heading.textContent = t('settings.general.languageHeading')
    title.textContent = t('settings.general.languageLabel')
    help.textContent = t('settings.general.languageHelp')
    select.setAttribute('aria-label', t('settings.general.languageLabel'))
    Array.from(select.options).forEach((opt, i) => {
      const entry = LOCALE_OPTIONS[i]
      if (entry) opt.textContent = t(entry[1])
    })
  })

  async function load(): Promise<void> {
    try {
      const result = parseApiResult(await api.http('localeRead'))
      if (result?.ok && typeof result.data?.locale === 'string') select.value = result.data.locale
    } catch { /* keep initial value */ }
  }

  return { load }
}

export function mountKeepAwakeCard(
  container: HTMLElement | null | undefined,
  api: CompanionSettingsApi,
  { sleepDescription = '' }: CompanionKeepAwakeOptions = {},
): CompanionPanelHandle {
  if (!container) return { load() {} }
  const group = el('div', 'prefs-group')
  group.id = 'keepAwakeGroup'
  const heading = el('h2', '', t('companion.settings.desktopRun'))
  const card = el('div', 'cp-card')
  const { wrap: copy, titleNode: title, descNode: desc } = makeCopy(
    t('companion.settings.keepAwake'),
    sleepDescription || t('companion.settings.keepAwakeDesc'),
  )
  const note = makeNotice()

  let busy = false
  const sw = makeSwitch(t('companion.settings.keepAwake'), false, true, async (checked, input) => {
    if (busy) return
    busy = true
    setNotice(note)
    input.disabled = true
    try {
      const result = parseApiResult(await api.http('preferencesWrite', { preventIdleSleep: checked }))
      const prefs = isRecord(result?.data?.preferences) ? result.data.preferences : null
      if (!result?.ok || result.data?.ok !== true || !prefs) {
        input.checked = !checked
        setNotice(note, errorText(result, t('companion.settings.keepAwakeFailed')))
      } else {
        input.checked = Boolean(prefs.preventIdleSleep)
      }
    } catch {
      input.checked = !checked
      setNotice(note, t('companion.settings.keepAwakeFailed'))
    } finally {
      busy = false
      input.disabled = false
    }
  })
  sw.input.id = 'companionKeepAwake'
  card.append(copy, sw.wrap)
  group.append(heading, card, note)
  container.replaceChildren(group)

  onLocaleChange(() => {
    heading.textContent = t('companion.settings.desktopRun')
    title.textContent = t('companion.settings.keepAwake')
    if (!sleepDescription) desc.textContent = t('companion.settings.keepAwakeDesc')
    sw.input.setAttribute('aria-label', t('companion.settings.keepAwake'))
  })

  async function load(): Promise<void> {
    try {
      const result = parseApiResult(await api.http('preferencesRead'))
      const prefs = isRecord(result?.data?.preferences) ? result.data.preferences : null
      if (result?.ok && result.data?.ok && prefs) {
        sw.input.checked = Boolean(prefs.preventIdleSleep)
        sw.input.disabled = false
        setNotice(note)
      } else {
        sw.input.disabled = true
        setNotice(note, errorText(result, t('companion.settings.keepAwakeFailed')))
      }
    } catch {
      sw.input.disabled = true
    }
  }

  return { load }
}

class OwnerAvatarFileError extends Error {
  readonly code: 'invalid' | 'too_large'
  constructor(code: 'invalid' | 'too_large') {
    super(code)
    this.code = code
  }
}

async function readFileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') {
    return new Uint8Array(await file.arrayBuffer())
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(new Uint8Array(reader.result))
      else reject(new OwnerAvatarFileError('invalid'))
    }
    reader.onerror = () => reject(new OwnerAvatarFileError('invalid'))
    reader.readAsArrayBuffer(file)
  })
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) resolve(img)
      else reject(new OwnerAvatarFileError('invalid'))
    }
    img.onerror = () => reject(new OwnerAvatarFileError('invalid'))
    img.src = src
  })
}

function renderAvatarCandidate(
  img: HTMLImageElement,
  size: number,
  mime: OwnerAvatarMimeType,
  quality: number | undefined,
  fillWhite: boolean,
): string | null {
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  if (fillWhite) {
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, size, size)
  }
  const side = Math.min(img.naturalWidth, img.naturalHeight)
  const sx = (img.naturalWidth - side) / 2
  const sy = (img.naturalHeight - side) / 2
  ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size)
  return validateOwnerAvatarDataUrl(
    quality === undefined ? canvas.toDataURL(mime) : canvas.toDataURL(mime, quality),
  )
}

export async function encodeOwnerAvatarFile(file: File): Promise<string> {
  if (!file || typeof file.size !== 'number' || file.size <= 0) {
    throw new OwnerAvatarFileError('invalid')
  }
  if (file.size > DESKTOP.ownerAvatar.maxInputBytes) {
    throw new OwnerAvatarFileError('too_large')
  }
  const bytes = await readFileBytes(file)
  if (bytes.length > DESKTOP.ownerAvatar.maxInputBytes) {
    throw new OwnerAvatarFileError('too_large')
  }
  const sourceMime = detectOwnerAvatarInputMime(bytes)
  if (!sourceMime) {
    throw new OwnerAvatarFileError('invalid')
  }
  const sourceUrl = `data:${sourceMime};base64,${encodeBytesToBase64(bytes)}`
  const img = await loadImageElement(sourceUrl)
  const baseSize = Math.max(1, Math.min(Math.min(img.naturalWidth, img.naturalHeight), DESKTOP.ownerAvatar.maxDimension))
  const smallSize = Math.min(baseSize, 128)
  const candidates: readonly (readonly [number, OwnerAvatarMimeType, number | undefined, boolean])[] =
    sourceMime === 'image/jpeg'
      ? [
        [baseSize, 'image/webp', 0.86, false],
        [baseSize, 'image/jpeg', 0.84, false],
        [baseSize, 'image/jpeg', 0.72, false],
        [smallSize, 'image/jpeg', 0.72, false],
      ]
      : [
        [baseSize, 'image/webp', 0.86, false],
        [baseSize, 'image/webp', 0.72, false],
        [baseSize, 'image/png', undefined, false],
        [smallSize, 'image/webp', 0.72, false],
        [smallSize, 'image/jpeg', 0.72, true],
      ]
  for (const [size, mime, quality, fillWhite] of candidates) {
    const encoded = renderAvatarCandidate(img, size, mime, quality, fillWhite)
    if (encoded) return encoded
  }
  throw new OwnerAvatarFileError('too_large')
}

const OWNER_AVATAR_PRESETS = resolveOwnerAvatarPresets(
  typeof __OWNER_AVATAR_PRESETS__ === 'object' && __OWNER_AVATAR_PRESETS__ !== null
    ? __OWNER_AVATAR_PRESETS__
    : null,
)

function ownerAvatarPresetName(id: OwnerAvatarPresetId): string {
  return t(`companion.settings.ownerAvatar.preset.${id}`)
}

function makeOwnerAvatarCheckIcon(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 12 12')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', 'M2.5 6.2 5 8.7l4.5-5.2')
  svg.append(path)
  return svg
}

export function mountOwnerAvatarCard(
  container: HTMLElement | null | undefined,
  api: CompanionSettingsApi,
  { onChanged, encodeFile = encodeOwnerAvatarFile }: CompanionOwnerAvatarOptions = {},
): CompanionPanelHandle {
  if (!container) return { load() {} }
  const group = el('div', 'prefs-group')
  group.id = 'ownerAvatarGroup'
  const heading = el('h2', '', t('companion.settings.ownerAvatar.heading'))
  const card = el('div', 'cp-card cp-owner-avatar-card')
  const topRow = el('div', 'cp-owner-avatar-top')
  const main = el('div', 'cp-owner-avatar-main')
  const preview = el('span', 'msg-avatar is-owner cp-owner-avatar-preview')
  preview.setAttribute('aria-hidden', 'true')
  const { wrap: copy, titleNode: title, descNode: desc } = makeCopy(
    t('companion.settings.ownerAvatar.label'),
    t('companion.settings.ownerAvatar.desc'),
  )
  main.append(preview, copy)

  const actions = el('div', 'cp-owner-avatar-actions')
  const fileInput = document.createElement('input')
  fileInput.id = 'ownerAvatarInput'
  fileInput.className = 'cp-owner-avatar-input'
  fileInput.type = 'file'
  fileInput.accept = DESKTOP.ownerAvatar.allowedMimeTypes.join(',')
  fileInput.tabIndex = -1
  fileInput.setAttribute('aria-label', t('companion.settings.ownerAvatar.choose'))

  const errBox = makeNotice()
  const noteBox = makeNotice('cp-note', 'status')

  let savedAvatar: string | null = null
  let busy = false
  let requestSeq = 0

  interface PresetButtonEntry {
    readonly id: OwnerAvatarPresetId
    readonly button: HTMLButtonElement
  }
  const presetEntries: PresetButtonEntry[] = []
  let presetsSection: HTMLElement | null = null
  let presetsLabel: HTMLElement | null = null
  if (OWNER_AVATAR_PRESETS.length > 0) {
    presetsSection = el('div', 'cp-owner-avatar-presets-section')
    presetsLabel = el('span', 'cp-owner-avatar-presets-label', t('companion.settings.ownerAvatar.presetsLabel'))
    presetsLabel.id = 'ownerAvatarPresetsLabel'
    const presetsGroup = el('div', 'cp-owner-avatar-presets')
    presetsGroup.id = 'ownerAvatarPresets'
    presetsGroup.setAttribute('role', 'group')
    presetsGroup.setAttribute('aria-labelledby', presetsLabel.id)
    for (const preset of OWNER_AVATAR_PRESETS) {
      const name = ownerAvatarPresetName(preset.id)
      const btn = makeButton('', () => {
        if (busy || savedAvatar === preset.src) return
        void persistAvatar(preset.src)
      }, { cls: 'cp-owner-avatar-preset' })
      btn.dataset.ownerAvatarPreset = preset.id
      btn.setAttribute('aria-pressed', 'false')
      btn.setAttribute('aria-label', t('companion.settings.ownerAvatar.presetOption', { name }))
      btn.title = name
      const img = document.createElement('img')
      img.src = preset.src
      img.alt = ''
      img.setAttribute('aria-hidden', 'true')
      img.draggable = false
      const check = el('span', 'cp-owner-avatar-check')
      check.setAttribute('aria-hidden', 'true')
      check.append(makeOwnerAvatarCheckIcon())
      btn.append(img, check)
      presetEntries.push({ id: preset.id, button: btn })
      presetsGroup.append(btn)
    }
    presetsSection.append(presetsLabel, presetsGroup)
  }

  const syncPresetLabels = (): void => {
    if (presetsLabel) presetsLabel.textContent = t('companion.settings.ownerAvatar.presetsLabel')
    for (const entry of presetEntries) {
      const name = ownerAvatarPresetName(entry.id)
      entry.button.setAttribute('aria-label', t('companion.settings.ownerAvatar.presetOption', { name }))
      entry.button.title = name
    }
  }

  const renderPreview = (src: string | null): void => {
    const icon = createOwnerAvatarIcon(src)
    if (icon.tagName === 'IMG') {
      icon.addEventListener('error', () => {
        if (preview.firstChild === icon) {
          preview.replaceChildren(createOwnerAvatarIcon(null))
          setFeedback(errBox, noteBox, t('companion.settings.ownerAvatar.invalidImage'), true)
        }
      }, { once: true })
    }
    preview.replaceChildren(icon)
  }

  const pickBtn = makeButton(t('companion.settings.ownerAvatar.choose'), () => {
    if (busy) return
    fileInput.click()
  })
  pickBtn.id = 'ownerAvatarChoose'

  const resetBtn = makeButton(t('companion.settings.ownerAvatar.reset'), () => {
    if (busy || !savedAvatar) return
    void persistAvatar(null)
  })
  resetBtn.id = 'ownerAvatarReset'

  const syncControls = (): void => {
    pickBtn.textContent = t(savedAvatar ? 'companion.settings.ownerAvatar.replace' : 'companion.settings.ownerAvatar.choose')
    pickBtn.disabled = busy
    fileInput.disabled = busy
    fileInput.setAttribute('aria-label', pickBtn.textContent ?? '')
    resetBtn.disabled = busy || !savedAvatar
    const selectedPresetId = matchOwnerAvatarPresetId(savedAvatar, OWNER_AVATAR_PRESETS)
    for (const entry of presetEntries) {
      const selected = entry.id === selectedPresetId
      entry.button.classList.toggle('is-selected', selected)
      entry.button.setAttribute('aria-pressed', String(selected))
      entry.button.disabled = busy
    }
  }

  const resolveErrorMessage = (result: CompanionApiResult | null): string => {
    const err = result?.data?.error
    if (err === 'owner-avatar-too-large' || result?.status === 413) {
      return t('companion.settings.ownerAvatar.tooLarge')
    }
    if (err === 'invalid-owner-avatar') {
      return t('companion.settings.ownerAvatar.invalidImage')
    }
    return errorText(result, t('companion.settings.ownerAvatar.saveFailed'))
  }

  async function persistAvatar(next: string | null): Promise<void> {
    if (busy) return
    busy = true
    requestSeq += 1
    setFeedback(errBox, noteBox)
    syncControls()
    try {
      const result = parseApiResult(await api.http('preferencesWrite', { ownerAvatar: next }))
      const prefs = isRecord(result?.data?.preferences) ? result.data.preferences : null
      if (!result?.ok || result.data?.ok !== true || !prefs) {
        setFeedback(errBox, noteBox, resolveErrorMessage(result), true)
        return
      }
      const rawSaved = Object.hasOwn(prefs, 'ownerAvatar') ? prefs.ownerAvatar : undefined
      const validSaved = rawSaved === null ? null : validateOwnerAvatarDataUrl(rawSaved)
      if (rawSaved !== null && validSaved === null) {
        setFeedback(errBox, noteBox, t('companion.settings.ownerAvatar.saveFailed'), true)
        return
      }
      savedAvatar = validSaved
      renderPreview(savedAvatar)
      setFeedback(
        errBox,
        noteBox,
        t(savedAvatar ? 'companion.settings.ownerAvatar.saved' : 'companion.settings.ownerAvatar.resetDone'),
      )
      onChanged?.(savedAvatar)
    } catch {
      setFeedback(errBox, noteBox, t('companion.settings.ownerAvatar.saveFailed'), true)
    } finally {
      busy = false
      syncControls()
    }
  }

  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0]
    if (!file || busy) {
      fileInput.value = ''
      return
    }
    void (async () => {
      busy = true
      requestSeq += 1
      setFeedback(errBox, noteBox)
      syncControls()
      let encoded: string
      try {
        encoded = await encodeFile(file)
      } catch (error: unknown) {
        const isTooLarge = error instanceof OwnerAvatarFileError && error.code === 'too_large'
        setFeedback(
          errBox,
          noteBox,
          t(isTooLarge ? 'companion.settings.ownerAvatar.tooLarge' : 'companion.settings.ownerAvatar.invalidImage'),
          true,
        )
        busy = false
        fileInput.value = ''
        syncControls()
        return
      }
      fileInput.value = ''
      if (!validateOwnerAvatarDataUrl(encoded)) {
        setFeedback(errBox, noteBox, t('companion.settings.ownerAvatar.invalidImage'), true)
        busy = false
        syncControls()
        return
      }
      busy = false
      await persistAvatar(encoded)
    })()
  })

  actions.append(fileInput, pickBtn, resetBtn)
  topRow.append(main, actions)
  card.append(topRow)
  if (presetsSection) card.append(presetsSection)
  group.append(heading, card, errBox, noteBox)
  container.replaceChildren(group)
  renderPreview(savedAvatar)
  syncControls()

  onLocaleChange(() => {
    heading.textContent = t('companion.settings.ownerAvatar.heading')
    title.textContent = t('companion.settings.ownerAvatar.label')
    desc.textContent = t('companion.settings.ownerAvatar.desc')
    resetBtn.textContent = t('companion.settings.ownerAvatar.reset')
    syncPresetLabels()
    syncControls()
  })

  async function load(): Promise<void> {
    if (busy) return
    const seq = ++requestSeq
    try {
      const result = parseApiResult(await api.http('preferencesRead'))
      if (seq !== requestSeq || busy) return
      const prefs = isRecord(result?.data?.preferences) ? result.data.preferences : null
      if (result?.ok && result.data?.ok && prefs) {
        savedAvatar = validateOwnerAvatarDataUrl(prefs.ownerAvatar)
        renderPreview(savedAvatar)
        setFeedback(errBox, noteBox)
        syncControls()
      } else {
        setFeedback(errBox, noteBox, errorText(result, t('companion.settings.ownerAvatar.loadFailed')), true)
      }
    } catch {
      if (seq === requestSeq && !busy) {
        setFeedback(errBox, noteBox, t('companion.settings.ownerAvatar.loadFailed'), true)
      }
    }
  }

  return { load }
}

const FEATURE_KEYS: readonly (readonly [string, string])[] = [
  ['proactive', 'proactive'],
  ['diary', 'diary'],
  ['skills', 'skills'],
  ['perception', 'perception'],
  ['memory', 'memory'],
]

export function mountCompanionFeatures(
  pane: HTMLElement,
  api: CompanionSettingsApi,
  { active = {} }: CompanionFeaturesOptions = {},
): CompanionFeaturesHandle {
  const group = el('div', 'prefs-group')
  const head = el('div', 'cp-head')
  const titleWrap = el('div')
  const heading = el('h2', '', t('companion.settings.switchesTitle'))
  const lead = el('small', '', t('companion.settings.switchesLead'))
  titleWrap.append(heading, lead)
  const right = el('div', 'cp-actions')
  right.style.marginTop = '0'
  const pill = el('span', 'cf-pill', t('companion.settings.configLoading'))
  const refresh = makeButton(t('companion.settings.refresh'), load)
  right.append(pill, refresh)
  head.append(titleWrap, right)
  const errBox = makeNotice()
  const grid = el('div', 'cp-grid')
  group.append(head, errBox, grid)
  pane.replaceChildren(group)

  let configState: Record<string, unknown> | null = null
  let revision: string | null = null
  let currentActive: Readonly<Record<string, unknown>> = active
  let busy = false

  function availableKeys(): readonly (readonly [string, string])[] {
    return FEATURE_KEYS.filter(([, flag]) => Boolean(currentActive[flag]))
  }

  function render(): void {
    const keys = availableKeys()
    lead.textContent = keys.length ? t('companion.settings.switchesLead') : t('companion.settings.switchesEmpty')
    if (!keys.length) {
      grid.replaceChildren(el('div', 'cp-empty', t('companion.settings.switchesEmpty')))
      return
    }
    const nodes = keys.map(([key]) => {
      const card = el('div', 'cp-card')
      const { wrap: copy } = makeCopy(
        t(`companion.settings.switch.${key}.title`),
        t(`companion.settings.switch.${key}.desc`),
      )
      const section = configState && isRecord(configState[key]) ? configState[key] : null
      const enabled = section?.enabled !== false
      const sw = makeSwitch(t(`companion.settings.switch.${key}.title`), enabled, !configState || busy, async (checked, input) => {
        if (busy) return
        busy = true
        setNotice(errBox)
        render()
        try {
          const patch = { [key]: { enabled: checked } }
          const result = parseApiResult(await api.http('configWrite', patch, revision ? { expectedRevision: revision } : undefined))
          if (!result?.ok || result.data?.ok !== true) {
            setNotice(errBox, errorText(result, t('companion.settings.configUnavailable')))
            await load()
            return
          }
          if (isRecord(result.data.config)) configState = result.data.config
          if (typeof result.data.configRevision === 'string') revision = result.data.configRevision
          pill.className = 'cf-pill is-ok'
          pill.textContent = t('companion.settings.configUpdated')
        } catch {
          input.checked = !checked
          setNotice(errBox, t('companion.settings.configUnavailable'))
        } finally {
          busy = false
          render()
        }
      })
      sw.input.dataset.companionSwitch = key
      card.append(copy, sw.wrap)
      return card
    })
    grid.replaceChildren(...nodes)
  }

  async function load(): Promise<void> {
    setNotice(errBox)
    pill.className = 'cf-pill'
    pill.textContent = t('companion.settings.configLoading')
    try {
      const result = parseApiResult(await api.http('configRead'))
      if (!result?.ok || result.data?.ok !== true) {
        configState = null
        pill.className = 'cf-pill is-warn'
        pill.textContent = t('companion.settings.configUnavailable')
        setNotice(errBox, errorText(result, t('companion.settings.configUnavailable')))
        render()
        return
      }
      configState = isRecord(result.data.config) ? result.data.config : {}
      revision = typeof result.data.configRevision === 'string' ? result.data.configRevision : null
      pill.className = 'cf-pill is-ok'
      pill.textContent = t('companion.settings.configConnected')
      render()
    } catch {
      configState = null
      pill.className = 'cf-pill is-warn'
      pill.textContent = t('companion.settings.configUnavailable')
      render()
    }
  }

  onLocaleChange(() => {
    heading.textContent = t('companion.settings.switchesTitle')
    refresh.textContent = t('companion.settings.refresh')
    render()
  })

  function updateContext(next: { readonly active?: Readonly<Record<string, unknown>> } = {}): void {
    if (next.active) currentActive = next.active
    render()
  }

  render()
  return { load, updateContext }
}

function normalizeVoices(raw: unknown): VoiceCatalogEntry[] {
  if (!Array.isArray(raw)) return []
  const out: VoiceCatalogEntry[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const voiceId = typeof item.voiceId === 'string' ? item.voiceId : ''
    const id = typeof item.id === 'string' ? item.id : ''
    const name = typeof item.name === 'string' ? item.name : ''
    const label = typeof item.label === 'string' ? item.label : ''
    const language = typeof item.language === 'string' ? item.language : ''
    const description = typeof item.description === 'string' ? item.description : ''
    const searchText = [name, label, voiceId, id, language, description].filter(Boolean).join(' ').toLowerCase()
    out.push({ voiceId, id, name, label, language, description, searchText })
  }
  return out
}

function readVoiceTts(raw: unknown): Partial<VoiceTtsDraft> {
  if (!isRecord(raw)) return {}
  const out: Partial<VoiceTtsDraft> = {}
  if (typeof raw.providerId === 'string') out.providerId = raw.providerId
  if (typeof raw.modelId === 'string') out.modelId = raw.modelId
  if (typeof raw.region === 'string') out.region = raw.region
  if (typeof raw.workspaceId === 'string') out.workspaceId = raw.workspaceId
  if (typeof raw.voiceId === 'string' || raw.voiceId === null) out.voiceId = raw.voiceId
  if (typeof raw.rate === 'number') out.rate = raw.rate
  if (typeof raw.credentialRef === 'string' || raw.credentialRef === null) out.credentialRef = raw.credentialRef
  return out
}

function readVoiceSettings(raw: unknown): VoiceSettingsPayload | null {
  if (!isRecord(raw)) return null
  const caps = isRecord(raw.capabilities)
    ? { audioOutput: typeof raw.capabilities.audioOutput === 'string' ? raw.capabilities.audioOutput : undefined }
    : undefined
  return {
    tts: readVoiceTts(raw.tts),
    capabilities: caps,
    credentialConfigured: Boolean(raw.credentialConfigured),
  }
}

function readVoiceCapabilities(raw: unknown): VoiceCapabilitiesPayload | null {
  if (!isRecord(raw)) return null
  const synthesis = isRecord(raw.synthesis)
    ? {
        credentialConfigured: Boolean(raw.synthesis.credentialConfigured),
        voices: normalizeVoices(raw.synthesis.voices),
      }
    : undefined
  return { synthesis }
}

const VOICE_REGIONS = ['cn-beijing', 'ap-southeast-1'] as const
const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/
const SAFE_REQUEST_ID_RE = /^[\w-]{1,128}$/
const BASE64_AUDIO_RE = /^[A-Za-z0-9+/]+={0,2}$/
const NETWORK_ERROR_RE = /failed to fetch|networkerror|load failed|network request failed|err_network|econnrefused|econnreset|etimedout/i
const VOICE_ERROR_KEYS = new Map<string, string>([
  ['INVALID_CREDENTIAL', 'companion.settings.voice.errorInvalidCredential'],
  ['VOICE_CREDENTIAL_INVALID', 'companion.settings.voice.errorInvalidCredential'],
  ['UNAUTHORIZED', 'companion.settings.voice.errorInvalidCredential'],
  ['MISSING_CREDENTIAL', 'companion.settings.voice.errorMissingCredential'],
  ['VOICE_NOT_CONFIGURED', 'companion.settings.voice.errorMissingCredential'],
  ['VOICE_CREDENTIAL_STORE_UNAVAILABLE', 'companion.settings.voice.errorStoreUnavailable'],
  ['VOICE_PROVIDER_NOT_CONFIGURED', 'companion.settings.voice.errorProviderNotConfigured'],
  ['VOICE_PROVIDER_UNAVAILABLE', 'companion.settings.voice.errorUnavailable'],
  ['UNAVAILABLE', 'companion.settings.voice.errorUnavailable'],
  ['VOICE_BUSY', 'companion.settings.voice.errorUnavailable'],
  ['VOICE_BINDING_STALE', 'companion.settings.voice.errorUnavailable'],
  ['MIGRATION_BUSY', 'companion.settings.voice.errorUnavailable'],
  ['TTS_ACCESS_DENIED', 'companion.settings.voice.errorAccessDenied'],
  ['FORBIDDEN', 'companion.settings.voice.errorAccessDenied'],
  ['TTS_QUOTA_EXCEEDED', 'companion.settings.voice.errorQuota'],
  ['TTS_RATE_LIMITED', 'companion.settings.voice.errorRateLimited'],
  ['TTS_NETWORK_ERROR', 'companion.settings.voice.errorNetwork'],
  ['TTS_TIMEOUT', 'companion.settings.voice.errorTimeout'],
  ['TTS_INVALID_REQUEST', 'companion.settings.voice.errorInvalidRequest'],
  ['TTS_INVALID_TEXT', 'companion.settings.voice.errorInvalidRequest'],
  ['TTS_INVALID_RATE', 'companion.settings.voice.errorInvalidRequest'],
  ['TTS_INVALID_EXPRESSION', 'companion.settings.voice.errorInvalidRequest'],
  ['VOICE_MODEL_UNSUPPORTED', 'companion.settings.voice.errorInvalidRequest'],
  ['INVALID_ARGUMENT', 'companion.settings.voice.errorInvalidRequest'],
  ['UNSUPPORTED_MEDIA_TYPE', 'companion.settings.voice.errorInvalidRequest'],
  ['METHOD_NOT_ALLOWED', 'companion.settings.voice.errorInvalidRequest'],
  ['UNSUPPORTED', 'companion.settings.voice.errorUnsupported'],
  ['VOICE_PROVIDER_UNSUPPORTED', 'companion.settings.voice.errorUnsupported'],
  ['TTS_FORMAT_UNSUPPORTED', 'companion.settings.voice.errorFormat'],
  ['TTS_INVALID_RESPONSE', 'companion.settings.voice.errorFormat'],
  ['TTS_INVALID_AUDIO', 'companion.settings.voice.errorFormat'],
  ['TTS_INVALID_WAV', 'companion.settings.voice.errorFormat'],
  ['TTS_INCOMPLETE', 'companion.settings.voice.errorFormat'],
  ['TTS_EMPTY_AUDIO', 'companion.settings.voice.errorFormat'],
  ['TTS_LIMIT_EXCEEDED', 'companion.settings.voice.errorTooLarge'],
  ['LIMIT_EXCEEDED', 'companion.settings.voice.errorTooLarge'],
  ['TTS_CANCELLED', 'companion.settings.voice.errorCancelled'],
  ['TTS_PROVIDER_FAILED', 'companion.settings.voice.errorProviderFailed'],
  ['TTS_FAILED', 'companion.settings.voice.errorProviderFailed'],
  ['VOICE_FAILED', 'companion.settings.voice.errorProviderFailed'],
])
const VOICE_PREVIEW_STATUS_KEYS = new Map<number, string>([
  [0, 'companion.settings.voice.errorNetwork'],
  [200, 'companion.settings.voice.errorFormat'],
  [400, 'companion.settings.voice.errorInvalidRequest'],
  [401, 'companion.settings.voice.errorInvalidCredential'],
  [402, 'companion.settings.voice.errorQuota'],
  [403, 'companion.settings.voice.errorAccessDenied'],
  [405, 'companion.settings.voice.errorInvalidRequest'],
  [409, 'companion.settings.voice.errorUnavailable'],
  [413, 'companion.settings.voice.errorTooLarge'],
  [415, 'companion.settings.voice.errorInvalidRequest'],
  [429, 'companion.settings.voice.errorRateLimited'],
  [501, 'companion.settings.voice.errorUnsupported'],
  [502, 'companion.settings.voice.errorProviderFailed'],
  [503, 'companion.settings.voice.errorUnavailable'],
  [504, 'companion.settings.voice.errorTimeout'],
])

function isValidAudioBase64(value: string): boolean {
  if (value.length === 0 || value.length % 4 !== 0) return false
  const pad = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  return (value.length / 4) * 3 - pad > 0 && BASE64_AUDIO_RE.test(value)
}

function isAbortError(error: unknown): boolean {
  return (error instanceof Error && error.name === 'AbortError')
    || (isRecord(error) && error.name === 'AbortError')
}

function isNetworkFailure(error: unknown): boolean {
  return error instanceof TypeError
    || (error instanceof Error && NETWORK_ERROR_RE.test(error.message))
}

function normalizeVoiceRegion(value: unknown): VoiceRegion | null {
  return value === 'cn-beijing' || value === 'ap-southeast-1' ? value : null
}

function readVoiceCredentials(raw: unknown): VoiceCredentialsPayload | null {
  if (!isRecord(raw) || !isRecord(raw.regions)) return null
  const regions: Partial<Record<VoiceRegion, VoiceRegionCredentialStatus>> = {}
  for (const region of VOICE_REGIONS) {
    if (!Object.hasOwn(raw.regions, region)) continue
    const entry = raw.regions[region]
    if (!isRecord(entry)) continue
    const source: VoiceCredentialSource = entry.source === 'local' || entry.source === 'environment'
      ? entry.source
      : null
    const error = typeof entry.error === 'string' && SAFE_ERROR_CODE_RE.test(entry.error)
      ? entry.error
      : undefined
    regions[region] = {
      configured: Boolean(entry.configured),
      source,
      ...(error ? { error } : {}),
    }
  }
  return { regions }
}

function extractVoiceError(result: CompanionApiResult | null, secret = ''): { code: string; requestId: string } {
  const data = result?.data
  const err = data?.error
  let code = ''
  let requestId = ''
  if (isRecord(err)) {
    if (typeof err.code === 'string' && SAFE_ERROR_CODE_RE.test(err.code)) code = err.code
    if (typeof err.requestId === 'string' && SAFE_REQUEST_ID_RE.test(err.requestId)) requestId = err.requestId
  } else if (typeof err === 'string' && SAFE_ERROR_CODE_RE.test(err)) {
    code = err
  }
  if (!code && typeof data?.code === 'string' && SAFE_ERROR_CODE_RE.test(data.code)) {
    code = data.code
  }
  if (!requestId && typeof data?.requestId === 'string' && SAFE_REQUEST_ID_RE.test(data.requestId)) {
    requestId = data.requestId
  }
  if (!code && typeof result?.error === 'string' && SAFE_ERROR_CODE_RE.test(result.error)) {
    code = result.error
  }
  if (secret) {
    if (code && (code.includes(secret) || secret.includes(code))) code = ''
    if (requestId && (requestId.includes(secret) || secret.includes(requestId))) requestId = ''
  }
  return { code, requestId }
}

function makeVoiceErrorNotice(
  result: CompanionApiResult | null,
  fallbackKey: string,
  options: {
    readonly secret?: string
    readonly statusKeys?: ReadonlyMap<number, string>
    readonly includeHttpStatus?: boolean
  } = {},
): VoiceNoticeState {
  const { code, requestId } = extractVoiceError(result, options.secret)
  const status = typeof result?.status === 'number' && Number.isInteger(result.status) ? result.status : undefined
  const mappedKey = (code ? VOICE_ERROR_KEYS.get(code) : undefined)
    ?? (status !== undefined ? options.statusKeys?.get(status) : undefined)
  const safeCode = code
    || (options.includeHttpStatus && status !== undefined && status >= 100 && status <= 599 ? `HTTP_${status}` : '')
  return {
    key: mappedKey ?? fallbackKey,
    isErr: true,
    ...(safeCode ? { code: safeCode } : {}),
    ...(requestId ? { requestId } : {}),
  }
}

function formatVoiceNotice(notice: VoiceNoticeState | null): string {
  if (!notice) return ''
  let text = t(notice.key, notice.params)
  if (notice.code) {
    text = t('companion.settings.voice.errorWithCode', { message: text, code: notice.code })
  }
  if (notice.requestId) {
    text = t('companion.settings.voice.errorWithRequestId', { message: text, requestId: notice.requestId })
  }
  return text
}

function voiceVerificationKey(tts: Partial<VoiceTtsDraft> | null | undefined): string {
  if (!tts || tts.providerId !== 'aliyun-qwen-tts') return ''
  return JSON.stringify([
    tts.providerId,
    tts.modelId || 'qwen-audio-3.1-tts-flash',
    tts.region || 'cn-beijing',
    tts.workspaceId || '',
    tts.voiceId || '',
  ])
}

const DEFAULT_VOICE_TTS: VoiceTtsDraft = {
  providerId: 'windows-system-speech',
  voiceId: null,
  rate: 0,
  credentialRef: null,
  region: 'cn-beijing',
  workspaceId: '',
  modelId: 'qwen-audio-3.1-tts-flash',
}

export function mountCompanionVoice(pane: HTMLElement, api: CompanionSettingsApi): CompanionVoiceHandle {
  const group = el('div', 'prefs-group')
  const head = el('div', 'cp-head')
  const heading = el('h2', '', t('companion.settings.tabVoice'))
  const refresh = makeButton(t('companion.settings.refresh'), load)
  head.append(heading, refresh)
  const errBox = makeNotice()
  const noteBox = makeNotice('cp-note', 'status')
  const setMsg = (text = '', isErr = false): void => setFeedback(errBox, noteBox, text, isErr)
  const content = el('div')
  const speakerHost = api.speakerProfile ? el('div', 'cp-speaker-host') : null
  group.append(head, errBox, noteBox, content, ...(speakerHost ? [speakerHost] : []))
  pane.replaceChildren(group)

  let settings: VoiceSettingsPayload | null = null
  let capabilities: VoiceCapabilitiesPayload | null = null
  let credentials: VoiceCredentialsPayload | null = null
  let draft: VoiceTtsDraft | null = null
  let voiceRows: { id: string; searchText: string; row: HTMLElement; pickBtn: HTMLButtonElement; chosen: boolean; disabled: boolean }[] = []
  let busy = false
  let keyBusy = false
  let apiKeyDraft = ''
  let keyNotice: VoiceNoticeState | null = null
  let verifiedSignature = ''
  let voiceSearch = ''
  let loadToken = 0
  let credentialToken = 0
  let catalogToken = 0
  let catalogBox: HTMLElement | null = null
  let dirtyNote: HTMLElement | null = null
  let bannerPill: HTMLElement | null = null
  let credPill: HTMLElement | null = null
  let credDetail: HTMLElement | null = null
  let previewText = ''
  let previewNotice: VoiceNoticeState | null = null
  let previewBusy = false
  let previewAbort: AbortController | null = null
  let previewAudio: HTMLAudioElement | null = null
  let previewToken = 0
  const speaker = speakerHost && api.speakerProfile
    ? mountSpeakerProfileCard(speakerHost, api.speakerProfile, {
        beforeRecord: () => { if (previewBusy) stopPreview(null, { rerender: false }) },
        active: () => !pane.hidden && (!pane.closest('dialog') || (pane.closest('dialog') as HTMLDialogElement).open),
      })
    : null
  if (speaker) {
    const dialog = pane.closest('dialog')
    dialog?.addEventListener('settings-selected', event => {
      if (event.target !== pane) speaker.deactivate()
    }, true)
    dialog?.addEventListener('close', () => speaker.deactivate())
  }

  function isLocked(): boolean {
    return busy || keyBusy
  }

  function isVerifiedFor(tts: Partial<VoiceTtsDraft> | null | undefined): boolean {
    if (!verifiedSignature) return false
    return voiceVerificationKey(tts) === verifiedSignature
  }

  function regionCredentialStatus(regionValue: string | undefined): VoiceRegionCredentialStatus | undefined {
    const region = normalizeVoiceRegion(regionValue)
    return region ? credentials?.regions[region] : undefined
  }

  function syncStatusBadges(): void {
    const savedTts = settings?.tts
    const savedAliyun = savedTts?.providerId === 'aliyun-qwen-tts'
    if (bannerPill) {
      if (!savedAliyun) {
        bannerPill.className = 'cf-pill is-warn'
        bannerPill.textContent = t('companion.settings.voice.bannerLocal')
      } else {
        const savedStatus = regionCredentialStatus(savedTts.region)
        const savedConfigured = savedStatus
          ? !savedStatus.error && savedStatus.configured
          : credentials === null && Boolean(settings?.credentialConfigured || capabilities?.synthesis?.credentialConfigured)
        if (isVerifiedFor(savedTts)) {
          bannerPill.className = 'cf-pill is-ok'
          bannerPill.textContent = t('companion.settings.voice.bannerVerified')
        } else if (savedConfigured) {
          bannerPill.className = 'cf-pill is-accent'
          bannerPill.textContent = t('companion.settings.voice.bannerConfigured')
        } else if (savedStatus?.error || (!savedStatus && credentials === null)) {
          bannerPill.className = 'cf-pill is-warn'
          bannerPill.textContent = t('companion.settings.voice.bannerUnchecked')
        } else {
          bannerPill.className = 'cf-pill is-warn'
          bannerPill.textContent = t('companion.settings.voice.bannerMissing')
        }
      }
    }
    const activeDraft = draft
    if (credPill && credDetail && activeDraft?.providerId === 'aliyun-qwen-tts') {
      const status = regionCredentialStatus(activeDraft.region)
      if (status?.error) {
        credPill.className = 'cf-pill is-warn'
        credPill.textContent = t('companion.settings.voice.statusUnavailableBadge')
        credDetail.textContent = t(VOICE_ERROR_KEYS.get(status.error) ?? 'companion.settings.voice.errorStoreUnavailable')
      } else if (status?.configured) {
        const sourceKey = status.source === 'local'
          ? 'companion.settings.voice.statusConfiguredLocal'
          : status.source === 'environment'
            ? 'companion.settings.voice.statusConfiguredEnv'
            : 'companion.settings.voice.statusConfiguredUnknown'
        const verified = isVerifiedFor(activeDraft)
        credPill.className = verified ? 'cf-pill is-ok' : 'cf-pill is-accent'
        credPill.textContent = t(verified
          ? 'companion.settings.voice.statusVerified'
          : 'companion.settings.voice.statusPendingVerify')
        credDetail.textContent = `${t(sourceKey)} · ${t(verified
          ? 'companion.settings.voice.statusVerifiedDetail'
          : 'companion.settings.voice.statusVerifyHint')}`
      } else if (status) {
        credPill.className = 'cf-pill is-warn'
        credPill.textContent = t('companion.settings.voice.statusMissingBadge')
        credDetail.textContent = t('companion.settings.voice.statusMissing')
      } else {
        credPill.className = 'cf-pill is-warn'
        credPill.textContent = t(credentials === null
          ? 'companion.settings.voice.statusUnavailableBadge'
          : 'companion.settings.voice.statusUncheckedBadge')
        credDetail.textContent = t(credentials === null
          ? 'companion.settings.voice.statusUnavailable'
          : 'companion.settings.voice.statusUnchecked')
      }
    }
  }

  function clearKeyDraft(): void {
    apiKeyDraft = ''
    keyNotice = null
  }

  function clearVerifiedForRegion(region: VoiceRegion): void {
    if (!verifiedSignature) return
    try {
      const parsed: unknown = JSON.parse(verifiedSignature)
      if (Array.isArray(parsed) && parsed[2] === region) verifiedSignature = ''
    } catch {
      verifiedSignature = ''
    }
  }

  function stopPreview(
    notice: VoiceNoticeState | null = { key: 'companion.settings.voice.previewStopped' },
    options: { rerender?: boolean } = {},
  ): void {
    const rerender = options.rerender ?? true
    previewToken += 1
    if (previewAbort) {
      previewAbort.abort()
      previewAbort = null
    }
    if (previewAudio) {
      try { previewAudio.pause() } catch { /* ignore */ }
      previewAudio = null
    }
    previewBusy = false
    if (notice !== null) previewNotice = notice
    if (rerender && draft) render()
  }

  function validWorkspace(id: string): boolean {
    return /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/.test(id)
  }

  function checkWorkspace(): boolean {
    if (!draft) return false
    setMsg()
    const ok = draft.providerId !== 'aliyun-qwen-tts' || validWorkspace(draft.workspaceId)
    if (!ok) setMsg(t('companion.settings.voice.invalidWorkspace'), true)
    return ok
  }

  function voiceBinding(tts: VoiceTtsDraft): {
    providerId: string
    modelId: string
    region: string
    workspaceId: string
    credentialRef: string | null
  } {
    return {
      providerId: tts.providerId || 'windows-system-speech',
      modelId: tts.modelId || 'qwen-audio-3.1-tts-flash',
      region: tts.region || 'cn-beijing',
      workspaceId: tts.workspaceId || '',
      credentialRef: tts.providerId === 'aliyun-qwen-tts' ? 'DASHSCOPE_API_KEY' : null,
    }
  }

  function isDirty(): boolean {
    if (!draft || !settings?.tts) return false
    const saved = settings.tts
    return (draft.providerId ?? null) !== (saved.providerId ?? null) ||
      (draft.modelId ?? null) !== (saved.modelId ?? null) ||
      (draft.region ?? null) !== (saved.region ?? null) ||
      (draft.workspaceId ?? null) !== (saved.workspaceId ?? null) ||
      (draft.voiceId ?? null) !== (saved.voiceId ?? null) ||
      (draft.rate ?? null) !== (saved.rate ?? null)
  }

  function syncDirtyNote(): void {
    if (dirtyNote) dirtyNote.textContent = t(isDirty() ? 'companion.settings.voice.dirty' : 'companion.settings.voice.saved')
  }

  function setVoices(next: VoiceCatalogEntry[]): void {
    voiceRows = next.map(v => {
      const id = v.voiceId || v.id || ''
      const row = el('div', 'cp-voice-row')
      const { wrap: info, titleNode: titleLine } = makeCopy(v.name || v.label || id, v.description || id)
      if (v.language) {
        titleLine.append(document.createTextNode(' '), el('span', 'cf-pill', v.language))
      }
      const pickBtn = makeButton('选用', () => {
        if (!draft || isLocked() || (id && id === draft.voiceId)) return
        draft.voiceId = id
        render()
      })
      row.append(info, pickBtn)
      return { id, searchText: v.searchText, row, pickBtn, chosen: false, disabled: false }
    })
  }

  function renderCatalog(): void {
    const activeCatalog = catalogBox
    const activeDraft = draft
    if (!activeCatalog || !activeDraft) return
    const query = voiceSearch.trim().toLowerCase()
    const locked = isLocked()
    const matched: HTMLElement[] = []
    for (const item of voiceRows) {
      if (query && !item.searchText.includes(query)) continue
      const chosen = Boolean(item.id && item.id === activeDraft.voiceId)
      const disabled = chosen || locked
      if (chosen !== item.chosen) {
        item.chosen = chosen
        item.row.className = chosen ? 'cp-voice-row is-chosen' : 'cp-voice-row'
        item.pickBtn.textContent = chosen ? '已选用' : '选用'
      }
      if (disabled !== item.disabled) {
        item.disabled = disabled
        item.pickBtn.disabled = disabled
      }
      matched.push(item.row)
    }
    if (!matched.length) {
      activeCatalog.replaceChildren(el('div', 'cp-empty', '暂无可选音色（可直接输入音色 ID）。'))
      return
    }
    activeCatalog.replaceChildren(...matched)
  }

  async function loadCatalog(): Promise<void> {
    if (!draft) return
    const token = ++catalogToken
    const target = draft
    if (target.providerId === 'aliyun-qwen-tts') {
      try {
        const binding = voiceBinding(target)
        if (!validWorkspace(target.workspaceId)) binding.workspaceId = ''
        const res = parseApiResult(await api.http('voicePreview', { action: 'catalog', binding }))
        if (token !== catalogToken) return
        const payload = isRecord(res?.data?.data) ? res.data.data : null
        if (res?.ok && res.data?.ok && Array.isArray(payload?.voices)) {
          setVoices(normalizeVoices(payload.voices))
          renderCatalog()
          return
        }
      } catch { /* fallback to capabilities */ }
    }
    if (token !== catalogToken) return
    setVoices(capabilities?.synthesis?.voices ? [...capabilities.synthesis.voices] : [])
    renderCatalog()
  }

  async function saveCredential(): Promise<void> {
    const activeDraft = draft
    if (isLocked() || !activeDraft || activeDraft.providerId !== 'aliyun-qwen-tts') return
    const targetRegion = normalizeVoiceRegion(activeDraft.region)
    if (!targetRegion) {
      keyNotice = { key: 'companion.settings.voice.errorInvalidCredential', isErr: true }
      render()
      return
    }
    const trimmedKey = apiKeyDraft.trim()
    if (!trimmedKey) return
    if (previewBusy) stopPreview({ key: 'companion.settings.voice.previewStopped' }, { rerender: false })
    loadToken += 1
    const credToken = ++credentialToken
    keyBusy = true
    keyNotice = null
    render()
    try {
      const res = parseApiResult(await api.http('voiceCredentialsWrite', { region: targetRegion, apiKey: trimmedKey }))
      const payload = isRecord(res?.data?.data) ? res.data.data : null
      if (!res?.ok || res.data?.ok !== true || payload?.configured !== true) {
        if (credToken === credentialToken) {
          keyNotice = makeVoiceErrorNotice(res, 'companion.settings.voice.keySaveFailed', { secret: trimmedKey })
        }
        return
      }
      if (apiKeyDraft.trim() === trimmedKey) apiKeyDraft = ''
      clearVerifiedForRegion(targetRegion)
      if (credToken === credentialToken) {
        previewNotice = null
        const source: VoiceCredentialSource = payload.source === 'environment' ? 'environment' : 'local'
        credentials = {
          regions: {
            ...(credentials?.regions ?? {}),
            [targetRegion]: { configured: true, source },
          },
        }
        keyNotice = { key: 'companion.settings.voice.keySaved', isErr: false }
      }
    } catch {
      if (credToken === credentialToken) {
        keyNotice = { key: 'companion.settings.voice.keySaveFailed', isErr: true }
      }
    } finally {
      keyBusy = false
      if (draft) render()
    }
  }

  function render(): void {
    const activeDraft = draft
    if (!activeDraft) {
      bannerPill = null
      credPill = null
      credDetail = null
      content.replaceChildren(el('div', 'cp-empty', '正在读取语音设置…'))
      return
    }
    const locked = isLocked()
    refresh.disabled = locked
    const aliyun = activeDraft.providerId === 'aliyun-qwen-tts'
    const savedAliyun = settings?.tts?.providerId === 'aliyun-qwen-tts'
    const audioOutput = settings?.capabilities?.audioOutput
    const modeText = t(audioOutput === 'stream'
      ? 'companion.settings.voice.modeStream'
      : audioOutput === 'complete'
        ? 'companion.settings.voice.modeComplete'
        : 'companion.settings.voice.modeUnknown')
    const banner = el('div', 'cp-voice-banner')
    const { wrap: bCopy } = makeCopy(
      '当前语音服务：' + (savedAliyun ? '阿里云百炼' : '本机系统语音'),
      (savedAliyun ? `${settings?.tts.modelId || ''} · ${settings?.tts.region || ''}` : '本机系统合成') + ' · ' + modeText,
      { cls: '', descTag: 'small' },
    )
    bannerPill = el('span', 'cf-pill is-warn')
    banner.append(bCopy, bannerPill)

    const cols = el('div', 'cp-voice-cols')
    const left = el('div', 'cp-stack')
    left.append(el('h3', '', '提供方预设'))
    const pGrid = el('div', 'cp-provider-grid')
    const providers: readonly (readonly [string, string, string])[] = [
      ['aliyun-qwen-tts', '阿里云百炼', '支持边生成边播放。'],
      ['windows-system-speech', '本机系统语音', 'Windows 客户端可用，其他平台作备选。'],
    ]
    for (const [id, name, desc] of providers) {
      const btn = makeButton('', () => {
        if (!draft || isLocked() || draft.providerId === id) return
        if (previewBusy) stopPreview(null, { rerender: false })
        previewNotice = null
        draft.providerId = id
        draft.voiceId = null
        if (id === 'aliyun-qwen-tts') {
          draft.credentialRef = 'DASHSCOPE_API_KEY'
          draft.modelId = draft.modelId || 'qwen-audio-3.1-tts-flash'
          draft.region = draft.region || 'cn-beijing'
        } else {
          draft.credentialRef = null
          clearKeyDraft()
        }
        render()
        void loadCatalog()
      }, { cls: 'cp-provider-btn' + (activeDraft.providerId === id ? ' is-selected' : ''), disabled: locked })
      btn.append(el('strong', '', name), el('span', '', desc))
      pGrid.append(btn)
    }
    left.append(pGrid)

    credPill = null
    credDetail = null
    if (aliyun) {
      const modelSel = makeSelect([
        ['qwen-audio-3.1-tts-flash', '轻快自然（qwen-audio-3.1-tts-flash）'],
        ['qwen-audio-3.1-tts-plus', '细腻表现（qwen-audio-3.1-tts-plus）'],
      ], activeDraft.modelId || 'qwen-audio-3.1-tts-flash', {
        cls: 'cf-select',
        disabled: locked,
        onChange: value => {
          if (!draft || isLocked() || draft.modelId === value) return
          if (previewBusy) stopPreview(null, { rerender: false })
          previewNotice = null
          draft.modelId = value
          draft.voiceId = null
          render()
          void loadCatalog()
        },
      })
      const regionSel = makeSelect([
        ['cn-beijing', '中国（北京）'],
        ['ap-southeast-1', '新加坡'],
      ], activeDraft.region || 'cn-beijing', {
        cls: 'cf-select',
        disabled: locked,
        onChange: value => {
          if (!draft || isLocked() || draft.region === value) return
          if (previewBusy) stopPreview(null, { rerender: false })
          previewNotice = null
          clearKeyDraft()
          draft.region = value
          draft.voiceId = null
          render()
          void loadCatalog()
        },
      })
      const wsInput = makeControl('input', {
        className: 'cf-input',
        maxLength: 128,
        value: activeDraft.workspaceId || '',
        placeholder: '例如：llm-xxxxxx',
        disabled: locked,
      }, value => {
        if (!draft) return
        draft.workspaceId = value.trim()
        syncDirtyNote()
        syncStatusBadges()
      })
      left.append(
        makeField('云端音色模型', modelSel),
        makeField('服务区域', regionSel),
        makeField('阿里云业务空间 ID', wsInput, t('companion.settings.voice.workspaceHint')),
      )

      const credBox = el('div', 'cp-credential-box')
      credBox.dataset.companionVoiceCredential = 'box'
      const credHead = el('div', 'cp-credential-head')
      credHead.append(el('span', '', t('companion.settings.voice.apiKeyLabel')))
      credPill = el('span', 'cf-pill is-warn')
      credPill.dataset.companionVoiceCredential = 'pill'
      credHead.append(credPill)
      credDetail = el('small', '')
      credDetail.dataset.companionVoiceCredential = 'status'
      credDetail.setAttribute('role', 'status')
      const saveKeyBtn = makeButton(
        t(keyBusy ? 'companion.settings.voice.savingKey' : 'companion.settings.voice.saveKey'),
        saveCredential,
        { disabled: locked || !apiKeyDraft.trim() },
      )
      saveKeyBtn.dataset.companionVoiceCredential = 'save'
      const keyInput = makeControl('input', {
        type: 'password',
        className: 'cf-input',
        autocomplete: 'new-password',
        spellcheck: false,
        maxLength: 1024,
        value: apiKeyDraft,
        placeholder: t('companion.settings.voice.apiKeyPlaceholder'),
        disabled: locked,
      }, value => {
        apiKeyDraft = value
        saveKeyBtn.disabled = isLocked() || !apiKeyDraft.trim()
      })
      keyInput.setAttribute('autocomplete', 'new-password')
      keyInput.setAttribute('spellcheck', 'false')
      keyInput.setAttribute('aria-label', t('companion.settings.voice.apiKeyLabel'))
      keyInput.dataset.companionVoiceCredential = 'input'
      const keyRow = el('div', 'cp-credential-row')
      keyRow.append(keyInput, saveKeyBtn)
      const keyErrBox = makeNotice()
      const keyNoteBox = makeNotice('cp-note', 'status')
      keyErrBox.dataset.companionVoiceCredential = 'error'
      keyNoteBox.dataset.companionVoiceCredential = 'notice'
      setFeedback(keyErrBox, keyNoteBox, formatVoiceNotice(keyNotice), Boolean(keyNotice?.isErr))
      credBox.append(credHead, credDetail, keyRow, el('small', '', t('companion.settings.voice.apiKeyHint')), keyErrBox, keyNoteBox)
      left.append(credBox)
    }

    const rateVal = Number.isInteger(activeDraft.rate) ? activeDraft.rate : 0
    const rateLabel = el('span', '', `语速（${rateVal}）`)
    const rateInput = makeControl('input', {
      type: 'range',
      className: 'cf-range',
      min: '-10',
      max: '10',
      step: '1',
      value: String(rateVal),
      disabled: locked,
    }, value => {
      if (!draft) return
      draft.rate = Number(value)
      rateLabel.textContent = `语速（${draft.rate}）`
      syncDirtyNote()
    })
    left.append(makeField(rateLabel, rateInput))

    const right = el('div', 'cp-stack')
    const catalogHead = el('div', 'cp-head')
    catalogHead.append(
      el('h3', '', t('companion.settings.voice.catalogTitle')),
      makeButton(t('companion.settings.voice.catalogRefresh'), loadCatalog, { disabled: locked }),
    )
    right.append(catalogHead)

    const voiceInput = makeControl('input', {
      className: 'cf-input',
      maxLength: 200,
      value: activeDraft.voiceId || '',
      disabled: locked,
    }, value => {
      if (!draft) return
      draft.voiceId = value.trim() || null
      renderCatalog()
      syncDirtyNote()
      syncStatusBadges()
    })
    const searchInput = makeControl('input', {
      type: 'search',
      className: 'cf-input',
      placeholder: t('companion.settings.voice.searchPlaceholder'),
      value: voiceSearch,
      disabled: locked,
    }, value => {
      voiceSearch = value
      renderCatalog()
    })
    right.append(
      makeField('音色 ID', voiceInput),
      makeField(t('companion.settings.voice.searchLabel'), searchInput),
    )

    catalogBox = el('div', 'cp-catalog')
    renderCatalog()
    right.append(catalogBox)

    const previewInput = makeControl('textarea', {
      className: 'cf-textarea cp-textarea',
      maxLength: 120,
      rows: 2,
      placeholder: aliyun ? t('companion.settings.voice.previewDefaultText') : '输入一小段文字试听当前音色',
      value: previewText,
      disabled: locked || !api.voiceSynthesize,
    }, value => { previewText = value })
    previewInput.setAttribute('aria-label', '试听内容')
    previewInput.dataset.companionVoicePreview = 'text'
    const previewBox = makeField('试听内容', previewInput)
    previewBox.dataset.companionVoicePreview = 'box'
    const previewRow = el('div', 'cp-actions')
    previewRow.style.marginTop = '4px'
    const previewLabelKey = previewBusy
      ? 'companion.settings.voice.previewStop'
      : aliyun
        ? 'companion.settings.voice.testAndPreview'
        : 'companion.settings.voice.previewGenerate'
    const previewBtn = makeButton(t(previewLabelKey), null, {
      disabled: !previewBusy && (locked || !api.voiceSynthesize),
    })
    previewBtn.dataset.companionVoicePreview = 'button'
    const statusText = previewNotice
      ? formatVoiceNotice(previewNotice)
      : t(api.voiceSynthesize ? 'companion.settings.voice.previewHint' : 'companion.settings.voice.previewUnsupported')
    const previewHint = el('small', '', statusText)
    previewHint.dataset.companionVoicePreview = 'status'
    previewHint.setAttribute('role', 'status')
    previewBtn.addEventListener('click', async () => {
      if (previewBusy) {
        stopPreview({ key: 'companion.settings.voice.previewStopped' })
        return
      }
      const currentDraft = draft
      const synthesize = api.voiceSynthesize
      if (speaker?.isBusy()) return
      if (isLocked() || !currentDraft || !synthesize) return
      const isAliyun = currentDraft.providerId === 'aliyun-qwen-tts'
      if (isAliyun) {
        if (apiKeyDraft.trim()) {
          previewNotice = { key: 'companion.settings.voice.saveKeyFirst', isErr: true }
          render()
          return
        }
        const status = regionCredentialStatus(currentDraft.region)
        if (status?.error) {
          previewNotice = { key: VOICE_ERROR_KEYS.get(status.error) ?? 'companion.settings.voice.errorStoreUnavailable', isErr: true }
          render()
          return
        }
        if (status && !status.configured) {
          previewNotice = { key: 'companion.settings.voice.errorMissingCredential', isErr: true }
          render()
          return
        }
        if (!validWorkspace(currentDraft.workspaceId)) {
          previewNotice = { key: 'companion.settings.voice.invalidWorkspace', isErr: true }
          render()
          return
        }
        if (!currentDraft.voiceId) {
          previewNotice = { key: 'companion.settings.voice.previewNeedVoice', isErr: true }
          render()
          return
        }
      }
      const text = previewText.trim() || (isAliyun ? t('companion.settings.voice.previewDefaultText') : '')
      if (!text) {
        previewNotice = { key: 'companion.settings.voice.previewNeedText', isErr: true }
        render()
        return
      }
      const testedSig = isAliyun ? voiceVerificationKey(currentDraft) : ''
      const clearTestedVerification = (): void => {
        if (isAliyun && verifiedSignature === testedSig) verifiedSignature = ''
      }
      const previewErrorNotice = (res: CompanionApiResult | null): VoiceNoticeState => res === null
        ? { key: 'companion.settings.voice.errorBridge', isErr: true }
        : makeVoiceErrorNotice(res, 'companion.settings.voice.previewFailed', {
            statusKeys: VOICE_PREVIEW_STATUS_KEYS,
            includeHttpStatus: true,
          })
      if (isAliyun) keyNotice = null
      const token = ++previewToken
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      previewAbort = controller
      previewBusy = true
      previewNotice = { key: 'companion.settings.voice.previewRequesting' }
      render()
      try {
        const res = parseApiResult(await synthesize({
          action: 'synthesize',
          binding: voiceBinding(currentDraft),
          operationId: 'preview-' + Date.now(),
          text,
          voiceId: currentDraft.voiceId || '',
          rate: Number.isInteger(currentDraft.rate) ? currentDraft.rate : 0,
          ...(isAliyun ? { fresh: true, outputFormat: 'wav' } : {}),
        }, controller?.signal))
        if (token !== previewToken) return
        const stillSameDraft = !isAliyun || (draft !== null && voiceVerificationKey(draft) === testedSig)
        if (!res?.ok || res.error) {
          clearTestedVerification()
          previewNotice = previewErrorNotice(res)
          previewBusy = false
          previewAbort = null
          render()
          return
        }
        const rawAudio = res.wavBase64?.trim() ?? ''
        if (isValidAudioBase64(rawAudio)) {
          if (isAliyun && stillSameDraft) verifiedSignature = testedSig
          const audio = new Audio('data:audio/wav;base64,' + rawAudio)
          previewAudio = audio
          const finishPreview = (notice: VoiceNoticeState, invalidateVerified = false): void => {
            if (token !== previewToken) return
            if (invalidateVerified) clearTestedVerification()
            previewAudio = null
            previewBusy = false
            previewNotice = notice
            render()
          }
          audio.onended = () => finishPreview({
            key: isAliyun && stillSameDraft
              ? 'companion.settings.voice.previewVerifiedDone'
              : 'companion.settings.voice.previewDone',
          })
          audio.onerror = () => finishPreview({ key: 'companion.settings.voice.previewPlayFailed', isErr: true }, true)
          previewNotice = { key: 'companion.settings.voice.previewPlaying' }
          render()
          await audio.play().catch(() => finishPreview({
            key: isAliyun && stillSameDraft
              ? 'companion.settings.voice.previewVerifiedAutoplayBlocked'
              : 'companion.settings.voice.previewAutoplayBlocked',
          }))
          return
        }
        previewBusy = false
        if (isAliyun || rawAudio) {
          clearTestedVerification()
          previewNotice = {
            key: 'companion.settings.voice.errorFormat',
            isErr: true,
            code: rawAudio ? 'TTS_INVALID_AUDIO' : 'TTS_EMPTY_AUDIO',
          }
        } else {
          previewNotice = { key: 'companion.settings.voice.previewFinished' }
        }
      } catch (error) {
        if (token !== previewToken) return
        previewBusy = false
        if (!isAbortError(error)) {
          clearTestedVerification()
          previewNotice = {
            key: isNetworkFailure(error)
              ? 'companion.settings.voice.errorNetwork'
              : 'companion.settings.voice.errorBridge',
            isErr: true,
          }
        }
      } finally {
        if (token === previewToken) previewAbort = null
        if (token === previewToken && !previewAudio) render()
      }
    })
    previewRow.append(previewBtn, previewHint)
    previewBox.append(previewRow)
    right.append(previewBox)

    const actions = el('div', 'cp-actions')
    dirtyNote = el('small', 'cp-save-note')
    syncDirtyNote()
    const checkBtn = makeButton(t('companion.settings.voice.checkLocal'), () => {
      if (!draft || isLocked() || !checkWorkspace()) return
      setMsg(t('companion.settings.voice.checkOk'))
    }, { disabled: locked })
    const saveBtn = makeButton('保存语音设置', async () => {
      if (isLocked() || !draft || !checkWorkspace()) return
      busy = true
      render()
      try {
        const payload: VoiceTtsDraft = {
          ...draft,
          credentialRef: draft.providerId === 'aliyun-qwen-tts' ? 'DASHSCOPE_API_KEY' : null,
        }
        const res = parseApiResult(await api.http('voiceSettingsWrite', { tts: payload }))
        const saved = readVoiceSettings(res?.data?.data)
        if (!res?.ok || res.data?.ok !== true || !saved) {
          setMsg(errorText(res, '保存语音设置失败'), true)
        } else {
          const prevRegion = draft.region
          settings = saved
          draft = { ...DEFAULT_VOICE_TTS, ...saved.tts }
          if (draft.providerId !== 'aliyun-qwen-tts' || draft.region !== prevRegion) clearKeyDraft()
          setMsg('语音设置已保存。')
        }
      } catch {
        setMsg('保存语音设置失败，请重试。', true)
      } finally {
        busy = false
        render()
      }
    }, { cls: 'cf-btn is-primary is-sm', disabled: locked })
    actions.append(dirtyNote, checkBtn, saveBtn)
    cols.append(left, right)
    content.replaceChildren(banner, cols, actions)
    syncStatusBadges()
  }

  async function load(): Promise<void> {
    void speaker?.load()
    const token = ++loadToken
    const credToken = ++credentialToken
    setMsg()
    if (!draft) content.replaceChildren(el('div', 'cp-empty', '正在读取语音设置…'))
    try {
      const [sRaw, cRaw, credRaw] = await Promise.all([
        api.http('voiceSettingsRead'),
        api.http('voiceCapabilities').catch(() => null),
        api.http('voiceCredentialsRead').catch(() => null),
      ])
      if (token !== loadToken) return
      const sRes = parseApiResult(sRaw)
      const cRes = parseApiResult(cRaw)
      const nextSettings = readVoiceSettings(sRes?.data?.data)
      if (!sRes?.ok || sRes.data?.ok !== true || !nextSettings) {
        setMsg(errorText(sRes, '语音设置暂不可用'), true)
        if (!draft) content.replaceChildren()
        return
      }
      if (credToken === credentialToken) {
        const credRes = parseApiResult(credRaw)
        credentials = credRes?.ok && credRes.data?.ok === true
          ? readVoiceCredentials(credRes.data.data)
          : null
        if (!credentials) {
          verifiedSignature = ''
        } else {
          for (const region of VOICE_REGIONS) {
            const status = credentials.regions[region]
            if (!status || status.error || !status.configured) clearVerifiedForRegion(region)
          }
        }
      }
      const prevRegion = draft?.region
      const prevProvider = draft?.providerId
      settings = nextSettings
      capabilities = cRes?.ok && cRes.data?.ok ? readVoiceCapabilities(cRes.data) : null
      draft = { ...DEFAULT_VOICE_TTS, ...nextSettings.tts }
      if (prevProvider !== undefined && (draft.providerId !== 'aliyun-qwen-tts' || prevRegion !== draft.region)) {
        clearKeyDraft()
        if (previewBusy) stopPreview(null, { rerender: false })
        previewNotice = null
      }
      render()
      await loadCatalog()
    } catch {
      if (token !== loadToken) return
      setMsg('无法读取语音设置接口。', true)
      if (!draft) content.replaceChildren()
    }
  }

  onLocaleChange(() => {
    heading.textContent = t('companion.settings.tabVoice')
    refresh.textContent = t('companion.settings.refresh')
    if (draft) render()
  })
  return {
    load,
    stopPreview: () => stopPreview(
      previewBusy ? { key: 'companion.settings.voice.previewStopped' } : null,
      { rerender: false },
    ),
  }
}

const WARNING_TEXT: Readonly<Record<string, string>> = {
  'custom-profile-path-not-included': '自定义资料目录未包含',
  'browser-profile-excluded': '浏览器运行资料未包含',
  'autonomous-actions-disabled-on-import': '导入后不会自动启用主动行为',
}
const MIGRATION_ERROR_KEY: Readonly<Record<string, string>> = {
  UNSAFE_PATH: 'companion.settings.transfer.err.unsafePath',
  INVALID_DATA: 'companion.settings.transfer.err.invalid',
  INVALID_ARCHIVE: 'companion.settings.transfer.err.invalid',
  LIMIT_EXCEEDED: 'companion.settings.transfer.err.limitExceeded',
  MIGRATION_BUSY: 'companion.settings.transfer.err.busy',
  STALE_TARGET: 'companion.settings.transfer.err.busy',
  RECOVERY_REQUIRED: 'companion.settings.transfer.err.recoveryRequired',
}
const TRANSFER_STATUS_MAP = {
  unchecked: ['cf-pill', 'companion.settings.transfer.statusUnchecked', ''],
  idle: ['cf-pill is-ok', 'companion.settings.transfer.statusIdleBadge', 'companion.settings.transfer.statusIdle'],
  busy: ['cf-pill is-ok', 'companion.settings.transfer.statusBusyBadge', 'companion.settings.transfer.statusBusy'],
  ready: ['cf-pill is-ok', 'companion.settings.transfer.statusReadyBadge', 'companion.settings.transfer.statusReady'],
  committed: ['cf-pill is-ok', 'companion.settings.transfer.statusCommittedBadge', 'companion.settings.transfer.statusCommitted'],
  missing: ['cf-pill is-warn', 'companion.settings.transfer.statusMissingBadge', 'companion.settings.transfer.statusMissing'],
  unavailable: ['cf-pill is-warn', 'companion.settings.transfer.statusUnavailableBadge', 'companion.settings.transfer.statusUnavailable'],
  offline: ['cf-pill is-warn', 'companion.settings.transfer.statusOfflineBadge', 'companion.settings.transfer.statusOffline'],
} as const

function migrationFailText(result: CompanionApiResult | null, fallback: string): string {
  const err = result?.data?.error
  const code = typeof err === 'string' ? err : isRecord(err) && typeof err.code === 'string' ? err.code : ''
  const key = code && Object.hasOwn(MIGRATION_ERROR_KEY, code) ? MIGRATION_ERROR_KEY[code] : ''
  return key ? t(key) : errorText(result, fallback)
}

function readTransferPreview(raw: unknown): TransferPreview | null {
  if (!isRecord(raw)) return null
  const warnings = Array.isArray(raw.warnings)
    ? raw.warnings.filter((item): item is string => typeof item === 'string')
    : undefined
  return {
    exportId: typeof raw.exportId === 'string' ? raw.exportId : undefined,
    importId: typeof raw.importId === 'string' ? raw.importId : undefined,
    bytes: typeof raw.bytes === 'number' || typeof raw.bytes === 'string' ? raw.bytes : undefined,
    sections: isRecord(raw.sections) ? raw.sections : undefined,
    warnings,
  }
}

export function mountCompanionTransfer(pane: HTMLElement, api: CompanionSettingsApi): CompanionPanelHandle {
  const group = el('div', 'prefs-group')
  const head = el('div', 'cp-head')
  const titleWrap = el('div')
  const heading = el('h2', '', t('companion.settings.tabTransfer'))
  const lead = el('small', '', t('companion.settings.transfer.lead'))
  titleWrap.append(heading, lead)
  const statusNote = el('span', 'cf-pill', t('companion.settings.transfer.statusUnchecked'))
  head.append(titleWrap, statusNote)
  const scopeNote = el('p', 'cp-note')
  scopeNote.setAttribute('role', 'note')
  function renderScopeNote(): void {
    scopeNote.replaceChildren(
      document.createTextNode(t('companion.settings.transfer.scopeInclude')),
      document.createElement('br'),
      document.createTextNode(t('companion.settings.transfer.scopeExclude')),
    )
  }
  renderScopeNote()
  const statusDetail = el('p', 'cp-status')
  const errBox = makeNotice()
  const okBox = makeNotice('cp-note', 'status')
  const actions = el('div', 'cp-actions')
  const exportBtn = makeButton(t('companion.settings.transfer.exportBtn'), null, { cls: 'cf-btn is-primary is-sm' })
  const importBtn = makeButton(t('companion.settings.transfer.importBtn'), null)
  const statusBtn = makeButton(t('companion.settings.transfer.checkStatus'), load)
  actions.append(exportBtn, importBtn, statusBtn)
  const previewWrap = el('div')
  group.append(head, scopeNote, statusDetail, errBox, okBox, actions, previewWrap)
  pane.replaceChildren(group)

  let busy = false
  let exportId: string | null = null
  let importId: string | null = null
  let preview: TransferPreview | null = null
  let statusToken = 0
  let statusView: TransferStatusView = { kind: 'unchecked', customDetail: '' }

  function renderStatus(): void {
    const [cls, badgeKey, detailKey] = TRANSFER_STATUS_MAP[statusView.kind]
    statusNote.className = cls
    statusNote.textContent = t(badgeKey)
    statusDetail.textContent = statusView.customDetail || (detailKey ? t(detailKey) : '')
  }

  const setMsg = (text: string, isErr = false): void => setFeedback(errBox, okBox, text, isErr)

  function render(): void {
    statusBtn.disabled = busy
    exportBtn.disabled = busy
    importBtn.disabled = busy || !api.migrationInspectPick
    if (!preview) {
      previewWrap.replaceChildren()
      return
    }
    const card = el('div', 'cp-transfer-card')
    card.append(
      el('strong', '', exportId ? '导出包已就绪' : '导入检查完成，请确认替换'),
      el('small', '', `${preview.bytes ?? '—'} 字节`),
    )
    const chips = el('div', 'cp-chips')
    for (const [k, v] of Object.entries(preview.sections ?? {})) {
      chips.append(el('span', 'cf-pill', `${k}：${String(v)} 项`))
    }
    card.append(chips)
    const warnings = preview.warnings ?? []
    if (warnings.length) {
      card.append(el('small', '', warnings.map(w => (Object.hasOwn(WARNING_TEXT, w) ? WARNING_TEXT[w] : w)).join(' · ')))
    }
    if (!exportId) {
      const warn = el('p', 'cp-warn', t('companion.settings.transfer.replaceWarning'))
      warn.setAttribute('role', 'note')
      card.append(warn)
    }
    const row = el('div', 'cp-actions')
    const currentExportId = exportId
    const downloadFn = api.migrationDownload
    if (currentExportId && downloadFn) {
      row.append(makeButton('下载资料包', async () => {
        try {
          await downloadFn(currentExportId)
          setMsg('已保存 chonkyfish.fishpack')
        } catch { setMsg('下载资料包失败，请重试。', true) }
      }, { cls: 'cf-btn is-primary is-sm', disabled: busy }))
    }
    if (importId) {
      const commit = makeButton('确认替换', async () => {
        if (busy || !importId) return
        busy = true
        render()
        try {
          const res = parseApiResult(await api.http('migrationCommit', { id: importId }))
          if (!res?.ok || res.data?.ok !== true) {
            setMsg(migrationFailText(res, '确认替换失败。'), true)
          } else {
            statusToken += 1
            importId = null
            preview = null
            statusView = { kind: 'committed', customDetail: '' }
            renderStatus()
            const inner = isRecord(res.data.data) ? res.data.data : null
            setMsg('资料已恢复。' + (inner?.restartRequired ? ' 部分偏好需要重启后生效。' : ''))
          }
        } catch { setMsg('确认替换失败。', true) } finally {
          busy = false
          render()
        }
      }, { cls: 'cf-btn is-primary is-sm', disabled: busy })
      const cancel = makeButton('取消', async () => {
        const id = importId
        statusToken += 1
        importId = null
        preview = null
        render()
        if (id) await api.http('migrationCancel', { id }).catch(() => {})
        await load()
      })
      row.append(commit, cancel)
    }
    card.append(row)
    previewWrap.replaceChildren(card)
  }

  async function load(): Promise<void> {
    const token = ++statusToken
    const targetId = importId
    try {
      const res = parseApiResult(await api.http('migrationStatus', targetId ? { id: targetId } : undefined))
      if (token !== statusToken) return
      if (!res?.ok || res.data?.ok !== true) {
        statusView = {
          kind: 'unavailable',
          customDetail: errorText(res, t('companion.settings.transfer.statusUnavailable')),
        }
      } else {
        const d = isRecord(res.data.data) ? res.data.data : null
        if (targetId && !d) statusView = { kind: 'missing', customDetail: '' }
        else if (d?.busy) statusView = { kind: 'busy', customDetail: '' }
        else if (d?.state === 'ready') statusView = { kind: 'ready', customDetail: '' }
        else if (d?.state === 'committed') statusView = { kind: 'committed', customDetail: '' }
        else statusView = { kind: 'idle', customDetail: '' }
      }
    } catch {
      if (token !== statusToken) return
      statusView = { kind: 'offline', customDetail: '' }
    }
    renderStatus()
    render()
  }

  exportBtn.addEventListener('click', async () => {
    if (busy) return
    busy = true
    statusToken += 1
    if (importId) {
      statusView = { kind: 'unchecked', customDetail: '' }
      renderStatus()
    }
    exportId = importId = preview = null
    render()
    setMsg('正在准备导出资料…')
    try {
      const res = parseApiResult(await api.http('migrationExport', {}))
      const data = readTransferPreview(res?.data?.data)
      if (!res?.ok || res.data?.ok !== true || !data) {
        setMsg(migrationFailText(res, '导出失败。'), true)
      } else {
        exportId = data.exportId ?? null
        preview = data
        setMsg('导出资料包已生成，请点击「下载资料包」。')
      }
    } catch { setMsg('导出失败。', true) } finally {
      busy = false
      render()
    }
  })

  importBtn.addEventListener('click', async () => {
    const pick = api.migrationInspectPick
    if (busy || !pick) return
    busy = true
    render()
    try {
      const res = parseApiResult(await pick())
      if (!res || res.cancelled) return
      const data = readTransferPreview(res.data?.data)
      if (!res.ok || res.data?.ok !== true || !data) {
        setMsg(migrationFailText(res, '导入检查失败。'), true)
      } else {
        statusToken += 1
        exportId = null
        importId = data.importId ?? null
        preview = data
        setMsg('检查完成，请确认要替换当前资料。')
        await load()
      }
    } catch { setMsg('导入检查失败。', true) } finally {
      busy = false
      render()
    }
  })

  onLocaleChange(() => {
    heading.textContent = t('companion.settings.tabTransfer')
    lead.textContent = t('companion.settings.transfer.lead')
    renderScopeNote()
    exportBtn.textContent = t('companion.settings.transfer.exportBtn')
    importBtn.textContent = t('companion.settings.transfer.importBtn')
    statusBtn.textContent = t('companion.settings.transfer.checkStatus')
    renderStatus()
    render()
  })
  render()
  return { load }
}

const SECTION_ID = /^[A-Za-z][A-Za-z0-9]*$/

export function mountCompanionStorage(pane: HTMLElement, api: CompanionSettingsApi): CompanionStorageHandle {
  function findNavButton(section: string): HTMLButtonElement | null {
    if (!SECTION_ID.test(section)) return null
    const dialog = pane.closest('dialog')
    const panel = dialog?.querySelector(`[data-panel="${section}"]`)
    if (!(panel instanceof HTMLElement) || panel.dataset.available !== 'true') return null
    const button = dialog?.querySelector(`nav button[data-setting="${section}"]`)
    return button instanceof HTMLButtonElement ? button : null
  }
  const storage = mountStorageSettings(
    pane,
    {
      async storage(input: StorageRequest): Promise<unknown> {
        if (input.action === 'scan') {
          const res = parseApiResult(await api.http(input.force ? 'storageRefresh' : 'storageRead'))
          if (!res?.ok || res.data?.ok !== true) {
            throw new Error(errorText(res, t('settings.storage.scanFailed')))
          }
          return res.data
        }
        if (input.action === 'cancel') {
          const res = parseApiResult(await api.http('storageAction', { action: 'cancel' }))
          return res?.ok && res.data?.ok === true ? res.data : null
        }
        if (input.action === 'clearCache') {
          const res = parseApiResult(await api.http('storageAction', { action: 'clearCache' }))
          if (!res?.ok || res.data?.ok !== true) {
            throw new Error(errorText(res, t('settings.storage.cleanFailed')))
          }
          return res.data
        }
        throw new Error(t('settings.storage.scanFailed'))
      },
    },
    section => findNavButton(section)?.click(),
    section => Boolean(findNavButton(section)),
  )
  return {
    load: () => storage.show(true),
    hide: () => storage.show(false),
  }
}
