import zhCN from './zh-CN.json' with { type: 'json' }

export type MessageKey = keyof typeof zhCN
export default Object.freeze(zhCN satisfies Record<string, string>)
