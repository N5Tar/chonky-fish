import { EPISODES } from '../../../../core/contracts/spec.ts'
import { episodeInstructions, workEpisodeTools as episodeTools } from '../../../../core/modules/memory/episode-tools.ts'
import { platformNameFor, runtimeInfo } from '../../../shared/platform/index.ts'
import { turnToolBridge } from '../turn-tool-bridge.ts'

export const memoryInstructions: string = [
  '当前项目的长期记忆工具 "$CHONKYFISH_MEMORY" guide 可查看参数。调用时把 guide 换成工具名，后接一个 JSON 对象。也可以传 - 并通过 UTF-8 标准输入提供 JSON。',
  platformNameFor(runtimeInfo().os) === 'win32' &&
    'PowerShell 中先设 $OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)，将 JSON 字符串通过管道传给工具并在命令末尾加 -。',
  episodeTools.map(({ function: f }) => f.name + '(' + Object.keys(f.parameters.properties).join(',') + ')').join(' '),
  'memory_search 只需提供 subject，其他条件可选。写入时 body 必须连续摘录原话，topic、place、person 用原词。不要直接读写记忆文件。',
  '<fish_memory_update> 以当前话题重新筛选后的常驻记忆为准，此前注入但本次未出现的主题条目不再适用于当前话题。',
  '摘录来源 sourceRole 可选。用户指定上一条答复时填 assistant，只能摘录本会话紧邻的、尚未整理的最终答复。指定用户原话时填 user。检索结果中 confirmation 是用户确认原话，kind 为 result 表示助手报告的执行结果。',
  episodeInstructions,
].filter(Boolean).join('\n')

export function memoryBridge(tool: string) {
  const denied = '当前轮次的记忆工具不可用。'
  return turnToolBridge(tool, {
    filename: EPISODES.cli, prefix: EPISODES.tempPrefix, socketName: EPISODES.socket,
    variable: 'CHONKYFISH_MEMORY', commands: new Set(episodeTools.map(t => t.function.name)),
    denied, safeError: () => denied,
  })
}
