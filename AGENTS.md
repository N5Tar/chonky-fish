# AGENTS.md · ChonkyFish（大肥鱼）

给在本仓库工作的 Agent 用的操作约定。产品文档见 [README.md](README.md)；个人协作偏好见 [docs/preferences.md](docs/preferences.md)；代码审查规范见 [docs/code-review-guide.md](docs/code-review-guide.md)；目录与依赖边界见 [docs/architecture-refactoring-design-v1.md](docs/architecture-refactoring-design-v1.md)。

## 这是什么

- **当前形态**　macOS 和 Windows x64 共用 `app/desktop/`，提供桌宠陪伴、独立工作台和内置桌面插件管理。
- **数据根**　macOS 默认 `~/.chonkyfish/`，Windows 默认 `%LOCALAPPDATA%\ChonkyFish`。显式 `homeRoot` 优先于 `CHONKYFISH_DESKTOP_HOME`，二者均指产品根。陪伴资料位于 `companion/`（直接包含 `state.json`），桌面偏好、聊天和工作台数据位于 `desktop/`。
- **执行器**　保留 DeepSeek Harness CLI（`work.dsh`）及其独立数据、授权和目录保护。`DSH_HOME` 不参与桌面根解析。DeepSeek API 是独立模型连接。

## 开发语言与 TypeScript 迁移

- 新增业务模块、算法和共享接口默认使用 **TypeScript**（`.ts`），含 JSX 的新组件用 `.tsx`。现有 JS 可继续维护，优先按模块迁移跨层接口和状态复杂的逻辑，避免为小修批量改名。原生代码沿用平台语言。
- 遵循根目录 `tsconfig.json` 的严格检查。类型放在所属模块，跨模块复用已有契约，纯类型依赖用 `import type`。保留外部输入的运行时校验，避免用 `any`、忽略报错或扩大排除范围绕过检查。
- `tsc` 只做类型检查。桌面 UI 沿用 esbuild 打包。迁移 Node 直接执行的模块前，核对测试入口和双端发布包能否加载目标文件。迁移时同步更新引用和打包清单，移除旧实现。

## React 状态与副作用

- **Agent 禁止在产品代码中新增或改写 React `useEffect`**。避免用副作用在两份状态间同步数据，或让一次用户操作在重新挂载时重复执行。不要用别名、封装、`useLayoutEffect` 或禁用 lint 绕过规则。
- 能从 props 或 state 推导的值在渲染时计算。点击、提交等操作在对应事件中执行。订阅外部状态用 `useSyncExternalStore`，绑定 DOM 用带清理的回调 ref，长连接等资源交给已有的生命周期管理层。
- `fish/no-use-effect` 在 lint 和架构检查中报错。存量调用按文件、组件或 Hook、调用原文逐处登记在 `scripts/quality/use-effect-baseline.json`，只减不增。移除旧调用时一并删除对应记录，不要刷新基线来放行改动。

## 怎么跑

- macOS 构建用 `npm run build:macos`，Windows x64 构建和打包用 `npm run build:windows` / `npm run package:windows`。
- 原生感知采集器使用 `npm run build:perception`。
- 不另起替代 HTTP 服务冒充桌面宿主。测试时隔离 `HOME`、`CHONKYFISH_DESKTOP_HOME` 和临时目录，禁止读写真实用户资料与凭证。

## 怎么测

改了哪块就跑对应脚本；提交前至少跑**行为相关**的那一组。全量很重，不要默认 `npm test`，除非用户要求或跨多模块改动。

| 区域 | 命令 |
| --- | --- |
| TypeScript 源码、类型契约或 `tsconfig.json` | `npm run typecheck`，另跑受影响的行为测试 |
| 主动消息 / 免打扰时段 | `npm run test:proactive` |
| 内部日程 | `npm run test:schedule` |
| 日记 | `npm run test:diary` |
| 人格补充 | `npm run test:persona` |
| 资源规格 | `npm run test:resources` |
| 平台路径与静态边界守卫 | `npm run test:platform` |
| 社交 | `npm run test:social` |
| ABS | `npm run test:abs` |
| 技能 | `npm run test:skills` |
| 感知 | `npm run test:perception` |
| Hello / 首次设置 | `npm run test:hello` |
| 迁移 | `npm run test:migration` |
| 记忆 | `npm run test:memory` |
| 语音 | `npm run test:voice` |
| 任务 / companion | `npm run test:tasks` |
| 头像播放 | `npm run test:avatar` |
| 模型与 MCP 连接 | `npm run test:connections` |
| Cua 桌面操控 | `npm run test:cua` |
| 桌面端（陪伴 + 插件 + 工作台） | `npm run test:desktop` / `test:desktop:plugins` / `test:desktop:work` |
| JEV 本地快速决策 | `npm run test:jev` |
| macOS / Windows 工作台对等检查 | `npm run test:parity` |
| macOS 原生窗口 / WKWebView | `npm run test:macos:plugins` |
| Windows 套件（需 Win x64） | `npm run test:windows` |
| 质量规则与架构边界 | `npm run test:quality` / `npm run lint:arch` |
| 核心及共享能力汇总 | `npm test` |

**不要**把单测通过表述成真实 CLI、钉钉、感知 GUI 或桌面端实机已验收。原生行为须在相应平台单独验证。

## 目录架构

目标布局与依赖规则以 [architecture-refactoring-design-v1.md](docs/architecture-refactoring-design-v1.md) 和 [workbench-feature-parity.md](docs/workbench-feature-parity.md) 为准。摘要：

```text
core/                      业务核心：contracts / modules
                           · 不 import app/；不直接碰宿主上下文、HTTP、ws、fs、UI
assets/                    共享立绘 / 头像等素材（各 APP 自行选用）
app/shared/                非 UI 技术实现：storage、platform、channels、adapters、audio、connections(API)…
                           · 不放页面 / 组件 / 交互 ViewModel；不 import 具体 APP 目录
app/desktop/               跨平台桌面公共层：陪伴插件宿主、工作台核心（work/）、共享桌面 UI（ui/、pages/）
                           · 不 import app/macos/ 或 app/windows/
app/macos/                 macOS 原生壳、构建脚本与系统适配桥接
app/windows/               Windows 原生壳、构建脚本与系统适配桥接
```

落点约定：

| 内容 | 放哪里 |
| --- | --- |
| 路径 / 路由 / 限额 / 文件名等纯数据 | `core/contracts/spec.ts`（单一事实源） |
| 业务规则 | `core/modules/<name>/` |
| 登记（身份、绑定、参数） | 拥有该能力的登记文件。业务在 `core/modules/<name>/`，应用自己的计算留在对应的 `app/` 目录 |
| 可替换的计算公式 | 同一目录下的 `algorithms/`。全项目适用，登记只绑定算法和参数 |
| 宿主无关的存储 / OS / 渠道 / HTTP 协议实现 | `app/shared/`（严禁放 HTML/DOM 页面） |
| 跨平台桌面服务与共享工作台 UI | `app/desktop/**`（macOS / Windows 共用，通过平台桥注入原生差异） |
| 单平台原生壳、进程入口与系统适配 | `app/macos/**` 或 `app/windows/**`（不放跨平台编排） |

新增 home 文件名、HTTP 路由、限额、schema 版本、preset 名：**只改** `core/contracts/spec.ts`（再经 `app/shared/resources` 消费），禁止在各 APP 里再硬编码一套。

macOS 与 Windows 桌面端共享 `app/desktop/ui/` 并通过原生桥保持双端对等。不在 `core/` 或 `app/shared/` 放页面或前端组件。

## 登记与算法（全项目）

这条规则覆盖整个仓库，不归 ABS 或任何一个模块所有。完整约定在 [architecture-refactoring-design-v1.md](docs/architecture-refactoring-design-v1.md) 的 6.4。日程、日记、社交、技能、感知、主动消息、记忆、迁移、ABS，以及 `app/shared` 和 `app/desktop` 里的计算，都按这两层落位。

- **登记**回答「这是什么、怎么被用」：名字、使用条件、绑定哪一个算法、参数。登记文件是该能力的入口。
- **算法**回答「数值怎么来」：只接收登记声明过的输入，返回约定的结果。公式写在该能力自己的 `algorithms/` 里。业务算法在 `core/modules/<name>/algorithms/`；应用自己的计算留在对应的 `app/` 目录下，不搬进 `core/`。

替换算法时，新实现遵守同一份输入输出，只改登记上的绑定。编排、存储、Host、UI 不搬公式。输入输出本身要变时，才一起改调用方和测试。绑定写在源码里，不做运行时加载器或配置开关。新写的计算直接分开。改到旧公式时把该公式拆出去，不为此扫描全仓库，也不建空的 `algorithms/`。

免疫曲线只是这条规则的第一次落地，规格见 [2026-12-01-abs-immunity-curve-design.md](docs/superpowers/specs/2026-12-01-abs-immunity-curve-design.md)。它服从 6.4，不定义 6.4。

## 永远不要碰 / 不要做

- **不要**让 `core/` 依赖 `app/`，或在核心里直接使用宿主 `ctx` / Agent / HTTP / DOM。
- **不要**把可替换的计算公式写进登记、编排、存储或 UI。这是全项目规则：公式放在拥有该能力的 `algorithms/`，登记只保留绑定和参数。
- **不要**在业务代码里硬编码产品资料根、路由路径、文件名；走 `spec.ts` / resources。
- **不要**把 `/chonkyfish/*` 无保护暴露到公网；本机 HTTP 接口**没有**插件私有 token，靠宿主边界保护。
- **不要**恢复或新加 `x-chonkyfish-token` 一类私有鉴权，除非产品明确要求并改文档。
- **不要**主动消息乱投会话：无面板 `activeSessionId` 时拒绝，**禁止**猜其它会话或新建会话。
- **不要**把日程旁白、社交、ABS 等算进 proactive 侧栏未读（未读只统计成功的主动搭话，且主聊天聚焦时不加）。
- **不要**自动搬迁、导入或回退到旧资料目录。保留独立 CLI 目录、账号和密钥保护。
- **不要**提交 `.ai/`（评估草稿、chrome-profile、任务现场）、密钥、真实 `config`/凭证、本机 home 数据。
- **不要**把页面/组件塞进 `app/shared/` 或让 `core/` 直接引入 `ws` / HTTP 服务器 / `app/`。
- **不要**让 `app/desktop/` 反向 import `app/macos/` 或 `app/windows/`，也不要把跨平台桌面工作台的配置、编排或模型管理写进 `app/macos/` 或 `app/windows/`，不要在 `app/desktop/` 里用 `process.platform === 'win32'` / `'darwin'` 门控共享功能；通用规格放 `core/contracts/spec.ts`（非单系统节点），共享编排放 `app/desktop/`，平台目录只放原生桥接与系统适配，并双向保持 macOS / Windows 对等（见 `docs/workbench-feature-parity.md`）。
- **不要**改用户本机 DSH 或其他 CLI 配置、profile、正在运行的宿主，除非用户明确授权相应操作。
- **不要**对 `main`/`master` 强推或未经确认直推；上主干优先 PR。未要求时不要随意 `git commit` / `push`。
- **不要**扩大鱼鱼会话的 `danger-full-access` 行为范围，或在文档/能力说明里隐瞒全权限含义。

## 常用改动速查

| 想改… | 动这里 |
| --- | --- |
| 陪伴页面 / 语音组件 | `app/desktop/ui/sections/`、`app/desktop/ui/companion/`、`app/desktop/embedded-page.ts` |
| 桌面宿主 / 插件装配 | `app/desktop/page-server.ts`、`app/desktop/plugin-host.ts`、`app/desktop/modules/` |
| 业务规则 | `core/modules/<module>/**` + 旁路测试 |
| 任何模块里的计算公式 | 该能力目录下的 `algorithms/`；登记文件只改绑定和参数。规则见架构文档 6.4 |
| 路径路由常量 | `core/contracts/spec.ts` |
| 平台 / 存储适配 | `app/shared/**` |
| 目录与依赖边界 | `docs/architecture-refactoring-design-v1.md` |
| 个人协作偏好 | `docs/preferences.md` |
| Code Review 规范与清单 | `docs/code-review-guide.md` |
| 功能设计说明 | `docs/*-design-v1.md` / `*-technical-v1.md` |

## 沟通

遵循 [docs/preferences.md](docs/preferences.md)：默认中文、简洁直给、证据优先；Review 时遵守 [docs/code-review-guide.md](docs/code-review-guide.md) 先审后改。改动保持小而完整；不要顺手大重构或写无关文档。
