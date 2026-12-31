# ChonkyFish（大肥鱼）功能模块清单

按核心业务、非 UI 共享能力、双端桌面功能与原生壳整理代码入口。回归方式见[回归指南](regression-testing-guide.md)。

平台能力与授权以桌面插件管理及各端实现为准。

---

## 一、底层契约与共享基础设施

| 编号 | 模块 | 职责与核心能力 | 代码位置 | 自动化测试 |
| --- | --- | --- | --- | --- |
| `INF-01` | 资源规格（单一事实源） | 统一定义文件名、HTTP 路由、限额、版本、配置默认值与桌面路径/参数 | [core/contracts/spec.ts](../core/contracts/spec.ts)、[app/shared/resources/index.ts](../app/shared/resources/index.ts) | `npm run test:resources` |
| `INF-02` | 平台与路径抽象 | POSIX/Win32 路径语义、目录同步（fsync）、感知采集目标与系统 TTS 目标判定 | [app/shared/platform/index.ts](../app/shared/platform/index.ts) | `npm run test:platform` |
| `INF-03` | 存储与 SQLite 适配 | 日程、技能、感知、ABS、迁移、语音、任务、Hello 持久化（支持只读模式） | [app/shared/storage/](../app/shared/storage/) | 随各业务测试运行 |
| `INF-04` | 模型厂商管理与流式客户端 | OpenAI 兼容端点配置、`activeId` 默认模型切换、`apiKeyMask` 脱敏、`/models` 拉取、流式补全与工具调用循环 | [app/shared/models/store.ts](../app/shared/models/store.ts)、[openai-stream.ts](../app/shared/models/openai-stream.ts)、[agent-loop.ts](../app/shared/models/agent-loop.ts) | `npm run test:connections` |
| `INF-05` | 外部 MCP 与 Google OAuth | 自定义 HTTP / 本机 stdio MCP 服务管理、`listMcpTools` / `callMcpTool`、Google OAuth（PKCE + 离线刷新令牌） | [app/shared/mcp/store.ts](../app/shared/mcp/store.ts)、[client.ts](../app/shared/mcp/client.ts)、[google-oauth.ts](../app/shared/mcp/google-oauth.ts) | `npm run test:connections` |
| `INF-06` | 模型 / MCP 连接页面与 HTTP 接口 | 模型厂商页（`/chonkyfish/models/page`）、外部 MCP 页（`/chonkyfish/mcp/page`）与对应 REST/probe 接口 | [app/shared/connections/http.ts](../app/shared/connections/http.ts)、[presets.ts](../app/shared/connections/presets.ts)、[app/desktop/providers/http.ts](../app/desktop/providers/http.ts)、[app/desktop/modules/desktop-services.ts](../app/desktop/modules/desktop-services.ts)、[app/desktop/ui/mcp-panel.ts](../app/desktop/ui/mcp-panel.ts) | `npm run test:connections` |

---

## 二、业务核心与双端模块对照

| 编号 | 模块 | 核心模块 (`core/modules/`) | 桌面版实现 (`app/desktop/`) | 暴露工具 / 关键路由 |
| --- | --- | --- | --- | --- |
| `MOD-01` | 对话与人格（Chat / Persona） | [core/modules/persona/](../core/modules/persona/)（模块提示词、面板补充、个人档案目录） | 持久会话运行时 + 工具循环 + SSE 推送 + 按授权选择模型（[fish-runtime.ts](../app/desktop/fish-runtime.ts)、[chat-http.ts](../app/desktop/chat-http.ts)） | `/desktop/chat`、`/desktop/chat/send`、`/desktop/chat/stream`、`/desktop/chat/reset`、`/desktop/chat/stop`、`/chonkyfish/state` |
| `MOD-02` | 零花钱与状态（Wallet / State） | 面板状态契约（名字、贝壳余额、小卖部、账本、补充人格） | 复用前端页面 + `/chonkyfish/state` | `ROUTES.state`（`/chonkyfish/state`）、`/page?view=wallet`、`settings` |
| `MOD-03` | [桌面端定时任务](desktop-scheduled-tasks-design-v1.md) | [core/modules/schedule/](../core/modules/schedule/)（排期、漏点、去重与记录） | [主人管理](../app/desktop/modules/scheduled-tasks.ts)、月月旁白和[工作台执行](../app/desktop/work/scheduled-tasks.ts) | 窄栏「定时任务」<br>月月兼容工具 `fish_schedule`，只读 `ROUTES.schedule`、`/desktop/schedule` |
| `MOD-04` | 日记（Diary） | [core/modules/diary/](../core/modules/diary/)（每日 Markdown 读写、字符上限） | `diary` 工具 + 只读路由（与日程联动触发） | 工具：`diary`<br>路由：`ROUTES.diary`、`/page?view=diary` |
| `MOD-05` | 自主行为系统（ABS） | [core/modules/abs/](../core/modules/abs/)（内驱力、免疫曲线、节律、行为选择、活动库） | 行动宿主（隐藏旁白 `deliver`、工具证据观测）+ 实验台独立页（[abs-host.ts](../app/desktop/abs-host.ts)、[abs-page.ts](../app/desktop/abs-page.ts)） | 路由：`ROUTES.abs`、`ROUTES.absActivities`、`/page?view=abs` |
| `MOD-06` | 主动搭话（Proactive） | [core/modules/proactive/](../core/modules/proactive/)（活跃会话登记、未读计数、免打扰时段） | 桌面独立 `proactive.json` + 焦点上报 `panelFocused` + 路由（[modules/proactive.ts](../app/desktop/modules/proactive.ts)） | 路由：`ROUTES.session`、`ROUTES.proactive`、`ROUTES.proactiveUnreadClear` |
| `MOD-07` | 技能库（Skills） | [core/modules/skills/](../core/modules/skills/)（指南、经验、修订历史、导入导出） | 技能管理独立页（[modules/index.ts](../app/desktop/modules/index.ts)、[pages.ts](../app/desktop/modules/pages.ts)） | 工具：`fish_skill`、`fish_skill_learn`<br>路由：`ROUTES.skills`、`/desktop/skills` |
| `MOD-09` | 长期记忆 | [核心记忆工具](../core/modules/memory/episode-tools.ts) | [陪伴记忆](../app/desktop/modules/memory.ts) 与 [工作台记忆](../app/desktop/work/memories/) 分开存储 | [记忆边界](desktop-episodic-memory-design-v1.md) |
| `MOD-10` | 社交与渠道 | [身份、收件箱与消息回投](../core/modules/social/) | [主人私聊与渠道工具](../app/desktop/modules/social-tools.ts)，本地消息不外发 | `social_send_owner_message`、`social_*`、`ROUTES.social` |
| `MOD-11` | 桌面活动感知（Perception） | [core/modules/perception/](../core/modules/perception/)（活动采集、汇总与过期清理） | 活动采集与查询（[modules/index.ts](../app/desktop/modules/index.ts)） | 工具：`perception_get_owner_state`<br>路由：`ROUTES.perception` |
| `MOD-12` | 语音与通话 | [语音契约](../core/modules/voice/)、[音频](../app/shared/audio/) | [桌面语音](../app/desktop/modules/voice.ts)与[输入组件打包](../app/desktop/voice-bundle.ts) | `ROUTES.voice*`、`/desktop/voice-bundle.js` |
| `MOD-13` | 数据迁移与配置（Migration & Config） | [core/modules/migration/](../core/modules/migration/)（`.fishpack` 打包、校验、导入导出） | 导入导出 + 回环防跨站 + `ROUTES.config` + 设置独立页（[modules/config.ts](../app/desktop/modules/config.ts)、[pages.ts](../app/desktop/modules/pages.ts)） | 路由：`ROUTES.config`、`ROUTES.migration*`、`/desktop/settings` |
| `MOD-14` | 首次引导（Hello Onboarding） | [core/modules/hello/](../core/modules/hello/)（引导步骤、草稿与提交） | 桌面首次引导与状态路由（[modules/hello.ts](../app/desktop/modules/hello.ts)） | 路由：`ROUTES.hello` |
| `MOD-15` | 后台托管任务（Tasks） | [core/modules/tasks/](../core/modules/tasks/)（状态机、版本、SQLite） | 后台独立 `runToolLoop` + 工具执行，结束经 `runtime.deliver` 回投旁白（[modules/tasks.ts](../app/desktop/modules/tasks.ts)） | 工具：`fish_task_start`、`fish_task_list`、`fish_task_inspect`、`fish_task_cancel` |
| `MOD-16` | 内置执行与外部工具桥（Desktop Tools） | — | `bash`/`read`/`write`/`edit`/`read_image`/`web_search`/`web_fetch` + `mcp__*` 工具（[builtin-tools.ts](../app/desktop/modules/builtin-tools.ts)、[mcp-tools.ts](../app/desktop/modules/mcp-tools.ts)） | 工具：`bash`、`read`、`write`、`edit`、`read_image`、`web_search`、`web_fetch`、`mcp__*` |
| `MOD-17` | 形象立绘与原生桌宠壳 | [core/modules/avatar/](../core/modules/avatar/)（播放状态机与姿态切换） | 透明置顶桌宠窗口、主菜单、点击打开主页与多视图顶栏（[app/macos/Sources/Pet/](../app/macos/Sources/Pet/)、[app/windows/native/](../app/windows/native/)、[nav.ts](../app/desktop/nav.ts)） | `npm run test:avatar`、`node app/macos/build.mjs` |

---

## 三、桌面宿主与工作台

- [桌面入口](../app/desktop/page-server.ts)装配[内置插件](../app/desktop/modules/index.ts)。[插件宿主](../app/desktop/plugin-host.ts)管理授权、依赖、恢复和单实例锁，停用保留资料。
- [陪伴资料](../app/shared/resources/README.md)放在 `companion/`。桌面聊天、插件记录与工作库在 `desktop/`，工作库位于 `desktop/work/workspace.sqlite`。
- [工作台](../app/desktop/work/host.ts)通过[驱动](../app/desktop/work/drivers.ts)调用独立 CLI，包括 DeepSeek Harness。DeepSeek API 在[模型连接](../app/shared/connections/presets.ts)中独立配置。见[工作台双端清单](workbench-feature-parity.md)。
- [等待巡检（Background Monitor）](workbench-wait-monitor-design-v1.md)负责会话区「等待中」事项的停滞检查和每 10 分钟一次的分工复盘。目标偏离检查见文档中的增强提案。
