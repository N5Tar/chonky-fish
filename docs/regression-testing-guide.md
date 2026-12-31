# ChonkyFish（大肥鱼）功能回归测试文档

本文档规定每次修改代码后的**自动化回归入口**与**人工/实机回归检查项**，与 [feature-module-inventory.md](feature-module-inventory.md) 一一对应。

---

## 一、回归原则与环境边界

1. 自动化测试使用临时目录和本地模拟服务，隔离 `HOME`、`CHONKYFISH_DESKTOP_HOME`、`TMPDIR` 和外部 CLI 环境。Windows 同步隔离 `USERPROFILE`、`LOCALAPPDATA`、`TMP`、`TEMP`。禁止读写真实资料、凭证和备份。
2. **先单测、再联调、后实机**（遵循 `AGENTS.md`）：
   - 单测、构建、原生窗口和真实服务分别记录。真实设备、登录和云端调用需独立验收。
3. 同一资料根禁止重复启动。外部 CLI 是否安装或运行不改变陪伴写入权限。验证 `companion/state.json` 与 `desktop/work/workspace.sqlite` 相对产品根的位置，保留受保护目录和 Windows 别名检查。无项目会话的正向用例要求临时资料目录及其祖先没有 Git 元数据。

---

## 二、快速回归矩阵（按改动范围选跑）

### 本地检查

在仓库根目录安装开发依赖后运行。新检出可用 `npm ci --include=dev`。检查不会自动安装 Git 钩子、提交、推送或创建 PR。

| 命令 | 范围 |
| --- | --- |
| `npm run lint` | Oxlint 扫描 Git 管理的源码和未忽略的新文件，包含 JS、JSX、TS、TSX、MJS、CJS 及架构规则 |
| `npm run lint:arch` | 单独检查分层依赖。平台判断和路由字面量仅提示审查，用 `-- --verbose` 展开 |
| `npm run check:staged` | 执行与 pre-commit 相同的暂存检查，可在提交前手动试跑 |
| `npm run check:changed` | 比较 HEAD 与工作区，包含暂存、未暂存和未跟踪文件。先检查差异与 lint，再按路径选测 |
| `npm run check:pr` | 在干净工作区检查本地 `origin/main` 与 HEAD 的共同祖先到 HEAD 的提交差异。结束时复核工作区、基准和 HEAD |

```sh
npm run check:changed -- --plan
npm run check:changed -- core/modules/diary app/shared/storage/diary.js
npm run check:pr -- --base origin/main --plan
npm run check:pr -- --base origin/main
```

- `--plan` 仅预览选测。PR 预览只取已提交的差异。实际 PR 检查要求存在提交差异，不允许指定部分文件。请先确认本地基准引用已更新，命令不会联网刷新 Git。
- 新增测试入口（`tests/**/run-*.mjs`、`run.mjs`、`*.test.mjs` 等）需在 npm 脚本或 Windows 套件中显式列出路径。检查也会拦截常见本机凭证文件名、冲突标记和 Git 报告的空白错误。文件名检查无法识别源码中的所有密钥。
- [选测规则](../scripts/quality/algorithms/select-tests.mjs) 会去重组合套件。普通文档免业务测试。修改质量工具或配置会复查全仓源码。命令遇到阻断项返回非零，原生窗口、真实宿主和外部服务仍需单独验收。
- `npm run test:quality` 验证选测、lint 和检查入口。`npm run test:platform` 检查平台边界、业务代码与测试和打包入口的独立性。

### 可选的 pre-commit

- 在当前克隆运行一次 `npm run hooks:install` 即可启用，使用 `npm run hooks:uninstall` 停用。安装器仅管理自己的 `.git/hooks/pre-commit`，遇到自定义 `core.hooksPath` 或已有其他同名钩子会停止。新克隆需单独启用。
- 提交时检查常见凭证路径、`git diff --cached --check` 与本次提交中新增或修改的 JS / TS 源码（含 JSX、TSX）。按 Git 索引读取内容，支持部分暂存和工作台的 `git commit --only`。检查器与规则取自当前检出目录。提交环境需要能找到 Node 和项目开发依赖。
- 同一克隆的关联工作树共用钩子。旧分支缺少检查入口时提示跳过。钩子不会自动修复、暂存、构建、运行行为测试或联网，不安装 pre-push。选测和 PR 检查仍需单独运行。

### 按模块手动补测

| 改动区域 | 必跑命令 | 说明 |
| --- | --- | --- |
| 桌面端全部模块（对话 / 工具 / ABS / 主动 / 日程 / 页面） | `npm run test:desktop` | 覆盖 `run-pi-host`、`run-runtime`、`run-tools`、`run-abs-proactive`、`run-memory`、`run-settings-voice-tasks`、`run-pages`、`run-page`（含前端挂载检查） |
| 模型厂商 / 外部 MCP / Google OAuth | `npm run test:connections` | 校验流式解析、模型目录拉取、密钥脱敏保留、MCP JSON-RPC 与 OAuth PKCE |
| 路径 / 路由 / 配置常量 (`core/contracts/spec.ts`) | `npm run test:resources` | 校验资源规格投影与配置消毒 |
| 内部日程 (`core/modules/schedule` / `adapters/schedule`) | `npm run test:schedule` | `next-fire`、退避算法、服务持久化、定时器投递 |
| 日记 (`core/modules/diary`) | `npm run test:diary` | 每日 Markdown 读写与字数上限 |
| 主动消息 (`core/modules/proactive`) | `npm run test:proactive` | 免打扰时段 + 活跃会话投递与未读计数边界 |
| ABS 行为引擎 (`core/modules/abs`) | `npm run test:abs` | 休息/时钟/免疫曲线/行动选择/活动库与 HTTP 接口 |
| 记忆 / 技能 / 感知 / 社交 / 迁移 | `npm run test:memory` / `test:skills` / `test:perception` / `test:social` / `test:migration` | 按改动模块对应执行 |
| 语音 / 后台任务 / 首次设置 / 人格 / 头像 | `npm run test:voice` / `test:tasks` / `test:hello` / `test:persona` / `test:avatar` | 桌面语音另见 `npm run test:desktop:voice` |
| 跨多模块重大改动 | `npm test && npm run test:desktop` | 全量回归（耗时较长，按需执行） |

---

## 三、分模块回归检查项（自动化 + 实机）

按 [feature-module-inventory.md](feature-module-inventory.md) 模块编号逐项核对。各模块独立回归用例与实测记录目录位于 `docs/regression/<模块目录>/`（已率先完成 [MOD-01-chat](regression/MOD-01-chat/README.md) 的 Computer-Use 实操回归）。

### 1. 模型接入、外部 MCP 与基础设施（`INF-01` ~ `INF-06`）

- **自动化**：`npm run test:connections && npm run test:resources && npm run test:platform`
- **实机回归（桌面端）**：
  1. 打开「模型厂商」页：选中 DeepSeek 卡片，按 `⌘V` 粘贴真实 `sk-...` 密钥，确认实时出现「已输入新密钥 …（N 位）」指纹提示，点「隐藏/显示」核对无误。
  2. 点击「拉取模型」能拉出可用模型列表；点「保存配置」后再点「试一句」，返回成功回复且无卡片横向溢出。
  3. 修改「API 根地址」或切换模型名且密钥框留空保存时，仍沿用已保存密钥。
  4. 顶部「当前对话模型」和悄悄话页顶栏下拉切换默认模型后，下一轮对话使用新模型。
  5. 打开「外部 MCP」页：保存 Google OAuth 客户端后点击某服务右侧「连接」，完成授权回跳，点「工具」能列出远程工具；自定义 HTTP / stdio 服务增删与探测正常。

### 2. 悄悄话、持久化与工具循环（`MOD-01`、`MOD-16`）

- **自动化**：`npm run test:desktop` 中的 [run-runtime.mjs](../app/desktop/tests/run-runtime.mjs)、[run-tools.mjs](../app/desktop/tests/run-tools.mjs)、[run-page.mjs](../app/desktop/tests/run-page.mjs)
- **实机回归（桌面端重点）**：
  1. 进入 `/page?view=chat`：顶部头像、右侧鱼鱼立绘、贝壳余额正常显示，控制台无 JS 异常。
  2. 发送消息：发送后**停留在悄悄话页**（不发生 `<form>` 原生提交跳回 `/page`），流式回复正常显示，发送按钮禁用/恢复正确。
  3. 离开悄悄话去「日记」或关闭窗口，再重新点开悄悄话，或重启桌宠后再打开：**历史消息仍在**，不是新对话；继续发消息模型记得上文。
  4. 点击「新对话」确认后，当前会话归档，对话清空。
  5. 让鱼鱼在工作区读写文件或运行简单命令（如「看看小鱼塘里有什么」），能真实调用 `bash`/`read`/`write`/`web_search`/`mcp__*` 并给出真实结果。

### 3. 零花钱、人格设定与首次引导（`MOD-02`、`MOD-14`）

- **自动化**：`npm run test:persona`、`npm run test:hello`（前 7 项）
- **实机回归**：
  1. 「零花钱」小卖部投喂后贝壳余额扣减，刷新页面/重启后仍生效；账本记录完整。
  2. 「人格设定」修改鱼鱼名称、补充人格或个人档案目录保存后，下一轮对话生效。

### 4. 内部日程与日记（`MOD-03`、`MOD-04`）

- **自动化**：`npm run test:schedule && npm run test:diary`、`npm run test:desktop`
- **实机回归**：
  1. 在悄悄话让鱼鱼用 `fish_schedule` 创建一条 1 分钟后的 `once` 测试提醒。
  2. 打开「日程」独立页（`/desktop/schedule`），能看到刚才创建的日程（标题、规则、`nextFireAt`）。
  3. 到点后，主会话悄悄话页面自动收到鱼鱼发来的回应（隐藏旁白触发），且不会把系统旁白本身当成主人气泡显示。
  4. 触发/让鱼鱼写一篇今日日记后，「日记」页能立即读到对应日期 Markdown 内容。

### 5. ABS 与主动搭话（`MOD-05`、`MOD-06`）

- **自动化**：`npm run test:abs && npm run test:proactive && node app/desktop/tests/run-abs-proactive.mjs`
- **实机回归**：
  1. 打开「ABS 实验台」（`/page?view=abs`），查看驱动力、免疫曲线、活动记录加载正常。
  2. 发送唤醒动作（`wake`）触发一次社交/探索行动：若当前未在忙碌对话，鱼鱼在悄悄话回复且动作记录落地；确认内部行动提示未冒充主人气泡。
  3. 触发 `POST /chonkyfish/proactive` 主动搭话：悄悄话页聚焦时未读不自增；离开主聊天或后台聚焦变化符合预期；无活跃会话时返回拒绝。

### 6. 技能与记忆（`MOD-07`、`MOD-09`）

- **自动化**：`npm run test:skills && npm run test:memory && node app/desktop/tests/run-memory.mjs`
- **实机回归**：
  1. 打开「技能」独立页（`/desktop/skills`），能查看已创建的技能列表、正文与历史版本，并测试导出/导入 JSON。
  2. 在隔离资料根中验证长期记忆的写入与跨会话读取，确认本机感知开关独立可用。

### 7. 社交、桌面活动感知与后台任务（`MOD-10`、`MOD-11`、`MOD-15`）

- **自动化**：`npm run test:social && npm run test:perception && npm run test:tasks`、`run-tools.mjs`、`run-settings-voice-tasks.mjs`
- **实机回归**：
  1. 打开「社交」页（`/page?view=social`）：收件箱、已绑定主人身份、桥接状态正常展示；已绑定主人私聊可投递进桌面会话并自动回投。
  2. 让鱼鱼使用 `fish_task_start` 启动后台任务，主会话不卡死，任务结束后结果通过旁白汇报到悄悄话。

### 8. 设置、迁移导入导出与语音（`MOD-12`、`MOD-13`）

- **自动化**：`npm run test:migration && npm run test:voice`、`node app/desktop/tests/run-pages.mjs`、`node app/desktop/tests/run-settings-voice-tasks.mjs`
- **实机回归**：
  1. 打开「设置」独立页（`/desktop/settings`）：
     - 通用开关可切换并持久化。
     - 语音 Tab 可保存配置；如配置了阿里云 `aliyun-qwen-tts`，试听按钮可发声。
     - 导入导出 Tab 可导出 `.fishpack` 并可校验/取消导入。

### 9. 桌宠原生壳与桌面单实例（`MOD-17`、数据隔离）

- **自动化**　`npm run test:avatar`、`node app/desktop/tests/run-plugins.mjs`、`node app/desktop/tests/run-page.mjs`、`npm run test:parity`
- **实机回归**：
  1. 桌面悬浮立绘拖拽、点击打开主页、菜单栏「显示大肥鱼 / 退出」与头像动画切换流畅。
  2. 在隔离根启动桌面宿主，确认已授权功能可用、第二个实例被拒绝、过期状态保存返回 409。关闭插件后确认功能停用且资料保留。

---

## 四、构建和原生回归

- macOS 上使用 `npm run build:macos`。已登录图形会话可单独运行 `node app/macos/tests/run-plugin-window.mjs` 和 `node app/macos/tests/run-work-window.mjs` 验证 WKWebView 桥及插件启停。
- `node app/windows/tests/run-settings-packaging.mjs` 在临时目录暂存 Windows 资源并探测宿主。`npm run test:parity` 核对两端清单和工作页。这两项无法代替 Windows 原生打包验收。
- Windows x64 上使用 `npm run build:windows`、`npm run test:windows`，发布包另见 [Windows 构建与验收](../app/windows/README.md)。
