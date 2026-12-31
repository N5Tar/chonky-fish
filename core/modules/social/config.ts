import { fail, isArray, keys, plain, serial, text, type JsonStorage } from './core.ts'
import { isProviderId, providerFor, type SocialPlatform } from './providers.ts'

const CONNECTION_ID_RE = /^[a-zA-Z0-9_-]+$/
const DINGTALK_ID_RE = /^[A-Za-z0-9_-]+$/
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const DINGTALK_KEYS = ['id', 'platform', 'provider', 'clientId', 'clientSecret', 'clientSecretEnv', 'robotCode'] as const
const ONEBOT_KEYS = ['id', 'platform', 'provider', 'endpoint', 'tokenEnv'] as const
const MERGE_DINGTALK_KEYS = ['id', 'platform', 'provider', 'clientId', 'robotCode', 'clientSecret', 'clientSecretSet'] as const
const CONFIG_KEYS = ['version', 'connections'] as const

export interface DingTalkConnectionConfig {
  id: string
  platform: SocialPlatform
  provider: 'dingtalk-stream'
  clientId: string
  robotCode: string
  clientSecret?: string
  clientSecretEnv?: string
}

export interface OneBotConnectionConfig {
  id: string
  platform: SocialPlatform
  provider: 'onebots-discord'
  endpoint: string
  tokenEnv?: string
}

export type SocialConnectionConfig = DingTalkConnectionConfig | OneBotConnectionConfig

export interface SocialConfig {
  version: 1
  connections: SocialConnectionConfig[]
}

export interface PublicDingTalkConnectionConfig {
  id: string
  platform: SocialPlatform
  provider: 'dingtalk-stream'
  clientId: string
  robotCode: string
  clientSecretSet: boolean
}

export type PublicSocialConnectionConfig = PublicDingTalkConnectionConfig | OneBotConnectionConfig

export interface PublicSocialConfig {
  version: 1
  connections: PublicSocialConnectionConfig[]
}

export interface ConfigStore {
  read(): Promise<SocialConfig>
  write(raw: unknown): Promise<SocialConfig>
}

/** 配置里只有连接本身：OneBot 保留凭证引用，钉钉密钥值只保存在本机私有配置。
 * 没有模块/连接开关，也没有接收范围或允许名单——配置好一条连接就接收它的消息。 */
export const EMPTY_CONFIG: Readonly<SocialConfig> = Object.freeze({ version: 1, connections: [] })

export function validateConfig(raw: unknown): SocialConfig {
  keys(raw, CONFIG_KEYS)
  if (raw.version !== 1 || !isArray(raw.connections) || raw.connections.length > 16) fail('SOCIAL_INVALID_CONFIG')
  const seen = new Set<string>()
  const connections: SocialConnectionConfig[] = raw.connections.map((input): SocialConnectionConfig => {
    const isDingTalk = plain(input) && input.provider === 'dingtalk-stream'
    keys(input, isDingTalk ? DINGTALK_KEYS : ONEBOT_KEYS)
    if (!text(input.id, 80) || !CONNECTION_ID_RE.test(input.id) || seen.has(input.id)) fail('SOCIAL_INVALID_CONNECTION')
    seen.add(input.id)
    const spec = providerFor(input)
    if (isDingTalk) {
      if (!text(input.clientId, 256) || !DINGTALK_ID_RE.test(input.clientId)) fail('SOCIAL_DINGTALK_INVALID_CLIENT_ID')
      if (!text(input.robotCode, 256) || !DINGTALK_ID_RE.test(input.robotCode)) fail('SOCIAL_DINGTALK_INVALID_ROBOT_CODE')
      if (input.clientSecret !== undefined) {
        if (!text(input.clientSecret, 8192) || input.clientSecretEnv !== undefined) fail('SOCIAL_DINGTALK_SECRET_INVALID')
        return {
          id: input.id,
          platform: spec.platform,
          provider: 'dingtalk-stream',
          clientId: input.clientId,
          clientSecret: input.clientSecret,
          robotCode: input.robotCode,
        }
      }
      // Read compatibility only: old files remain readable, but the service no longer
      // resolves DingTalk secrets from the process environment. UI asks for a value.
      if (typeof input.clientSecretEnv !== 'string' || !ENV_NAME_RE.test(input.clientSecretEnv)) {
        fail('SOCIAL_DINGTALK_SECRET_MISSING')
      }
      return {
        id: input.id,
        platform: spec.platform,
        provider: 'dingtalk-stream',
        clientId: input.clientId,
        clientSecretEnv: input.clientSecretEnv,
        robotCode: input.robotCode,
      }
    }
    if (!text(input.endpoint, 2048)) fail('SOCIAL_INVALID_ENDPOINT')
    let url: URL
    try { url = new URL(input.endpoint) } catch { fail('SOCIAL_INVALID_ENDPOINT') }
    if ((url.protocol !== 'ws:' && url.protocol !== 'wss:') || url.username || url.password || url.hash || url.search) {
      fail('SOCIAL_INVALID_ENDPOINT')
    }
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
    if (url.protocol !== 'wss:' && !local) fail('SOCIAL_INSECURE_ENDPOINT')
    if (input.tokenEnv !== undefined && (typeof input.tokenEnv !== 'string' || !ENV_NAME_RE.test(input.tokenEnv))) {
      fail('SOCIAL_INVALID_TOKEN_REFERENCE')
    }
    if (!local && !input.tokenEnv) fail('SOCIAL_TOKEN_REQUIRED')
    return {
      id: input.id,
      platform: spec.platform,
      provider: 'onebots-discord',
      endpoint: url.toString(),
      ...(typeof input.tokenEnv === 'string' && input.tokenEnv ? { tokenEnv: input.tokenEnv } : {}),
    }
  })
  return { version: 1, connections }
}

/** Public management projection: never send a stored DingTalk secret back to the browser. */
export function publicConfig(config: SocialConfig): PublicSocialConfig {
  return {
    version: config.version,
    connections: config.connections.map((value): PublicSocialConnectionConfig => {
      if (value.provider !== 'dingtalk-stream') return { ...value }
      const { clientSecret, clientSecretEnv: _env, ...visible } = value
      return { ...visible, clientSecretSet: text(clientSecret, 8192) }
    }),
  }
}

/** An omitted/empty secret retains only the same connection AND application binding. */
export function mergeConfigSecrets(input: unknown, previous: SocialConfig): Record<string, unknown> {
  keys(input, CONFIG_KEYS)
  if (!isArray(input.connections)) fail('SOCIAL_INVALID_CONFIG')
  const connections = input.connections.map((value: unknown): unknown => {
    if (!plain(value) || value.provider !== 'dingtalk-stream') return value
    keys(value, MERGE_DINGTALK_KEYS)
    if (value.clientSecretSet !== undefined && typeof value.clientSecretSet !== 'boolean') fail('SOCIAL_INVALID_INPUT')
    const { clientSecretSet: _set, ...next } = value
    if (next.clientSecret !== undefined && next.clientSecret !== '') return next
    const old = previous.connections.find(row =>
      row.id === next.id
      && row.platform === next.platform
      && row.provider === next.provider
      && row.provider === 'dingtalk-stream'
      && row.clientId === next.clientId
      && row.robotCode === next.robotCode,
    )
    if (old?.provider === 'dingtalk-stream' && old.clientSecret !== undefined) {
      return { ...next, clientSecret: old.clientSecret }
    }
    if (old?.provider === 'dingtalk-stream' && old.clientSecretEnv !== undefined) {
      const { clientSecret: _secret, ...rest } = next
      return { ...rest, clientSecretEnv: old.clientSecretEnv }
    }
    fail('SOCIAL_DINGTALK_SECRET_MISSING')
  })
  return { ...input, connections }
}

function readCompatibleConfig(raw: unknown): { config: SocialConfig; unavailable: unknown[] } {
  if (!plain(raw) || !isArray(raw.connections)) {
    return { config: validateConfig(raw), unavailable: [] }
  }
  const supported: unknown[] = []
  const unavailable: unknown[] = []
  for (const connection of raw.connections) {
    if (plain(connection) && typeof connection.provider === 'string' && !isProviderId(connection.provider)) {
      unavailable.push(connection)
    } else {
      supported.push(connection)
    }
  }
  return { config: validateConfig({ ...raw, connections: supported }), unavailable }
}

export function createConfigStore(file: string, { storage }: { storage: JsonStorage }): ConfigStore {
  const run = serial()
  return {
    // Retired/unknown providers remain on disk but never enter the active connection list.
    // This keeps unrelated supported connections usable without destructive config migration.
    read: () => run(async () => readCompatibleConfig(await storage.readJson(file, EMPTY_CONFIG)).config),
    write: (raw: unknown) => run(async () => {
      const value = validateConfig(raw)
      let unavailable: unknown[]
      try { unavailable = readCompatibleConfig(await storage.readJson(file, EMPTY_CONFIG)).unavailable }
      catch { fail('SOCIAL_CONFIG_RECOVERY_REQUIRED') }
      await storage.writeJson(file, { ...value, connections: [...value.connections, ...unavailable] })
      return value
    }),
  }
}
