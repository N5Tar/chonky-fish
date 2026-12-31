import { createChannelReply as bindChannelReply } from '../../../../core/modules/social/channel-reply.ts'
import { createConfigStore as bindConfigStore } from '../../../../core/modules/social/config.ts'
import { createDingTalkRouteStore as bindDingTalkRouteStore } from '../../../../core/modules/social/dingtalk-routes.ts'
import { createIdentityStore as bindIdentityStore } from '../../../../core/modules/social/identity-store.ts'
import { createInboxStore as bindInboxStore } from '../../../../core/modules/social/inbox-store.ts'
import { createPeerBindings as bindPeerBindings } from '../../../../core/modules/social/peer-bindings.ts'
import { createReplyOutbox as bindReplyOutbox } from '../../../../core/modules/social/reply-outbox.ts'
import { createSocialService as bindSocialService } from '../../../../core/modules/social/service.ts'
import { createSocialDriverFactory } from '../../channels/social/index.ts'
import { openInbox } from './inbox.ts'
import { readJson, writeJson } from './json.ts'

export type SocialSyncDirectory = (dir: string) => Promise<void>

interface SocialSyncOption {
  syncDirectory?: SocialSyncDirectory
}

function files(syncDirectory: SocialSyncDirectory = async () => {}) {
  return {
    readJson,
    writeJson: (file: string, data: unknown) => writeJson(file, data, { syncDirectory }),
    openInbox: (directory: string) => openInbox(directory, syncDirectory),
  }
}

export const createConfigStore = (
  file: string,
  { syncDirectory, ...options }: Omit<Parameters<typeof bindConfigStore>[1], 'storage'> & SocialSyncOption = {},
) => bindConfigStore(file, { ...options, storage: files(syncDirectory) })

export const createIdentityStore = (
  file: string,
  { syncDirectory, ...options }: Omit<Parameters<typeof bindIdentityStore>[1], 'storage'> & SocialSyncOption = {},
) => bindIdentityStore(file, { ...options, storage: files(syncDirectory) })

export const createDingTalkRouteStore = (
  file: string,
  { syncDirectory, ...options }: Omit<Parameters<typeof bindDingTalkRouteStore>[1], 'storage'> & SocialSyncOption = {},
) => bindDingTalkRouteStore(file, { ...options, storage: files(syncDirectory) })

export const createChannelReply = (
  { syncDirectory, ...options }: Omit<Parameters<typeof bindChannelReply>[0], 'storage'> & SocialSyncOption,
) => bindChannelReply({ ...options, storage: files(syncDirectory) })

export const createPeerBindings = (
  { syncDirectory, ...options }: Omit<Parameters<typeof bindPeerBindings>[0], 'storage'> & SocialSyncOption,
) => bindPeerBindings({ ...options, storage: files(syncDirectory) })

export const createReplyOutbox = (
  { syncDirectory, ...options }: Omit<Parameters<typeof bindReplyOutbox>[0], 'storage'> & SocialSyncOption,
) => bindReplyOutbox({ ...options, storage: files(syncDirectory) })

export const createSocialService = (
  {
    syncDirectory,
    driverFactory = createSocialDriverFactory(),
    ...options
  }: Omit<Parameters<typeof bindSocialService>[0], 'storage' | 'driverFactory'> & {
    syncDirectory?: SocialSyncDirectory
    driverFactory?: Parameters<typeof bindSocialService>[0]['driverFactory']
  },
) => bindSocialService({ ...options, driverFactory, storage: files(syncDirectory) })

export const createInboxStore = (
  { syncDirectory, ...options }: Omit<Parameters<typeof bindInboxStore>[0], 'storage'> & SocialSyncOption,
) => bindInboxStore({ ...options, storage: files(syncDirectory) })
