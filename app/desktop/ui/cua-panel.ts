// Unified desktop Cua settings view, mounted both in the companion document
// and in the work settings sheet. Must stay self-contained (serialized into
// standalone HTML via Function.prototype.toString) and never use innerHTML.
export type CuaRoutes = Readonly<Record<string, readonly string[]>>
export type CuaRequestFn = (operation: string, input?: unknown) => Promise<unknown>

interface CuaScopeConfig {
  enabled?: boolean
  disabledTools?: readonly string[]
}

interface CuaConfig {
  deliveryMode?: string
  codexPolicy?: string
  binaryPath?: string
  scopes?: Readonly<Record<string, CuaScopeConfig | undefined>>
}

interface CuaBinary {
  found: boolean
  path: string
  source: string
}

interface CuaDoctor {
  ok?: boolean
  installed?: boolean
  version?: string
  binaryPath?: string
  source?: string
  daemon?: string
  accessibility?: string
  screenRecording?: string
  error?: string
}

interface CuaTool {
  name: string
  description: string
  group: string
}

interface CuaToolGroup {
  id: string
  label: string
  tools?: readonly string[]
}

interface CuaState {
  loading: boolean
  busyAction: string
  scope: 'pet' | 'work'
  config: CuaConfig | null
  binary: CuaBinary | null
  doctor: CuaDoctor | null
  tools: CuaTool[] | null
  toolGroups: CuaToolGroup[]
  windows: boolean
  installCommand: string
  workActive: boolean
  companionActive: boolean
  notice: string
  error: string
}

interface CuaButtonOptions {
  kind?: string
  disabled?: boolean
}

interface CuaRowOptions {
  tag?: 'label' | 'div'
  cls?: string
}

type CuaAttrValue = string | number | boolean | null | undefined | EventListener
type CuaChild = Node | string | null | false | undefined

export function petCuaRequest(routes: CuaRoutes): CuaRequestFn {
  return async (operation: string, input?: unknown): Promise<unknown> => {
    const route = Object.hasOwn(routes, operation) ? routes[operation] : undefined
    if (!route || typeof route[0] !== 'string' || typeof route[1] !== 'string') return { ok: false, error: '无效的桌面操控操作' }
    const [method, path] = route
    const response = await fetch(path, {
      method,
      cache: 'no-store',
      ...(method !== 'GET' ? {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input ?? {}),
      } : {}),
    })
    return response.json()
  }
}

export function mountCuaPanel(root: HTMLElement, request: CuaRequestFn): () => void {
  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
  const str = (v: unknown): string => (typeof v === 'string' ? v : '')
  const errMsg = (err: unknown, fallback: string): string =>
    err instanceof Error && err.message ? err.message : fallback

  const readBinary = (raw: unknown): CuaBinary | null => {
    if (!isObj(raw)) return null
    return { found: Boolean(raw.found), path: str(raw.path), source: str(raw.source) }
  }

  const readScopeConfig = (raw: unknown): CuaScopeConfig => {
    if (!isObj(raw)) return { enabled: false, disabledTools: [] }
    const disabled = Array.isArray(raw.disabledTools)
      ? raw.disabledTools.filter((item): item is string => typeof item === 'string')
      : []
    return { enabled: Boolean(raw.enabled), disabledTools: disabled }
  }

  const readConfig = (raw: unknown): CuaConfig | null => {
    if (!isObj(raw)) return null
    const scopes: Record<string, CuaScopeConfig | undefined> = {}
    if (isObj(raw.scopes)) {
      for (const k in raw.scopes) {
        if (Object.hasOwn(raw.scopes, k)) scopes[k] = readScopeConfig(raw.scopes[k])
      }
    }
    return {
      deliveryMode: str(raw.deliveryMode),
      codexPolicy: str(raw.codexPolicy),
      binaryPath: str(raw.binaryPath),
      scopes,
    }
  }

  const readDoctor = (raw: unknown): CuaDoctor | null => {
    if (!isObj(raw)) return null
    return {
      ok: raw.ok === true,
      installed: Boolean(raw.installed),
      version: str(raw.version),
      binaryPath: str(raw.binaryPath),
      source: str(raw.source),
      daemon: str(raw.daemon),
      accessibility: str(raw.accessibility),
      screenRecording: str(raw.screenRecording),
      error: str(raw.error),
    }
  }

  const readToolGroups = (raw: unknown): CuaToolGroup[] => {
    if (!Array.isArray(raw)) return []
    const out: CuaToolGroup[] = []
    for (const item of raw) {
      if (!isObj(item) || typeof item.id !== 'string') continue
      const tools = Array.isArray(item.tools)
        ? item.tools.filter((name): name is string => typeof name === 'string')
        : []
      out.push({ id: item.id, label: str(item.label), tools })
    }
    return out
  }

  const readTools = (raw: unknown): CuaTool[] => {
    if (!Array.isArray(raw)) return []
    const out: CuaTool[] = []
    for (const item of raw) {
      if (!isObj(item) || typeof item.name !== 'string') continue
      out.push({ name: item.name, description: str(item.description), group: str(item.group) })
    }
    return out
  }

  const el = (
    tag: string,
    attrs: Record<string, CuaAttrValue> = {},
    children: CuaChild | CuaChild[] = [],
  ): HTMLElement => {
    const node = document.createElement(tag)
    for (const k in attrs) {
      if (!Object.hasOwn(attrs, k)) continue
      const v = attrs[k]
      if (v == null || v === false) continue
      if (k === 'class') node.className = String(v)
      else if (k === 'text') node.textContent = String(v)
      else if (k === 'onClick' && typeof v === 'function') node.addEventListener('click', v)
      else if (k === 'onChange' && typeof v === 'function') node.addEventListener('change', v)
      else if (k === 'hidden') node.hidden = Boolean(v)
      else if (k === 'disabled' && (node instanceof HTMLButtonElement || node instanceof HTMLInputElement || node instanceof HTMLSelectElement)) {
        node.disabled = Boolean(v)
      } else if (k === 'checked' && node instanceof HTMLInputElement) node.checked = Boolean(v)
      else if (typeof v !== 'function') node.setAttribute(k, String(v))
    }
    if (Array.isArray(children)) {
      for (const child of children) {
        if (child == null || child === false) continue
        node.append(typeof child === 'string' ? document.createTextNode(child) : child)
      }
    } else if (children != null && children !== false) {
      node.append(typeof children === 'string' ? document.createTextNode(children) : children)
    }
    return node
  }

  const state: CuaState = {
    loading: false,
    busyAction: '',
    scope: 'pet',
    config: null,
    binary: null,
    doctor: null,
    tools: null,
    toolGroups: [],
    windows: false,
    installCommand: '',
    workActive: false,
    companionActive: false,
    notice: '',
    error: '',
  }

  const button = (text: string, onClick: EventListener, options: CuaButtonOptions = {}): HTMLButtonElement => {
    const node = document.createElement('button')
    node.type = 'button'
    node.className = `cf-btn ${options.kind ?? 'is-ghost'} is-sm`
    node.textContent = text
    node.disabled = options.disabled ?? Boolean(state.busyAction)
    node.addEventListener('click', onClick)
    return node
  }

  const card = (title: string, sub: string, action: CuaChild, body: CuaChild): HTMLElement => el('section', { class: 'cua-card' }, [
    el('div', { class: 'cua-card-head' }, [
      el('div', {}, [el('h2', { text: title }), el('p', { class: 'cua-sub', text: sub })]),
      action,
    ]),
    body,
  ])

  const row = (title: string, desc: string, control: CuaChild, options: CuaRowOptions = {}): HTMLElement =>
    el(options.tag ?? 'label', { class: options.cls ?? 'cua-row' }, [
      el('span', {}, [el('strong', { text: title }), el('small', { text: desc })]),
      control,
    ])

  const makeSelect = (
    ariaLabel: string,
    options: [string, string][],
    value: string,
    onChange: (next: string) => void,
  ): HTMLSelectElement => {
    const select = document.createElement('select')
    select.disabled = Boolean(state.busyAction)
    select.setAttribute('aria-label', ariaLabel)
    for (const [optVal, optLabel] of options) {
      const opt = document.createElement('option')
      opt.value = optVal
      opt.textContent = optLabel
      select.append(opt)
    }
    select.value = value
    select.addEventListener('change', () => onChange(select.value))
    return select
  }

  function statusTone(kind: 'installed' | 'daemon' | 'perm', value: unknown): [string, string] {
    if (kind === 'installed') return value ? ['is-ok', '已安装'] : ['is-warn', '未安装']
    if (kind === 'daemon') {
      if (value === 'ready') return ['is-ok', '就绪']
      if (value === 'missing') return ['is-warn', '未就绪']
      return ['is-muted', '待检测']
    }
    if (value === 'granted') return ['is-ok', '已授权']
    if (value === 'denied') return ['is-warn', '未授权']
    return ['is-muted', '待检测']
  }

  function showStatus(message: string, isError = false): void {
    state.notice = isError ? '' : message
    state.error = isError ? message : ''
    render()
  }

  async function runAction(actionName: string, fn: () => Promise<void>): Promise<void> {
    if (state.busyAction) return
    state.busyAction = actionName
    state.error = ''
    render()
    try {
      await fn()
    } catch (err) {
      state.error = errMsg(err, '操作失败')
    } finally {
      state.busyAction = ''
      render()
    }
  }

  async function savePatch(patch: Record<string, unknown>, okMessage?: string): Promise<void> {
    await runAction('save', async () => {
      const res = await request('save', patch)
      if (!isObj(res) || !res.ok) {
        state.error = isObj(res) && str(res.error) ? str(res.error) : '保存失败'
        return
      }
      state.config = readConfig(res.config)
      const binary = readBinary(res.binary)
      if (binary) state.binary = binary
      state.notice = okMessage || '已保存配置'
    })
  }

  async function refresh(): Promise<void> {
    state.loading = true
    state.error = ''
    render()
    try {
      const res = await request('read', {})
      if (!isObj(res) || !res.ok) {
        state.error = isObj(res) && str(res.error) ? str(res.error) : '无法读取桌面操控配置'
        return
      }
      state.scope = res.scope === 'work' ? 'work' : 'pet'
      state.config = readConfig(res.config)
      state.binary = readBinary(res.binary)
      state.doctor = readDoctor(res.doctor)
      state.toolGroups = readToolGroups(res.toolGroups)
      state.windows = res.windows === true
      state.installCommand = str(res.installCommand)
      state.workActive = Boolean(res.workActive)
      state.companionActive = Boolean(res.companionActive)
    } catch (err) {
      state.error = errMsg(err, '无法连接桌面操控服务')
    } finally {
      state.loading = false
      render()
    }
  }

  async function runDoctor(): Promise<void> {
    await runAction('doctor', async () => {
      const res = await request('doctor', {})
      if (!isObj(res) || !res.ok) {
        state.error = isObj(res) && str(res.error) ? str(res.error) : '驱动检测失败'
        return
      }
      const doctor = readDoctor(res.doctor)
      state.doctor = doctor
      state.binary = {
        found: Boolean(doctor?.installed),
        path: doctor?.binaryPath || '',
        source: doctor?.source || 'none',
      }
      state.notice = doctor?.ok ? '驱动与核心权限已就绪' : (doctor?.error || '检测完成，请核对权限状态')
    })
  }

  async function runGrant(): Promise<void> {
    await runAction('grant', async () => {
      const res = await request('grant', {})
      if (!isObj(res) || !res.ok) {
        state.error = isObj(res) && str(res.error) ? str(res.error) : '无法启动权限授权引导'
        return
      }
      state.notice = state.windows
        ? '已启动权限引导，请在完成后重新检测。'
        : '已唤醒 CuaDriver.app 权限引导，授权完成后请点击「重新检测」'
    })
  }

  async function loadTools(): Promise<void> {
    await runAction('tools', async () => {
      const res = await request('tools', {})
      if (!isObj(res) || !res.ok) {
        state.error = isObj(res) && str(res.error) ? str(res.error) : '无法拉取工具列表'
        return
      }
      state.tools = readTools(res.tools)
      state.notice = `已加载 ${state.tools.length} 个桌面操控工具`
    })
  }

  function copyInstallCommand(): void {
    const cmd = state.installCommand
    if (!cmd) return
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(cmd).then(
        () => showStatus(state.windows ? '已复制官方安装脚本地址' : '已复制安装命令到剪贴板，请在终端执行'),
        () => showStatus(state.windows ? '复制失败，请手动复制地址' : '复制失败，请手动选中命令复制', true),
      )
    } else {
      showStatus(state.windows ? '当前环境不支持自动复制，请手动复制地址' : '当前环境不支持自动复制，请手动复制上方命令')
    }
  }

  function renderStatusGrid(): HTMLElement {
    const installed = state.doctor ? Boolean(state.doctor.installed) : Boolean(state.binary?.found)
    const version = state.doctor?.version ? `v${state.doctor.version}` : (installed ? '已检测到' : '未安装')
    const [cliTone] = statusTone('installed', installed)
    const [daemonTone, daemonLabel] = statusTone('daemon', state.doctor?.daemon)
    const [axTone, axLabel] = statusTone('perm', state.doctor?.accessibility)
    const [srTone, srLabel] = statusTone('perm', state.doctor?.screenRecording)

    const items: [string, string, string][] = [
      ['cua-driver CLI', version, cliTone],
      [state.windows ? 'Cua 驱动' : 'CuaDriver.app', daemonLabel, daemonTone],
      ['辅助功能', axLabel, axTone],
      ['录屏权限', srLabel, srTone],
    ]
    return el('div', { class: 'cua-status-grid' }, items.map(([label, value, tone]) =>
      el('div', { class: 'cua-stat' }, [
        el('span', { class: 'cua-stat-label', text: label }),
        el('span', { class: 'cua-stat-value' }, [
          el('span', { class: 'cua-dot ' + tone, 'aria-hidden': 'true' }),
          el('strong', { text: value }),
        ]),
      ]),
    ))
  }

  function renderToolsSection(): HTMLElement | null {
    const config = state.config
    if (!config) return null
    const scopeConfig = config.scopes?.[state.scope] ?? { enabled: false, disabledTools: [] }
    const disabledList = scopeConfig.disabledTools ?? []
    const disabledSet = new Set(disabledList)

    let sourceTools: CuaTool[]
    if (Array.isArray(state.tools) && state.tools.length) {
      sourceTools = state.tools
    } else {
      sourceTools = []
      for (const group of state.toolGroups) {
        for (const name of group.tools ?? []) {
          sourceTools.push({ name, description: '', group: group.id })
        }
      }
    }

    const byGroup = new Map<string, { label: string; items: CuaTool[] }>()
    for (const g of state.toolGroups) byGroup.set(g.id, { label: g.label, items: [] })
    for (const tool of sourceTools) {
      const gid = byGroup.has(tool.group) ? tool.group : 'interaction'
      let bucket = byGroup.get(gid)
      if (!bucket) {
        bucket = { label: '其他操作', items: [] }
        byGroup.set(gid, bucket)
      }
      bucket.items.push(tool)
    }

    const groupsEl: HTMLElement[] = []
    for (const group of byGroup.values()) {
      if (!group.items.length) continue
      const listEl = document.createElement('div')
      listEl.className = 'cua-tool-list'
      for (const tool of group.items) {
        const enabled = !disabledSet.has(tool.name)
        const box = document.createElement('input')
        box.type = 'checkbox'
        box.checked = enabled
        box.disabled = Boolean(state.busyAction)
        box.setAttribute('aria-label', `启用工具 ${tool.name}`)
        box.addEventListener('change', () => {
          const next = new Set(disabledList)
          if (box.checked) next.delete(tool.name)
          else next.add(tool.name)
          void savePatch({
            scopes: { [state.scope]: { disabledTools: [...next] } },
          }, box.checked ? `已启用 ${tool.name}` : `已停用 ${tool.name}`)
        })
        const meta = document.createElement('span')
        meta.className = 'cua-tool-meta'
        const code = document.createElement('code')
        code.textContent = tool.name
        meta.append(code)
        if (tool.description) {
          const desc = document.createElement('small')
          desc.textContent = tool.description
          meta.append(desc)
        }
        const item = document.createElement('label')
        item.className = enabled ? 'cua-tool-item' : 'cua-tool-item is-off'
        item.append(box, meta)
        listEl.append(item)
      }
      const groupWrap = document.createElement('div')
      groupWrap.className = 'cua-tool-group'
      const groupTitle = document.createElement('div')
      groupTitle.className = 'cua-tool-group-title'
      groupTitle.textContent = group.label
      groupWrap.append(groupTitle, listEl)
      groupsEl.push(groupWrap)
    }

    return card(
      state.scope === 'work' ? '工作台可用工具' : '陪伴端可用工具',
      state.tools
        ? `已从本机 cua-driver 拉取 ${state.tools.length} 个工具，可按需关闭高风险项。`
        : '默认列出常见工具；安装驱动后可点击「加载工具列表」同步实际工具。',
      button(state.busyAction === 'tools' ? '拉取中…' : '加载工具列表', () => { void loadTools() }, {
        disabled: Boolean(state.busyAction) || !(state.doctor?.installed || state.binary?.found),
      }),
      el('div', { class: 'cua-tool-groups' }, groupsEl),
    )
  }

  function render(): void {
    root.textContent = ''
    const wrap = el('div', { class: 'cua-panel' })

    wrap.append(el('header', { class: 'cua-head' }, [
      el('div', {}, [
        el('h1', { text: '桌面操控（Cua）' }),
        el('p', {
          class: 'cua-sub',
          text: state.windows
            ? '通过本机 Cua 驱动操控 Windows 桌面。请仅向可信的智能体授权。'
            : '通过本机签名守护进程 CuaDriver.app 与 macOS 无障碍树安全操控桌面应用，默认后台投递不抢光标。',
        }),
      ]),
      el('span', {
        class: 'cf-pill ' + (state.scope === 'work' ? 'is-ok' : ''),
        text: state.scope === 'work' ? '工作台作用域' : '陪伴端作用域',
      }),
    ]))

    if (state.error) {
      wrap.append(el('div', { class: 'cua-banner is-error', role: 'alert', text: state.error }))
    } else if (state.notice) {
      wrap.append(el('div', { class: 'cua-banner is-ok', role: 'status', text: state.notice }))
    }

    if (state.loading && !state.config) {
      wrap.append(el('div', { class: 'cua-card cua-loading', text: '正在加载桌面操控状态…' }))
      root.append(wrap)
      return
    }

    const installed = state.doctor ? Boolean(state.doctor.installed) : Boolean(state.binary?.found)
    const driverCard = card(
      '本机驱动与权限状态',
      state.binary?.path
        ? `当前路径：${state.binary.path}`
        : state.windows
          ? '未检测到本机 cua-driver.exe。安装后请重新检测，或指定驱动路径。'
          : '未检测到本机 cua-driver，请按下方命令安装。',
      el('div', { class: 'cua-actions' }, [
        button(state.busyAction === 'doctor' ? '检测中…' : '重新检测', () => { void runDoctor() }),
        button(state.busyAction === 'grant' ? '唤醒中…' : '权限授权引导', () => { void runGrant() }, {
          kind: 'is-primary',
          disabled: Boolean(state.busyAction) || !installed,
        }),
      ]),
      renderStatusGrid(),
    )

    if (state.installCommand) {
      driverCard.append(el('div', { class: 'cua-install' }, [
        el('div', { class: 'cua-install-head' }, [
          el('span', { text: state.windows ? '官方安装脚本地址' : installed ? '官方安装 / 更新命令' : '官方安装命令（需在终端运行，大肥鱼不静默安装）' }),
          button(state.windows ? '复制地址' : '复制命令', copyInstallCommand, { disabled: false }),
        ]),
        el('code', { class: 'cua-cmd', text: state.installCommand }),
      ]))
    }
    wrap.append(driverCard)

    if (state.config) {
      const scopeConfig = state.config.scopes?.[state.scope] ?? { enabled: false, disabledTools: [] }
      const scopeToggle = document.createElement('input')
      scopeToggle.type = 'checkbox'
      scopeToggle.setAttribute('role', 'switch')
      scopeToggle.checked = Boolean(scopeConfig.enabled)
      scopeToggle.disabled = Boolean(state.busyAction)
      scopeToggle.setAttribute('aria-label', state.scope === 'work' ? '在工作台启用桌面操控' : '在陪伴对话启用桌面操控')
      scopeToggle.addEventListener('change', () => {
        void savePatch({
          scopes: { [state.scope]: { enabled: scopeToggle.checked } },
        }, scopeToggle.checked ? '已开启当前端桌面操控' : '已关闭当前端桌面操控')
      })

      const deliverySelect = makeSelect(
        '默认操控模式',
        [
          ['background', '后台无感模式（不抢光标，推荐）'],
          ['foreground', '允许前台激活窗口'],
        ],
        state.config.deliveryMode || 'background',
        value => { void savePatch({ deliveryMode: value }, '已更新默认操控模式') },
      )

      const rows: HTMLElement[] = [
        row(
          state.scope === 'work' ? '允许工作台 CLI 使用桌面操控' : '允许大肥鱼陪伴对话使用桌面操控',
          state.scope === 'work'
            ? '为工作台内的执行器注入受控 chonkyfish_cua 桥接；与陪伴端开关相互独立。'
            : '向陪伴对话注册 cua__* 工具，优先读取无障碍树并自动剥离超大截图字节。',
          scopeToggle,
        ),
        row('默认操控模式', '后台模式通过无障碍与后台投递交互，避免抢夺光标或打断桌宠。', deliverySelect),
      ]

      if (state.scope === 'work') {
        const codexSelect = makeSelect(
          'Codex 原生 Computer Use 冲突策略',
          [
            ['auto', 'Codex 已有原生 Computer Use 时自动让位（默认）'],
            ['prefer_cua', '始终注入 Cua（用于后台无焦点操控）'],
          ],
          state.config.codexPolicy || 'auto',
          value => { void savePatch({ codexPolicy: value }, '已更新 Codex 防冲突策略') },
        )
        rows.push(row('Codex 防冲突策略', '避免 Codex 同时看到原生 Computer Use 与 Cua 两套桌面工具。', codexSelect))
      }

      const pathInput = document.createElement('input')
      pathInput.type = 'text'
      pathInput.className = 'cua-input'
      pathInput.placeholder = state.windows
        ? '留空自动探测，或填写 cua-driver.exe 的完整路径'
        : '留空自动探测（如 /opt/homebrew/bin/cua-driver）'
      pathInput.value = state.config.binaryPath || ''
      pathInput.setAttribute('value', pathInput.value)
      pathInput.disabled = Boolean(state.busyAction)
      pathInput.setAttribute('aria-label', '自定义 cua-driver 路径')
      rows.push(row(
        '自定义驱动路径（可选）',
        '仅支持可执行文件的绝对路径；留空时自动搜索 PATH 与常见安装目录。',
        el('div', { class: 'cua-path-bar' }, [
          pathInput,
          button('保存路径', () => { void savePatch({ binaryPath: pathInput.value.trim() }, '已更新驱动路径') }),
        ]),
        { tag: 'div', cls: 'cua-row cua-row-stack' },
      ))

      wrap.append(card(
        '作用域与运行策略',
        '当前后端：cua-driver（本机桌面）；隔离虚拟机沙箱（cua-sandbox）规划在二期接入。',
        null,
        el('div', { class: 'cua-rows' }, rows),
      ))

      const toolsSection = renderToolsSection()
      if (toolsSection) wrap.append(toolsSection)
    }

    root.append(wrap)
  }

  return () => {
    void refresh()
  }
}
