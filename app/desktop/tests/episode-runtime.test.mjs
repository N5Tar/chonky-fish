import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFishRuntime } from '../fish-runtime.js'
import { createEpisodeTurn, extractEpisodes } from '../modules/episode-memory.js'
import { EPISODES } from '../../../core/contracts/spec.js'
import { createEpisode } from '../../../core/modules/memory/episodes.js'
import { createEpisodeStore, readEpisodeCollections } from '../../shared/storage/memory/episodes.js'
import { episodePaths } from '../../shared/resources/episodes.js'
import { consumeEpisodeEvent, sourceKey, subscribeEpisodeEvents } from '../../shared/adapters/memory/episode-events.js'
import { getActiveProvider, saveProviders } from '../../shared/models/store.js'

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'cf-episodes-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

function stream(content, finish_reason = 'stop', usage) {
  const record = { choices: [{ delta: typeof content === 'string' ? { content } : content, finish_reason }], usage }
  return new Response('data: ' + JSON.stringify(record) + '\n\ndata: [DONE]\n\n')
}

test('按模型窗口提前压缩，原文异步消费，重启后使用摘要与最近完整轮次', async t => {
  const home = fixture(t)
  const modelFile = join(home, 'models.json')
  saveProviders(modelFile, [{ name: 'test', baseUrl: 'https://example.test', model: 'a', contextWindow: 4096 }])
  const requests = []
  const opts = {
    sessionFile: join(home, 'session.json'), getProvider: () => getActiveProvider(modelFile),
    fetchImpl: async (_, { body }) => {
      const { messages } = JSON.parse(body)
      requests.push(messages)
      if (messages[0].content.startsWith('压缩历史')) return stream('总结完成')
      return stream('收到', 'stop', { prompt_tokens: requests.length === 2 ? 3072 : 100 })
    },
  }
  const chat = createFishRuntime(opts)
  let through
  const batches = []
  const events = []
  chat.on('context/compaction', e => events.push(e))
  const listener = subscribeEpisodeEvents(chat, {
    enabled: () => true,
    store: { snapshot: () => ({ through }), form(_, key) { through = key } },
    extract: async messages => { batches.push(messages.map(item => item.text)); return [] },
  })
  await chat.send('第一条')
  await chat.send('第二条')
  assert.equal(events.length, 0)
  assert.ok((await chat.send('现在')).ok)
  assert.equal(events[0].reason, 'threshold')
  await listener.idle()
  assert.deepEqual(batches, [['第一条', '第二条']])
  assert.equal(requests.length, 4)
  assert.match(requests[2][1].content, /第一条/)
  assert.doesNotMatch(requests[2][1].content, /现在|第二条/)
  assert.match(requests[3][1].content, /总结完成/)
  assert.equal(requests[3][2].content, '第二条')
  assert.equal(requests[3].at(-1).content, '现在')
  listener.close()
  await chat.close()
  const reopened = createFishRuntime(opts)
  await reopened.send('继续')
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /第一条/)
  assert.equal(reopened.getEntries()[0].content, '第一条')
  await reopened.close()
})

test('摘要被截断时不推进边界，重试保留原文和工具配对', async t => {
  const file = join(fixture(t), 'session.json')
  const replies = [
    stream('收到'), stream('一半', 'length'), stream('摘要'),
    stream({ tool_calls: [{ index: 0, id: 'a', function: { name: 'echo', arguments: '{}' } }] }, 'tool_calls'),
    stream('答'),
  ]
  const sent = []
  const chat = createFishRuntime({
    sessionFile: file, getProvider: () => ({ model: 'm', contextWindow: 1024 }),
    fetchImpl: async (_, { body }) => { sent.push(JSON.parse(body)); return replies.shift() },
  })
  let count = 0
  chat.tools.register({ name: 'echo', description: 'test', execute: () => { count++; return '结果' } })
  await chat.send('长'.repeat(1200))
  assert.equal((await chat.send('第二轮')).ok, false)
  assert.equal(JSON.parse(readFileSync(file)).compaction, undefined)
  assert.ok((await chat.send('继续')).ok)
  assert.equal(count, 1)
  assert.match(sent[2].messages[1].content, /长长长/)
  assert.equal(sent.at(-1).messages.at(-1).content, '结果')
  await chat.close()
})

test('工具调用后再达到预算时保留结果且不重放工具', async t => {
  const requests = []
  let count = 0
  const chat = createFishRuntime({
    sessionFile: join(fixture(t), 'session.json'), getProvider: () => ({ model: 'm', contextWindow: 4096 }),
    fetchImpl: async (_, { body }) => {
      requests.push(JSON.parse(body))
      if (requests.length === 2) return stream({ tool_calls: [{ index: 0, id: 'a', function: { name: 'echo', arguments: '{}' } }] }, 'tool_calls')
      return stream('完成')
    },
  })
  chat.tools.register({ name: 'echo', description: 'test', execute: () => { count++; return '长'.repeat(3200) } })
  await chat.send('先前的事')
  assert.ok((await chat.send('执行')).ok)
  assert.equal(count, 1)
  assert.equal(requests.length, 4)
  assert.match(requests[2].messages[0].content, /压缩历史/)
  assert.deepEqual(requests.at(-1).messages.slice(-3).map(m => m.role), ['user', 'assistant', 'tool'])
  await chat.close()
})

test('桌宠自主跨项目查询，不持久化工作台工具结果，不向旁白开放', async t => {
  const requests = []
  const file = join(fixture(t), 'session.json')
  const chat = createFishRuntime({
    sessionFile: file, getProvider: () => ({ model: 'm' }),
    workMemory: () => query => [{ excerpt: '仅当轮可见' + query }],
    fetchImpl: async (_, { body }) => {
      requests.push(JSON.parse(body))
      if (requests.length === 1) return stream({ tool_calls: [{ index: 0, id: 'a',
        function: { name: 'work_memory_search', arguments: '{"query":"主题"}' } }] }, 'tool_calls')
      return stream('完成')
    },
  })
  let calls = 0
  chat.on('tool/result', () => calls++)
  await chat.send('我们上次用了什么配色？')
  await chat.send('闲聊')
  await chat.deliver(chat.sessionId, '查询项目', { wait: true })
  assert.equal(requests[0].tools[0].function.name, 'work_memory_search')
  assert.match(requests[1].messages.at(-1).content, /仅当轮可见主题/)
  assert.ok(requests[2].tools.some(t => t.function.name === 'work_memory_search'))
  assert.doesNotMatch(JSON.stringify(requests.slice(2)), /仅当轮可见/)
  assert.doesNotMatch(JSON.stringify(requests[3]), /work_memory_search/)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /仅当轮可见|work_memory_search/)
  assert.equal(calls, 0)
  await chat.close()
})

test('Pi 的历史回调在轮次结束后不能读取工作台、写入桌宠或补发压缩事件', async t => {
  let retained, calls = 0
  const chat = createFishRuntime({
    sessionFile: join(fixture(t), 's.json'),
    getEpisodes: () => ({ enabled: () => true, beginTurn: () => () => ++calls }),
    workMemory: () => () => ++calls,
    fallbackSend: async (_, options) => {
      retained = options
      assert.equal(await options.memory.execute('memory_write', {}), 1)
      return { text: '完成' }
    },
  })
  t.after(() => chat.close())
  chat.on('context/compaction', () => ++calls)
  assert.ok((await chat.send('保存这条')).ok)
  assert.deepEqual(await retained.memory.execute('memory_write', {}), [])
  assert.deepEqual(await retained.memory.execute('work_memory_search', { query: '项目' }), [])
  retained.onCompaction('threshold')
  assert.equal(calls, 1)
})

test('Pi 压缩开始即通知，整理等主人本轮跳过上一条后才取原话', async t => {
  const original = '我在北门学书法', previous = '每周三游泳'
  const batches = [], events = []
  let skipped
  const chat = createFishRuntime({
    sessionFile: join(fixture(t), 's.json'),
    getEpisodes: () => ({
      ownerId: 'fixture', enabled: () => true,
      beginTurn: (event, entry, signal) => createEpisodeTurn({
        text: entry.content, signal, enabled: () => true, previous: event.previous,
        markHandled() { entry.memoryHandled = true },
      }),
    }),
    fallbackSend: async (text, { onCompaction, memory }) => {
      if (text === '刚才那条不要记') {
        onCompaction('threshold')
        assert.deepEqual(events, [[original, previous]])
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(batches, [])
        skipped = await memory.execute('memory_skip', { quote: previous })
      } else if (text === '暂停') {
        onCompaction('threshold')
        listener.cancel()
      }
      return { text: '收到' }
    },
  })
  chat.on('context/compaction', event => events.push(event.messages.map(m => m.text)))
  const listener = subscribeEpisodeEvents(chat, {
    enabled: () => true, store: { snapshot: () => ({}), form() {} },
    extract: messages => { batches.push(messages.map(m => m.text)); return [] },
  })
  t.after(async () => { listener.close(); await chat.close() })
  for (const text of [original, previous, '刚才那条不要记']) {
    const result = await chat.send(text)
    assert.ok(result.ok, result.error)
  }
  await listener.idle()
  assert.deepEqual(skipped, { ok: true, skipped: true })
  assert.deepEqual(batches, [[original]])
  assert.ok((await chat.send('暂停')).ok)
  await listener.idle()
  assert.deepEqual(events.at(-1), [original])
  assert.deepEqual(batches, [[original]])
})

test('提取失败下次压缩再试，已处理的原话不重复，重置取消迟到写入', async t => {
  const chat = createFishRuntime({
    sessionFile: join(fixture(t), 's.json'),
    fallbackSend: async (text, { onCompaction }) => {
      if (text !== '第一条') onCompaction('threshold')
      return { text: '收到' }
    },
  })
  const batches = [], errors = [], commits = []
  const started = Promise.withResolvers(), finish = Promise.withResolvers()
  const listener = subscribeEpisodeEvents(chat, {
    enabled: () => true,
    store: {
      snapshot: () => ({ through: commits.at(-1) }),
      form: (_, through) => commits.push(through),
    },
    extract: async messages => {
      batches.push(messages.map(m => m.text))
      if (batches.length === 1) throw new Error('提取失败')
      if (batches.length === 3) {
        started.resolve()
        await finish.promise
      }
      return []
    },
    onError: error => errors.push(error),
  })
  try {
    await chat.send('第一条')
    assert.equal(batches.length, 0)
    await chat.send('第二条')
    await listener.idle()
    assert.deepEqual(errors, ['EPISODE_EXTRACTION_FAILED'])
    assert.equal(commits.length, 0)
    await chat.send('第三条')
    await listener.idle()
    await chat.send('第四条')
    await started.promise
    chat.reset()
    finish.resolve()
    await listener.idle()
    assert.deepEqual(batches, [['第一条'], ['第一条', '第二条'], ['第三条']])
    assert.equal(commits.length, 1)
  } finally {
    listener.close()
    await chat.close()
  }
})

test('无效提取不推进进度，重试逐行去重限量，保留其他行的有效事实', async () => {
  const facts = Array.from({ length: EPISODES.maxPerMessage + 1 }, (_, i) =>
    ({ line: 1, body: '选择第' + i + '项', topic: '选项', action: '选择' }))
  const last = { line: 2, body: '周三游泳', topic: '游泳', action: '安排' }
  const messages = [facts.map(f => f.body).join('，'), last.body].map((text, id) => ({ text, id, at: '2026-12-26' }))
  const event = { sessionId: 's', epoch: 1, messages }
  let through
  const saved = []
  const run = raw => consumeEpisodeEvent(event, {
    signal: new AbortController().signal, enabled: () => true,
    store: {
      snapshot: () => ({ through }),
      form(_, key, inputs) {
        saved.push(...inputs.map(input => createEpisode('a'.repeat(32), input)))
        through = key
      },
    },
    extract: (batch, options) => extractEpisodes(batch, options, () => raw),
  })
  const bad = { ...facts[0], date: '2026-02-30' }
  await assert.rejects(run('{'), SyntaxError)
  await assert.rejects(run('{"events":{}}'), /EPISODE_RESPONSE/)
  await assert.rejects(run(JSON.stringify({ events: [bad] })), /INVALID_EPISODE/)
  assert.equal(through, undefined)
  const events = [bad, ...Array(EPISODES.maxPerMessage + 1).fill(facts[0]), ...facts, last]
  await run(JSON.stringify({ events }))
  assert.equal(through, sourceKey(event, messages[1]))
  assert.deepEqual(saved.map(row => row.body), [...facts.slice(0, EPISODES.maxPerMessage), last].map(f => f.body))
  assert.equal(new Set(saved.map(row => row.sourceId)).size, saved.length)
  assert.equal(saved[0].sourceId, sourceKey(event, messages[0]))
  assert.equal(saved.at(-1).sourceId, through)
})

test('Markdown 持久化、重建、质疑、回滚、遗忘与过期写保护', t => {
  const resources = { paths: { home: fixture(t) } }
  const owner = 'a'.repeat(32)
  const paths = episodePaths(resources, owner)
  const store = createEpisodeStore(resources, owner)
  const { generation } = store.snapshot()
  const a = { sourceId: 'b'.repeat(32), topic: '吉他', action: '购买', place: '北街', body: '买了吉他' }
  const b = { ...a, sourceId: 'c'.repeat(32), action: '维修', place: '南街', body: '修了吉他' }
  store.form(generation, b.sourceId, [a, b])
  const snapshot = store.snapshot()
  const prior = snapshot.records.find(item => item.action === '购买').id
  const key = snapshot.records.find(item => item.action === '维修').id
  const change = (revision, type) => store.change(generation, key, revision, { type, prior, priorRevision: 1, basis: b.sourceId })
  const current = result => result.records.find(row => row.id === key)
  assert.equal(current(change(1, 'confirm')).prior.place, '北街')
  assert.match(readdirSync(paths.records).join(), /维修-吉他-/)
  unlinkSync(paths.index)
  assert.equal(current(store.snapshot()).prior.id, prior)
  assert.equal(current(change(2, 'dispute')).prior, undefined)
  change(3, 'confirm')
  assert.equal(current(change(4, 'undo')).prior, undefined)
  change(5, 'confirm')
  const next = store.change(generation, prior, 1, { type: 'forget' })
  assert.equal(next.records.length, 1)
  assert.equal(current(next).prior, undefined)
  assert.equal(next.through, b.sourceId)
  assert.throws(() => store.form(generation, null, [a]), /STALE_EPISODE/)
  assert.doesNotMatch(readFileSync(join(paths.records, readdirSync(paths.records)[0]), 'utf8'), new RegExp(prior))
})

test('文件名大小写更正和删除中断后，只读查询仍能找到其他记录且不会回写', t => {
  const resources = { paths: { home: fixture(t) }, work: true }
  const owner = '1'.repeat(32)
  const paths = episodePaths(resources, owner)
  const store = createEpisodeStore(resources, owner)
  const { generation } = store.snapshot()
  const lower = { sourceId: '2'.repeat(32), topic: 'docs', action: '配置', body: 'docs 目录' }
  const upper = { ...lower, topic: 'Docs', body: 'Docs 目录' }
  const other = { sourceId: '3'.repeat(32), topic: '发布', action: '准备', body: '发布说明' }
  const [id, keep] = store.form(generation, null, [lower, other]).value
  store.change(generation, id, 1, { type: 'correct', input: upper, basis: '4'.repeat(32) })
  assert.ok(readdirSync(paths.records).some(name => name.startsWith('配置-Docs-')))
  store.change(generation, keep, 1, { type: 'confirm', basis: '5'.repeat(32), prior: id, priorRevision: 2 })
  const state = JSON.stringify({ generation: '6'.repeat(32), pending: id })
  writeFileSync(paths.control, state)
  const rows = readEpisodeCollections(resources, [owner])
  assert.deepEqual(rows.map(row => row.record.id), [keep])
  assert.equal(rows[0].record.prior, undefined)
  assert.equal(readFileSync(paths.control, 'utf8'), state)
  assert.equal(readdirSync(paths.records).length, 2)
  assert.deepEqual(store.snapshot().records, rows.map(row => row.record))
  assert.equal(readdirSync(paths.records).length, 1)
})

test('直连冻结常驻前缀，更新隐式插在本轮前，压缩后重新建立基线', async t => {
  const requests = []
  let text = '第一版偏好'
  const chat = createFishRuntime({
    sessionFile: join(fixture(t), 'session.json'),
    getProvider: () => ({ baseUrl: 'https://example.test', model: 'test', contextWindow: 16384 }),
    getEpisodes: () => ({ ownerId: 'owner', enabled: () => true, beginTurn() {},
      residentSummary: () => ({ text, fingerprint: text }) }),
    fetchImpl: async (_, { body }) => {
      const { messages } = JSON.parse(body)
      if (messages[0].content.startsWith('压缩历史')) return stream('已压缩')
      requests.push(messages)
      return stream('好的', 'stop', { prompt_tokens: requests.length === 3 ? 13000 : 100 })
    },
  })
  t.after(() => chat.close())
  await chat.send('一')
  text = '第二版偏好'
  await chat.send('二')
  await chat.send('三')
  assert.match(requests[0][0].content, /第一版偏好/)
  assert.deepEqual(requests[1][0], requests[0][0])
  assert.deepEqual(requests[1].at(-2), { role: 'assistant', content: '<fish_memory_update>\n第二版偏好\n</fish_memory_update>' })
  assert.equal(requests[1].at(-1).content, '二')
  assert.equal(requests[2].filter(m => m.content.includes('<fish_memory_update>')).length, 1)
  assert.equal(chat.getEntries().find(row => row.implicitMemory).visible, false)
  await chat.send('四')
  assert.match(requests[3][0].content, /第二版偏好/)
  assert.doesNotMatch(JSON.stringify(requests[3]), /第一版偏好|fish_memory_update/)
  text = ''
  await chat.send('五')
  assert.match(requests[4].at(-2).content, /常驻记忆已清空/)
})
