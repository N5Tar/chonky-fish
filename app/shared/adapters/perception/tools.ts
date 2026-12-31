import { isFishHeader } from '../../../../core/modules/proactive/identity.ts'
import { isPlainObject } from '../../http/json-body.ts'
import { platform } from '../../platform/index.ts'

const LABELS = new Map<string, string>([
  ['development', '工作'],
  ['browser', '浏览器活动'],
  ['communication', '沟通'],
  ['mixed', '混合活动'],
  ['unknown', '未知'],
])

const NOTES = new Map<string, string>([
  ['not_enabled', '主人感知未开启。没有当前主人状态；本工具不会自动开启采集。'],
  ['paused', '主人感知已暂停，没有可用的当前预测。'],
  ['initializing', '感知模块正在初始化，请稍后再查询。'],
  ['starting', '采集正在启动，尚无有效预测。'],
  ['insufficient_data', '观察不足，暂不能判断主人状态。'],
  ['stale', '感知数据已过期，不能用历史预测代表当前状态。'],
  ['unsupported', '当前设备不支持主人感知。'],
  ['unavailable', '感知模块已卸载或不可用。'],
  ['error', '感知模块异常，当前状态不可用。'],
  ['ready', '这是应用活动线索的预测，不等于主人实际任务、忙碌程度或是否允许打扰。无输入不等于离开。'],
])

export interface PerceptionToolServicePort {
  getStatus(): {
    readonly state?: string
    readonly enabled?: boolean
    readonly capabilities?: { readonly supported?: boolean }
    readonly error?: unknown
  }
  getCurrent(): {
    readonly data?: {
      readonly activity?: string
      readonly interaction?: unknown
      readonly confidence?: unknown
      readonly continuity?: unknown
      readonly analyzedAt?: unknown
      readonly sourceThrough?: unknown
      readonly evidence?: readonly string[]
    } | null
    readonly freshness?: { readonly isFresh?: boolean }
  }
}

export interface CreatePerceptionToolOptions {
  readonly resources: {
    readonly paths: { readonly workspace: string }
    getConfig(): { readonly perception: { readonly enabled: boolean } }
  }
  readonly getService: () => PerceptionToolServicePort | null | undefined
  readonly getFailure?: () => unknown
  readonly isClosed?: () => boolean
}

export interface PerceptionToolResult {
  readonly ok: true
  readonly status: string
  readonly collectionState: string | null
  readonly prediction: {
    readonly activity: string | undefined
    readonly label: string
    readonly interaction: unknown
    readonly confidence: unknown
    readonly continuity: unknown
    readonly analyzedAt: unknown
    readonly sourceThrough: unknown
  } | null
  readonly message: string | undefined
}

export interface PerceptionToolError {
  readonly ok: false
  readonly error: { readonly code: string; readonly message: string }
}

export interface PerceptionTool {
  readonly name: 'perception_get_owner_state'
  readonly description: string
  readonly parameters: {
    readonly type: 'object'
    readonly properties: Record<string, never>
    readonly additionalProperties: false
  }
  readonly output: {
    readonly schema: {
      readonly type: 'object'
      readonly properties: { readonly ok: { readonly type: 'boolean' } }
      readonly required: readonly ['ok']
      readonly additionalProperties: true
    }
    render(_args: unknown, value: unknown): Array<{ readonly type: 'text'; readonly text: string }>
  }
  execute(
    args: unknown,
    exec?: { readonly agent?: unknown },
  ): Promise<PerceptionToolResult | PerceptionToolError>
}

function agentSessionHeader(agent: unknown): unknown {
  if (!agent || typeof agent !== 'object' || !('session' in agent)) return undefined
  const session = agent.session
  if (!session || typeof session !== 'object' || !('header' in session)) return undefined
  return session.header
}

/** Read-only, on-demand snapshot. No start, analysis, HTTP, history, or model call. */
export function createPerceptionTool({
  resources,
  getService,
  getFailure = () => null,
  isClosed = () => false,
}: CreatePerceptionToolOptions): {
  readonly tool: PerceptionTool
  when(context?: { readonly agent?: unknown }): boolean
} {
  const isOwnerAgent = (agent: unknown): boolean =>
    isFishHeader(agentSessionHeader(agent), { workspaceRoot: resources.paths.workspace, pathSemantics: platform })

  const result = (
    status: string,
    collectionState: string | null = null,
    prediction: PerceptionToolResult['prediction'] = null,
  ): PerceptionToolResult => ({
    ok: true,
    status,
    collectionState,
    prediction,
    message: NOTES.get(status),
  })

  const tool: PerceptionTool = {
    name: 'perception_get_owner_state',
    description: '只读查询主人当前感知状态（工作、浏览器活动、沟通、混合或未知）。未开启时明确返回未开启；暂停、过期或观察不足时不返回旧预测。不会自动开启采集，不读取屏幕、应用明细或历史，也不代表主人允许被打扰。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (!isOwnerAgent(exec?.agent)) {
        return { ok: false, error: { code: 'PERCEPTION_OWNER_SESSION_REQUIRED', message: '仅供大肥鱼的主人会话查询。' } }
      }
      if (args != null && (!isPlainObject(args) || Object.keys(args).length > 0)) {
        return { ok: false, error: { code: 'PERCEPTION_INVALID_ARGUMENTS', message: '此工具不接受参数。' } }
      }
      if (isClosed()) return result('unavailable', 'disposed')
      if (resources.getConfig().perception.enabled === false) return result('not_enabled', 'disabled')
      const service = getService()
      if (!service) return result(getFailure() ? 'error' : 'initializing')
      try {
        const status = service.getStatus()
        const state = typeof status.state === 'string' ? status.state : null
        if (status.enabled === false) return result('not_enabled', 'disabled')
        if (state === 'stopped') return result('not_enabled', state)
        if (state === 'paused') return result('paused', state)
        if (state === 'disposed') return result('unavailable', state)
        if (state === 'unsupported' || status.capabilities?.supported === false) return result('unsupported', state)
        if (state === 'error' || status.error) return result('error', state)
        if (state === 'starting' || state === 'stopping') return result('starting', state)
        if (state !== 'running') return result('stale', state)
        const current = service.getCurrent()
        const data = current.data
        if (!current.freshness?.isFresh) return result(data ? 'stale' : 'insufficient_data', state)
        if (!data || data.evidence?.includes('insufficient_coverage')) return result('insufficient_data', state)
        const activityKey = typeof data.activity === 'string' ? data.activity : ''
        return result('ready', state, {
          activity: activityKey === 'development' ? 'work' : data.activity,
          label: LABELS.get(activityKey) ?? '未知',
          interaction: data.interaction,
          confidence: data.confidence,
          continuity: data.continuity,
          analyzedAt: data.analyzedAt,
          sourceThrough: data.sourceThrough,
        })
      } catch {
        return result('error')
      }
    },
  }
  // Disabled collection must not hide the tool: callers need the explicit not_enabled result.
  return { tool, when: (context) => !isClosed() && isOwnerAgent(context?.agent) }
}
