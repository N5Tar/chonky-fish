// A single desktop settings view, mounted both in the companion document and
// in the work settings sheet. The host binds the surface, never the editor.
// Must stay self-contained (serialized via Function.prototype.toString).
export type McpRoutes = Readonly<Record<string, readonly string[]>>
export type McpRequestFn = (operation: string, input?: unknown) => Promise<unknown>

interface McpServerRow {
  id: string
  name: string
  transport: string
  enabled: boolean
  google: boolean
  shared: boolean
  command: string
  url: string
  address: string
  args: string[]
  secretKeys: string[]
  disabledTools: string[]
  disabledSet: Set<string>
}

interface McpToolRow {
  name: string
  description: string
}

interface McpGoogleState {
  clientId: string
  hasSecret: boolean
  signedIn: string[]
}

interface McpPresetRow {
  id: string
  name: string
}

interface McpNativeRow {
  name: string
  provider: string
  enabled: boolean
}

interface McpPanelState {
  scope: string
  servers: McpServerRow[]
  google: McpGoogleState
  presets: McpPresetRow[]
  native: McpNativeRow[]
}

type SvgElementSpec = [string, Record<string, string>, string?]
type SvgLogoSpec = [string, SvgElementSpec[]]

export function petMcpRequest(routes: McpRoutes): McpRequestFn {
  return async (operation: string, input?: unknown): Promise<unknown> => {
    const route = Object.hasOwn(routes, operation) ? routes[operation] : undefined
    if (!route || typeof route[0] !== 'string' || typeof route[1] !== 'string') return { ok: false, error: '无效的 MCP 操作' }
    const [method, path] = route
    const response = await fetch(path, {
      method,
      cache: 'no-store',
      ...(method !== 'GET' ? {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      } : {}),
    })
    return response.json()
  }
}

export function mountMcpPanel(root: HTMLElement, request: McpRequestFn): () => Promise<void> {
  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
  const str = (v: unknown): string => (typeof v === 'string' ? v : '')
  const strArr = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((item): item is string => typeof item === 'string') : []

  const readState = (raw: Record<string, unknown>): McpPanelState => {
    const servers: McpServerRow[] = []
    if (Array.isArray(raw.servers)) {
      for (const item of raw.servers) {
        if (!isObj(item) || typeof item.id !== 'string') continue
        const url = str(item.url)
        const command = str(item.command)
        let address = command
        if (url) {
          try {
            const parsed = new URL(url)
            address = parsed.host + parsed.pathname
          } catch {
            address = url
          }
        }
        const disabledTools = strArr(item.disabledTools)
        servers.push({
          id: item.id,
          name: str(item.name),
          transport: str(item.transport),
          enabled: Boolean(item.enabled),
          google: Boolean(item.google),
          shared: Boolean(item.shared),
          command,
          url,
          address,
          args: strArr(item.args),
          secretKeys: strArr(item.secretKeys),
          disabledTools,
          disabledSet: new Set(disabledTools),
        })
      }
    }
    const rawGoogle = isObj(raw.google) ? raw.google : {}
    const presets: McpPresetRow[] = []
    if (Array.isArray(raw.presets)) {
      for (const item of raw.presets) {
        if (!isObj(item) || typeof item.id !== 'string') continue
        presets.push({ id: item.id, name: str(item.name) })
      }
    }
    const native: McpNativeRow[] = []
    if (Array.isArray(raw.native)) {
      for (const item of raw.native) {
        if (!isObj(item)) continue
        native.push({ name: str(item.name), provider: str(item.provider), enabled: Boolean(item.enabled) })
      }
    }
    return {
      scope: str(raw.scope),
      servers,
      google: {
        clientId: str(rawGoogle.clientId),
        hasSecret: Boolean(rawGoogle.hasSecret),
        signedIn: strArr(rawGoogle.signedIn),
      },
      presets,
      native,
    }
  }

  const readTools = (raw: unknown): McpToolRow[] => {
    if (!Array.isArray(raw)) return []
    const out: McpToolRow[] = []
    for (const item of raw) {
      if (!isObj(item) || typeof item.name !== 'string') continue
      out.push({ name: item.name, description: str(item.description) })
    }
    return out
  }

  const SVG_NS = 'http://www.w3.org/2000/svg'
  const GOOGLE_LOGOS: Record<string, SvgLogoSpec | undefined> = {
    google: ['0 0 24 24', [
      ['path', { fill: '#4285F4', d: 'M21.8 12.23c0-.68-.06-1.36-.18-2.02H12v3.83h5.5a4.7 4.7 0 0 1-2.04 3.09v2.56h3.3c1.93-1.78 3.04-4.4 3.04-7.46Z' }],
      ['path', { fill: '#34A853', d: 'M12 22c2.76 0 5.08-.91 6.77-2.47l-3.3-2.56c-.92.62-2.09.98-3.47.98-2.66 0-4.92-1.8-5.73-4.22H2.86v2.64A10.22 10.22 0 0 0 12 22Z' }],
      ['path', { fill: '#FBBC05', d: 'M6.27 13.73a6.14 6.14 0 0 1 0-3.46V7.63H2.86a10.23 10.23 0 0 0 0 8.74l3.41-2.64Z' }],
      ['path', { fill: '#EA4335', d: 'M12 6.05c1.5 0 2.85.52 3.91 1.53l2.93-2.93C17.07 3 14.76 2 12 2A10.22 10.22 0 0 0 2.86 7.63l3.41 2.64C7.08 7.85 9.34 6.05 12 6.05Z' }],
    ]],
    'google-gmail': ['0 0 24 24', [
      ['path', { fill: '#4285F4', d: 'M3 18.2V9.8l4 3v6.7H4.3A1.3 1.3 0 0 1 3 18.2Z' }],
      ['path', { fill: '#34A853', d: 'M17 19.5v-6.7l4-3v8.4a1.3 1.3 0 0 1-1.3 1.3H17Z' }],
      ['path', { fill: '#FBBC04', d: 'M17 7.1v5.7l4-3V7.3a2 2 0 0 0-3.2-1.6L17 7.1Z' }],
      ['path', { fill: '#EA4335', d: 'M7 12.8V7.1l5 3.75 5-3.75v5.7L12 16.55 7 12.8Z' }],
      ['path', { fill: '#C5221F', d: 'M3 7.3v2.5l4 3V7.1l-.8-.6A2 2 0 0 0 3 7.3Z' }],
    ]],
    'google-drive': ['0 0 87.3 78', [
      ['path', { fill: '#0066DA', d: 'm6.6 66.85 3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8H0c0 1.55.4 3.1 1.2 4.5l5.4 9.35Z' }],
      ['path', { fill: '#00AC47', d: 'M43.65 25 29.9 1.2c-1.35.8-2.5 1.9-3.3 3.3L1.2 48.5A9.06 9.06 0 0 0 0 53h27.5L43.65 25Z' }],
      ['path', { fill: '#EA4335', d: 'M73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5H59.8l5.85 11.5 7.9 12.3Z' }],
      ['path', { fill: '#00832D', d: 'M43.65 25 57.4 1.2C56.05.4 54.5 0 52.9 0H34.4c-1.6 0-3.15.45-4.5 1.2L43.65 25Z' }],
      ['path', { fill: '#2684FC', d: 'M59.8 53H27.5L13.75 76.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2L59.8 53Z' }],
      ['path', { fill: '#FFBA00', d: 'M73.4 26.5 60.7 4.5c-.8-1.4-1.95-2.5-3.3-3.3L43.65 25 59.8 53h27.45c0-1.55-.4-3.1-1.2-4.5L73.4 26.5Z' }],
    ]],
    'google-docs': ['0 0 24 24', [
      ['path', { fill: '#4285F4', d: 'M14.5 2H6.5A1.5 1.5 0 0 0 5 3.5v17A1.5 1.5 0 0 0 6.5 22h11a1.5 1.5 0 0 0 1.5-1.5V6.5L14.5 2Z' }],
      ['path', { fill: '#1967D2', d: 'M14.5 2v4.5H19L14.5 2Z' }],
      ['path', { fill: '#ffffff', d: 'M8 11.2h8v1.4H8v-1.4Zm0 3h8v1.4H8v-1.4Zm0 3h5.2v1.4H8v-1.4Z' }],
    ]],
    'google-sheets': ['0 0 24 24', [
      ['path', { fill: '#0F9D58', d: 'M14.5 2H6.5A1.5 1.5 0 0 0 5 3.5v17A1.5 1.5 0 0 0 6.5 22h11a1.5 1.5 0 0 0 1.5-1.5V6.5L14.5 2Z' }],
      ['path', { fill: '#137333', d: 'M14.5 2v4.5H19L14.5 2Z' }],
      ['path', { fill: '#ffffff', d: 'M8 11v7h8v-7H8Zm3.3 5.6H9.4v-1.5h1.9v1.5Zm0-2.6H9.4v-1.6h1.9V14Zm3.3 2.6h-2v-1.5h2v1.5Zm0-2.6h-2v-1.6h2V14Z' }],
    ]],
    'google-slides': ['0 0 24 24', [
      ['path', { fill: '#F4B400', d: 'M14.5 2H6.5A1.5 1.5 0 0 0 5 3.5v17A1.5 1.5 0 0 0 6.5 22h11a1.5 1.5 0 0 0 1.5-1.5V6.5L14.5 2Z' }],
      ['path', { fill: '#E37400', d: 'M14.5 2v4.5H19L14.5 2Z' }],
      ['path', { fill: '#ffffff', d: 'M7.8 11.2h8.4v6.6H7.8v-6.6Zm1.4 1.4v3.8h5.6v-3.8H9.2Z' }],
    ]],
    'google-calendar': ['0 0 24 24', [
      ['path', { fill: '#4285F4', d: 'M17.5 3h-11A3.5 3.5 0 0 0 3 6.5v11h4.5V7.5h10V3Z' }],
      ['path', { fill: '#1967D2', d: 'M17.5 3v4.5H21V6.5A3.5 3.5 0 0 0 17.5 3Z' }],
      ['path', { fill: '#FBBC04', d: 'M17.5 7.5H21v10h-3.5v-10Z' }],
      ['path', { fill: '#34A853', d: 'M7.5 17.5h10V21H6.5A3.5 3.5 0 0 1 3 17.5h4.5Z' }],
      ['path', { fill: '#188038', d: 'M3 17.5h4.5V21A3.5 3.5 0 0 1 3 17.5Z' }],
      ['path', { fill: '#EA4335', d: 'M17.5 21v-3.5H21L17.5 21Z' }],
      ['rect', { x: '7.5', y: '7.5', width: '10', height: '10', fill: '#ffffff' }],
      ['text', { x: '12.5', y: '15.2', 'text-anchor': 'middle', fill: '#1A73E8', 'font-family': '-apple-system,SF Pro Display,sans-serif', 'font-size': '7.4', 'font-weight': '700' }, '31'],
    ]],
    'google-chat': ['0 0 24 24', [
      ['path', { fill: '#00832D', d: 'M17.5 7.5H9.2a1.7 1.7 0 0 0-1.7 1.7v5.3h8.3a1.7 1.7 0 0 0 1.7-1.7V7.5Z' }],
      ['path', { fill: '#00AC47', d: 'M19.3 7.5h-1.8v5.3a1.7 1.7 0 0 1-1.7 1.7H7.5v2.3c0 .9.8 1.7 1.7 1.7h7.3l3.7 3.3a.5.5 0 0 0 .8-.4V9.2c0-.9-.8-1.7-1.7-1.7Z' }],
      ['path', { fill: '#5BB974', d: 'M15.8 3H4.7A1.7 1.7 0 0 0 3 4.7v11.7a.5.5 0 0 0 .8.4l3.7-2.3h8.3a1.7 1.7 0 0 0 1.7-1.7V4.7A1.7 1.7 0 0 0 15.8 3Z' }],
      ['path', { fill: '#00832D', d: 'M15.8 7.5H7.5v7h8.3a1.7 1.7 0 0 0 1.7-1.7V9.2a1.7 1.7 0 0 0-1.7-1.7Z', opacity: '.22' }],
    ]],
    'google-tasks': ['0 0 24 24', [
      ['circle', { cx: '12', cy: '12', r: '9.5', fill: '#4285F4' }],
      ['path', { fill: 'none', stroke: '#ffffff', 'stroke-width': '2.4', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', d: 'M7.6 12.4 10.6 15.4 19.6 6.4' }],
      ['path', { fill: 'none', stroke: '#FBBC04', 'stroke-width': '2.4', 'stroke-linecap': 'round', d: 'M16.2 9.8 19.6 6.4' }],
    ]],
    'google-people': ['0 0 24 24', [
      ['circle', { cx: '12', cy: '12', r: '9.5', fill: '#1A73E8' }],
      ['path', { fill: '#669DF6', d: 'M12 2.5a9.5 9.5 0 0 1 8.4 5.1A9.5 9.5 0 0 0 12 4.8a9.5 9.5 0 0 0-8.4 2.8A9.5 9.5 0 0 1 12 2.5Z' }],
      ['circle', { cx: '12', cy: '9.4', r: '3.1', fill: '#ffffff' }],
      ['path', { fill: '#ffffff', d: 'M12 13.7c-3.1 0-5.7 1.6-6.2 3.8a9.5 9.5 0 0 0 12.4 0c-.5-2.2-3.1-3.8-6.2-3.8Z' }],
    ]],
    'google-maps': ['0 0 24 24', [
      ['path', { fill: '#EA4335', d: 'M12 2.5a6.8 6.8 0 0 0-5.7 3.1l3.2 2.7A3 3 0 0 1 12 6.3V2.5Z' }],
      ['path', { fill: '#4285F4', d: 'M12 2.5v3.8a3 3 0 0 1 2.9 3.6l3.4 2.8a6.8 6.8 0 0 0 .5-3.4A6.8 6.8 0 0 0 12 2.5Z' }],
      ['path', { fill: '#FBBC04', d: 'M6.3 5.6a6.8 6.8 0 0 0-.2 7.2l3.4-2.8a3 3 0 0 1 0-1.7L6.3 5.6Z' }],
      ['path', { fill: '#34A853', d: 'M14.9 9.9a3 3 0 0 1-5.4.1l-3.4 2.8c1.5 2.4 4.1 4.6 5.4 8.3.2.5.8.5 1 0 1.1-3.3 3.3-5.4 5.8-8.4l-3.4-2.8Z' }],
      ['circle', { cx: '12', cy: '9.3', r: '2.6', fill: '#ffffff' }],
    ]],
  }

  function brandLogo(id: string): SVGSVGElement | null {
    const spec = Object.hasOwn(GOOGLE_LOGOS, id) ? GOOGLE_LOGOS[id] : undefined
    if (!spec) return null
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('class', 'mc-brand-svg')
    svg.setAttribute('viewBox', spec[0])
    svg.setAttribute('aria-hidden', 'true')
    svg.setAttribute('data-logo', id)
    for (const [tag, attrs, text] of spec[1]) {
      const node = document.createElementNS(SVG_NS, tag)
      for (const k in attrs) {
        if (Object.hasOwn(attrs, k)) node.setAttribute(k, attrs[k])
      }
      if (text) node.textContent = text
      svg.append(node)
    }
    return svg
  }

  const el = (tag: string, cls = '', text = ''): HTMLElement => {
    const node = document.createElement(tag)
    node.className = cls
    node.textContent = text
    return node
  }

  const box = el('div', 'mc-panel')
  const top = el('div', 'mc-bar')
  const editor = el('div')
  const note = el('div', 'mc-note')
  const content = el('div')
  note.setAttribute('role', 'status')
  box.append(top, note, editor, content)
  root.replaceChildren(box)

  let state: McpPanelState = { scope: '', servers: [], google: { clientId: '', hasSecret: false, signedIn: [] }, presets: [], native: [] }
  let busy = false
  let expanded: string | null = null
  let removing: string | null = null
  const tools = new Map<string, McpToolRow[]>()
  const renderedRows = new Map<string, HTMLElement>()
  const renderedToolGroups = new Map<string, HTMLElement>()

  const button = (name: string, runFn: () => unknown, kind = ''): HTMLButtonElement => {
    const b = document.createElement('button')
    b.className = kind ? 'mc-btn ' + kind : 'mc-btn'
    b.textContent = name
    b.type = 'button'
    b.onclick = () => { if (!busy) runFn() }
    return b
  }

  function toggle(name: string, checked: boolean, fn: (next: boolean) => unknown): HTMLButtonElement {
    const b = button('', () => fn(!checked), 'mc-toggle')
    b.setAttribute('role', 'switch')
    b.setAttribute('aria-label', name)
    b.setAttribute('aria-checked', String(checked))
    return b
  }

  function alert(text: string, error = false): void {
    note.classList.toggle('mc-error', error)
    note.textContent = text
    if (error) note.scrollIntoView({ block: 'nearest' })
  }

  async function send(action: string, input: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const data = await request(action, input)
    if (!isObj(data) || !data.ok) {
      const reason = isObj(data) ? (str(data.reason) || str(data.error)) : ''
      throw new Error(reason || '操作失败，请重试')
    }
    return data
  }

  async function run(callback: () => Promise<void>, pending = ''): Promise<void> {
    if (busy) return
    busy = true
    box.setAttribute('aria-busy', 'true')
    alert(pending)
    try { await callback() } catch (error) {
      alert(error instanceof Error ? (error.message || String(error)) : String(error), true)
    } finally {
      busy = false
      box.removeAttribute('aria-busy')
    }
  }

  async function load(): Promise<void> {
    // 刷新或变更可能已重置工具和展开项。读取失败时也不能再复用旧行。
    renderedRows.clear()
    renderedToolGroups.clear()
    state = readState(await send('read'))
    removing = null
    render()
  }

  function refresh(): Promise<void> {
    return run(async () => {
      tools.clear()
      expanded = null
      editor.replaceChildren()
      await load()
      alert('')
    }, '正在读取服务…')
  }

  function change(input: Record<string, unknown>, action = 'change'): Promise<void> {
    return run(async () => {
      await send(action, input)
      if (input.action !== 'tool') {
        if (typeof input.id === 'string') tools.delete(input.id)
        expanded = null
      }
      editor.replaceChildren()
      await load()
      alert(action === 'login' ? '已连接 Google 服务' : '')
    }, action === 'login' ? '请在浏览器中完成 Google 登录…' : '正在保存…')
  }

  function probe(row: McpServerRow): Promise<void> {
    return run(async () => {
      const data = await send('tools', { id: row.id })
      tools.set(row.id, readTools(data.tools))
      renderedToolGroups.delete(row.id)
      if (expanded) renderedRows.delete(expanded)
      expanded = row.id
      renderedRows.delete(row.id)
      render()
      alert('')
    }, '正在连接 ' + row.name + '…')
  }

  function edit(kind: string, row?: McpServerRow): void {
    const form = document.createElement('form')
    form.className = 'mc-editor'
    const fields = el('div', 'mc-fields')
    const bar = el('div', 'mc-actions')
    const add = !row && kind !== 'import'
    if (add) {
      const selector = el('div', 'mc-selector')
      const tabs: [string, string][] = [['stdio', '本机命令'], ['http', 'HTTP'], ['google', 'Google']]
      for (const [id, name] of tabs) {
        const b = button('', () => edit(id), id === 'google' ? 'mc-google-tab' : '')
        if (id === 'google') {
          const logo = brandLogo('google')
          if (logo) b.append(logo)
        }
        b.append(el('span', '', name))
        b.setAttribute('aria-pressed', String(id === kind))
        selector.append(b)
      }
      form.append(selector)
    } else form.append(el('strong', '', kind === 'import' ? '导入 MCP 配置' : '编辑服务'))
    form.append(fields, bar)

    function inputField(label: string, value = '', placeholder = ''): HTMLInputElement {
      const wrap = el('label', '', label)
      const node = document.createElement('input')
      node.value = value
      node.placeholder = placeholder
      node.spellcheck = false
      node.autocomplete = 'off'
      wrap.append(node)
      fields.append(wrap)
      return node
    }

    function areaField(label: string, value = '', placeholder = '', rows = 2): HTMLTextAreaElement {
      const wrap = el('label', '', label)
      const node = document.createElement('textarea')
      node.rows = rows
      node.value = value
      node.placeholder = placeholder
      node.spellcheck = false
      node.autocomplete = 'off'
      wrap.append(node)
      fields.append(wrap)
      return node
    }

    const hint = (text: string): void => { fields.append(el('small', '', text)) }
    let submit: () => unknown
    let text = '保存'

    if (kind === 'import') {
      const json = areaField('JSON', '', '{"mcpServers":{"示例":{"command":"node","args":["/path/server.js"]}}}', 7)
      hint('导入后会在当前界面启用。请先确认每条命令和参数可信。')
      text = '导入并启用'
      submit = () => change({ action: 'import', config: JSON.parse(json.value) })
    } else if (kind === 'google') {
      const head = el('div', 'mc-google-head')
      const badge = el('span', 'mc-icon is-brand')
      badge.setAttribute('aria-hidden', 'true')
      const gLogo = brandLogo('google')
      if (gLogo) badge.append(gLogo)
      const copy = el('div', 'mc-meta')
      copy.append(el('strong', '', 'Google Workspace MCP'), el('small', '', '保存 OAuth 桌面客户端后，点击下方服务完成账号授权。'))
      head.append(badge, copy)
      fields.append(head)
      const id = inputField('Google OAuth 客户端 ID', state.google.clientId, 'xxxx.apps.googleusercontent.com')
      const secret = inputField('客户端密钥', '', state.google.hasSecret ? '已保存，留空不变' : '')
      secret.type = 'password'
      const services = el('div', 'mc-google-grid')
      const signedInSet = new Set(state.google.signedIn)
      for (const preset of state.presets) {
        const linked = signedInSet.has(preset.id)
        const b = button('', () => change({ id: preset.id }, 'login'), 'mc-google-svc' + (linked ? ' is-linked' : ''))
        const mark = el('span', 'mc-svc-mark')
        mark.setAttribute('aria-hidden', 'true')
        const svcLogo = brandLogo(preset.id) || brandLogo('google')
        if (svcLogo) mark.append(svcLogo)
        const name = el('span', 'mc-svc-name', preset.name)
        b.append(mark, name)
        if (linked) b.append(el('span', 'mc-svc-state', '✓'))
        b.disabled = !state.google.hasSecret || linked
        services.append(b)
      }
      fields.append(services)
      text = '保存客户端'
      submit = () => run(async () => {
        await send('google', { clientId: id.value.trim(), clientSecret: secret.value })
        await load()
        edit('google')
        alert('已保存 OAuth 客户端')
      })
    } else {
      const http = kind === 'http'
      const name = inputField('名称', row?.name, '服务名称')
      const addr = inputField(
        http ? '服务地址' : '可执行文件',
        http ? row?.url : row?.command,
        http ? 'https://example.com/mcp' : '/path/to/server',
      )
      const args = http ? null : areaField('启动参数 · 每行一个', row?.args?.join('\n'), '--stdio', 2)
      const env = areaField(
        (http ? '请求头' : '环境变量') + ' · 每行一个 KEY=value',
        '',
        row?.secretKeys?.length ? '已保存 ' + row.secretKeys.join('、') + '，连接信息不变时留空保留' : '选填',
        2,
      )
      if (row?.secretKeys?.length) hint('填写新值会替换全部已保存的变量。输入 {} 可清空。')
      if (!http) hint('本机命令会以当前用户权限运行，请仅添加可信程序。')
      if (row?.shared) hint('两端正在使用同一份配置，修改连接信息会同时生效。')
      submit = () => {
        const server: Record<string, unknown> = {
          name: name.value.trim(),
          ...(http
            ? { url: addr.value.trim() }
            : { command: addr.value.trim(), args: args ? args.value.split('\n').filter(Boolean) : [] }),
        }
        const envText = env.value.trim()
        if (envText) {
          server[http ? 'headers' : 'env'] = envText === '{}'
            ? {}
            : Object.fromEntries(env.value.split('\n').filter(Boolean).map(line => {
              const i = line.indexOf('=')
              if (i < 1) throw new Error('变量请按 KEY=value 填写')
              return [line.slice(0, i).trim(), line.slice(i + 1)]
            }))
        }
        return change({ action: 'save', id: row?.id, server })
      }
    }

    const save = document.createElement('button')
    save.className = 'mc-btn primary'
    save.textContent = text
    save.type = 'submit'
    bar.append(button('取消', () => { editor.replaceChildren(); alert('') }), save)
    form.onsubmit = event => {
      event.preventDefault()
      if (busy) return
      try { submit() } catch (e) {
        alert(e instanceof SyntaxError ? 'JSON 格式有误，请检查后重试' : (e instanceof Error ? e.message : String(e)), true)
      }
    }
    editor.replaceChildren(form)
    const firstField = form.querySelector('input,textarea')
    if (firstField instanceof HTMLElement) firstField.focus()
    form.scrollIntoView({ block: 'nearest' })
  }

  function renderRow(row: McpServerRow): HTMLElement {
    const item = el('div', 'mc-item')
    const line = el('div', 'mc-line')
    const logo = row.google ? (brandLogo(row.id) || brandLogo('google')) : brandLogo(row.id)
    const icon = el('span', 'mc-icon' + (logo ? ' is-brand' : ''), logo ? '' : (row.transport === 'stdio' ? '›_' : '↗'))
    if (logo) icon.append(logo)
    icon.setAttribute('aria-hidden', 'true')
    const meta = el('div', 'mc-meta')
    meta.append(
      el('strong', '', row.name),
      el('small', '', (row.google ? 'Google' : row.transport === 'stdio' ? 'stdio' : 'HTTP') + ' · ' + row.address),
    )
    const actions = el('div', 'mc-actions')
    const list = tools.get(row.id)
    if (row.enabled) {
      actions.append(button(list ? list.length + ' 个工具' : '连接测试', () => {
        if (!list) return probe(row)
        if (expanded) renderedRows.delete(expanded)
        expanded = expanded === row.id ? null : row.id
        renderedRows.delete(row.id)
        render()
      }))
    }
    if (!row.google) actions.append(button('编辑', () => edit(row.transport, row)))
    if (!row.shared) actions.append(button(row.google ? '解除授权' : '删除', () => {
      if (removing) renderedRows.delete(removing)
      removing = row.id
      renderedRows.delete(row.id)
      render()
    }, 'subtle'))
    line.append(icon, meta, actions, toggle(row.name, row.enabled, enabled => change({ action: 'toggle', id: row.id, enabled })))
    item.append(line)
    if (removing === row.id) {
      const confirm = el('div', 'mc-line mc-confirm')
      confirm.append(
        el('span', 'mc-meta', (row.google ? '解除授权并移除' : '删除') + '「' + row.name + '」？'),
        button('取消', () => { removing = null; renderedRows.delete(row.id); render() }),
        button('确认', () => change({ action: 'remove', id: row.id }, row.google ? 'logout' : 'change'), 'danger'),
      )
      item.append(confirm)
    }
    if (expanded === row.id && list) {
      let group = renderedToolGroups.get(row.id)
      if (!group) {
        group = el('div', 'mc-tools')
        const head = el('div', 'mc-line')
        head.append(el('small', 'mc-meta', '连接成功 · ' + list.length + ' 个工具'), button('重新检测', () => probe(row), 'subtle'))
        group.append(head)
        for (const tool of list) {
          const toolLine = el('div', 'mc-line')
          const detail = el('div', 'mc-meta')
          detail.append(el('code', '', tool.name), el('small', '', tool.description))
          detail.title = tool.description
          toolLine.append(
            detail,
            toggle(tool.name, !row.disabledSet.has(tool.name), enabled => change({ action: 'tool', id: row.id, name: tool.name, enabled })),
          )
          group.append(toolLine)
        }
        renderedToolGroups.set(row.id, group)
      }
      item.append(group)
    }
    return item
  }

  function render(): void {
    let count = 0
    for (const row of state.servers) if (row.enabled) count += 1
    const title = el('div', 'mc-meta')
    title.append(
      el('strong', '', 'MCP 服务'),
      el('small', '', count + ' 个已启用 · ' + (state.scope === 'work' ? '仅对工作台会话生效' : '仅对宠物陪伴生效')),
    )
    top.replaceChildren(
      title,
      button('刷新', refresh, 'subtle'),
      button('导入 JSON', () => edit('import')),
      button('＋ 添加服务', () => edit('stdio'), 'primary'),
    )
    const list = el('div', 'mc-list')
    if (!state.servers.length) {
      const empty = el('div', 'mc-empty')
      empty.append(el('strong', '', '尚未添加 MCP 服务'), el('small', '', '可连接本机命令、HTTP 服务或 Google 应用'))
      list.append(empty)
    }
    for (const row of state.servers) {
      let cached = renderedRows.get(row.id)
      if (!cached) {
        cached = renderRow(row)
        renderedRows.set(row.id, cached)
      }
      list.append(cached)
    }
    content.replaceChildren(list)
    if (state.native.length) {
      const inherited = el('div', 'mc-list')
      content.append(el('h3', '', 'CLI 已配置的服务'), inherited)
      for (const row of state.native) {
        const line = el('div', 'mc-line mc-item')
        line.append(
          el('strong', 'mc-meta', row.name),
          el('small', '', row.provider + ' · ' + (row.enabled ? '由 CLI 管理' : '已停用')),
        )
        inherited.append(line)
      }
    }
  }

  top.append(button('刷新', refresh))
  return refresh
}
