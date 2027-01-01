import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { createI18n, dictionaries, extractPlaceholders } from '../../../shared/i18n/index.ts'
import { draftSummary, encodeDraft } from '../algorithms/composer.ts'
import { monitorTaskTitle } from '../algorithms/monitor-task-title.ts'

const MAX_TITLE_CHARS = DESKTOP.work.maxTitleChars
const STARTED_AT = '2026-12-31T01:05:00.000Z'

// Mirror app/desktop/work/timeline.ts titleOf(draft) without importing timeline.ts.
const realTitleOf = (draft) =>
  Array.from(draftSummary(draft).split(/\r?\n/, 1)[0]).slice(0, MAX_TITLE_CHARS).join('')

const pad = (value) => String(value).padStart(2, '0')
const expectedTime = (iso) => {
  const date = new Date(Date.parse(iso))
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

test('i18n taskName dictionaries stay aligned across zh-CN and en', () => {
  const zhKeys = Object.keys(dictionaries['zh-CN']).filter(key => key.startsWith('settings.monitor.taskName.')).sort()
  const enKeys = Object.keys(dictionaries.en).filter(key => key.startsWith('settings.monitor.taskName.')).sort()
  assert.ok(zhKeys.length >= 20)
  assert.deepEqual(enKeys, zhKeys)
  const zh = createI18n('zh-CN')
  const en = createI18n('en')
  for (const key of zhKeys) {
    assert.ok(zh.t(key).length > 0, `empty zh-CN key: ${key}`)
    assert.ok(en.t(key).length > 0, `empty en key: ${key}`)
    assert.deepEqual(extractPlaceholders(en.t(key)), extractPlaceholders(zh.t(key)), `placeholder mismatch: ${key}`)
  }
})

test('first task accepts safe named/generated threadTitle and rejects missing firstDraft', () => {
  assert.equal(monitorTaskTitle({
    threadTitle: 'CSV 导出优化方案',
    firstDraft: '请帮我排查 CSV 导出在大文件时内存飙升的原因并给出优化方案',
    taskDraft: '请帮我排查 CSV 导出在大文件时内存飙升的原因并给出优化方案',
    firstInThread: true,
    startedAt: STARTED_AT,
  }), 'CSV 导出优化方案')

  assert.equal(monitorTaskTitle({
    threadTitle: 'Payment webhook retry',
    firstDraft: 'Fix duplicate webhook retry handling in our payment flow',
    taskDraft: 'Fix duplicate webhook retry handling in our payment flow',
    firstInThread: true,
    startedAt: STARTED_AT,
    locale: 'en',
  }), 'Payment webhook retry')

  assert.equal(monitorTaskTitle({
    threadTitle: 'CI/CD 与 Node.js 升级',
    firstDraft: '帮我梳理当前构建脚本并规划升级步骤',
    taskDraft: '帮我梳理当前构建脚本并规划升级步骤',
    firstInThread: true,
    startedAt: STARTED_AT,
  }), 'CI/CD 与 Node.js 升级')

  assert.equal(monitorTaskTitle({
    threadTitle: '版本 v2.4.1 发布准备',
    firstDraft: '整理这轮变更说明并核对发版清单',
    taskDraft: '整理这轮变更说明并核对发版清单',
    firstInThread: true,
    startedAt: STARTED_AT,
  }), '版本 v2.4.1 发布准备')

  assert.equal(monitorTaskTitle({
    threadTitle: 'Token 统计面板与密码重置',
    firstDraft: '请调整仪表盘的计数展示并顺便改善账号恢复流程',
    taskDraft: '请调整仪表盘的计数展示并顺便改善账号恢复流程',
    firstInThread: true,
    startedAt: STARTED_AT,
  }), 'Token 统计面板与密码重置')

  assert.equal(monitorTaskTitle({
    threadTitle: 'CSV 导出优化方案',
    firstDraft: null,
    taskDraft: '修复导出',
    firstInThread: true,
    startedAt: STARTED_AT,
  }), '数据导出 · 修复')

  assert.equal(monitorTaskTitle({
    threadTitle: 'CSV 导出优化方案',
    firstDraft: '   ',
    taskDraft: null,
    firstInThread: true,
    startedAt: STARTED_AT,
  }), `任务 · ${expectedTime(STARTED_AT)}`)
})

test('rejects real auto titles, prefixes, truncations, attachments, replies, and issues from timeline titleOf', () => {
  const longDraft = '帮我把监控页面的任务列表里所有任务名称从井号编号改成可读的标题，并且要支持中文和英文两种语言，注意不要泄露任何用户输入原文'
  const autoLong = realTitleOf(longDraft)
  assert.equal(Array.from(autoLong).length, MAX_TITLE_CHARS)
  assert.equal(monitorTaskTitle({
    threadTitle: autoLong,
    firstDraft: longDraft,
    taskDraft: longDraft,
    firstInThread: true,
    startedAt: STARTED_AT,
  }), '任务名称 · 新增')

  for (const variant of [
    '帮我把监控页面的任务列表里所有任务名称',
    '帮我把监控页面的任务列表…',
    '把监控页面的任务列表里所有任务名称从井号编号改成可读的标题',
    autoLong.slice(0, 20) + '...',
  ]) {
    assert.equal(monitorTaskTitle({
      threadTitle: variant,
      firstDraft: longDraft,
      taskDraft: '监控的任务名称修复',
      firstInThread: true,
      startedAt: STARTED_AT,
    }), '任务名称 · 修复', `must reject variant: ${variant}`)
  }

  const emojiDraft = '🐟'.repeat(MAX_TITLE_CHARS + 5)
  assert.equal(monitorTaskTitle({
    threadTitle: realTitleOf(emojiDraft),
    firstDraft: emojiDraft,
    taskDraft: null,
    firstInThread: true,
    startedAt: STARTED_AT,
  }), `任务 · ${expectedTime(STARTED_AT)}`)

  // Attachment-bearing first turns never reuse threadTitle (even if title looks clean).
  const withAttachment = encodeDraft('请分析这份文件', [{ path: '/Users/alice/private/secret-report.csv', kind: 'file' }])
  for (const candidate of [realTitleOf(withAttachment), '月度财务梳理']) {
    assert.equal(monitorTaskTitle({
      threadTitle: candidate,
      firstDraft: withAttachment,
      taskDraft: withAttachment,
      firstInThread: true,
      startedAt: STARTED_AT,
    }), `排查 · ${expectedTime(STARTED_AT)}`)
  }

  // Unparsed Windows attachment envelope on POSIX is also refused.
  const winEnvelopeDraft = '请查看这份表\x1efish-files:[{"path":"C:\\\\Users\\\\alice\\\\payroll-2026.xlsx","kind":"file"}]'
  for (const badTitle of [realTitleOf(winEnvelopeDraft), 'payroll-2026', 'payroll-2026.xlsx', '请查看这份表', '薪酬分析']) {
    assert.equal(monitorTaskTitle({
      threadTitle: badTitle,
      firstDraft: winEnvelopeDraft,
      taskDraft: winEnvelopeDraft,
      firstInThread: true,
      startedAt: STARTED_AT,
    }), `任务 · ${expectedTime(STARTED_AT)}`, `must reject Windows envelope title: ${badTitle}`)
  }

  const replyDraft = encodeDraft('', [], { messageId: 'm1', text: '之前回答的隐私内容', agents: [] })
  assert.equal(monitorTaskTitle({
    threadTitle: realTitleOf(replyDraft),
    firstDraft: replyDraft,
    taskDraft: replyDraft,
    firstInThread: true,
    startedAt: STARTED_AT,
  }), `任务 · ${expectedTime(STARTED_AT)}`)

  const issueDraft = encodeDraft('看下这个', [], null, null, { id: 42, title: '内部缺陷标题' })
  assert.equal(monitorTaskTitle({
    threadTitle: realTitleOf(issueDraft),
    firstDraft: issueDraft,
    taskDraft: issueDraft,
    firstInThread: true,
    startedAt: STARTED_AT,
  }), `任务 · ${expectedTime(STARTED_AT)}`)

  const citedDraft = encodeDraft('\uFFFC 再看下', [], null, [{
    offset: 0,
    citation: {
      version: 1,
      messageId: 'm2',
      threadId: 'th2',
      text: '修复导出并补齐国际化测试',
      prefix: '',
      suffix: '',
      start: 0,
      end: 11,
    },
  }])
  assert.equal(monitorTaskTitle({
    threadTitle: realTitleOf(citedDraft),
    firstDraft: citedDraft,
    taskDraft: citedDraft,
    firstInThread: true,
    startedAt: STARTED_AT,
  }), `任务 · ${expectedTime(STARTED_AT)}`)
})

test('rejects placeholders, UUIDs, IDs, overlong titles, secrets, paths, emails, URLs, and commands', () => {
  const firstDraft = '完全不相关的首次提问说明背景'
  const taskFallback = `任务 · ${expectedTime(STARTED_AT)}`
  const rejected = [
    '',
    ' ',
    'X',
    '新会话',
    '新会话 fork',
    '新建会话',
    '新建会话 fork',
    '新对话',
    '未命名会话',
    'Untitled chat',
    'New conversation',
    '子智能体',
    'task',
    '任务',
    '任务 123',
    '#1234abcd',
    'task-0012',
    'ffffffff',
    '分析 ffffffff',
    'abcdef',
    'p_0123456789abcdef',
    'cfh-12345',
    '550e8400-e29b-41d4-a716-446655440000',
    '分析 550e8400-e29b-41d4-a716-446655440000',
    'a'.repeat(MAX_TITLE_CHARS + 1),
    '🐟'.repeat(MAX_TITLE_CHARS + 1),
    'sk-proj-1234567890abcdef123456',
    'ghp_1234567890abcdefghijklmnop',
    'Authorization: Bearer abcdefghij',
    'api_key=supersecret',
    '密码是123456',
    'token: 4096',
    '-----BEGIN RSA PRIVATE KEY-----',
    'https://example.com/private?a=1',
    'alice@example.com',
    '/Users/alice/secret/file.ts',
    '~/Desktop/notes.md',
    './app/secret.ts',
    'C:\\Users\\alice\\secret.txt',
    '\\\\server\\share\\data',
    'app/desktop/work',
    '查日志 /用户/姓名',
    '上传记录 src/private',
    '查看 aa.secret',
    'CI/CD/prod',
    'v2.4.1.exe',
    '192.168.1.1',
    'report.csv',
    '配置 .env.local',
    '@/tmp/secret',
    '@src/a.ts',
    '$HOME/.env',
    'file:/tmp/secret',
    'git status',
    'npm run build',
    'rm -rf /tmp/test',
    'curl -H "x: y" https://example.com',
    '/compact',
    '/help',
    'SELECT * FROM secrets',
    'exportData(users)',
    '第一行\n第二行',
    '含有\u202e控制符',
    '帮我修复这个问题',
    'Please check this issue',
    '导出改造…',
    'lone\uD800surrogate',
  ]
  for (const title of rejected) {
    assert.equal(monitorTaskTitle({
      threadTitle: title,
      firstDraft,
      taskDraft: null,
      firstInThread: true,
      startedAt: STARTED_AT,
    }), taskFallback, `expected title to be rejected: ${JSON.stringify(title)}`)
  }
})

test('multi-task thread never reuses threadTitle for subsequent tasks and uses closed-set zh-CN/en labels', () => {
  const threadTitle = '财务报表重建'
  const firstDraft = '规划本季度的报表结构与汇总口径'
  const time = expectedTime(STARTED_AT)

  assert.equal(monitorTaskTitle({
    threadTitle, firstDraft, taskDraft: firstDraft, firstInThread: true, startedAt: STARTED_AT, locale: 'zh-CN',
  }), '财务报表重建')

  const cases = [
    ['修复导出', '数据导出 · 修复', 'Data export · Fix'],
    ['补齐导出测试', '数据导出 · 测试', 'Data export · Test'],
    ['监控的任务名称修复', '任务名称 · 修复', 'Task naming · Fix'],
    ['任务名称的事情，修复下', '任务名称 · 修复', 'Task naming · Fix'],
    ['补齐国际化文案', '国际化 · 新增', 'Localization · Add'],
    ['国际化', `国际化 · ${time}`, `Localization · ${time}`],
    ['审查', `审查 · ${time}`, `Review · ${time}`],
    ['审查国际化文案', '国际化 · 审查', 'Localization · Review'],
    ['fix export', '数据导出 · 修复', 'Data export · Fix'],
    ['add export tests', '数据导出 · 测试', 'Data export · Test'],
    ['fix monitor task name', '任务名称 · 修复', 'Task naming · Fix'],
    ['fix memory leak', '性能 · 修复', 'Performance · Fix'],
    ['code review', `审查 · ${time}`, `Review · ${time}`],
    ['随便聊聊今天天气', `任务 · ${time}`, `Task · ${time}`],
    ['', `任务 · ${time}`, `Task · ${time}`],
    [null, `任务 · ${time}`, `Task · ${time}`],
  ]

  for (const [taskDraft, expectedZh, expectedEn] of cases) {
    assert.equal(monitorTaskTitle({
      threadTitle, firstDraft, taskDraft, firstInThread: false, startedAt: STARTED_AT,
    }), expectedZh, `zh mismatch for ${JSON.stringify(taskDraft)}`)
    assert.equal(monitorTaskTitle({
      threadTitle, firstDraft, taskDraft, firstInThread: false, startedAt: STARTED_AT, locale: 'en',
    }), expectedEn, `en mismatch for ${JSON.stringify(taskDraft)}`)
  }
})

test('taskDraft privacy: strips envelopes, paths, secrets, code blocks, and slash commands before matching', () => {
  const time = expectedTime(STARTED_AT)
  const leakInputs = [
    'cat /Users/alice/projects/export/i18n/secret.env',
    'curl -H "Authorization: Bearer sk-proj-1234567890abcdef" https://api.example.com/export/review',
    '请看附件\x1efish-files:[{"path":"/Users/alice/export-test.csv","kind":"file"}]',
    '```ts\nexport const monitorTask = () => review()\n```',
    'export const value = 123',
    "import { foo } from './settings'",
    'rm -rf /tmp/export-tests',
    '/compact',
    '/help',
    '@/tmp/export/a.env .env',
  ]
  for (const taskDraft of leakInputs) {
    const zh = monitorTaskTitle({
      threadTitle: '安全会话', firstDraft: '背景说明', taskDraft, firstInThread: false, startedAt: STARTED_AT,
    })
    const en = monitorTaskTitle({
      threadTitle: 'Safe session', firstDraft: 'Background notes', taskDraft, firstInThread: false, startedAt: STARTED_AT, locale: 'en',
    })
    assert.equal(zh, `任务 · ${time}`, `unexpected zh output for ${taskDraft}`)
    assert.equal(en, `Task · ${time}`, `unexpected en output for ${taskDraft}`)
    for (const secret of ['alice', 'secret', 'sk-proj', 'Bearer', 'export-test', '/tmp', 'rm -rf', '/compact', '/help', 'const']) {
      assert.ok(!zh.includes(secret), `leaked ${secret} in ${zh}`)
      assert.ok(!en.includes(secret), `leaked ${secret} in ${en}`)
    }
  }

  assert.equal(monitorTaskTitle({
    threadTitle: 'FIX EXPORT BUG',
    firstDraft: 'Fix export bug',
    taskDraft: 'Fix export bug',
    firstInThread: true,
    startedAt: STARTED_AT,
    locale: 'en',
  }), 'Data export · Fix')

  assert.equal(monitorTaskTitle({
    threadTitle: '安全会话',
    firstDraft: '背景说明',
    taskDraft: '帮我排查 sk-proj-1234567890abcdef1234 /Users/alice/.env',
    firstInThread: false,
    startedAt: STARTED_AT,
  }), `排查 · ${time}`)

  assert.equal(monitorTaskTitle({
    threadTitle: '安全会话',
    firstDraft: '背景说明',
    taskDraft: 'token=sk-1234567890abcdef 修复导出',
    firstInThread: false,
    startedAt: STARTED_AT,
  }), '数据导出 · 修复')
})

test('local midnight uses 00:xx and invalid startedAt falls back without Invalid Date', () => {
  const previousTz = process.env.TZ
  try {
    process.env.TZ = 'Asia/Shanghai'
    assert.equal(monitorTaskTitle({
      threadTitle: null, firstDraft: null, taskDraft: null, firstInThread: false, startedAt: '2026-12-31T16:04:00.000Z',
    }), '任务 · 01/01 00:04')
    assert.equal(monitorTaskTitle({
      threadTitle: null, firstDraft: null, taskDraft: '审查', firstInThread: false, startedAt: 'not-a-date', locale: 'en',
    }), 'Review')
    assert.equal(monitorTaskTitle({
      threadTitle: null, firstDraft: null, taskDraft: null, firstInThread: false, startedAt: '',
    }), '任务')
  } finally {
    if (previousTz === undefined) delete process.env.TZ
    else process.env.TZ = previousTz
  }
})

test('handles long drafts and bulk task lists quickly without leaking text', () => {
  const hugeDraft = '修复导出 '.repeat(25_000)
  const hugeAutoTitle = realTitleOf(hugeDraft)
  const hugeNoise = 'a'.repeat(100_000)
  const started = performance.now()
  assert.equal(monitorTaskTitle({
    threadTitle: hugeAutoTitle,
    firstDraft: hugeDraft,
    taskDraft: hugeDraft,
    firstInThread: true,
    startedAt: STARTED_AT,
  }), '数据导出 · 修复')
  assert.equal(monitorTaskTitle({
    threadTitle: hugeNoise,
    firstDraft: hugeNoise,
    taskDraft: hugeNoise,
    firstInThread: true,
    startedAt: STARTED_AT,
  }), `任务 · ${expectedTime(STARTED_AT)}`)
  for (let i = 0; i < 2000; i++) {
    monitorTaskTitle({
      threadTitle: '财务报表重建',
      firstDraft: hugeDraft,
      taskDraft: i % 2 === 0 ? '任务名称的事情，修复下' : '补齐导出测试',
      firstInThread: i % 5 === 0,
      startedAt: STARTED_AT,
    })
  }
  const elapsedMs = performance.now() - started
  assert.ok(elapsedMs < 1000, `bulk monitorTaskTitle took too long: ${elapsedMs.toFixed(1)}ms`)
})
