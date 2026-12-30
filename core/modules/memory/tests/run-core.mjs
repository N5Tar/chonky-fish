import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createModulePrompt } from '../../persona/modules.js'
import { parseSkillDocument } from '../core.js'
import { SKILL_LIMITS } from '../../../contracts/spec.js'
import { memoryPrompt } from '../persona.js'

const tests = []
const test = (name, fn) => tests.push([name, fn])

test('skill 要求成品自包含，并原样说明官方工具', () => {
  const text = readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8')
  const skill = parseSkillDocument(text)
  assert.equal(skill.name, 'memory')
  assert.match(skill.description, /记住、回忆、更正、忘记/)
  for (const phrase of [
    '不得留下来源 sessionId',
    '事件 seq',
    '会话链接',
    '机器本地会话路径',
    '见某会话',
    '正常事件日期',
    '随迁移携带的变更说明和回退副本',
    'memory/CHANGELOG.md',
    'memory/archive/',
    '不得为试验、备份或日志保留主人要求删除的内容',
    'session_search',
    'session_event_search',
    'session_event_read',
    'session_trace',
    'session_event_trace',
    'cwd 完全相同',
    '+08:00',
    'Unix 毫秒',
    'current/shadowed',
    '不能仅因后来被压缩替换而排除',
    '查不了旧聊天',
    '只读不改',
    '不随记忆迁移',
  ]) assert.ok(text.includes(phrase), phrase)
  assert.equal(parseSkillDocument('nope'), null)
})

test('常驻说明只给绝对目录和 skill 入口', () => {
  const root = resolve('/tmp/product-fixture/companion/memory')
  assert.equal(memoryPrompt.render({}), '')
  assert.equal(memoryPrompt.render({ memoryEnabled: false, memoryRoot: root }), '')
  const text = memoryPrompt.render({ memoryEnabled: true, memoryRoot: root })
  assert.ok(text.includes(root))
  assert.ok(text.includes(`${root}/sessions/`))
  const relative = memoryPrompt.render({ memoryEnabled: true, memoryRoot: 'relative/memory' })
  const absolute = resolve('relative/memory')
  assert.ok(relative.includes(absolute))
  assert.equal(relative.includes('`relative/memory`'), false)
  for (const phrase of ['fish_skill', 'action 为 "read"', 'skillId 为 "memory"', 'section 为 "guide"', `limit 为 ${SKILL_LIMITS.maxReadGuideChars}`, 'nextOffset', '不是当前命令']) {
    assert.ok(text.includes(phrase), phrase)
  }
  const prompt = createModulePrompt({ readContext: () => ({ memoryRoot: root, memoryEnabled: true, profileDirectory: '/tmp/profile' }) }).read()
  assert.ok(prompt.indexOf('### 日记') < prompt.indexOf('### 记忆'))
  assert.ok(prompt.indexOf('### 记忆') < prompt.indexOf('### 技能'))
  assert.ok(prompt.includes(root))
})

let failed = 0
for (const [name, fn] of tests) {
  try {
    await fn()
    console.log(`ok ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}
if (failed) {
  console.error(`memory core: ${tests.length - failed}/${tests.length} passed`)
  process.exitCode = 1
} else {
  console.log(`memory core: ${tests.length}/${tests.length} passed`)
}
