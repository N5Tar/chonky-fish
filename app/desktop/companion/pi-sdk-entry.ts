/**
 * 桌面直连 Pi SDK 打包入口：仅导出官方 @earendil-works/pi-agent-core 与
 * @earendil-works/pi-ai 的 OpenAI Chat Completions / Responses 实现，避免带入无关厂商 SDK。
 */
export { runAgentLoop } from '@earendil-works/pi-agent-core'
export { streamSimple } from '@earendil-works/pi-ai/api/openai-completions'
export { streamSimple as streamResponsesSimple } from '@earendil-works/pi-ai/api/openai-responses'
