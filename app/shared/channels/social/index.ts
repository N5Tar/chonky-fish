import type { SocialConnectionConfig } from '../../../../core/modules/social/config.ts'
import { fail } from '../../../../core/modules/social/core.ts'
import type { DingTalkRouteStore } from '../../../../core/modules/social/dingtalk-routes.ts'
import type { SocialDriver } from '../../../../core/modules/social/service.ts'
import { createDingTalkDriver, DINGTALK_ROBOT_TOPIC, normalizeDingTalkEvent } from './dingtalk.ts'
import { createOneBotDriver, normalizeEvent } from './onebot.ts'

export { createDingTalkDriver, DINGTALK_ROBOT_TOPIC, normalizeDingTalkEvent }
export { createOneBotDriver, normalizeEvent }

export interface SocialDriverFactoryOptions {
  readonly token?: string
  readonly clientSecret?: string
  readonly protocol?: string
  readonly routeStore?: DingTalkRouteStore
}

export function createSocialDriverFactory() {
  return (config: SocialConnectionConfig, { token, clientSecret, protocol, routeStore }: SocialDriverFactoryOptions = {}): SocialDriver => {
    if (protocol === 'dingtalk-stream') {
      if (config.provider !== 'dingtalk-stream') fail('SOCIAL_PLATFORM_MISMATCH')
      return createDingTalkDriver(config, { clientSecret, routeStore })
    }
    if (config.provider !== 'onebots-discord') fail('SOCIAL_PLATFORM_MISMATCH')
    return createOneBotDriver(config, { token })
  }
}
