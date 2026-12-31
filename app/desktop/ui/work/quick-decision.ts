export type JevMode = 'auto' | 'cpu' | 'gpu'
export type JevPhase = 'absent' | 'downloading' | 'verifying' | 'loading' | 'ready' | 'idle' | 'sleeping' | 'error'
export type QuickDecisionViewPhase = JevPhase | 'pending' | 'offline'

export interface QuickDecisionViewState {
  readonly phase: QuickDecisionViewPhase
  readonly installed?: boolean
  readonly enabled?: boolean
  readonly running?: boolean
  readonly allowed?: boolean
  readonly received?: number
  readonly total?: number
  readonly error?: string
  readonly parallelism?: number
  readonly mode?: JevMode
  readonly idleMinutes?: number
  readonly detecting?: boolean
  readonly gpu?: string | null
  readonly gpuBackend?: string
  readonly fallback?: boolean
  readonly maxTabs?: number
  readonly idleOptions?: readonly number[]
  readonly switching?: boolean
  readonly backend?: 'cpu' | 'gpu' | 'metal' | 'vulkan' | string | null
  readonly cancellable?: boolean
}

export type QuickDecisionAction = 'status' | 'install' | 'cancel' | 'enable' | 'disable' | 'configure'

export interface QuickDecisionRequestInput {
  readonly action: QuickDecisionAction
  readonly mode?: JevMode | string
  readonly idleMinutes?: number
  readonly parallelism?: number
}

export interface QuickDecisionHandle {
  show(visible: boolean): void
}

const STAGES: Readonly<Record<string, string>> = {
  downloading: '正在下载',
  verifying: '正在校验',
  loading: '正在加载',
}

const PHASE_LABELS: Readonly<Record<string, string>> = {
  pending: '正在读取…',
  offline: '状态未知',
  absent: '未安装',
  idle: '已安装 · 未启动',
  sleeping: '已休眠 · 按需唤醒',
}

const megabytes = (bytes: number): string => (bytes / 1_000_000).toFixed(1) + ' MB'

function errorMessage(reason: unknown): string {
  if (typeof reason === 'object' && reason !== null && 'message' in reason && typeof reason.message === 'string') {
    return reason.message
  }
  return ''
}

function queryRequired<T>(root: ParentNode, selector: string, check: (node: unknown) => node is T): T {
  const node = root.querySelector(selector)
  if (!check(node)) throw new Error(`Missing quick decision element: ${selector}`)
  return node
}

function isElement(node: unknown): node is HTMLElement {
  return typeof node === 'object' && node !== null && 'textContent' in node && 'hidden' in node
}

function isButton(node: unknown): node is HTMLButtonElement {
  return isElement(node) && 'disabled' in node && 'onclick' in node && 'classList' in node
}

function isCheckbox(node: unknown): node is HTMLInputElement {
  return isElement(node) && 'disabled' in node && 'checked' in node && 'onchange' in node
}

function isSelect(node: unknown): node is HTMLSelectElement {
  return isElement(node) && 'disabled' in node && 'options' in node && 'value' in node && 'add' in node && 'onchange' in node
}

function isProgress(node: unknown): node is HTMLProgressElement {
  return isElement(node) && 'max' in node && 'value' in node && 'position' in node && 'parentElement' in node && 'removeAttribute' in node
}

export function mountQuickDecision(
  pane: HTMLElement,
  request: (input: QuickDecisionRequestInput) => Promise<QuickDecisionViewState>,
): QuickDecisionHandle {
  const badge = queryRequired(pane, '.cf-pill', isElement)
  const button = queryRequired(pane, '.quick-row > button', isButton)
  const toggle = queryRequired(pane, 'input[type=checkbox]', isCheckbox)
  const modes = Array.from(pane.querySelectorAll('.quick-modes button')).filter(isButton)
  const idle = queryRequired(pane, '.quick-idle', isSelect)
  const hardware = queryRequired(pane, '.quick-hardware', isElement)
  const runtime = queryRequired(pane, '.quick-runtime', isElement)
  const fallback = queryRequired(pane, '.quick-fallback', isElement)
  const progress = queryRequired(pane, 'progress', isProgress)
  const detail = queryRequired(pane, '.quick-progress small', isElement)
  const error = queryRequired(pane, '.quick-error', isElement)
  const download = queryRequired(pane, '.quick-download', isElement)
  const downloadSize = queryRequired(download, 'span', isElement)
  const permission = queryRequired(pane, '.quick-permission', isElement)
  const routing = queryRequired(pane, '.quick-state', isElement)
  const parallelism = queryRequired(pane, '.quick-parallelism', isSelect)
  let timer: ReturnType<typeof setTimeout> | undefined
  let revision = 0
  let selected: JevMode | undefined

  function devices(state: QuickDecisionViewState, blocked: boolean): void {
    selected = state.mode
    const { gpu, detecting, backend, switching } = state
    const gpuApi = state.gpuBackend || 'GPU'
    hardware.textContent = detecting
      ? '正在检测显卡…'
      : gpu
        ? gpu + (selected === 'auto' ? ' · 自动优先使用 GPU' : ' · ' + gpuApi)
        : state.mode ? '未检测到可用的 ' + gpuApi + ' 显卡，自动模式将使用 CPU。' : ''
    runtime.textContent = 'Q8 量化' + (backend ? ' · ' + backend.toUpperCase() + ' 推理' : '')
    fallback.hidden = !switching && !(state.fallback && backend === 'cpu')
    fallback.textContent = switching ? '当前操作结束后切换设备。' : 'GPU 启动失败，已切换到 CPU。'
    for (const b of modes) {
      const mode = b.dataset.mode
      const active = mode === selected
      b.setAttribute('aria-pressed', String(active))
      b.classList.toggle('is-active', active)
      b.disabled = blocked || (mode === 'gpu' && !gpu)
      b.onclick = () => { if (mode && selected !== mode) void configure(mode) }
    }
    if (!idle.options.length && state.idleOptions) {
      for (const minutes of state.idleOptions) {
        idle.add(new Option(minutes ? minutes + ' 分钟' : '永不卸载', String(minutes)))
      }
    }
    if (state.idleMinutes != null && idle.value !== String(state.idleMinutes)) idle.value = String(state.idleMinutes)
    idle.disabled = blocked
    if (!parallelism.options.length && state.maxTabs) {
      for (let n = 1; n <= state.maxTabs; n++) {
        parallelism.add(new Option(n === 1 ? '1 · 串行' : String(n), String(n)))
      }
    }
    if (state.parallelism && parallelism.value !== String(state.parallelism)) parallelism.value = String(state.parallelism)
    parallelism.disabled = blocked
  }

  function showProgress({ phase, received = 0, total = 0 }: QuickDecisionViewState): void {
    const active = Object.hasOwn(STAGES, phase)
    if (progress.parentElement) progress.parentElement.hidden = !active
    if (!active) return
    if (phase === 'downloading' && total > 0) {
      progress.max = total
      progress.value = received
      detail.textContent = Math.floor(progress.position * 100) + '% · ' + megabytes(received) + ' / ' + megabytes(total)
    } else {
      progress.removeAttribute('value')
      detail.textContent = phase === 'downloading' ? '已下载 ' + megabytes(received) : ''
    }
  }

  function statusLabel(phase: QuickDecisionViewPhase, running: boolean, installed: boolean): string {
    const stage = Object.hasOwn(STAGES, phase) ? STAGES[phase] : undefined
    if (stage !== undefined) return stage
    if (phase === 'ready') return running ? '已安装 · 运行中' : '已安装 · 未启动'
    if (phase === 'error') return installed ? '已安装 · 异常' : '安装失败'
    return (Object.hasOwn(PHASE_LABELS, phase) ? PHASE_LABELS[phase] : undefined) ?? ''
  }

  function render(state: QuickDecisionViewState): void {
    const { phase, running = false, installed = false, enabled = false, allowed } = state
    const busy = Object.hasOwn(STAGES, phase)
    const offline = phase === 'offline'
    const retry = phase === 'error'
    const label = statusLabel(phase, running, installed)
    if (badge.textContent !== label) badge.textContent = label
    badge.className = 'cf-pill ' + (offline || retry ? 'is-danger' : busy ? 'is-accent' : running ? 'is-ok' : '')
    download.hidden = phase !== 'absent' && !(retry && !installed)
    if (!download.hidden) downloadSize.textContent = state.total ? '约 ' + Math.round(state.total / 1_000_000) + ' MB' : ''
    permission.hidden = allowed !== false
    error.hidden = !state.error
    error.textContent = state.error || ''
    const cancel = busy && Boolean(state.cancellable)
    button.hidden = !(offline || cancel || retry || phase === 'absent')
    button.disabled = !offline && !cancel && !allowed
    button.classList.toggle('is-primary', !cancel)
    button.classList.toggle('is-secondary', cancel)
    button.textContent = offline ? '刷新状态' : cancel ? '取消安装' : retry ? '重试' : '一键安装'
    button.onclick = () => { void send(offline ? 'status' : cancel ? 'cancel' : retry && installed ? 'enable' : 'install') }
    toggle.checked = Boolean(enabled)
    routing.textContent = offline || phase === 'pending' ? '' : enabled ? '已开启' : '已关闭'
    const canEnable = Boolean(allowed && installed && (phase === 'idle' || (phase === 'ready' && running)))
    toggle.disabled = !enabled && !canEnable
    showProgress(state)
    devices(state, busy || !allowed || Boolean(state.detecting))
    if (busy || running || enabled || state.detecting) {
      timer = setTimeout(() => { void send('status') }, busy || state.detecting ? 800 : 5000)
    }
  }

  // Late polls must not overwrite a newer action or restart polling after navigation.
  function configure(mode: string | undefined): Promise<void> {
    return send('configure', { mode, idleMinutes: Number(idle.value), parallelism: Number(parallelism.value) })
  }

  idle.onchange = () => { void configure(selected) }
  parallelism.onchange = () => { void configure(selected) }

  async function send(action: QuickDecisionAction, settings?: Omit<QuickDecisionRequestInput, 'action'>): Promise<void> {
    clearTimeout(timer)
    const ticket = ++revision
    if (action !== 'status') {
      button.disabled = toggle.disabled = idle.disabled = parallelism.disabled = true
      for (const b of modes) b.disabled = true
    }
    try {
      const status = await request({ action, ...settings })
      if (ticket === revision) render(status)
    } catch (reason) {
      if (ticket === revision) render({ phase: 'offline', error: errorMessage(reason) })
    }
  }

  toggle.onchange = () => { void send(toggle.checked ? 'enable' : 'disable') }

  return {
    show(visible) {
      clearTimeout(timer)
      revision++
      if (!visible) return
      render({ phase: 'pending' })
      void send('status')
    },
  }
}
