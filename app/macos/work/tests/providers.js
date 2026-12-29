(async () => {
  const check = (ok, message) => { if (!ok) throw new Error(message) }
  const channel = new MessageChannel()
  async function flush() {
    for (let i = 0; i < 12; i++) await new Promise(r => { channel.port1.onmessage = r; channel.port2.postMessage(null) })
  }
  const find = selector => document.querySelector(selector)
  const rows = ['codex','agy','dsh','grok','cursor'].map(driver => ({
    driver, id: driver, enabled: true, available: true, authenticated: true, email: 'test@example.org', plan: '账号',
    name: '', color: '', version: '1.2.3', plugin: true, checkedAt: 0, overrides: {},
    environment: [], hidden: [], modelOrder: [], favorites: [], customModels: [], binaryPath: '', homePath: '', launchArgs: '', authMethod: 'oauth-personal',
  }))
  rows.push({ ...rows[0], id: 'codex.extra', name: '备用实例' })
  const state = { revision: 0, noticeEnabled: true, noticeLevel: 'off', followUpMode: 'steer', providerSettings: true, textGeneration:{cleanup:false}, deviceName: '我的 Mac',
    projects: [{ id: 'p', name: '项目', path: '/tmp/p' }],
    threads: [{ id: 't', projectId: 'p', provider: 'codex', draft: '', title: '测试', status: 'idle', messages: [] }] }
  const data = {generators:[],selections:{title:null,git:null,speech:null,memory:null},cleanup:false}
  const apiId = 'api.07d36cf6-16fc-4c20-9136-0ab3dc6a1ce7'
  function snapshot() {
    state.revision++
    state.providers = Object.fromEntries(rows.map(row => [row.id, {
      enabled: row.enabled, driver: row.driver, overrides: row.overrides, name: row.name, available: true,
      modelsStatus: 'ready', models: [{ id: 'basic', name: '示例模型', favorite: row.favorites.includes('basic') }],
    }]))
    for (const row of data.generators) {
      state.providers[row.id] = { enabled: row.enabled, driver: 'api', name: row.name, available: row.enabled,
        generation: row.generation, modelsStatus: 'ready', models: row.catalog }
    }
    return structuredClone(state)
  }
  async function respond(action, change) {
    await flush()
    const index = window.calls.findIndex(item=>item.input?.action === action)
    const req = index < 0 ? null : window.calls.splice(index,1)[0]
    check(req?.type === 'providerSettings' && req.input.action === action, 'expected ' + action + ': ' + JSON.stringify(req))
    if (change) change(req.input)
    window.receiveWork({ requestId: req.requestId, ok: true, data: structuredClone(rows), ...(change && { state: snapshot() }) })
    await flush()
  }
  window.receiveWork({ requestId: window.calls.shift().requestId, ok: true, state: snapshot() })
  find('#settings').click()
  check(!window.calls.length && !find('[data-setting=providers]').hidden, 'provider settings entry missing or probed eagerly')
  const dropdown = name => {
    const control = find('.cf-dropdown-trigger[aria-label="' + name + '"]')
    check(control?.offsetWidth > 0 && control.parentNode.querySelector('select.cf-select-native[aria-hidden=true]'), 'missing custom dropdown ' + name)
    return control
  }
  const popup = button => document.getElementById(button.getAttribute('aria-controls'))
  const press = (node, key) => node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  function settingsChange(type) {
    const req = window.calls.shift()
    check(req?.type === type, 'expected ' + type + ': ' + JSON.stringify(req))
    if (req.mode) state.followUpMode = req.mode
    if (req.level) state.noticeLevel = req.level
    window.receiveWork({ requestId: req.requestId, ok: true, state: snapshot() })
  }
  await flush()
  const notice = dropdown('鱼鱼提醒')
  check(!notice.disabled, 'disabled notice')
  notice.click()
  check(popup(notice).closest('dialog:modal') && popup(notice).querySelectorAll('[role=option]').length === 3, 'notice popup behind dialog')
  popup(notice).querySelectorAll('[role=option]')[1].click()
  settingsChange('setNotice')
  check(state.noticeLevel === 'attention' && notice.textContent === '仅待我处理', 'wrong notification level')
  find('[data-setting=chat]').click()
  const mode = dropdown('运行中按 Enter 的行为')
  mode.focus()
  press(mode, 'ArrowDown')
  press(mode, 'Escape')
  check(find('#workSettings').open && mode.getAttribute('aria-expanded') === 'false' && !window.calls.length, 'Escape closed settings or submitted')
  press(mode, 'Enter')
  press(mode, 'End')
  press(mode, 'Enter')
  settingsChange('setFollowUpMode')
  check(state.followUpMode === 'queue' && mode.textContent === '排到下一轮', 'keyboard mode change lost')
  find('[data-setting=providers]').click()
  await respond('read')
  async function generators(op,change) {
    await flush()
    if (op === 'select') {
      const prompt = find('.tg [role=alert]')
      check(prompt && !window.calls.length && /记忆整理|文本生成/.test(prompt.textContent), 'expected explicit confirmation')
      prompt.querySelector('.pr-primary').click()
      await flush()
    }
    const item = window.calls.shift()
    check(item?.input?.action === 'textGenerators' && item.input.op === op, 'missing generation request '+op)
    change?.(item.input)
    window.receiveWork({requestId:item.requestId,ok:true,data:structuredClone(data)})
    await flush()
  }
  await generators('read')
  const tab = async index => {
    const tabs = document.querySelectorAll('.pr-seg [role=tab]')
    check(tabs.length === 2 && tabs[0].textContent === '连接' && tabs[1].textContent === '用途', 'wrong model tabs')
    tabs[index].click()
    await flush()
  }
  check(find('.pr-head h2').textContent === '模型连接' && !find('.tg'), 'wrong initial tab')
  check(find('[data-setting=providers]').textContent.includes('模型'), 'shared models entry')
  find('.pr-new').click()
  await flush()
  const fill = async (field, value) => {
    const node = find('.tg-form input[name=' + field + ']')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(node, value)
    node.dispatchEvent(new Event('input',{ bubbles:true }))
    await flush()
  }
  await fill('name', 'OpenAI')
  await fill('endpoint', 'https://example.test/v1')
  await fill('key', 'testkey')
  await fill('model', 'mini')
  check(find('.tg-form input[name=key]').type === 'password', 'API key must be masked')
  const primary = getComputedStyle(find('.tg-form .pr-primary'))
  check(primary.backgroundColor !== primary.color, 'primary button text is invisible')
  find('.tg-form').requestSubmit()
  await generators('connect',input=>{
    check(input.kind==='compatible' && input.key==='testkey' && input.models[0]==='mini','missing connection fields')
    data.generators.push({id:apiId, kind:'compatible', name:'OpenAI', enabled:true, chat:true, models:['mini'],
      catalog:[{ id:'mini', name:'mini' }], revision:'r', generation:'v', endpoint:'https://example.test/v1',hasKey:true})
    data.connected=apiId
  })
  check(!find('.tg-form input[type=password]').value && !find('.pr-grid').textContent.includes('testkey'),'key exposed after save')
  check(find('.pr-detail h2').textContent === 'OpenAI', 'did not open the saved API')
  find('.pr-models [aria-label="编辑 mini"]').click()
  await flush()
  const edit = find('.pr-models form')
  check(edit.elements.slug.readOnly && edit.elements.slug.value === 'mini', 'model ID must remain stable')
  edit.elements.label.value = 'mini 轻量'
  edit.requestSubmit()
  await generators('connect', input => {
    const change = input.catalogEdit
    check(input.id === apiId && input.revision === 'r' && change.action === 'rename' && change.id === 'mini' &&
      change.name === 'mini 轻量' && !input.key && !input.models, 'model rename must only update the label')
    data.generators[0].catalog[0].name = change.name
    data.generators[0].revision = 'r2'
  })
  window.receiveWork({type:'update',state:snapshot()})
  await tab(1)
  check(!find('.pr-grid,.tg-form,.pr-new,.pr-detail') && document.querySelectorAll('.tg .cf-dropdown-trigger').length===4,
    'purposes should only reference existing models')
  let memoryPicker = dropdown('记忆整理模型')
  const testMemory = () => find('[aria-label="测试记忆整理"]')
  check(memoryPicker.textContent.includes('自动 · 本机默认模型') && !testMemory(),
    'unconfigured memory should use the local CLI default')
  let generatorPicker = dropdown('文本生成模型')
  generatorPicker.click()
  const model = [...popup(generatorPicker).querySelectorAll('[role=option]')].find(row=>row.textContent.includes('mini'))
  check(model,'missing generator model in desktop dropdown')
  model.click()
  await generators('select',input=>{
    check(input.provider===apiId && input.model==='mini' && input.name==='title','wrong selection')
    data.selections.title={provider:apiId,model:'mini'}
  })
  check(generatorPicker.textContent.includes('mini 轻量'),'model choice lost')
  check(memoryPicker.textContent.includes('跟随文本生成') && testMemory(), 'memory did not follow Text Generation')
  testMemory().click()
  await generators('test', input => {
    check(input.name === 'memory' && input.provider === apiId && input.model === 'mini', 'wrong inherited memory test target')
  })
  memoryPicker.click()
  const memoryOptions = [...popup(memoryPicker).querySelectorAll('[role=option]')]
  check(memoryOptions.some(row => row.textContent.includes('Codex')) &&
    memoryOptions.every(row => !row.textContent.includes('Grok')), 'wrong CLI choices for memory')
  memoryOptions.find(row => row.textContent.includes('Codex') && row.textContent.includes('示例模型')).click()
  await generators('select', input => {
    check(input.name === 'memory' && input.provider === 'codex' && input.model === 'basic', 'wrong memory model')
    data.selections.memory = { provider: 'codex', model: 'basic' }
  })
  check(memoryPicker.textContent.includes('示例模型') && testMemory(), 'missing memory model test')
  testMemory().click()
  await generators('test', input => {
    check(input.name === 'memory' && input.provider === 'codex' && input.model === 'basic', 'wrong memory test target')
  })
  memoryPicker.click()
  popup(memoryPicker).querySelector('[role=option]').click()
  await generators('select', input => {
    check(input.name === 'memory' && input.provider === null, 'memory selection was not reset')
    data.selections.memory = null
  })
  check(memoryPicker.textContent.includes('跟随文本生成') && generatorPicker.textContent.includes('mini') && testMemory(),
    'resetting memory did not restore the configured text generator')
  generatorPicker.click()
  popup(generatorPicker).querySelector('[role=option]').click()
  await generators('select', input => {
    check(input.name === 'title' && input.provider === null, 'text generator was not reset')
    data.selections.title = null
  })
  check(memoryPicker.textContent.includes('自动 · 本机默认模型') && !testMemory(),
    'clearing Text Generation did not restore the local CLI default')
  memoryPicker.click()
  const memoryApi = [...popup(memoryPicker).querySelectorAll('[role=option]')].find(row => row.textContent.includes('mini'))
  check(memoryApi, 'missing memory API choice')
  memoryApi.click()
  await generators('select', input => {
    check(input.name === 'memory' && input.provider === apiId && input.model === 'mini', 'wrong explicit memory API')
    data.selections.memory = { provider: apiId, model: 'mini' }
  })
  check(memoryPicker.textContent.includes('mini') && testMemory(), 'dedicated memory API selection lost')
  find('.tg [role=switch]').click()
  await generators('cleanup',input=>{data.cleanup=input.enabled})
  check(data.cleanup,'dictation not enabled')
  await tab(0)
  find('.pr-item .pr-select').click()
  await flush()
  check(document.querySelectorAll('.pr-item').length === rows.length + 1 && find('.pr-grid').clientHeight > 140, 'provider grid missing')
  for (const selector of ['.pr-wrap','.pr-grid','.pr-detail','.pr-grid aside']) {
    const el = find(selector)
    check(el.scrollWidth <= el.clientWidth + 1, selector + ' clipped ' + el.scrollWidth + '/' + el.clientWidth)
  }
  check(!find('.pr-account').textContent.includes('@'), 'identity visible on entry')
  find('.pr-email').click()
  await flush()
  check(find('.pr-account').textContent.includes('@'), 'missing account reveal')
  find('[aria-label="收藏 示例模型"]').click()
  await respond('save', ({ config }) => {
    check(!config.email && config.favorites[0] === 'basic', 'saved identity or dropped favorite')
    Object.assign(rows[0], config)
  })
  check(find('[aria-label="取消收藏 示例模型"]'), 'model list did not update')
  find('.pr-scope summary').click()
  find('.pr-scope input').click()
  await flush()
  press(find('.pr-scope input'), 'Escape')
  await flush()
  check(!find('.pr-scope details').open && find('#workSettings').open, 'Escape dismissed settings')
  find('.pr-item .pr-switch').click()
  await flush()
  check(!window.calls.length && find('.pr-confirm').textContent.includes('悄悄话不受影响'), 'project impact not shown')
  find('.pr-confirm .pr-primary').click()
  await respond('scope', ({ projects, enabled }) => {
    check(projects.join() === 'p' && enabled === false, 'wrong override')
    rows[0].overrides.p = enabled
  })
  find('[aria-label="恢复设备设置"]').click()
  await respond('scope', ({ enabled }) => {
    check(enabled === null, 'override not cleared')
    delete rows[0].overrides.p
  })
  const add = [...document.querySelectorAll('.pr-models button')].find(b => b.textContent.includes('添加自定义模型'))
  add.click()
  await flush()
  for (const input of document.querySelectorAll('.pr-models form [type=checkbox]').values()) {
    input.click()
    await flush()
    if (find('.pr-models select')?.options.length === 2) break
  }
  const level = dropdown('默认强度')
  level.click()
  popup(level).querySelectorAll('[role=option]')[1].click()
  await flush()
  check(level.textContent === 'Minimal', 'default reasoning option not selected')
  document.querySelectorAll('.pr-item .pr-select')[1].click()
  await flush()
  const auth = dropdown('登录方式')
  auth.scrollIntoView({ block: 'center' })
  auth.click()
  const choices = popup(auth)
  const rect = choices.getBoundingClientRect()
  check(rect.top >= 0 && rect.bottom <= innerHeight && rect.width > 140 && choices.contains(document.elementFromPoint(rect.left + 26, rect.top + 17)),
    'auth popup clipped or inert ' + JSON.stringify(rect))
  choices.querySelectorAll('[role=option]')[2].click()
  await respond('save', ({ config, id }) => {
    check(id === 'agy' && config.authMethod === 'gemini-api-key', 'auth selection missing')
    Object.assign(rows[1], config)
  })
  check(auth.textContent === 'Gemini API 密钥' && find('[aria-label="API 密钥"]'), 'controlled menu value stale')
  auth.click()
  find('.pr-new').click()
  await flush()
  check(!choices.isConnected, 'provider changed with an orphaned menu')
  await flush()
  find('.pr-method button[aria-pressed=false]').click()
  await flush()
  find('.pr-add [name=name]').value = '实验室'
  const key = find('.pr-add [name=key]')
  check(key.value.length, 'instance id not suggested')
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(key, 'lab')
  key.dispatchEvent(new Event('input', { bubbles: true }))
  find('.pr-add').requestSubmit()
  await respond('add', ({ config, id }) => {
    check(id === 'codex.lab' && config.name === '实验室', 'wrong provider instance')
    rows.push({ ...rows[0], ...config })
  })
  check(find('.pr-detail h2').textContent === '实验室', 'did not select new instance')
  const extra = [...document.querySelectorAll('.pr-select')].find(row => row.textContent.includes('备用实例'))
  extra.click()
  await flush()
  const deleteInstance = () => find('[aria-label="删除实例"]').click()
  const prompt = () => find('.pr-detail [role=alert]')
  deleteInstance()
  await flush()
  check(!prompt().textContent.includes('记忆整理'), 'unrelated deletion warned about memory')
  prompt().querySelector('button').click()
  await flush()
  function choose(picker, name) {
    picker.click()
    const item = [...popup(picker).querySelectorAll('[role=option]')].find(row => row.textContent.includes(name))
    check(item, 'missing model option ' + name)
    item.click()
  }
  await tab(1)
  memoryPicker = dropdown('记忆整理模型')
  choose(memoryPicker, '备用实例')
  await generators('select', input => {
    check(input.provider === 'codex.extra' && input.name === 'memory', 'missing dedicated CLI selection')
    data.selections.memory = { provider: input.provider, model: input.model }
  })
  await tab(0)
  deleteInstance()
  await flush()
  check(prompt().textContent.includes('记忆整理') && prompt().textContent.includes('不会自动切换'), 'missing retained binding warning')
  prompt().querySelector('button').click()
  await flush()
  await tab(1)
  generatorPicker = dropdown('文本生成模型')
  choose(generatorPicker, 'mini')
  await generators('select', input => {
    check(input.provider === apiId && input.name === 'title', 'missing text API selection')
    data.selections.title = { provider: input.provider, model: input.model }
  })
  await tab(0)
  deleteInstance()
  await flush()
  check(prompt().textContent.includes('记忆整理') && !prompt().textContent.includes('OpenAI'), 'must not offer silent fallback')
  prompt().querySelector('button:last-child').click()
  await respond('delete', ({ id }) => {
    check(id === 'codex.extra', 'wrong CLI deletion')
    rows.splice(rows.findIndex(row => row.id === id), 1)
    data.selections.memory.reconfirm = true
  })
  await generators('read')
  await tab(1)
  check(dropdown('记忆整理模型').textContent.includes('不可用') && testMemory()?.disabled && dropdown('文本生成模型').textContent.includes('mini'),
    'stale text selections after deleting a bound CLI')
  for (const [route, heading] of [['models', '连接'], ['textGenerators', '用途'], ['providers', '连接']]) {
    window.openWorkSettingsOverlay(route)
    await respond('read')
    await generators('read')
    check(find('.pr-seg [aria-selected=true]').textContent === heading &&
      find('[data-setting=providers]').getAttribute('aria-current') === 'page', 'lost deep link ' + route)
  }
  find('#closeSettings').click()
  await flush()
  find('#modelPicker').click()
  check(find('#modelGroups [data-cli="codex.lab"]')?.title === '实验室', 'model group missing')
  const cursor = find('#modelGroups [data-cli="cursor"]')
  check(cursor.querySelector('img')?.src.startsWith('data:image/svg+xml;base64,'), 'missing bundled Cursor logo')
  cursor.click()
  find('#modelList [data-provider="cursor"][data-model="basic"]').click()
  await flush()
  check(find('#modelPicker').dataset.provider === 'cursor' && find('#modelIcon img')?.alt === 'Cursor', 'cannot select Cursor')
  check(!find('#modelMenu').hidden, 'provider switch closed the model picker')
  find('#modelGroups [data-cli="codex.lab"]').click()
  find('#modelList [data-provider="codex.lab"][data-model="basic"]').click()
  await flush()
  check(find('#modelPicker').dataset.provider === 'codex.lab' && find('#modelPicker').dataset.model === 'basic', 'cannot select named model')
  check(find('#modelLabel').textContent.includes('实验室'), 'the active account must be identifiable')
  find('#modelGroups [data-cli="' + apiId + '"]').click()
  const target = find('#modelList [data-provider="' + apiId + '"][data-model=mini]')
  check(target && !find('#modelList [data-provider="' + apiId + '"][data-model=""]'), 'API cannot use CLI default')
  target.click()
  await flush()
  check(find('#modelPicker').dataset.provider === apiId && find('#modelPicker').dataset.model === 'mini', 'cannot select API model')
  check(find('#modelPicker').textContent.includes('mini 轻量') && find('#privacy').textContent.includes('仅发送文字'), 'wrong model label or API capability')
  check(find('#attach').disabled && !find('#draft').placeholder.includes('引用文件'), 'API must not offer attachments')
  return true
})()
