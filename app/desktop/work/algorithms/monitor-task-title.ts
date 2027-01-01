import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { safeEpisodeText } from '../../../shared/adapters/memory/algorithms/redact.ts'
import { createI18n, type SupportedLocale } from '../../../shared/i18n/index.ts'
import { plainDraftText } from './citations.ts'
import { decodeDraft, draftSummary } from './composer.ts'
import { isWellFormedString } from './unicode.ts'

export interface MonitorTaskTitleInput {
  readonly threadTitle: string | null
  readonly firstDraft: string | null
  readonly taskDraft: string | null
  readonly firstInThread: boolean
  readonly startedAt: string
  readonly locale?: SupportedLocale
}

const MAX_TITLE_CHARS = DESKTOP.work.maxTitleChars
const MAX_SCAN = 2048
const DRAFT_SEP = '\x1efish-files:'
const CITATION_MARK = '\uFFFC'

const SAFE_TITLE_RE = /^[\p{L}\p{N} _-]+$/u
const ALLOWED_PUNCT_TOKENS_RE = /\b(?:CI\/CD|(?:node|next|vue|react|three|nuxt|express)\.js|v?\d+(?:\.\d+)+)\b/gi
const HAS_LETTER_RE = /\p{L}/u
const EDGE_RE = /^[\s._/-]+|[\s._/-]+$/g
const COMPACT_DROP_RE = /[^\p{L}\p{N}]+/gu
const POLITE_RE = /^(?:(?:麻烦|请|能否|可以|帮忙|帮我|给我|请你|麻烦你)\s*)+|^(?:(?:please|can\s+you|could\s+you|would\s+you|help\s+me(?:\s+to)?)\s+)+/iu
const PLACEHOLDER_RE = /^(?:(?:新建?(?:会话|对话|任务)|未命名(?:会话|对话|任务)?|无标题|子智能体|会话|对话|任务|(?:new|untitled)\s+(?:chat|conversation|thread|session|task)|sub-?agent|task|chat|thread|session|untitled|none|null|undefined|todo|tbd)(?:\s+fork)*|(?:任务|会话|对话|线程|轮次|task|thread|session|turn|chat)\s*[_\s-]*[\da-f-]+)$/iu
const ID_OR_SECRET_RE = /^[0-9a-f]{6,}$|\b[0-9a-f]{8,}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b(?:task|thread|session|turn|issue|run|job|pr)[-_][\da-f]{4,}\b|\b[pst]_[0-9a-f]{8,}\b|\bcfh-[a-z0-9_-]+|\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{20,}\b|\b(?:sk|pk|rk|gh[pousr]|github_pat|glpat|xox[baprs]|hf|npm|ntn)[-_][a-z0-9_-]{6,}\b|\b(?:AIza[a-z0-9_-]{16,}|(?:AKIA|ASIA)[A-Z0-9]{12,}|eyJ[a-z0-9_-]{6,}\.[a-z0-9_-]{6,})|\b(?:Bearer|Basic)\s+\S+|\b\d{8,}\b|\b\d{1,3}(?:\.\d{1,3}){3}\b|^(?:密码|口令|私钥|密钥|验证码)\s*(?:是|为)\s*\S|\b(?:api[_-]?key|password|passwd|pwd|secret|token)\s+is\s+\S/iu
const REQUEST_OR_CMD_RE = /\bfish-files\b|^(?:(?:帮我|给我|请你|麻烦你|麻烦|请|能否|可以|为什么|怎么|如何)\s*\S|(?:please|can\s+you|could\s+you|would\s+you|help\s+me|why|how)\s+\S|(?:sudo|rm|mv|cp|cat|ls|cd|curl|wget|ssh|scp|git|npm|npx|pnpm|yarn|node|python3?|pip3?|docker|kubectl|bash|zsh|sh)\s+[a-z0-9_-]|(?:select|insert|delete|drop)\s+)/iu
const CODE_BLOCK_RE = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g
const TASK_NOISE_RE = /\b[a-z][a-z0-9+.-]*:\/\/\S+|\b[A-Za-z]:[\\/][^\s"'`<>|;,)\]]*|(?:^|[\s"'`(\[@$:=])(?:~|\.{1,2})?\/[^\s"'`<>|;,)\]]+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[^\s"'`<>|;,)\]]*|\b[A-Za-z_][A-Za-z0-9_.-]*=[^\s,;]+|\b(?:sk|pk|rk|gh[pousr]|github_pat|glpat|xox[baprs])-[a-z0-9_-]{8,}\b/gi

// Ordered from specific to general; only closed-set i18n labels are ever emitted.
const TOPICS: readonly (readonly [string, RegExp])[] = Object.freeze([
  ['settings.monitor.taskName.topic.taskName', /任务名称|任务标题|task[\s_-]*(?:names?|naming|titles?)|monitor[\s_-]*(?:name|title)/i],
  ['settings.monitor.taskName.topic.export', /导出|\bexport(?:s|ing|ed|er)?\b(?!\s+(?:default|const|let|var|function|class|type|interface|enum|async|\*|\{))/i],
  ['settings.monitor.taskName.topic.import', /导入|\bimport(?:s|ing|ed)?\b(?!\s*(?:\{|type\b|\*\s+as\b|['"`]))/i],
  ['settings.monitor.taskName.topic.i18n', /国际化|多语言|本地化|翻译|文案|\bi18n\b|\bl10n\b|localiz(?:e|ation|ed|ing)|internationaliz(?:e|ation|ed|ing)|translat(?:e|ions?|ed|ing)/i],
  ['settings.monitor.taskName.topic.performance', /性能|卡顿|耗时|内存|缓存|\bperf(?:ormance)?\b|latenc(?:y|ies)|\bcach(?:e|ing)\b|memory\s+leak/i],
  ['settings.monitor.taskName.topic.monitor', /监控|可观测性|\bmonitor(?:s|ing|ed)?\b|observability/i],
  ['settings.monitor.taskName.topic.memory', /记忆|\bmemor(?:y|ies)\b/i],
  ['settings.monitor.taskName.topic.schedule', /定时任务|日程|计划任务|\bschedul(?:e|ed|er|ing)\b|\bcron\b/i],
  ['settings.monitor.taskName.topic.voice', /语音|朗读|听写|转写|\b(?:tts|asr|voice|speech|dictation)\b/i],
  ['settings.monitor.taskName.topic.auth', /登录|鉴权|授权|权限|认证|\b(?:oauth|login|permissions?)\b|sign[\s-]?in|\bauth(?:entication|orization)?\b(?!\s*:)/i],
  ['settings.monitor.taskName.topic.settings', /设置|偏好|配置|\b(?:settings?|preferences?|config(?:uration)?)\b/i],
  ['settings.monitor.taskName.topic.storage', /数据库|存储|迁移|\b(?:sqlite|database|storage)\b|\bmigrat(?:e|ions?|ing)\b/i],
  ['settings.monitor.taskName.topic.ui', /界面|样式|布局|主题|弹窗|菜单|侧边栏|\b(?:ui|ux|css|layout|theme|sidebar|modal)\b/i],
  ['settings.monitor.taskName.topic.docs', /文档|说明|指南|\b(?:docs?|documentation|readme)\b/i],
  ['settings.monitor.taskName.topic.build', /构建|打包|发布|编译|\bbuild(?:s|ing)?\b|\bpackag(?:e|ing)\b|\brelease(?:s|d|ing)?\b|\bcompil(?:e|ing|ation)\b/i],
  ['settings.monitor.taskName.topic.worktree', /工作树|分支|合并|\b(?:worktrees?|branch(?:es)?|merge|rebase|commits?)\b/i],
])

const ACTIONS: readonly (readonly [string, RegExp])[] = Object.freeze([
  ['settings.monitor.taskName.action.review', /审查|评审|复核|检视|审阅|code\s+review|\breview(?:s|ed|ing)?\b|\baudit(?:s|ed|ing)?\b/i],
  ['settings.monitor.taskName.action.test', /测试|单测|回归|断言|用例|\btests?\b|\btesting\b|unit\s+test|\bregression\b/i],
  ['settings.monitor.taskName.action.fix', /修复|修正|修补|解决|报错|异常|崩溃|故障|\bbug(?:s|fix)?\b|\bfix(?:es|ed|ing)?\b|\brepair(?:s|ed|ing)?\b|\bcrash(?:es|ed|ing)?\b|\berrors?\b|\bfail(?:s|ed|ing|ure)?\b/i],
  ['settings.monitor.taskName.action.investigate', /排查|定位|检查|诊断|核查|分析|原因|为什么|\bdebug(?:s|ged|ging)?\b|\binvestigat(?:e|es|ed|ing|ion)\b|\bdiagnos(?:e|es|ed|ing|is)\b|\btroubleshoot(?:s|ing)?\b|\bcheck(?:s|ed|ing)?\b|\banaly[sz](?:e|es|ed|ing|is)\b/i],
  ['settings.monitor.taskName.action.refactor', /重构|拆分|提取|整理|简化|清理|解耦|\brefactor(?:s|ed|ing)?\b|\bextract(?:s|ed|ing)?\b|\bsimplif(?:y|ies|ied|ying)\b|clean[\s-]?up|\bdecoupl(?:e|es|ed|ing)\b/i],
  ['settings.monitor.taskName.action.optimize', /优化|提速|加速|改进|提升|减少|降低|\boptimi[sz](?:e|es|ed|ing|ation)\b|\bimprov(?:e|es|ed|ing|ement)\b|speed\s+up|\bpolish(?:ed|ing)?\b/i],
  ['settings.monitor.taskName.action.add', /新增|添加|补充|补齐|增加|支持|实现|创建|编写|加上|\badd(?:s|ed|ing)?\b|\bimplement(?:s|ed|ing|ation)?\b|\bcreate(?:s|d|ing)?\b|\bsupport(?:s|ed|ing)?\b|\bcomplete\b/i],
  ['settings.monitor.taskName.action.update', /更新|修改|调整|改动|变更|升级|切换|替换|改成|改为|同步|\bupdat(?:e|es|ed|ing)\b|\bchang(?:e|es|ed|ing)\b|\b(?:modify|modifies|modified)\b|\bupgrad(?:e|es|ed|ing)\b|\bswitch(?:es|ed|ing)?\b|\bsync(?:s|ed|ing)?\b/i],
  ['settings.monitor.taskName.action.remove', /删除|移除|去掉|去除|禁用|下线|\bremov(?:e|es|ed|ing)\b|\bdelet(?:e|es|ed|ing)\b|\bdrop(?:s|ped|ping)?\b|\bdisable(?:s|d|ing)?\b/i],
  ['settings.monitor.taskName.action.explain', /解释|说明|介绍|总结|汇总|梳理|\bexplain(?:s|ed|ing)?\b|\bsummari[sz](?:e|es|ed|ing|ation)\b|\bdescribe(?:s|d|ing)?\b/i],
])

const pad = (value: number): string => (value < 10 ? '0' : '') + value
const firstLine = (value: string): string => value.slice(0, MAX_SCAN).split(/\r?\n/, 1)[0] ?? ''
const norm = (value: string): string => value.slice(0, MAX_SCAN).replaceAll(CITATION_MARK, ' ').normalize('NFKC').replace(/\s+/g, ' ').trim().replace(EDGE_RE, '').toLowerCase()
const compact = (value: string): string => value.replace(COMPACT_DROP_RE, '')
const matchRule = (text: string, rules: readonly (readonly [string, RegExp])[]): string | null =>
  rules.find(([, pattern]) => pattern.test(text))?.[0] ?? null

function formatLocalTime(startedAt: string): string {
  const ms = typeof startedAt === 'string' && startedAt ? Date.parse(startedAt) : NaN
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function matchesFirstDraft(title: string, source: string, decoded: ReturnType<typeof decodeDraft>): boolean {
  const summary = draftSummary(source)
  if (title === Array.from(firstLine(summary).slice(0, MAX_TITLE_CHARS * 2)).slice(0, MAX_TITLE_CHARS).join('')) return true
  const nt = norm(title), ct = compact(nt), ctLen = Array.from(ct).length
  if (!nt || !ct) return true
  const candidates = new Set([summary, firstLine(summary), decoded.text, firstLine(decoded.text), plainDraftText(decoded), decoded.replyTo?.text, decoded.issue?.title])
  for (const raw of candidates) {
    if (!raw) continue
    const nc = norm(raw), cc = compact(nc)
    if (!nc || !cc) continue
    if (nt === nc || ct === cc || nc.startsWith(nt) || cc.startsWith(ct) || (nc.length >= 2 && nt.startsWith(nc))) return true
    const sc = nc.replace(POLITE_RE, '').replace(EDGE_RE, ''), scc = compact(sc)
    if (sc && (nt === sc || sc.startsWith(nt) || scc.startsWith(ct))) return true
    if (cc.includes(ct) && (ctLen >= 12 || ctLen / Array.from(cc).length >= 0.6)) return true
    if (scc && scc.includes(ct) && (ctLen >= 12 || ctLen / Array.from(scc).length >= 0.6)) return true
  }
  return false
}

function safeThreadTitle(threadTitle: string | null, firstDraft: string | null): string | null {
  if (typeof threadTitle !== 'string' || typeof firstDraft !== 'string' || threadTitle.length > MAX_TITLE_CHARS * 4) return null
  if (!isWellFormedString(threadTitle)) return null
  const trimmed = threadTitle.trim()
  const cpLen = trimmed ? Array.from(trimmed).length : 0
  if (cpLen < 2 || cpLen > MAX_TITLE_CHARS || !HAS_LETTER_RE.test(trimmed)) return null
  if (!SAFE_TITLE_RE.test(trimmed.replace(ALLOWED_PUNCT_TOKENS_RE, ' '))) return null
  if (PLACEHOLDER_RE.test(trimmed) || ID_OR_SECRET_RE.test(trimmed) || REQUEST_OR_CMD_RE.test(trimmed) || !safeEpisodeText(trimmed)) return null
  const sample = firstDraft.includes(DRAFT_SEP) ? firstDraft : firstDraft.trimStart().slice(0, MAX_SCAN)
  if (!sample.trim() || !isWellFormedString(sample.slice(0, MAX_SCAN))) return null
  const decoded = decodeDraft(sample)
  // Refuse to reuse session title when the first turn has attachments or an unparsed draft envelope.
  if (decoded.files.length > 0 || decoded.text.includes(DRAFT_SEP)) return null
  return matchesFirstDraft(trimmed, sample, decoded) ? null : trimmed
}

function cleanTaskDraft(taskDraft: string | null): string {
  if (typeof taskDraft !== 'string' || !taskDraft) return ''
  const raw = taskDraft.includes(DRAFT_SEP) ? decodeDraft(taskDraft).text : taskDraft.trimStart().slice(0, MAX_SCAN)
  const sep = raw.indexOf(DRAFT_SEP)
  const body = (sep === -1 ? raw : raw.slice(0, sep)).slice(0, MAX_SCAN).replaceAll(CITATION_MARK, ' ').trim()
  if (!body || /^\/[a-z][a-z0-9_-]*$/i.test(body)) return ''
  return body.replace(CODE_BLOCK_RE, ' ').replace(TASK_NOISE_RE, ' ').trim()
}

export function monitorTaskTitle({ threadTitle, firstDraft, taskDraft, firstInThread, startedAt, locale }: MonitorTaskTitleInput): string {
  const i18n = createI18n(locale ?? 'zh-CN')
  if (firstInThread === true) {
    const safeTitle = safeThreadTitle(threadTitle, firstDraft)
    if (safeTitle) return safeTitle
  }
  const cleaned = cleanTaskDraft(taskDraft)
  const topicKey = cleaned ? matchRule(cleaned, TOPICS) : null
  const actionKey = cleaned ? matchRule(cleaned, ACTIONS) : null
  if (topicKey && actionKey) return i18n.t('settings.monitor.taskName.pair', { topic: i18n.t(topicKey), action: i18n.t(actionKey) })
  const label = i18n.t(topicKey ?? actionKey ?? 'settings.monitor.taskName.generic')
  const time = formatLocalTime(startedAt)
  return time ? i18n.t('settings.monitor.taskName.withTime', { label, time }) : label
}
