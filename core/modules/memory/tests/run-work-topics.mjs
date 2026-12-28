import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EPISODES } from '../../../contracts/spec.js'
import {
  collectWorkTopics,
  dedupeWorkTopics,
  matchWorkTopics,
  normalizeWorkTopics,
  resolveActiveWorkTopics,
  resolveSessionWorkTopics,
  sameWorkTopics,
} from '../algorithms/work-topics.js'
import { formatResidentMemory, residentSearchRecords } from '../algorithms/resident-format.js'
import { createEpisode, episodeEvidence, reviseEpisode, validateEpisode } from '../episodes.js'
import { applyResidentChanges, emptyResident, validateResidentDocument } from '../resident.js'
import {
  companionExtractionPrompt,
  parseExtractionBatch,
  searchEpisodes,
  workExtractionPrompt,
} from '../episode-tools.js'

const idOf = ch => ch.repeat(32)
const ev = (quote, role = 'user') => [{ quote, role }]
const topicOpts = { maxItems: EPISODES.maxWorkTopics, maxChars: EPISODES.maxWorkTopicChars }

test('normalizeWorkTopics / dedupeWorkTopics / sameWorkTopics 区分缺失、通用与去重边界', () => {
  assert.equal(normalizeWorkTopics(undefined, topicOpts), undefined)
  assert.deepEqual(normalizeWorkTopics([], topicOpts), [])
  assert.deepEqual(normalizeWorkTopics([' 数据同步 ', '数据同步', 'Sync', 'sync', 'Ｓｙｎｃ'], topicOpts), ['数据同步', 'Sync'])
  assert.deepEqual(normalizeWorkTopics(['a', 'b', 'c', 'd', ' A '], topicOpts), ['a', 'b', 'c', 'd'])
  assert.equal(normalizeWorkTopics(['字'.repeat(EPISODES.maxWorkTopicChars)], topicOpts).length, 1)

  for (const bad of [null, '数据同步', 123, {}, [''], ['   '], ['a\nb'], ['字'.repeat(EPISODES.maxWorkTopicChars + 1)], ['a', 'b', 'c', 'd', 'e'], [42]]) {
    assert.throws(() => normalizeWorkTopics(bad, topicOpts), /INVALID_WORK_TOPICS/)
  }
  assert.throws(() => normalizeWorkTopics([' 空白 '], { ...topicOpts, strict: true }), /INVALID_WORK_TOPICS/)
  assert.throws(() => normalizeWorkTopics(['Dup', 'dup'], { ...topicOpts, strict: true }), /INVALID_WORK_TOPICS/)

  assert.equal(dedupeWorkTopics(undefined), undefined)
  assert.deepEqual(dedupeWorkTopics([]), [])
  assert.deepEqual(dedupeWorkTopics(['[REDACTED_SECRET]', '[REDACTED_SECRET]', '', 'a\nb', 1, ' 调度 ']), ['[REDACTED_SECRET]', '调度'])

  assert.equal(sameWorkTopics(undefined, undefined), true)
  assert.equal(sameWorkTopics(undefined, []), false)
  assert.equal(sameWorkTopics([], undefined), false)
  assert.equal(sameWorkTopics([], []), true)
  assert.equal(sameWorkTopics(['Alpha', 'Beta'], ['beta', 'alpha']), true)
  assert.equal(sameWorkTopics(['Alpha'], ['Alpha', 'Beta']), false)
})

test('matchWorkTopics 与 resolveSessionWorkTopics 实现宽主题召回、误命中抑制、短追问衔接与切换', () => {
  const doc = {
    version: EPISODES.version,
    revision: 1,
    preferences: [
      { id: idOf('1'), zone: 'preferences', revision: 1, scope: '需求确认', rule: '先确认目标再动手', workTopics: [], evidence: ev('先确认目标'), updatedAt: '2026-12-28T00:00:00Z' },
      { id: idOf('2'), zone: 'preferences', revision: 1, scope: '同步总开关策略', rule: '关闭时停止所有读写', workTopics: ['数据同步'], evidence: ev('关闭时停止所有读写'), updatedAt: '2026-12-28T00:00:00Z' },
      { id: idOf('3'), zone: 'preferences', revision: 1, scope: '执行角色分工', rule: '按职责分配任务', workTopics: ['协作编排'], evidence: ev('按职责分配任务'), updatedAt: '2026-12-28T00:00:00Z' },
      { id: idOf('4'), zone: 'preferences', revision: 1, scope: '存量未分类条目', rule: '保留旧红线', evidence: ev('保留旧红线'), updatedAt: '2026-12-28T00:00:00Z' },
    ],
    pitfalls: [
      { id: idOf('5'), zone: 'pitfalls', revision: 1, scenario: '同步保存错误提示', mistake: '吞掉错误码', fix: '显示阶段和脱敏错误码', workTopics: ['数据同步'], evidence: ev('显示阶段和脱敏错误码'), updatedAt: '2026-12-28T00:00:00Z' },
      { id: idOf('6'), zone: 'pitfalls', revision: 1, scenario: '跨模块状态共享', mistake: '双份缓存', fix: '统一来源', workTopics: ['数据同步', '协作编排'], evidence: ev('统一来源'), updatedAt: '2026-12-28T00:00:00Z' },
    ],
    workflows: [
      { id: idOf('7'), zone: 'workflows', revision: 1, trigger: '角色头像映射', steps: ['核对角色标识', '绑定对应图标'], workTopics: ['协作编排'], evidence: ev('绑定对应图标'), updatedAt: '2026-12-28T00:00:00Z' },
      { id: idOf('8'), zone: 'workflows', revision: 1, trigger: 'UI 样式检查', steps: ['检查对比度'], workTopics: ['ui'], evidence: ev('检查对比度'), updatedAt: '2026-12-28T00:00:00Z' },
    ],
  }
  assert.deepEqual(collectWorkTopics(doc), ['ui', '协作编排', '数据同步'])

  // Exact theme and entry-level queries pull the entire broad theme.
  assert.deepEqual(matchWorkTopics(doc, '排查数据同步的逻辑'), ['数据同步'])
  assert.deepEqual(matchWorkTopics(doc, '调整同步保存错误提示文案'), ['数据同步'])
  assert.deepEqual(matchWorkTopics(doc, '看看角色头像映射怎么配'), ['协作编排'])
  assert.deepEqual(matchWorkTopics(doc, '同步总开关和角色头像映射都要看').sort(), ['协作编排', '数据同步'])

  // Precision checks: generic suffix or unrelated wording must not falsely activate a topic.
  assert.deepEqual(matchWorkTopics(doc, '检查 build 脚本是否正常'), [])
  assert.deepEqual(matchWorkTopics(doc, '登录页表单的错误提示颜色太浅了'), [])
  assert.deepEqual(matchWorkTopics(doc, '今天帮我整理一下会议纪要和行程安排'), [])
  assert.deepEqual(matchWorkTopics(doc, '同步系统设置里的外观主题'), [])

  // Follow-up continuity -> weak bridge -> switch -> unrelated reset -> no stale resurrection.
  const opts = {
    maxActive: EPISODES.maxWorkTopics,
    maxFollowUpChars: EPISODES.maxTopicFollowUpChars,
    maxBridgeChars: EPISODES.maxTopicBridgeChars,
  }
  assert.deepEqual(resolveSessionWorkTopics(doc, ['调整同步保存错误提示'], ['继续'], opts), ['数据同步'])
  assert.deepEqual(resolveSessionWorkTopics(doc, ['调整同步保存错误提示'], ['那错误码呢？'], opts), ['数据同步'])
  assert.deepEqual(resolveSessionWorkTopics(doc, ['调整同步保存错误提示'], [''], opts), ['数据同步'])
  assert.deepEqual(resolveSessionWorkTopics(doc, ['调整同步保存错误提示', '继续'], ['换成角色头像映射吧'], opts), ['协作编排'])
  assert.deepEqual(resolveSessionWorkTopics(doc, ['换成角色头像映射吧'], ['帮我整理一份对外发布的变更说明和注意事项'], opts), [])
  assert.deepEqual(resolveSessionWorkTopics(doc, ['换成角色头像映射吧', '帮我整理一份对外发布的变更说明和注意事项'], ['继续'], opts), [])
  // Unrelated short new tasks and explicit topic switches must not inherit the prior topic by length alone.
  const reproDoc = {
    preferences: [{ scope: '记忆列表与保存错误提示', rule: '根据读写结果提示', workTopics: ['记忆系统'] }],
  }
  assert.deepEqual(resolveSessionWorkTopics(reproDoc, ['优化记忆系统'], ['帮我写封邮件'], opts), [])
  assert.deepEqual(resolveSessionWorkTopics(reproDoc, ['优化记忆系统'], ['换个话题'], opts), [])
  assert.deepEqual(resolveSessionWorkTopics(reproDoc, ['优化记忆系统'], ['浏览器控制'], opts), [])
  assert.deepEqual(resolveSessionWorkTopics(reproDoc, ['优化记忆系统'], ['好的，帮我写封邮件'], opts), [])
  assert.deepEqual(resolveSessionWorkTopics(reproDoc, ['优化记忆系统'], ['这个浏览器控制'], opts), [])
  assert.deepEqual(resolveSessionWorkTopics(reproDoc, ['优化记忆系统'], ['继续，顺便写封邮件'], opts), [])
  assert.deepEqual(resolveSessionWorkTopics(reproDoc, ['优化记忆系统'], ['write an email'], opts), [])
  assert.deepEqual(resolveSessionWorkTopics(reproDoc, ['优化记忆系统'], ['继续'], opts), ['记忆系统'])
  assert.deepEqual(resolveSessionWorkTopics(reproDoc, ['优化记忆系统'], ['可以的，试一下'], opts), ['记忆系统'])
  assert.deepEqual(resolveSessionWorkTopics(reproDoc, ['优化记忆系统'], ['那这个提示呢？'], opts), ['记忆系统'])
  assert.deepEqual(resolveSessionWorkTopics(reproDoc, ['优化记忆系统'], ['那这个呢？'], opts), ['记忆系统'])
  assert.deepEqual(resolveSessionWorkTopics(reproDoc, ['优化记忆系统'], ['ok, try it'], opts), ['记忆系统'])
  assert.deepEqual(resolveSessionWorkTopics(reproDoc, ['优化记忆系统'], ['换个话题，继续'], opts), [])
  // A deleted/renamed topic cannot remain stuck in previousTopics.
  assert.deepEqual(resolveActiveWorkTopics(doc, '继续', ['已删除主题'], opts), [])
})

test('formatResidentMemory 在过滤模式下优先通用与存量，去重多主题条目，无关话题不注入', () => {
  const doc = {
    version: EPISODES.version,
    revision: 1,
    preferences: [
      { id: idOf('a'), zone: 'preferences', revision: 1, scope: '通用习惯', rule: '先对齐目标', workTopics: [], evidence: ev('先对齐目标'), updatedAt: '2026-12-28T00:00:00Z' },
      { id: idOf('b'), zone: 'preferences', revision: 1, scope: '存量规则', rule: '旧红线仍生效', evidence: ev('旧红线'), updatedAt: '2026-12-28T00:00:00Z' },
      { id: idOf('c'), zone: 'preferences', revision: 1, scope: '同步规则', rule: '开关关闭停写', workTopics: ['数据同步'], evidence: ev('开关关闭停写'), updatedAt: '2026-12-28T00:00:00Z' },
      { id: idOf('d'), zone: 'preferences', revision: 1, scope: '编排规则', rule: '按职责分工', workTopics: ['协作编排'], evidence: ev('按职责分工'), updatedAt: '2026-12-28T00:00:00Z' },
    ],
    pitfalls: [
      { id: idOf('e'), zone: 'pitfalls', revision: 1, scenario: '交叉坑', mistake: '错', fix: '对', workTopics: ['数据同步', '协作编排'], evidence: ev('对'), updatedAt: '2026-12-28T00:00:00Z' },
    ],
    workflows: [],
  }
  const full = formatResidentMemory(doc, 4000)
  assert.equal(full.omittedCount, undefined)
  assert.match(full.text, /同步规则/)
  assert.match(full.text, /编排规则/)

  const unrelated = formatResidentMemory(doc, 4000, { activeTopics: [] })
  assert.match(unrelated.text, /通用习惯/)
  assert.match(unrelated.text, /存量规则/)
  assert.doesNotMatch(unrelated.text, /同步规则|编排规则|交叉坑|数据同步|协作编排/)
  assert.equal(unrelated.omittedCount, 3)
  assert.deepEqual(unrelated.omittedWorkTopics, ['协作编排', '数据同步'])

  const matched = formatResidentMemory(doc, 4000, { activeTopics: ['数据同步', '协作编排'] })
  assert.equal((matched.text.match(/\[交叉坑\]/g) ?? []).length, 1)
  assert.equal(matched.omittedCount, 0)
  assert.equal(matched.chars, matched.text.length)

  // General/legacy entries take priority when budget is tight.
  const tight = formatResidentMemory(doc, 100, { activeTopics: ['数据同步'] })
  assert.ok(tight.chars <= 100)
  assert.match(tight.text, /通用习惯/)
  assert.equal(tight.truncated, true)

  // Scoped-only store returns empty text when topic does not match.
  const scopedOnly = {
    version: EPISODES.version,
    revision: 1,
    preferences: [doc.preferences[2]],
    pitfalls: [],
    workflows: [],
  }
  const emptyTurn = formatResidentMemory(scopedOnly, 4000, { activeTopics: [] })
  assert.equal(emptyTurn.text, '')
  assert.equal(emptyTurn.chars, 0)
  assert.equal(emptyTurn.omittedCount, 1)
  assert.deepEqual(emptyTurn.omittedWorkTopics, ['数据同步'])

  const records = residentSearchRecords(doc)
  assert.deepEqual(records.find(r => r.id === idOf('a')).workTopics, [])
  assert.equal(Object.hasOwn(records.find(r => r.id === idOf('b')), 'workTopics'), false)
  assert.deepEqual(records.find(r => r.id === idOf('e')).workTopics, ['数据同步', '协作编排'])
})

test('resident 保留旧数据语义、更新留修订与证据、fromId 拆分继承且 remove 硬删', () => {
  const legacyDoc = {
    version: EPISODES.version,
    revision: 1,
    preferences: [{
      id: idOf('1'),
      zone: 'preferences',
      revision: 1,
      scope: '混杂旧条',
      rule: '先对齐目标；关闭同步停止写入',
      evidence: ev('证据一').concat(ev('证据二'), ev('证据三')),
      updatedAt: '2026-12-27T00:00:00Z',
    }],
    pitfalls: [],
    workflows: [],
  }
  const validated = validateResidentDocument(legacyDoc)
  assert.equal(Object.hasOwn(validated.preferences[0], 'workTopics'), false)

  // Updating content without workTopics preserves existing workTopics.
  const classified = applyResidentChanges(validated, [{
    op: 'update', zone: 'preferences', id: idOf('1'), expectedRevision: 1,
    scope: '混杂旧条', rule: '先对齐目标', workTopics: [],
    evidence: ev('拆成通用和同步'),
  }], { createId: () => idOf('9'), now: '2026-12-28T01:00:00Z' })
  assert.equal(classified.changed, true)
  const updated = classified.doc.preferences[0]
  assert.equal(updated.revision, 2)
  assert.deepEqual(updated.workTopics, [])
  assert.equal(updated.history.length, 1)
  assert.equal(updated.history[0].revision, 1)
  assert.equal(Object.hasOwn(updated.history[0], 'workTopics'), false)
  assert.deepEqual(updated.history[0].evidence.map(item => item.quote), ['证据一', '证据二', '证据三'])

  // Stale expectedRevision fails loudly without mutating.
  assert.throws(() => applyResidentChanges(classified.doc, [{
    op: 'update', zone: 'preferences', id: idOf('1'), expectedRevision: 1,
    scope: '混杂旧条', rule: '改写', evidence: ev('新证据'),
  }], { createId: () => idOf('8') }), /STALE_RESIDENT/)

  // Content update omitting workTopics keeps [].
  const kept = applyResidentChanges(classified.doc, [{
    op: 'update', zone: 'preferences', id: idOf('1'),
    scope: '混杂旧条', rule: '先复述对齐目标', evidence: ev('证据一'),
  }], { createId: () => idOf('8'), now: '2026-12-28T02:00:00Z' })
  assert.deepEqual(kept.doc.preferences[0].workTopics, [])
  assert.equal(kept.doc.preferences[0].revision, 3)

  // Splitting with fromId inherits original evidence.
  const split = applyResidentChanges(kept.doc, [{
    op: 'add', zone: 'preferences', fromId: idOf('1'),
    scope: '同步总开关', rule: '关闭同步停止写入', workTopics: ['数据同步', '数据同步'],
    evidence: ev('拆分说明'),
  }], { createId: () => idOf('2'), now: '2026-12-28T03:00:00Z' })
  const created = split.doc.preferences.find(item => item.id === idOf('2'))
  assert.deepEqual(created.workTopics, ['数据同步'])
  assert.ok(created.evidence.some(item => item.quote === '拆分说明'))
  assert.ok(created.evidence.some(item => item.quote === '证据一'))

  // Missing fromId rejects cleanly.
  assert.throws(() => applyResidentChanges(split.doc, [{
    op: 'add', zone: 'preferences', fromId: idOf('f'),
    scope: '无效拆分', rule: '不应落盘', evidence: ev('测试'),
  }], { createId: () => idOf('3') }), /MISSING_RESIDENT/)

  // Explicit remove hard-deletes with no retained copy.
  const removed = applyResidentChanges(split.doc, [{
    op: 'remove', zone: 'preferences', id: idOf('2'), evidence: ev('删除'),
  }], { createId: () => idOf('4') })
  assert.equal(removed.doc.preferences.length, 1)

  // Metadata-only classify preserves original text and evidence, enforces revision and unclassified state.
  const legacyOnly = validateResidentDocument(legacyDoc)
  const autoClassified = applyResidentChanges(legacyOnly, [{
    op: 'classify', zone: 'preferences', id: idOf('1'), expectedRevision: 1, workTopics: ['数据同步', ' 数据同步 '],
  }], { createId: () => idOf('7'), now: '2026-12-28T04:00:00Z' })
  assert.equal(autoClassified.changed, true)
  const clsEntry = autoClassified.doc.preferences[0]
  assert.equal(clsEntry.revision, 2)
  assert.equal(clsEntry.scope, legacyOnly.preferences[0].scope)
  assert.equal(clsEntry.rule, legacyOnly.preferences[0].rule)
  assert.deepEqual(clsEntry.evidence, legacyOnly.preferences[0].evidence)
  assert.deepEqual(clsEntry.workTopics, ['数据同步'])
  assert.equal(clsEntry.history[0].revision, 1)
  assert.equal(Object.hasOwn(clsEntry.history[0], 'workTopics'), false)
  assert.throws(() => applyResidentChanges(autoClassified.doc, [{
    op: 'classify', zone: 'preferences', id: idOf('1'), expectedRevision: 1, workTopics: [],
  }], { createId: () => idOf('7') }), /STALE_RESIDENT/)
  assert.throws(() => applyResidentChanges(autoClassified.doc, [{
    op: 'classify', zone: 'preferences', id: idOf('1'), expectedRevision: 2, workTopics: [],
  }], { createId: () => idOf('7') }), /ALREADY_CLASSIFIED/)
  assert.throws(() => applyResidentChanges(legacyOnly, [{
    op: 'classify', zone: 'preferences', id: idOf('f'), expectedRevision: 1, workTopics: [],
  }], { createId: () => idOf('7') }), /MISSING_RESIDENT/)
  assert.throws(() => applyResidentChanges(legacyOnly, [{
    op: 'classify', zone: 'preferences', id: idOf('1'), expectedRevision: 1,
  }], { createId: () => idOf('7') }), /INVALID_RESIDENT/)

  // Strict validation rejects duplicate workTopics.
  const dup = structuredClone(emptyResident())
  dup.preferences.push({
    id: idOf('5'), zone: 'preferences', revision: 1, scope: '重复', rule: '测试',
    workTopics: ['Dup', 'dup'], evidence: ev('测试'), updatedAt: '2026-12-28T00:00:00Z',
  })
  assert.throws(() => validateResidentDocument(dup), /INVALID_RESIDENT/)
})

test('episodes 兼容旧记录，支持可选 workTopics 校验、更正保留与主题检索', () => {
  const legacy = createEpisode(idOf('1'), {
    sourceId: idOf('2'), topic: '接口切换', action: '迁移', body: '旧事件无归属',
  })
  assert.equal(Object.hasOwn(legacy, 'workTopics'), false)
  assert.equal(Object.hasOwn(episodeEvidence(legacy), 'workTopics'), false)

  const tagged = createEpisode(idOf('3'), {
    sourceId: idOf('4'), topic: '开关变更', action: '拍板', body: '改为全局开关',
    workTopics: ['数据同步', ' 数据同步 ', '协作编排'],
  })
  assert.deepEqual(tagged.workTopics, ['数据同步', '协作编排'])
  assert.deepEqual(episodeEvidence(tagged).workTopics, ['数据同步', '协作编排'])

  const correctedKeep = reviseEpisode(tagged, {
    type: 'correct', basis: idOf('5'),
    input: { topic: '开关变更', action: '修订', body: '补充边界条件' },
  })
  assert.deepEqual(correctedKeep.workTopics, ['数据同步', '协作编排'])

  const correctedGeneral = reviseEpisode(correctedKeep, {
    type: 'correct', basis: idOf('6'),
    input: { topic: '开关变更', action: '修订', body: '改为通用约束', workTopics: [] },
  })
  assert.deepEqual(correctedGeneral.workTopics, [])

  assert.throws(() => validateEpisode({ ...tagged, workTopics: ['a', 'A'] }), /INVALID_EPISODE/)
  assert.equal(searchEpisodes([episodeEvidence(tagged), episodeEvidence(legacy)], { subject: '协作编排' })[0].id, tagged.id)
})

test('抽取提示词不写死示例，parseExtractionBatch 校验 workTopics 并过滤凭据', () => {
  const workPrompt = workExtractionPrompt('技能正文')
  assert.match(workPrompt, /workTopics/)
  assert.doesNotMatch(workPrompt, /记忆系统|智能体编排|先复述对齐需求/)

  const companionPrompt = companionExtractionPrompt('陪伴技能')
  assert.doesNotMatch(companionPrompt, /workTopics/)

  const messages = [{ role: 'user', text: '以后都先对齐目标，另外同步开关要停写', sourceId: idOf('1') }]
  const batch = parseExtractionBatch(JSON.stringify({
    resident: [
      { op: 'add', zone: 'preferences', scope: '对齐目标', rule: '先对齐目标', workTopics: [], evidence: [{ line: 1, quote: '以后都先对齐目标' }] },
      { op: 'add', zone: 'preferences', scope: '同步开关', rule: '关闭时停写', workTopics: ['数据同步', ' 数据同步 '], evidence: [{ line: 1, quote: '同步开关要停写' }] },
      { op: 'add', zone: 'preferences', scope: '泄密主题', rule: '应丢弃', workTopics: ['API_KEY=secret123'], evidence: [{ line: 1, quote: '同步开关要停写' }] },
    ],
    events: [
      { line: 1, topic: '对齐', action: '约定', body: '以后都先对齐目标' },
      { line: 1, topic: '同步', action: '拍板', body: '同步开关要停写', workTopics: ['数据同步', '协作编排'] },
    ],
  }), messages, value => !/API_KEY=/.test(value))
  assert.equal(batch.resident.length, 2)
  assert.deepEqual(batch.resident[0].workTopics, [])
  assert.deepEqual(batch.resident[1].workTopics, ['数据同步'])
  assert.equal(batch.events.length, 2)
  assert.equal(Object.hasOwn(batch.events[0], 'workTopics'), false)
  assert.deepEqual(batch.events[1].workTopics, ['数据同步', '协作编排'])

  // Unconfirmed assistant proposal cannot write preferences even with workTopics.
  const rejectedAssistant = parseExtractionBatch(JSON.stringify({
    resident: [{ op: 'add', zone: 'preferences', scope: '建议', rule: '助手建议', workTopics: ['数据同步'], evidence: [{ line: 1, quote: '建议' }] }],
  }), [{ role: 'assistant', text: '建议', sourceId: idOf('2') }])
  assert.deepEqual(rejectedAssistant.resident, [])

  // Malformed workTopics rejects batch when nothing else succeeded.
  assert.throws(() => parseExtractionBatch(JSON.stringify({
    resident: [{ op: 'add', zone: 'preferences', scope: '坏主题', rule: '测试', workTopics: null, evidence: [{ line: 1, quote: '同步开关要停写' }] }],
  }), messages), /INVALID_RESIDENT/)
  assert.throws(() => parseExtractionBatch(JSON.stringify({
    events: [{ line: 1, topic: '坏主题', action: '测试', body: '同步开关要停写', workTopics: ['a', 'b', 'c', 'd', 'e'] }],
  }), messages), /INVALID_EPISODE/)

  // classifications validates strictly against snapshot and drops dirty/stale/ambiguous items without failing extraction.
  const snapshot = {
    preferences: [
      { id: idOf('a'), revision: 2 },
      { id: idOf('b'), revision: 1, workTopics: ['既有主题'] },
      { id: idOf('c'), revision: 1 },
      { id: idOf('d'), revision: 1 },
    ],
    pitfalls: [],
    workflows: [],
  }
  const clsOnly = parseExtractionBatch(JSON.stringify({
    classifications: [
      { zone: 'preferences', id: idOf('a'), revision: 2, workTopics: ['数据同步', ' 数据同步 '] },
      { zone: 'preferences', id: idOf('a'), revision: 9, workTopics: ['冲突'] }, // duplicate id -> drop both
      { zone: 'preferences', id: idOf('b'), revision: 1, workTopics: [] }, // already classified
      { zone: 'preferences', id: idOf('c'), revision: 2, workTopics: [] }, // stale revision
      { zone: 'pitfalls', id: idOf('c'), revision: 1, workTopics: [] }, // wrong zone
      { zone: 'preferences', id: idOf('d'), revision: 1, rule: '篡改正文', workTopics: [] }, // extra key
      { zone: 'preferences', id: idOf('e'), revision: 1, workTopics: [] }, // unknown id
      { zone: 'preferences', id: idOf('d'), revision: 1, workTopics: ['API_KEY=secret123'] }, // duplicate + secret
    ],
  }), messages, value => !/API_KEY=/.test(value), snapshot)
  assert.deepEqual(clsOnly, { resident: [], classifications: [], events: [] })

  const validCls = parseExtractionBatch(JSON.stringify({
    resident: [],
    classifications: [
      { zone: 'preferences', id: idOf('a'), revision: 2, workTopics: ['数据同步', ' 数据同步 '] },
      { zone: 'preferences', id: idOf('c'), revision: 1, workTopics: [] },
      { zone: 'preferences', id: idOf('b'), revision: 1, workTopics: ['覆盖'] },
    ],
    events: [],
  }), messages, value => !/API_KEY=/.test(value), snapshot)
  assert.deepEqual(validCls.classifications, [
    { op: 'classify', zone: 'preferences', id: idOf('a'), expectedRevision: 2, workTopics: ['数据同步'] },
    { op: 'classify', zone: 'preferences', id: idOf('c'), expectedRevision: 1, workTopics: [] },
  ])
})
