import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createEpisode, episodeEvidence, reviseEpisode } from '../../../core/modules/memory/episodes.ts'
import { episodeSearchTool, episodeTools, searchEpisodes } from '../../../core/modules/memory/episode-tools.ts'
import { createEpisodeTurn, extractEpisodes } from '../modules/episode-memory.ts'
import { turnMemory } from '../chat-memory.ts'
import { personaPrompt } from '../pi-host.ts'
import { EPISODES } from '../../../core/contracts/spec.ts'
import { consumeEpisodeEvent, sourceKey } from '../../shared/adapters/memory/episode-events.ts'
import { redactSecrets } from '../../shared/adapters/memory/algorithms/redact.ts'
import { workExtractionSkill } from '../../shared/resources/episodes.ts'

const purchase = createEpisode('a'.repeat(32), { sourceId: 'b'.repeat(32), topic: '自行车', action: '购买',
  date: '2026-11-01', place: '北街', body: '今天我在北街买了蓝色自行车' })
const repair = createEpisode('c'.repeat(32), { sourceId: 'd'.repeat(32), topic: '自行车', action: '维修',
  date: '2026-12-24', place: '南街', person: '小夏', body: '今天是小夏帮我修好了自行车' })
const linked = reviseEpisode(repair, { type: 'confirm', prior: purchase.id, basis: repair.sourceId })
const data = [episodeEvidence(purchase), episodeEvidence(linked, purchase)]
const query = { subject: '单车', terms: ['自行车'], action: '修', time: ['2026-12-24'], modifiers: ['北街'], place: '南街', field: '人物' }
const ask = q => searchEpisodes(data, q)

test('工作台在重试时保留提取技能，发言日期与事件日期分开，桌宠维持自己的输入', async () => {
  const skill = workExtractionSkill()
  const record = { text: '旧仓库昨天停用', at: new Date(2026, 11, 27, 12).getTime(), sourceId: purchase.sourceId }
  const options = { signal: new AbortController().signal, responseRetries: 1 }
  const requests = []
  const result = await extractEpisodes([{ ...record, role: 'user' }], options, (prompt, input) => {
    requests.push(prompt)
    assert.equal(prompt.split(skill).length, 2)
    assert.deepEqual(JSON.parse(input).messages, [{ line: 1, role: 'user', sentOn: '2026-12-27', text: record.text }])
    if (requests.length === 1) return 'invalid'
    return JSON.stringify({ events: [{ line: 1, topic: '旧仓库', action: '停用', body: record.text, date: '2026-12-26' }] })
  })
  assert.equal(requests.length, 2)
  assert.equal(result[0].date, '2026-12-26')
  assert.equal(result[0].sourceId, record.sourceId)
  await extractEpisodes([record], options, (prompt, input) => {
    assert.ok(!prompt.includes(skill))
    assert.deepEqual(JSON.parse(input).messages, [{ line: 1, date: '2026-12-27', text: record.text }])
    return '{"events":[]}'
  })
})

test('工作台根据消息核对发言者和确认原话，单独建议不能成为用户偏好', async () => {
  const rows = [['user', '请列出方案'], ['assistant', '建议使用共享目录'], ['user', '就按这个方案执行'],
    ['assistant', '共享目录已启用']].map(([role, text], i) => ({ role, text, at: '2026-12-27', sourceId: String(i).repeat(32) }))
  const run = event => extractEpisodes(rows, { signal: new AbortController().signal }, (prompt, input) => {
    assert.match(prompt, /confirmationLine/)
    assert.deepEqual(JSON.parse(input).messages.map(m => m.role), rows.map(m => m.role))
    return JSON.stringify({ events: [event] })
  })
  const proposal = { line: 2, topic: '共享目录', action: '选择', body: '建议使用共享目录', sourceRole: 'user' }
  assert.deepEqual(await run(proposal), [])
  const accepted = { ...proposal, confirmationLine: 3, confirmation: '就按这个方案执行' }
  const [fact] = await run(accepted)
  assert.equal(fact.sourceRole, 'assistant')
  assert.equal(fact.confirmation, rows[2].text)
  for (const bad of [{ confirmationLine: 1 }, { confirmationLine: 4 }, { confirmation: '从未说过' }]) {
    await assert.rejects(run({ ...accepted, ...bad }), /EPISODE_QUOTE/)
  }
  const [result] = await run({ ...proposal, line: 4, kind: 'result', body: rows[3].text })
  assert.equal(episodeEvidence(createEpisode('e'.repeat(32), result)).kind, 'result')
  const [user] = await run({ line: 3, topic: '方案', action: '确认', body: rows[2].text, sourceRole: 'assistant' })
  assert.equal(user.sourceRole, 'user')
  assert.equal(data[0].sourceRole, undefined)
})

test('自动整理结合上下文提取话题、人物和地点，事实和确认仍须来自指定行', async () => {
  const rows = [['user', '请给我两个日志存储方案'], ['assistant', '方案 A 放在本地，方案 B 放在共享目录'],
    ['user', '就按第二个方案执行'], ['assistant', '已选择共享目录'],
    ['user', '昨天在北街遇到了小夏'], ['user', '她帮我修好了自行车']]
    .map(([role, text], i) => ({ role, text, at: '2026-12-27', sourceId: String(i).repeat(32) }))
  const run = events => extractEpisodes(rows, { signal: new AbortController().signal }, () => JSON.stringify({ events }))
  const choice = { line: 2, topic: '日志存储', action: '选择', body: '方案 B 放在共享目录',
    confirmationLine: 3, confirmation: '就按第二个方案执行' }
  const repair = { line: 6, topic: '自行车', person: '小夏', place: '北街', action: '维修', body: rows[5].text }
  const wrong = [{ ...choice, body: rows[3].text }, { ...choice, confirmation: rows[0].text }]
  await assert.rejects(run(wrong), /EPISODE_QUOTE/)
  const [saved, fixed] = await run([wrong[0], choice, wrong[1], repair])
  assert.equal(saved.sourceId, rows[1].sourceId)
  assert.equal(saved.topic, choice.topic)
  assert.equal(saved.sourceRole, 'assistant')
  assert.equal(saved.confirmation, choice.confirmation)
  assert.equal(fixed.sourceId, rows[5].sourceId)
  assert.equal(fixed.person, repair.person)
  assert.equal(fixed.place, repair.place)
})

test('自动整理逐条校验存储字段，只有主动排除的候选可作为空结果', async () => {
  const text = '我在北门学书法'
  const run = events => extractEpisodes([{ text, at: '2026-12-26', sourceId: purchase.sourceId }],
    { signal: new AbortController().signal }, () => JSON.stringify({ events }))
  const fact = { line: 1, topic: '书法', action: '学习', body: text }
  const invalid = [null, { line: 0 }, ...[{ action: null }, { action: '' }, { date: '2026-02-30' },
    { date: { toString: 1 } }, { topic: '字'.repeat(EPISODES.maxField + 1) }, { person: 2 }, { place: '北\n门' }]
    .map(fields => ({ ...fact, ...fields }))]
  const filtered = ['action', 'topic', 'person', 'place'].map(key => ({ ...fact, [key]: 'OTP: 123456' }))
  assert.deepEqual(await run(filtered), [])
  await assert.rejects(run([...filtered, ...invalid]), /EPISODE_LINE/)
  await assert.rejects(run([{ ...fact, date: '2026-02-30' }]), /INVALID_EPISODE/)
  assert.deepEqual(await run([...invalid, ...filtered, fact]), await run([fact]))
})

test('响应重试只处理无效结果，不重复合格项，也不吞掉中断或模型故障', async () => {
  const controller = new AbortController()
  const options = { signal: controller.signal, responseRetries: 1 }
  const rows = [{ text: '我在北门学书法', at: '2026-12-26', role: 'user', sourceId: purchase.sourceId }]
  const run = complete => extractEpisodes(rows, options, complete)
  const fact = { line: 1, topic: '书法', action: '学习', body: rows[0].text }
  let calls = 0
  const valid = await run(() => {
    calls++
    return JSON.stringify({ events: [fact, { ...fact, body: '未提及' }] })
  })
  assert.equal(valid.length, 1)
  assert.equal(calls, 1)
  await assert.rejects(run(() => undefined), /EPISODE_RESPONSE/)
  const offline = new SyntaxError('provider offline')
  calls = 0
  await assert.rejects(run(() => {
    if (++calls === 1) return '{"events":{}}'
    throw offline
  }), error => error === offline)
  assert.equal(calls, 2)
  await assert.rejects(run(() => {
    controller.abort()
    return 'bad response'
  }), { name: 'AbortError' })
})

test('桌面提示仅声明真实工具，启用记忆不依赖技能或文件', () => {
  const prompt = personaPrompt({ isActive: name => name !== 'companion.skills', memoryRoot: 'old-memory-root' }, episodeTools)
  assert.match(prompt, /memory_search/)
  assert.doesNotMatch(prompt, /读取记忆技能全文|old-memory-root|宿主处理/)
  assert.doesNotMatch(personaPrompt({ memoryRoot: 'old-memory-root' }), /old-memory-root|memory_search/)
})

test('七字段由 Agent 指定同义词和日期，当前地点与前一事件分开匹配', () => {
  assert.equal(Object.keys(episodeSearchTool.function.parameters.properties).length, 7)
  assert.equal(ask(query)[0].person, '小夏')
  assert.equal(ask(query)[0].prior.place, '北街')
  assert.equal(ask(query)[0].id, repair.id)
  assert.deepEqual(ask({ ...query, place: '北街' }), [])
  assert.deepEqual(ask({ ...query, time: ['2026-12-25'] }), [])
  assert.equal(ask({ ...query, time: ['2026-12-23..2026-12-25'] }).length, 1)
  assert.throws(() => ask({ ...query, path: '../private' }), /INVALID_QUERY/)
  const [doc] = searchEpisodes([{ topic: '六弦琴', action: '淘来', body: '淘来一把六弦琴' }],
    { subject: '吉他', terms: ['六弦琴'], action: '淘来' })
  assert.equal(doc.topic, '六弦琴')
})

test('只由明确工具操作建立前一事件，质疑暂停，解除后不能回滚', () => {
  assert.equal(repair.link.prior, null)
  assert.equal(linked.link.prior, purchase.id)
  const disputed = reviseEpisode(linked, { type: 'dispute', basis: repair.sourceId })
  assert.equal(episodeEvidence(disputed, purchase).prior, undefined)
  const dropped = reviseEpisode(disputed, { type: 'withdraw', basis: repair.sourceId })
  assert.deepEqual(dropped.history, [])
  assert.throws(() => reviseEpisode(dropped, { type: 'undo' }), /NO_EPISODE_HISTORY/)
})

test('多条候选返回证据，宿主不按条数替模型决定歧义或答案', () => {
  const records = [
    { topic: '红围巾', action: '丢失', place: '青石桥', person: '阿棠', body: '阿棠帮忙' },
    { topic: '蓝围巾', action: '丢失', place: '白塔公园', person: '小钟', body: '小钟帮忙' },
  ]
  const hints = searchEpisodes(records, { subject: '围巾' })
  assert.equal(hints.length, 2)
  assert.ok(hints.every(item => !item.ambiguous && item.body && item.person))
  assert.equal(searchEpisodes(records, { subject: '围巾', place: '青石桥' })[0].person, '阿棠')
})

test('先检索再定位，不能伪造 ID、版本、引文或复用上一轮检索结果', async () => {
  let writes = 0, handled = 0
  const store = { change() { writes++; return { records: [] } } }
  const turn = () => createEpisodeTurn({
    text: '请把我以前买的那辆单车从记录里去掉', signal: AbortSignal.timeout(3000), sourceId: purchase.sourceId,
    enabled: () => true, lookup: () => [{ store, generation: 'g', record: data[0] }], markHandled() { handled++ },
  })
  const execute = turn()
  const request = { id: purchase.id, revision: 1, quote: '从记录里去掉' }
  assert.equal((await execute('memory_forget', request)).error, 'SEARCH_FIRST')
  await execute('memory_search', { subject: '单车' })
  for (const patch of [{ revision: 2 }, { quote: '从此忘掉' }, { id: repair.id }, { path: 'hi' }]) {
    assert.equal((await execute('memory_forget', { ...request, ...patch })).ok, false)
  }
  assert.equal((await turn()('memory_forget', request)).ok, false)
  assert.equal(writes, 0)
  assert.equal((await execute('memory_forget', request)).ok, true)
  assert.equal(writes, 1)
  assert.equal(handled, 1)
})

test('一次追记上一条中的多件事，只消费该条来源一次', async () => {
  const facts = [], source = { text: '我在北门学书法，周三去游泳。', markHandled() { handled++ } }
  let handled = 0
  const store = {
    snapshot: () => ({ generation: 'g' }),
    form(generation, _, [fact]) {
      facts.push(fact)
      return { records: [], value: [fact.sourceId], generation }
    },
  }
  const execute = createEpisodeTurn({
    text: '这两个安排都存起来吧', sourceId: purchase.sourceId, signal: AbortSignal.timeout(3000),
    enabled: () => true, current: () => store, previous: () => !handled ? source : undefined, markHandled() {},
  })
  for (const [topic, body] of [['书法', '我在北门学书法'], ['游泳', '周三去游泳']]) {
    assert.ok((await execute('memory_write', { topic, action: '安排', body })).ok)
  }
  assert.equal(handled, 1)
  assert.equal(new Set(facts.map(item => item.sourceId)).size, 2)
  assert.equal((await execute('memory_write', { topic: '下棋', action: '安排', body: '去下棋' })).error, 'EPISODE_QUOTE')
  assert.equal(facts.length, 2)
})

test('凭据不送提取器，拒收模型编造的引文', async () => {
  const options = { signal: new AbortController().signal }
  const call = text => extractEpisodes([{ text, at: '2026-12-26', sourceId: purchase.sourceId }], options,
    async () => JSON.stringify({ events: [{ line: 1, topic: '单车', body: '买了跑车', place: '', person: '' }] }))
  assert.deepEqual(await call('密码是测试值'), [])
  assert.deepEqual(await call('API_KEY=example-fixture'), [])
  await assert.rejects(call('密码登录功能改成双因素认证'), /EPISODE_QUOTE/)
  await assert.rejects(call('买了单车'), /EPISODE_QUOTE/)
})

test('中英文凭据不送整理模型，过滤后按新行号追溯原消息，正常讨论仍可提取', async () => {
  assert.equal(redactSecrets('OTP: 123456 passcode=123456 API key: mock-secret'),
    'OTP: [REDACTED_SECRET] passcode=[REDACTED_SECRET] API key: [REDACTED_SECRET]')
  const secrets = ['验证码 123456', '登录密码 123456', 'OTP: 123456', 'passcode=123456',
    '短信验证码123456，5分钟内有效。', '验证码【654321】', '验证码（１２３４）', '登录密码123456',
    '密码(abc123)', '登录密码 [ 123456 ]', '验证码“654321”',
    'API key: mock-secret', 'OTP 123456', '我的密码 abc12345', '{"验证码":"654321"}', 'API Key：mock-secret']
  const topics = ['登录密码改成了双因素认证，密码8位以上', '我负责验证码登录，表单注明验证码（6位）', 'We use a password manager and rotate API keys.']
  const rows = [...secrets, ...topics].map((text, i) => ({ text, sourceId: String(i), at: '2026-12-26' }))
  const options = { signal: new AbortController().signal }
  assert.deepEqual(await extractEpisodes(rows.slice(0, secrets.length), options, () => assert.fail('纯凭据批次不应调用模型')), [])
  const result = await extractEpisodes(rows, options, (_, input) => {
    const { messages } = JSON.parse(input)
    assert.deepEqual(messages.map(row => row.text), topics)
    assert.deepEqual(messages.map(row => row.line), [1, 2, 3])
    return JSON.stringify({ events: [{ line: 2, body: topics[1], topic: '验证码', action: '负责' }] })
  })
  assert.deepEqual(result.map(row => row.sourceId), [rows.at(-2).sourceId])
})

test('自动整理和显式写入都排除含凭据的动作，保留同批正常事实', async () => {
  const text = '我在北门学书法，周三去游泳'
  const options = { signal: new AbortController().signal }
  const unsafe = { topic: '书法', body: '我在北门学书法', action: 'OTP: 123456' }
  const safe = { topic: '游泳', body: '周三去游泳', action: '安排' }
  const extract = events => extractEpisodes([{ text, at: '2026-12-26', sourceId: purchase.sourceId }], options,
    () => JSON.stringify({ events: events.map(item => ({ line: 1, ...item })) }))
  assert.deepEqual((await extract([unsafe, safe])).map(row => row.action), ['安排'])
  await assert.rejects(extract([{ ...safe, action: null }]), /EPISODE_RESPONSE/)
  const write = source => createEpisodeTurn({
    text: source, sourceId: purchase.sourceId, ...options, enabled: () => true,
    current: () => ({ snapshot: () => ({ generation: 'g' }) }),
  })
  assert.equal((await write(text)('memory_write', unsafe)).error, 'EPISODE_EXCLUDED')
  for (const credential of ['验证码 123456', '验证码123456', '登录密码【123456】']) {
    assert.equal((await write(text + '，' + credential)('memory_write', safe)).error, 'EPISODE_EXCLUDED')
  }
})

test('长原话按预算拆批，跨边界凭据整条排除，重试从最后成功的分段继续', async () => {
  const text = '甲'.repeat(EPISODES.batchChars - 1) + '🐟' + '乙'.repeat(EPISODES.batchChars) + '结束'
  const secret = 'x'.repeat(EPISODES.batchChars - 6) + ' API_KEY=fixture-secret'
  const event = { sessionId: 's', epoch: '1', messages: [{ id: 'a', text }, { id: 'b', text: secret }] }
  const signal = new AbortController().signal
  const saved = [], acknowledged = new Set()
  let through, reject = true
  const process = () => consumeEpisodeEvent(event, {
    signal, enabled: () => true,
    store: {
      snapshot: () => ({ generation: 's', through }),
      form(_, key, inputs, cursor) {
        assert.equal(cursor, through)
        assert.deepEqual(inputs, [])
        through = key
      },
    },
    extract(parts) {
      assert.equal(parts.length, 1)
      assert.ok(parts[0].text.isWellFormed() && parts[0].text.length <= EPISODES.batchChars)
      if (reject && saved.length) throw new Error('temporary')
      saved.push(parts[0].text)
      return []
    },
    onCommit(_, batch) { for (const row of batch) acknowledged.add(row.id) },
  })
  await assert.rejects(process(), /temporary/)
  assert.equal(acknowledged.size, 0)
  reject = false
  await process()
  assert.equal(saved.join(''), text)
  assert.equal(through, sourceKey(event, event.messages.at(-1)))
  assert.deepEqual([...acknowledged], ['a', 'b'])
  acknowledged.clear()
  await process()
  assert.equal(saved.join(''), text)
  assert.deepEqual([...acknowledged], ['a', 'b'])
})

test('关联与历史都由 Agent 显式操作，跨会话来源停用后立即失效', async () => {
  const operations = []
  let allowed = true
  const store = {
    audit(id, revision) { operations.push([id, revision]); return [] },
    change(_, id, revision, change) { operations.push(change); return { records: data } },
  }
  const execute = createEpisodeTurn({
    text: '把这两份资料串起来', signal: new AbortController().signal, sourceId: purchase.sourceId,
    enabled: handle => !handle || (handle === store && allowed),
    lookup: () => data.map(record => ({ store, generation: 'g', record })), markHandled() {},
  })
  const target = { id: linked.id, revision: linked.revision }
  await execute('memory_search', query)
  assert.deepEqual(await execute('memory_history', target), [])
  const link = { ...target, operation: 'confirm', priorId: purchase.id, quote: '串起来' }
  assert.ok((await execute('memory_link', link)).ok)
  assert.equal(operations[1].prior, purchase.id)
  assert.equal(operations[1].priorRevision, 1)
  allowed = false
  assert.equal((await execute('memory_history', target)).error, 'EPISODE_DISABLED')
  assert.equal((await execute('memory_forget', { ...target, quote: '串起来' })).error, 'EPISODE_DISABLED')
  assert.equal(operations.length, 2)
})

test('混合工具调用只去掉私有检索，保留常规调用及其对应结果', () => {
  const turn = turnMemory({ execute() {}, workSearch() {} })
  const message = turn.persistent({ role: 'assistant', content: '私有中间文本',
    tool_calls: ['memory_search', 'echo', 'work_memory_search'].map((name, id) => ({ id, function: { name } })) })
  assert.deepEqual(message.tool_calls.map(t => t.id), [1])
  assert.equal(message.content, null)
  assert.equal(turn.persistent({ role: 'tool', tool_call_id: 0 }), null)
  assert.equal(turn.persistent({ role: 'tool', tool_call_id: 1 }).role, 'tool')
  assert.equal(turn.persistent({ role: 'tool', tool_call_id: 2 }), null)
})
