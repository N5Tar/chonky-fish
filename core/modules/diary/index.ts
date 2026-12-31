/**
 * 大肥鱼 · 日记模块（Host 侧）· 装配入口。
 *
 * 日记模块只提供「写 / 读 / 列」的能力与本地 Markdown；
 * **不内置任何定时器**。什么时候写由大肥鱼自己决定——它可以用内部日程工具
 * `fish_schedule` 给自己排一个每日提醒，到点回到这条会话里再调用 `diary`。
 *
 *   - createDiaryModule().tool    → 交给 ctx.tools.register()
 *   - createDiaryModule().service → 面板只读路由使用
 *
 * 路径、上限、开关来自资源管理模块，本文件不硬编码。
 */
import { createDiaryService, type DiaryProvider } from './core.ts'
import { createDiaryTool } from './tools.ts'

export interface DiaryModuleResources {
  paths: { diary: string }
  getConfig(): { diary: { maxContentChars: number } }
}

export interface DiaryModuleOptions<TProvider extends DiaryProvider = DiaryProvider> {
  provider: TProvider
  resources: DiaryModuleResources
}

export function createDiaryModule<TProvider extends DiaryProvider>({ resources, provider }: DiaryModuleOptions<TProvider>) {
  const service = createDiaryService({
    provider,
    // 每次写入时重新读配置，PUT /chonkyfish/config 改上限后立即生效。
    getMaxChars: () => resources.getConfig().diary.maxContentChars,
  })
  const tool = createDiaryTool(service)

  return {
    tool,
    provider,
    service,
  }
}
