/**
 * 桌面版配置接口、首次设置、语音、后台任务测试：
 *
 *   node app/desktop/tests/run-settings-voice-tasks.mjs
 */
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { test } from 'node:test'
import { DESKTOP, ROUTES } from '../../../core/contracts/spec.ts'
import { runToolLoop } from '../../shared/models/agent-loop.ts'
import { companionSettingsRoutes } from '../modules/companion-settings-routes.ts'
import { startPageServer } from '../page-server.ts'
import { makeTempDir, sendSse, sendToolCall, startFakeOpenAi, waitFor } from './test-helpers.mjs'

async function withPageServer(prefix, options, fn) {
  const home = makeTempDir(prefix)
  const server = await startPageServer({ homeRoot: home, ...options })
  const base = `http://127.0.0.1:${server.port}`
  const api = async (path, { method = 'GET', body, headers, status = 200, asText = false } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      ...(body !== undefined ? { headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) } : headers ? { headers } : {}),
    })
    if (status !== null) assert.equal(res.status, status)
    return asText ? res.text() : res.json()
  }
  try {
    await fn({ server, api })
  } finally {
    await server.close()
    rmSync(home, { recursive: true, force: true })
  }
}

/** 本地假 OpenAI SSE 服务：根据请求内容区分主会话与后台任务循环。 */
async function startMockOpenAiServer() {
  let resolveSecondMainTurn
  const secondMainTurnDone = new Promise(resolve => { resolveSecondMainTurn = resolve })
  const mock = await startFakeOpenAi((body, res) => {
    const messages = body.messages || []
    const isBackground = String(messages[0]?.content || '').includes('后台任务执行器')
    const last = messages.at(-1)
    if (isBackground) {
      if (last?.role === 'user') return sendToolCall(res, { id: 'bg_call_1', name: 'echo_bg', args: { word: '小鱼干' } })
      if (last?.role === 'tool') return sendSse(res, `后台拿到：${JSON.parse(last.content).echoed}`)
      return sendSse(res, '')
    }
    if (last?.role === 'user' && String(last.content || '').includes('受管理任务的真实状态更新')) {
      resolveSecondMainTurn?.()
      return sendSse(res, '主会话收到啦：后台拿到：小鱼干')
    }
    if (last?.role === 'user') return sendToolCall(res, { id: 'main_call_1', name: 'fish_task_start', args: { toolName: 'echo_bg', arguments: { word: '小鱼干' } } })
    if (last?.role === 'tool') return sendSse(res, '任务已启动，稍后告诉你结果')
    return sendSse(res, '')
  })
  return { ...mock, secondMainTurnDone }
}

test('config GET/PUT 支持修订号 CAS 校验', () => withPageServer('cf-desktop-config-', { sendTurn: async () => ({ text: '好' }) }, async ({ api }) => {
  const initial = await api(ROUTES.config)
  assert.equal(initial.ok, true)
  assert.match(initial.configRevision, /^[a-f0-9]{64}$/i)
  assert.equal(typeof initial.config?.diary?.enabled, 'boolean')

  const updated = await api(ROUTES.config, {
    method: 'PUT',
    headers: { 'x-config-revision': initial.configRevision },
    body: { proactive: { enabled: false } },
  })
  assert.equal(updated.ok, true)
  assert.equal(updated.config.proactive.enabled, false)
  assert.notEqual(updated.configRevision, initial.configRevision)

  const stale = await api(ROUTES.config, {
    method: 'PUT',
    headers: { 'x-config-revision': initial.configRevision },
    body: { proactive: { enabled: true } },
    status: 409,
  })
  assert.equal(stale.error.code, 'STALE_TARGET')
}))

test('hello GET 返回首次设置引导状态并支持保存草稿与提交', () => withPageServer('cf-desktop-hello-', { sendTurn: async () => ({ text: '好' }) }, async ({ api }) => {
  const payload = await api(ROUTES.hello)
  assert.equal(payload.ok, true)
  assert.equal(payload.data.state.entryKind, 'new')
  assert.equal(payload.data.state.status, 'draft')
  assert.equal(typeof payload.data.presetPrompt, 'string')
  assert.equal(typeof payload.data.current.abs.timeScale, 'number')

  const draftPayload = await api(ROUTES.hello, {
    method: 'POST',
    body: {
      action: 'save-draft',
      expectedRevision: payload.data.state.revision,
      step: 'review',
      patch: { name: '桌面小肥鱼', perceptionRequested: false },
    },
  })
  assert.equal(draftPayload.ok, true)
  assert.equal(draftPayload.data.draft.name, '桌面小肥鱼')

  const applyPayload = await api(ROUTES.hello, {
    method: 'POST',
    body: {
      action: 'apply-base',
      operationId: 'desktop-hello-op-1',
      expectedRevision: draftPayload.data.revision,
      expectedSources: payload.data.expectedSources,
    },
  })
  assert.equal(applyPayload.ok, true)
  assert.equal(applyPayload.data.status, 'completed')
}))

test('voice capabilities / settings / preview catalog / assets / bundle 路由可用', () => withPageServer('cf-desktop-voice-', { sendTurn: async () => ({ text: '好' }) }, async ({ api }) => {
  const [readMethod, readPath] = companionSettingsRoutes.voiceCredentialsRead
  const [writeMethod, writePath] = companionSettingsRoutes.voiceCredentialsWrite
  assert.deepEqual([readMethod, readPath], ['GET', ROUTES.voiceCredentials])
  assert.deepEqual([writeMethod, writePath], ['PUT', ROUTES.voiceCredentials])

  const beijingKey = 'sk-test-beijing-voice-key'
  const singaporeKey = 'sk-test-singapore-voice-key'
  const saveCredential = (region, apiKey) => api(writePath, { method: writeMethod, body: { region, apiKey } })
  assert.deepEqual(await saveCredential('cn-beijing', beijingKey), {
    ok: true,
    data: { configured: true, source: 'local' },
  })
  assert.deepEqual(await saveCredential('ap-southeast-1', singaporeKey), {
    ok: true,
    data: { configured: true, source: 'local' },
  })

  const credentialStatus = await api(readPath, { method: readMethod })
  assert.equal(credentialStatus.ok, true)
  assert.deepEqual(credentialStatus.data.regions, {
    'cn-beijing': { configured: true, source: 'local' },
    'ap-southeast-1': { configured: true, source: 'local' },
  })
  const serializedStatus = JSON.stringify(credentialStatus)
  assert.equal(serializedStatus.includes(beijingKey), false)
  assert.equal(serializedStatus.includes(singaporeKey), false)

  const invalidRegion = await api(writePath, {
    method: writeMethod,
    body: { region: 'us-east-1', apiKey: 'sk-test-invalid-region-key' },
    status: 400,
  })
  assert.equal(invalidRegion.ok, false)
  assert.equal(invalidRegion.error.code, 'VOICE_CREDENTIAL_INVALID')

  const invalidKey = await api(writePath, {
    method: writeMethod,
    body: { region: 'cn-beijing', apiKey: 'bad' },
    status: 400,
  })
  assert.equal(invalidKey.ok, false)
  assert.equal(invalidKey.error.code, 'VOICE_CREDENTIAL_INVALID')

  const caps = await api(ROUTES.voiceCapabilities)
  assert.equal(caps.ok, true)
  assert.equal(caps.contractVersion, 1)
  assert.equal(caps.assets.endpoint, ROUTES.voiceAssets)
  assert.equal(typeof caps.ownership.serviceGeneration, 'string')

  const settings = await api(ROUTES.voiceSettings)
  assert.equal(settings.ok, true)
  assert.equal(settings.data.tts.providerId, 'windows-system-speech')

  const putSettings = await api(ROUTES.voiceSettings, {
    method: 'PUT',
    body: {
      tts: {
        providerId: 'aliyun-qwen-tts',
        modelId: 'qwen-audio-3.1-tts-flash',
        region: 'cn-beijing',
        workspaceId: 'ws_desktop_test',
        credentialRef: 'DASHSCOPE_API_KEY',
        voiceId: 'longanhuan_v3.1',
      },
    },
  })
  assert.equal(putSettings.ok, true)
  assert.equal(putSettings.data.tts.providerId, 'aliyun-qwen-tts')
  assert.equal(putSettings.data.tts.workspaceId, 'ws_desktop_test')

  const catalog = await api(ROUTES.voicePreview, { method: 'POST', body: { action: 'catalog' } })
  assert.equal(catalog.ok, true)
  assert.equal(Array.isArray(catalog.data.voices), true)
  assert.equal(catalog.data.voices.length > 0, true)

  const manifest = await api(`${ROUTES.voiceAssets}?key=manifest.json`)
  assert.equal(manifest.version, 1)

  const bundleJs = await api('/desktop/voice-bundle.js', { asText: true })
  assert.equal(bundleJs.includes('ChonkyFishVoiceBundle'), true)
  assert.equal(bundleJs.includes('createVoiceComposerControl'), true)

  // 通话租约 + 来源登记 + 前台状态检查
  const ref = { runtimeId: `desktop:${caps.ownership.serviceGeneration}`, conversationId: DESKTOP.sessionId, bindingRevision: 'bind-1' }
  const lease = (await api(ROUTES.voiceCalls, {
    method: 'POST',
    body: { action: 'acquire', callId: 'call-dt-1', ownerId: 'owner-dt-1', conversationRef: ref },
  })).data
  assert.equal(typeof lease.leaseGeneration, 'string')
  const leaseCtx = {
    callId: 'call-dt-1',
    ownerId: 'owner-dt-1',
    serviceGeneration: lease.serviceGeneration,
    leaseGeneration: lease.leaseGeneration,
    conversationRef: ref,
  }

  const src = await api(ROUTES.voiceSources, {
    method: 'POST',
    body: { action: 'register', ...leaseCtx, inputId: 'inp-1', submissionId: 'sub-1', text: '测试语音输入' },
  })
  assert.equal(src.data.registered, true)
  assert.equal((await api(ROUTES.voiceForeground, { method: 'POST', body: { action: 'inspect', ...leaseCtx } })).data.available, false)
  assert.equal((await api(ROUTES.voiceCalls, { method: 'POST', body: { action: 'release', ...leaseCtx } })).data.released, true)
}))

test('fish_task_start 用假模型在独立后台循环跑完并用 runtime.deliver 投回旁白', async () => {
  const mockApi = await startMockOpenAiServer()
  try {
    await withPageServer('cf-desktop-tasks-', {}, async ({ server, api }) => {
      server.runtime.tools.register({
        name: 'echo_bg',
        description: '后台回显测试工具',
        parameters: { type: 'object', properties: { word: { type: 'string' } } },
        execute: async args => ({ echoed: args.word }),
      })

      await api(ROUTES.models, {
        method: 'PUT',
        body: {
          activeId: 'mock',
          providers: [{ id: 'mock', name: 'Mock', baseUrl: mockApi.baseUrl, model: 'mock-model', apiKey: 'sk-mock' }],
        },
      })

      const turnBody = await api(DESKTOP.routes.turn, { method: 'POST', body: { text: '帮我后台跑一下 echo_bg' }, status: null })
      assert.equal(turnBody.ok, true)
      assert.equal(turnBody.text, '任务已启动，稍后告诉你结果')

      await Promise.race([
        mockApi.secondMainTurnDone,
        new Promise((_, reject) => setTimeout(() => reject(new Error('等待任务旁白超时')), 6000)),
      ])
      await waitFor(() => server.runtime.getMessages().some(m => m.role === 'fish' && m.text.includes('主会话收到啦')), 6000, 25)

      const entries = server.runtime.getEntries()
      // 后台工具过程不得写入主会话日志
      assert.equal(entries.some(e => Array.isArray(e.tool_calls) && e.tool_calls.some(c => c.function?.name === 'echo_bg')), false)
      // 旁白通过 runtime.deliver 投进主会话
      const noticeEntry = entries.find(e => e.role === 'user' && e.source?.kind === 'chonkyfish-task-notice')
      assert.ok(noticeEntry, '主会话应收到 chonkyfish-task-notice 旁白')
      assert.equal(noticeEntry.visible, false)
      assert.equal(String(noticeEntry.content).includes('后台拿到：小鱼干'), true)

      // 后台循环传给模型的工具里不包含 fish_task_*
      const bgRequest = mockApi.requests.find(r => String(r.body.messages?.[0]?.content || '').includes('后台任务执行器'))
      assert.ok(bgRequest, '应发起了独立后台工具循环请求')
      const bgToolNames = (bgRequest.body.tools || []).map(t => t.function?.name)
      assert.equal(bgToolNames.includes('echo_bg'), true)
      assert.equal(bgToolNames.some(name => name?.startsWith('fish_task_')), false)

      // 任务存储已落盘并完成
      const listOut = JSON.parse(await server.runtime.tools.execute('fish_task_list', {}))
      assert.equal(listOut.ok, true)
      assert.equal(listOut.tasks.length, 1)
      assert.equal(listOut.tasks[0].adapter, 'desktop-loop')
      assert.equal(listOut.tasks[0].status, 'completed')
      assert.equal(listOut.tasks[0].result.text, '后台拿到：小鱼干')
    })
  } finally {
    await mockApi.close()
  }
})

test('主会话忙碌时后台任务旁白排队并在 turn/end 后投递', async () => {
  let releaseMainTurn
  const mainTurnGate = new Promise(resolve => { releaseMainTurn = resolve })
  let noticeDeliveredCount = 0
  const busyMockApi = await startFakeOpenAi(async (body, res) => {
    const messages = body.messages || []
    const last = messages.at(-1)
    if (String(messages[0]?.content || '').includes('后台任务执行器')) {
      return sendSse(res, '忙时完成的后台结果')
    }
    if (last?.role === 'user' && String(last.content || '').includes('受管理任务的真实状态更新')) {
      noticeDeliveredCount += 1
      return sendSse(res, '收到忙时补投的旁白')
    }
    if (last?.role === 'user') return sendToolCall(res, { id: 'busy_call_1', name: 'fish_task_start', args: { toolName: 'busy_job', arguments: {} } })
    if (last?.role === 'tool') {
      // 故意拖住主会话回复，让后台任务先完成并触发 agent-busy 重试
      await mainTurnGate
      return sendSse(res, '主会话先忙完啦')
    }
    return sendSse(res, '')
  })
  try {
    await withPageServer('cf-desktop-tasks-busy-', {}, async ({ server, api }) => {
      await api(ROUTES.models, {
        method: 'PUT',
        body: {
          activeId: 'mock',
          providers: [{ id: 'mock', name: 'Mock', baseUrl: busyMockApi.baseUrl, model: 'mock-model', apiKey: 'sk-mock' }],
        },
      })
      const pendingMain = server.runtime.send('启动一个会在我忙时完成的任务')
      // 等待后台任务状态变为 completed（此时主会话仍被 mainTurnGate 卡住）
      await waitFor(async () => {
        const listed = JSON.parse(await server.runtime.tools.execute('fish_task_list', {}))
        return listed.tasks?.[0]?.status === 'completed'
      }, 6000, 25)
      assert.equal(noticeDeliveredCount, 0, '主会话忙碌期间不应提前触发旁白轮次')
      releaseMainTurn()
      await pendingMain
      await waitFor(() => noticeDeliveredCount === 1 && server.runtime.getMessages().some(m => m.text.includes('收到忙时补投的旁白')), 6000, 25)
    })
  } finally {
    releaseMainTurn?.()
    await busyMockApi.close()
  }
})

test('后台 desktop-loop 无 12 步硬上限：分页执行 14 步后正常完成', async () => {
  let pageCount = 0
  const mockApi = await startFakeOpenAi((body, res) => {
    const messages = body.messages || []
    const isBackground = String(messages[0]?.content || '').includes('后台任务执行器')
    const last = messages.at(-1)
    if (isBackground) {
      if (pageCount < 14) {
        return sendToolCall(res, { id: `bg_page_${pageCount + 1}`, name: 'page_bg', args: { cursor: `c_${pageCount}` } })
      }
      return sendSse(res, `后台翻完 ${pageCount} 页`)
    }
    if (last?.role === 'user' && String(last.content || '').includes('受管理任务的真实状态更新')) {
      return sendSse(res, '主会话收到 14 页结果')
    }
    if (last?.role === 'user') return sendToolCall(res, { id: 'main_bg_14', name: 'fish_task_start', args: { toolName: 'page_bg', arguments: {} } })
    return sendSse(res, '已启动长分页任务')
  })
  try {
    await withPageServer('cf-desktop-tasks-14-', {}, async ({ server, api }) => {
      server.runtime.tools.register({
        name: 'page_bg',
        description: '后台分页测试工具',
        parameters: { type: 'object', properties: { cursor: { type: 'string' } } },
        execute: async args => { pageCount += 1; return { ok: true, page: pageCount, cursor: args.cursor } },
      })
      await api(ROUTES.models, {
        method: 'PUT',
        body: { activeId: 'mock', providers: [{ id: 'mock', name: 'Mock', baseUrl: mockApi.baseUrl, model: 'mock-model', apiKey: 'sk-mock' }] },
      })
      const turnBody = await api(DESKTOP.routes.turn, { method: 'POST', body: { text: '跑 14 页后台任务' }, status: null })
      assert.equal(turnBody.ok, true)
      await waitFor(async () => {
        const listed = JSON.parse(await server.runtime.tools.execute('fish_task_list', {}))
        return listed.tasks?.[0]?.status === 'completed'
      }, 8000, 25)
      const listOut = JSON.parse(await server.runtime.tools.execute('fish_task_list', {}))
      assert.equal(pageCount, 14)
      assert.equal(listOut.tasks[0].result.text, '后台翻完 14 页')
      assert.equal(listOut.tasks[0].result.steps, 15)
    })
  } finally {
    await mockApi.close()
  }
})

test('runToolLoop 防空转仅阻止同名同参重复操作、精准工具不支持判定与中止不发多余总结请求', async () => {
  const sysWithTools = '后台助手\n可用工具：spin、fail_op。需要时直接调用，不要假装调用过。\n\n## 工作台会话工具指引（仅本轮可用）\n- 指引'
  const tools = [
    { type: 'function', function: { name: 'spin', description: 's', parameters: { type: 'object', properties: {} } } },
    { type: 'function', function: { name: 'fail_op', description: 'f', parameters: { type: 'object', properties: {} } } },
  ]

  // 1) no_progress blocks only the repeated signature (allows other tool & changed args), stops finitely on stubborn retries
  let spinRuns = 0
  const executed = []
  let reqStep = 0
  const spinMock = await startFakeOpenAi((_body, res) => {
    reqStep += 1
    if (reqStep <= 3) return sendToolCall(res, { id: `sp_${reqStep}`, name: 'spin', args: reqStep === 2 ? { b: 'sk-hide', a: 1 } : { a: 1, b: 'sk-hide' } })
    if (reqStep === 4) return sendToolCall(res, { id: 'other_4', name: 'fail_op', args: { id: 'ok' } })
    if (reqStep <= 6) return sendToolCall(res, { id: `sp_${reqStep}`, name: 'spin', args: { a: 1, b: 'sk-hide' } })
    return sendSse(res, '空转重复已停')
  })
  try {
    const out = await runToolLoop({
      baseUrl: spinMock.baseUrl, model: 'm',
      messages: [{ role: 'system', content: sysWithTools }, { role: 'user', content: '查' }],
      tools,
      executeTool: async call => {
        executed.push(call.name)
        if (call.name === 'spin') { spinRuns += 1; return '{"ok":true,"same":true}' }
        return '{"ok":true,"fixed":true}'
      },
    })
    assert.equal(spinRuns, 3)
    assert.deepEqual(executed, ['spin', 'spin', 'spin', 'fail_op'])
    assert.equal(spinMock.requests[3].body.tools?.length, 2, '其他工具应继续可用')
    assert.equal(out.text, '空转重复已停')
    const lastReq = spinMock.requests.at(-1).body
    assert.equal(lastReq.tools, undefined)
    assert.equal(lastReq.messages[0].content.includes('可用工具：'), false)
    assert.equal(lastReq.messages[0].content.includes('当前没有可用工具'), false)
    assert.equal(lastReq.messages[0].content.includes('工作台会话工具指引'), false)
    assert.equal(lastReq.messages[0].content.includes('sk-hide'), false)
    assert.match(lastReq.messages[0].content, /不代表所有工具或用户权限被禁用/)
  } finally {
    await spinMock.close()
  }

  // 2) repeated_failure stops after blocked retries while allowing changed args
  const rfExec = []
  let rfStep = 0
  const failMock = await startFakeOpenAi((_body, res) => {
    rfStep += 1
    if (rfStep <= 3) return sendToolCall(res, { id: `fl_${rfStep}`, name: 'fail_op', args: { id: 'x' } })
    if (rfStep === 4) return sendToolCall(res, { id: 'fl_ok', name: 'fail_op', args: { id: 'y' } })
    if (rfStep <= 6) return sendToolCall(res, { id: `fl_${rfStep}`, name: 'fail_op', args: { id: 'x' } })
    return sendSse(res, '失败重复已停')
  })
  try {
    const out = await runToolLoop({
      baseUrl: failMock.baseUrl, model: 'm',
      messages: [{ role: 'system', content: sysWithTools }, { role: 'user', content: '试' }],
      tools,
      executeTool: async call => {
        rfExec.push(call.arguments)
        if (JSON.parse(call.arguments).id === 'y') return '{"ok":true}'
        throw new Error(`boom-${rfExec.length}`)
      },
    })
    assert.deepEqual(rfExec, ['{"id":"x"}', '{"id":"x"}', '{"id":"x"}', '{"id":"y"}'])
    assert.equal(out.text, '失败重复已停')
    assert.match(failMock.requests.at(-1).body.messages[0].content, /同一重复操作连续被阻止/)
  } finally {
    await failMock.close()
  }

  // 3) explicit tools unsupported retries once with request-scoped notice; invalid schema 400 does NOT retry
  let degradeStep = 0
  const degMock = await startFakeOpenAi((_body, res) => {
    degradeStep += 1
    if (degradeStep === 1) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'unsupported_parameter', param: 'tools', message: "Unsupported parameter: 'tools'" } }))
      return
    }
    return sendSse(res, '降级回复')
  })
  try {
    const out = await runToolLoop({
      baseUrl: degMock.baseUrl, model: 'm',
      messages: [{ role: 'system', content: sysWithTools }, { role: 'user', content: '聊' }],
      tools,
      executeTool: async () => 'x',
    })
    assert.equal(out.text, '降级回复')
    const req2 = degMock.requests[1].body
    assert.equal(req2.tools, undefined)
    assert.equal(req2.messages[0].content.includes('可用工具：'), false)
    assert.equal(req2.messages[0].content.includes('当前没有可用工具'), false)
    assert.equal(req2.messages[0].content.includes('工作台会话工具指引'), false)
    assert.match(req2.messages[0].content, /仅本次模型接口未接受工具调用参数/)
    assert.match(req2.messages[0].content, /不能据此判断插件、工具或用户权限已被关闭/)
  } finally {
    await degMock.close()
  }

  const schemaErrMock = await startFakeOpenAi((_body, res) => {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { code: 'invalid_function_parameters', param: 'tools[0].function.parameters', message: "Invalid schema for function 'work_session_settle_preview'" } }))
  })
  try {
    await assert.rejects(
      runToolLoop({
        baseUrl: schemaErrMock.baseUrl, model: 'm',
        messages: [{ role: 'system', content: sysWithTools }, { role: 'user', content: '聊' }],
        tools,
        executeTool: async () => 'x',
      }),
      err => err.status === 400,
    )
    assert.equal(schemaErrMock.requests.length, 1, '单项 schema 400 不得无工具重试')
  } finally {
    await schemaErrMock.close()
  }

  // 4) abort does NOT issue an extra final summary request
  const ac = new AbortController()
  let abortRuns = 0
  const abMock = await startFakeOpenAi((_body, res) => sendToolCall(res, { id: `ab_${abortRuns + 1}`, name: 'spin', args: { n: abortRuns } }))
  try {
    await assert.rejects(
      runToolLoop({
        baseUrl: abMock.baseUrl, model: 'm',
        messages: [{ role: 'user', content: '停' }],
        tools,
        signal: ac.signal,
        executeTool: async () => { abortRuns += 1; ac.abort(Object.assign(new Error('stop'), { name: 'AbortError' })); return 'ok' },
      }),
      { name: 'AbortError' },
    )
    assert.equal(abortRuns, 1)
    assert.equal(abMock.requests.length, 1)
  } finally {
    await abMock.close()
  }
})
