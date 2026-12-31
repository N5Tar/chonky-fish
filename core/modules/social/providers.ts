import { fail } from './core.ts'

export const PROVIDERS = Object.freeze({
  'dingtalk-stream': Object.freeze({
    id: 'dingtalk-stream',
    platform: 'dingtalk',
    protocol: 'dingtalk-stream',
    displayName: '钉钉企业机器人 · Stream',
    verified: false,
  }),
  'onebots-discord': Object.freeze({
    id: 'onebots-discord',
    platform: 'discord',
    protocol: 'onebot-v12',
    displayName: 'OneBots',
    verified: false,
  }),
})

export type ProviderId = keyof typeof PROVIDERS
export type ProviderSpec = (typeof PROVIDERS)[ProviderId]
export type SocialPlatform = ProviderSpec['platform']

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && Object.hasOwn(PROVIDERS, value)
}

export function providerFor(config: { readonly provider?: unknown; readonly platform?: unknown }): ProviderSpec {
  if (!isProviderId(config.provider)) fail('SOCIAL_UNSUPPORTED_PROVIDER')
  const provider = PROVIDERS[config.provider]
  if (provider.platform !== config.platform) fail('SOCIAL_PLATFORM_MISMATCH')
  return provider
}
