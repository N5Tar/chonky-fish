# 大肥鱼全项目减法清单与执行计划 v1

2026-12-30　|　盘点基线 `472faf2`　|　四批均已完成

**四批共净减 3,406 行代码和测试**，其中第一批 1,988 行、第二批 285 行、第三批 996 行、第四批 137 行。Windows 临时发布目录另因资源裁剪减少 494,621 字节。现有证据不足以支持按使用频率下线任何一项用户功能。

本次覆盖 `core/`、`app/shared/`、`app/desktop/`、两端原生壳、构建与发布脚本、预设和资源。核对了静态引用、插件登记、路由、打包入口及相关测试源码。盘点未读取个人数据，未做性能压测。各节分别记录实施结果和验证范围。行数按各批开始时的工作区计算，排除无关改动、文档及原样迁移的素材。

| 顺序 | 范围 | 首要收益 | 风险 |
| --- | --- | --- | --- |
| A（已完成） | 清理无调用实现，区分测试辅助代码 | 减少旧代码和误导性测试 | 仓外私有调用无法完全排除 |
| B（已完成） | 优化会话查询，合并重复实现 | 降低查询次数，防止行为分叉 | Windows 原生代码尚未编译验证 |
| C（已完成） | 合并设置和管理入口，收起开发工具 | 统一存储操作，保留旧链接 | 双端原生交互仍需实机验证 |
| D（已完成） | 清理旧接口，裁剪发布资源 | 保留兼容路径，减少随包文件 | 未实测压缩后的安装包大小 |

## A. 无调用实现与测试辅助代码

2026-12-30 完成。相对 `472faf2`，本批生产目录净减 **1,968 行**，测试目录净减 **20 行**，共 **1,988 行**。统计包含迁入测试目录的 84 行，排除文档和其他工作区变更。

| 编号 | 已处理 | 保留的行为与入口 |
| --- | --- | --- |
| A1 | 删除旧连接页 `connections-page.js`，更新[模块清单 INF-06](feature-module-inventory.md#L18) | 保留[模型管理](../app/desktop/providers/http.js#L38)、[MCP 面板](../app/desktop/modules/desktop-services.js#L103)及现行接口。 |
| A2 | 删除按日写入 Markdown 的 `active-sessions.js` | 保留[记忆事件订阅](../app/desktop/modules/memory.js)，未删除或迁移历史数据。 |
| A3 | 移除旧索引的解析、更新逻辑及专属测试 | 保留[技能文档解析](../core/modules/memory/core.js#L4)及[记忆资源读取](../app/shared/resources/episodes.js#L4)。 |
| A4 | 删除旧 Pi 聊天封装 `pi-chat.js` | 将仍适用的断言并入[现有聊天用例](../app/desktop/tests/run-pi-direct.mjs#L318)，保留 Pi 驱动与 D1 记忆提取兜底。 |
| A5 | 将文件编辑助手的 [JS 封装](../app/desktop/work/tests/files.js)迁入测试目录 | 保留原生助手、文件树、预览、审批和目录保护。 |
| A6 | 删除闲置的 `unread-label.js` 及其专属测试 | 保留[主动消息未读计数和聚焦清零规则](../core/modules/proactive/proactive.js)。 |
| A7 | 将[社交假驱动](../core/modules/social/tests/fake-driver.js)原样迁入测试目录 | [社交测试](../core/modules/social/tests/run-service.mjs#L9)继续使用原测试桩。 |

另移除无仓内调用的 `verifyExecutable`、`isCompanionWriteOp` 及 `connectionPlugin` 中未使用的 `back`。保留实际可执行文件校验和写操作权限判断。

**验收**　13 组相关检查在隔离环境下通过，记忆运行时有 1 项 Windows 专属用例跳过。修正了[首页导航用例](../app/desktop/tests/run-page.mjs#L77)对旧日程入口的过期断言，保留[只读日程页覆盖](../app/desktop/tests/run-pages.mjs)。未新增测试用例，未做全量回归、双端打包或桌面实机验收。

## B. 运行开销与重复实现

本批涉及 35 个文件，生产及构建代码净减 305 行，现有测试净增 20 行，合计**净减 285 行**。已计入 3 个新增共享模块，排除文档、第一批及原有并发设置改动。

### B1. 月月查询工作台会话时，默认先分页再统计

[会话列表](../app/desktop/work/companion-handoff.js#L416)用 `NOT EXISTS` 排除定时会话。无关键词且不按状态筛选时，SQL 按更新时间和行号倒序取当前页，多取一条判断是否还有下一页。仅对当页会话[批量统计审批与追问](../app/desktop/work/companion-handoff.js#L345)。

关键词匹配仍按脱敏后的名称执行。指定状态时先按每批最多 500 个 ID 统计、筛选，再分页。这两种查询仍需读取全部符合基础条件的候选会话。

**查询次数**　仅统计列表筛选、分页及审批和追问统计。优化前有 N 条候选、M 条通过定时和名称过滤时，需要 `1 + N + 2M` 次 SQL。假设 1,000 条候选全部符合条件、每页取 20 条，默认首屏从 **3,001 次降至 3 次**，空页仅需 1 次。项目引用查询另按当页不同项目数计算。数字按源码推算，未测量实际延迟。

### B2–B11. 共享实现与保留的差异

| 编号 | 实现位置 | 处理结果 |
| --- | --- | --- |
| B2 | [会话收尾与恢复](../app/desktop/work/companion-handoff.js#L56) | [工作台](../app/desktop/work/store.js#L575)与交办路径共用事务内写入。首次收尾递增 `scheduleGeneration`，提交后释放执行器并通知面板。重复收尾不重复写入或通知。 |
| B3 | [动态工具注册](../app/desktop/modules/tool-registry.js) | MCP 和 Cua 共用注册、冲突回滚、缓存刷新及清理逻辑。保留 Cua 长连接、MCP 发现与 OAuth、工作台和陪伴配置隔离。净减 87 行。 |
| B4 | [JSON 请求体读取](../app/shared/http/json-body.js) | 配置、偏好、主动消息、Cua、聊天、页面服务、连接和语音共用读取器。保留各自的空体处理、错误码、限额、取消与超限处理。净减 56 行。 |
| B5 | [JEV 浏览器控制](../app/desktop/work/jev/control.js) | 目标执行和语义步骤共用标签绑定、人工接管检测和快照观察。保留各自的等待预算、忙碌状态处理和稳定判据。净减 49 行。 |
| B6 | [agy 日志解析](../app/desktop/work/protocol/agy-transcript.js#L36) | 实时跟踪与历史恢复共用 JSONL 分块读取和解析。保留增量偏移、文件轮换、恢复上限和不完整末行处理。净减 45 行。 |
| B7 | [私有消息过滤](../app/desktop/chat-memory.js#L14) | 记忆和[工作交办](../app/desktop/chat-work.js)共用过滤函数，分别按轮跟踪私有工具调用 ID，避免私有结果写入历史。净减 6 行。 |
| B8 | [工作台工具构建](../app/desktop/work/tools/build-work-tools.mjs#L15) | 六种工具共用构建函数，保留各自入口、限额、内嵌技能与平台启动方式。导入脚本不会触发构建。净减 32 行。 |
| B9 | [macOS](../app/macos/native-plugin-config.mjs#L194) 和 [Windows](../app/windows/build.mjs#L92) 的 MCP 路由 | 陪伴直接取 [mcpRoutes](../app/desktop/modules/mcp-routes.js#L5)，工作台继续使用 `workMcpRoutes`，不再添加又移除作用域。 |
| B10 | macOS [设置请求](../app/macos/Sources/Pet/WorkWindow.m#L976)与[管道写入](../app/macos/Sources/Pet/WorkHostProcess.m#L344) | MCP 与 Cua 共用请求逻辑，分别授权并保留限额和超时。四个入口共用写帧逻辑，定时任务写入失败仍不终止进程。 |
| B11 | Windows [主进程](../app/windows/native/Program.cs#L224)、[工作区](../app/windows/native/Workspace.cs#L79)和[浏览器](../app/windows/native/WorkbenchBrowser.cs#L77) | 同一进程复用 `ShellConfig`，启用浏览器时读取 `shell.json` 从三次减至一次。独立预览进程仍自行加载。 |

**B1、B2 验收**　生产代码净增 13 行，复用现有会话和用例补充 20 行断言与准备代码，未新增测试用例。交办和收尾 16 项通过，定时任务 8 项在分页逻辑精简前通过。

**B3、B4、B7 验收**　净减 149 行，已计入两个新增模块。工具注册、连接、语音、聊天、主动消息、私有消息过滤、提示词、页面和 Cua 相关检查通过。单独核对了语音接口对无效 UTF-8 的原始错误码。

**B5、B6、B8 验收**　净减 126 行，已计入新增的共享模块。JEV 25 项、agy 39 项测试通过，六个工具在临时目录构建验证通过。精确轮询次数和不完整末行分支按源码核对，未在 Windows 上运行工具。

**B9–B11 验收**　净减 43 行。两端配置与 MCP 作用域检查、macOS 插件宿主测试和 Objective-C 语法检查通过。当前环境缺少 C# 编译器，未编译 Windows 原生代码，未做双端实机验收。

## C. 用户可见功能与入口

本批涉及 15 个文件，生产代码、样式及文案净减 1,036 行，现有测试净增 40 行，合计**净减 996 行**。旧设置页从 1,376 行缩至 97 行。统计排除前两批、原有并发设置改动和文档。

| 编号 | 功能 | 处理结果 | 保留的能力 |
| --- | --- | --- | --- |
| C1 | [组件库](../app/desktop/ui/kit-page.js#L11) | 入口移至首页默认收起的「开发与实验」，从侧栏和顶栏移除。 | 保留直接地址、开发预览和生产页面使用的公共组件。 |
| C2 | [ABS 实验台](../app/desktop/abs-page.js#L9) | 与组件库共用「开发与实验」入口，首页不再预取 ABS 状态。两项都未启用时隐藏分区。 | 保留直接地址、ABS 运行逻辑、记录和开关。 |
| C3 | 系统设置与存储管理 | [旧设置页](../app/desktop/pages/settings-page.js)跳转到统一设置的对应分区。独立陪伴和工作台共用[存储面板](../app/desktop/ui/work/storage-settings.jsx)，支持重算、取消扫描、清理缓存和查看明细。 | 保留[本地语音检查](../app/desktop/ui/settings/companion-panels.js#L679)和[迁移状态检查](../app/desktop/ui/settings/companion-panels.js#L940)。无工作台时可使用陪伴端本地设置弹窗。 |
| C4 | MCP 与 Cua | [首页、侧栏和顶栏的快捷入口](../app/desktop/nav.js#L54)直达统一设置中的陪伴分区。 | 保留原链接、HTTP 路由及原生调用。陪伴与工作台仍分别授权。 |
| C5 | 工作台通知开关 | 按计划保留两个入口，未改动通知行为。 | [窄栏快捷按钮](../app/desktop/ui/work/body.html#L31)与[设置开关](../app/desktop/ui/work/body.html#L303)控制同一偏好。 |

**迁移状态**　[独立陪伴](../app/desktop/ui/settings/companion-client.js#L66)、[macOS](../app/macos/Sources/Pet/WorkWindow.m#L1130) 和 [Windows](../app/windows/native/WorkConnections.cs#L155) 在有导入任务时校验并传递任务 ID，未指定任务时查询服务状态。保留原生路由白名单和授权范围。

**验收**　首页、独立页面、插件和存储 4 组共 21 项检查通过。统一迁移 ID 校验后，单独复验了受影响的设置用例。陪伴设置和工作台页面临时构建、39 对新增中英文文案核对及 macOS Objective-C 语法检查通过。未编译 Windows 原生代码，未做双端实机交互、真实资料迁移或全量回归。

零花钱、日记、社交、技能、语音、感知、JEV、工作树、议题、会话分叉和文件预览等都有明确使用场景。默认关闭或无需主动打开，均不足以证明功能无用。若要继续取舍，先确认用户是否依赖这些能力、关闭后的影响及可替代路径。

## D. 兼容链路与发布资源

本批涉及 15 个代码与测试文件。生产及构建代码净减 109 行，测试净减 28 行，合计**净减 137 行**。其中 D1 保留，D2 净减 179 行，D3 净增 26 行，D4 与 D6 的构建和验证净增 16 行。D5 只移动文件。

| 编号 | 项目 | 处理记录 |
| --- | --- | --- |
| D1 | [Pi 全权限兼容驱动](../app/desktop/modules/index.js#L228) | 保留。主聊天使用 Pi Direct，无模型提供方时[记忆提取](../app/desktop/modules/episode-memory.js#L79)仍可使用已授权的 Pi。维持默认关闭、全权限告知和提取时的工具隔离。假进程与提示词共 9 项通过，未调用真实 Pi。 |
| D2 | [连接处理器](../app/shared/connections/http.js) | 仅保留 MCP。删除未挂载的旧模型分支、目录查询和探测路由常量及闲置请求函数。模型页面、读写及旧格式兼容仍由[现行模型模块](../app/desktop/providers/http.js#L20)提供。生产代码净减 139 行，测试净减 40 行。 |
| D3 | [只读日程](../app/desktop/ui/scheduled-tasks/client.js#L896) | 定时任务页直接显示月月提醒、时区、触发时间和退避状态，移除跳往旧页的重复链接。管理权限撤销后停止轮询、清空工作台任务和弹窗内容，再加载只读提醒。[旧地址](../app/desktop/pages/schedule-page.js)仍可直接访问。 |
| D4 | [立绘资源](../assets/assets.json) | [Windows 发布副本](../app/windows/build.mjs#L163)保留全部顶层字段，姿势只保留首页使用的 `poses.idle`。原始 JSON 从 557,486 字节减至 89,275 字节，减少 468,211 字节。美术源和资源登记未动。 |
| D5 | [旧眨眼动画归档](../assets/archive/avatar-blink/manifest.json) | 原清单、GIF、8 帧和预览共 11 个文件，合计 391,919 字节。逐一校验内容一致，清单内相对路径不变。两端继续使用 [random 资源](../assets/avatar/random/)，保留[菜单图标](../assets/avatar/portrait.png)。归档未减少发布体积。 |
| D6 | [Windows 发布目录](../app/windows/build.mjs#L153) | 排除[原生感知构建脚本](../app/shared/platform/perception/build-native.mjs)、[Pi 构建脚本](../app/desktop/companion/build-pi.mjs)、[SDK 入口](../app/desktop/companion/pi-sdk-entry.js)和[浏览器脚本](../app/desktop/work/algorithms/browser-page.js)的发布副本，共 26,410 字节。保留源码、生成的 SDK 和内嵌浏览器脚本。 |

**连接与模型**　连接 12 项、桌面插件 5 组及共享模型 2 项检查通过。旧测试依赖的事件模块已删除，凭据回显拦截改用 Pi Direct 验证。未单独验证旧格式写入、仓外私有导入或真实 OAuth 服务。

**日程**　独立页面 5 项及定时任务界面 4 项通过。另用临时模拟页面核对了插件停用、浏览器只读和管理权限撤销后的显示，未做原生窗口实机验收。

**发布资源**　单独对比 D4 和 D6 的 Windows 临时发布目录，减少 4 个文件、合计 **494,621 字节**（约 483 KiB）。该数字按未压缩文件统计，未计入素材归档和其他代码改动。头像播放、临时发布目录及首页渲染检查通过，未在 Windows 实机打包或测量压缩安装包大小。

## 执行与验收

1. 每次按编号选定一项，先复核当前版本的真实消费者、需保留的行为和回退方式。涉及重构或下线功能时，先确认方案与范围。
2. 优先沿用[现有回归入口](regression-testing-guide.md)，只覆盖改动影响的行为。已有用例可扩展时不重复建例，每项覆盖缺口指定一名负责人。
3. 功能入口调整按[双端对等约定](workbench-feature-parity.md)验收。区分静态检查、自动化用例和原生实机结果，明确未验证的平台。
4. 每项完成后记录实际变更、净删行数或查询次数、验证结果和剩余风险。不同口径的收益分别统计，避免将同一文件跨项重复计入。
