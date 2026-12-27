import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EPISODES } from '../../../core/contracts/spec.js'
import { createResources } from '../../shared/resources/index.js'
import { saveProviders } from '../../shared/models/store.js'
import { startPageServer } from '../page-server.js'

function stream(delta, usage) {
  const data = { choices: [{ delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }], usage }
  return new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
}

test('默认桌宠装配、自动提取、明确更正、跨会话读取与遗忘', async t => {
  const homeRoot = realpathSync(mkdtempSync(join(tmpdir(), 'fish-memory-default-')))
  const resources = createResources({ homeRoot, env: {} })
  const start = () => startPageServer({ homeRoot, dshRunning: false, logger: { warn() {}, info() {} } })
  let host
  const realFetch = globalThis.fetch
  const writes = [], reads = [], tools = []
  let pressure = false
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('https://companion.invalid/')) return realFetch(url, init)
    const req = JSON.parse(init.body)
    const last = req.messages.at(-1)
    if (req.messages[0].content.startsWith('你是长期记忆整理器')) {
      assert.equal(req.tools, undefined)
      const batch = JSON.parse(last.content).messages
      writes.push(batch.map(m => m.text))
      const events = batch.filter(m => m.text.includes('吉他')).map(({ line, text }) => ({
        line, topic: '吉他', action: '购买', date: null, place: text.includes('南街') ? '南街' : '北街',
        person: '', body: text.slice(text.indexOf('我在')),
      }))
      return stream({ content: JSON.stringify({ events }) })
    }
    if (req.messages[0].content.startsWith('压缩历史')) return stream({ content: '无细节的对话摘要' })
    const user = req.messages.findLast(m => m.role === 'user')?.content
    const tool = (name, args) => stream({ tool_calls: [{ id: name + reads.length, index: 0, type: 'function',
      function: { name, arguments: JSON.stringify(args) } }] })
    const fact = place => ({ topic: '吉他', action: '购买', body: '我在' + place + '买了吉他', place, person: '', date: '' })
    if (last.role === 'tool') {
      const result = JSON.parse(last.content)
      if (!Array.isArray(result)) {
        assert.equal(result.ok, true, JSON.stringify(result))
        return stream({ content: '模型确认了修改' })
      }
      reads.push(result)
      if (result.length) {
        const { id, revision } = result[0]
        if (user === '更正记忆，我在南街买了吉他') return tool('memory_update', { id, revision, ...fact('南街') })
        if (user === '请把买吉他的记录清掉') return tool('memory_forget', { id, revision, quote: user })
      }
      return stream({ content: result[0]?.place || '不确定' })
    }
    tools.push(req.tools?.map(tool => tool.function.name) ?? [])
    if (user === '把上一条存下来') return tool('memory_write', fact('东街'))
    if (user === '上一条不要保存') return tool('memory_skip', { quote: '我在西街买了吉他' })
    if (user === '记住，我在北街买了吉他') return tool('memory_write', fact('北街'))
    if (['吉他在哪里买的？', '更正记忆，我在南街买了吉他', '请把买吉他的记录清掉'].includes(user)) {
      return tool(EPISODES.searchTool, { subject: '吉他', terms: [], action: '买', place: '', time: [], modifiers: [], field: '地点' })
    }
    return stream({ content: '好的' }, { prompt_tokens: pressure ? 125000 : 80 })
  }
  t.after(async () => {
    await host?.close()
    globalThis.fetch = realFetch
    rmSync(homeRoot, { recursive: true, force: true, maxRetries: 4 })
  })
  host = await start()
  assert.ok(host.modules.memory.episodes)
  assert.equal(host.modules.memory.episodes.enabled(), true)
  saveProviders(resources.paths.models, [{ name: 'fixture', model: 'fake', baseUrl: 'https://companion.invalid' }])
  const send = async text => {
    const res = await host.runtime.send(text)
    assert.ok(res.ok, res.error)
    return host.runtime.getMessages().at(-1).text
  }
  pressure = true
  await send('我在北街买了吉他')
  assert.ok(tools[0].includes(EPISODES.workTool))
  assert.ok(tools[0].includes(EPISODES.searchTool))
  assert.ok(tools[0].includes('fish_schedule'))
  assert.deepEqual(writes, [])
  pressure = false
  await send('我们聊点别的')
  await host.modules.memory.whenIdle()
  assert.deepEqual(writes, [['我在北街买了吉他']])
  for (const phrase of ['忘记带吉他了，帮我想想怎么办', '忘掉吉他这件事是个例子，别真的删', '别记录日志，帮我修复这个报错', '你记错了']) {
    assert.equal(await send(phrase), '好的')
  }
  assert.equal(await send('吉他在哪里买的？'), '北街')
  assert.equal(await send('更正记忆，我在南街买了吉他'), '模型确认了修改')
  await host.close()
  host = await start()
  host.runtime.reset()
  assert.equal(await send('吉他在哪里买的？'), '南街')
  assert.equal(reads[0].length, 1)
  assert.equal(host.runtime.getEntries().length, 2)
  assert.equal(await send('请把买吉他的记录清掉'), '模型确认了修改')
  assert.equal(await send('吉他在哪里买的？'), '不确定')
  assert.equal(await send('记住，我在北街买了吉他'), '模型确认了修改')
  assert.equal(await send('吉他在哪里买的？'), '北街')
  assert.equal(existsSync(join(resources.home, EPISODES.root)), true)
  assert.equal(existsSync(resources.paths.memory), false)
  await host.close()
  await resources.updateConfig({ memory: { enabled: false } })
  host = await start()
  assert.equal(host.modules.memory.episodes, undefined)
  await send('你好')
  assert.ok(!tools.at(-1).includes(EPISODES.workTool) && !tools.at(-1).includes(EPISODES.searchTool))
  const toggle = async enabled => {
    const res = await realFetch('http://127.0.0.1:' + host.port + resources.routes.config, {
      method: 'PUT', body: JSON.stringify({ memory: { enabled } }),
    })
    assert.equal(res.status, 200)
  }
  await toggle(true)
  assert.equal(await send('吉他在哪里买的？'), '北街')
  const { signal } = host.modules.memory.episodes
  await toggle(false)
  assert.equal(signal.aborted, true)
  await send('再聊一会儿')
  assert.ok(!tools.at(-1).includes(EPISODES.searchTool))
  await toggle(true)
  assert.equal(host.modules.memory.episodes.signal.aborted, false)
  await send('你好')
  assert.ok(tools.at(-1).includes(EPISODES.workTool) && tools.at(-1).includes(EPISODES.searchTool))
  host.runtime.reset()
  // Reach the context threshold on the very turn that refers to the previous input.
  const before = writes.length
  pressure = true
  await send('我在东街买了吉他')
  assert.equal(await send('把上一条存下来'), '模型确认了修改')
  await send('我在西街买了吉他')
  assert.equal(await send('上一条不要保存'), '模型确认了修改')
  await host.modules.memory.whenIdle()
  assert.equal(writes.length, before)
  await send('闲聊')
  pressure = false
  await send('继续')
  await host.modules.memory.whenIdle()
  assert.deepEqual(writes.at(-1), ['闲聊'])
  const places = (await host.modules.memory.episodes.store.snapshot()).records.map(record => record.place)
  assert.deepEqual(places.sort(), ['东街', '北街'].sort())
})
