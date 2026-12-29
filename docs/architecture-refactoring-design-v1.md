# 大肥鱼架构与依赖边界

## 1. 交付形态

macOS 和 Windows x64 共用桌面陪伴、工作台和内置插件管理。桌面应用独立启动。DeepSeek Harness CLI 是工作台可选的外部执行器，DeepSeek API 是可独立配置的模型连接。安装、授权或运行 CLI 均不改变陪伴功能的写入权。

- [产品与功能入口](desktop-product-architecture-design-v1.md) · [工作台对等清单](workbench-feature-parity.md)
- [macOS 构建与使用](../app/macos/README.md) · [Windows 构建与打包](../app/windows/README.md)
- [模块对照](feature-module-inventory.md) · [回归检查](regression-testing-guide.md)

## 2. 代码归属

| 目录 | 责任 |
| --- | --- |
| [core/contracts](../core/contracts/spec.js) | 目录名、路由、版本、文件名和限额等纯数据 |
| [core/modules](../core/modules/) | 业务规则、状态机与算法 |
| [app/shared](../app/shared/) | 非 UI 技术实现，包括路径解析、存储、平台适配、网络、模型和音频 |
| [app/desktop](../app/desktop/) | 双端共用的插件宿主、陪伴服务、工作进程、页面与组件 |
| [app/macos](../app/macos/) | macOS 进程、原生窗口、WKWebView、系统桥接与构建 |
| [app/windows](../app/windows/) | Windows 入口、WPF、WebView2、原生安全检查与打包 |
| [assets](../assets/) | 两端共用的立绘、头像等素材 |

## 3. 启动与授权

原生壳启动[桌面宿主](../app/desktop/page-server.js)。[插件宿主](../app/desktop/plugin-host.js)取得单实例锁，读取启用记录，核对权限、版本和依赖，按[登记](../app/desktop/modules/index.js)启动插件。持锁期间恢复未完成的资料导入。授权损坏或无法安全恢复时保留故障保护，不能从页面绕过。

工作台由[工作进程](../app/desktop/work/host.js)处理项目、会话与外部工具。它校验[工作插件](../app/desktop/work/manifest.js)授权，通过受限的原生桥与工作页通信。工作台执行器的账号、权限、进程与用量独立管理。陪伴问询、转交和回执各自遵守功能授权。全权限工具可以当前用户身份读写项目外文件、执行命令和联网，无需逐次确认。

## 4. 资料与存储

[路径解析](../app/shared/platform/desktop-home.js)按显式 `homeRoot`、`CHONKYFISH_DESKTOP_HOME`、平台默认值的顺序选择产品根。macOS 默认为 `~/.chonkyfish/`，Windows 默认为 `%LOCALAPPDATA%\ChonkyFish`。

- [资源管理](../app/shared/resources/README.md)在根下使用 `companion/`，状态文件直接位于 `companion/state.json`。陪伴配置、个人资料、日记、技能等均相对于此目录解析。
- `desktop/` 保存插件授权、偏好、陪伴日志 `chat-session.json`、主动消息运行态 `proactive.json` 和工作台私有数据。工作库位于 `desktop/work/workspace.sqlite`。保持现有密钥存储、账号隔离和聊天记录路径。
- `DSH_HOME` 仅用于外部 CLI 及目录保护。工作台拒绝把受保护资料当作项目。Windows 启动前还会[检查真实路径、别名与目录重叠](../app/shared/platform/windows-desktop-home.js)。不探测外部宿主来决定读写模式，不自动导入或回退到旧根。

## 5. 页面与构建

[陪伴嵌入页](../app/desktop/embedded-page.js)使用[桌面分区页面和脚本](../app/desktop/ui/sections/)。[语音打包](../app/desktop/voice-bundle.js)使用[桌面语音输入组件](../app/desktop/ui/companion/voice-composer.js)。工作台复用[同一个页面构建器](../app/desktop/ui/work/build.mjs)，经各端桥接原生能力。

- `npm run build:macos` 构建开发应用，运行时使用构建时的 Node 与仓库路径。
- Windows x64 上使用 `npm run build:windows` 构建，`npm run package:windows` 打包。[资源暂存](../app/windows/build.mjs)复制运行所需的核心、共享层、桌面和 Windows 宿主，并生成浏览器资源。

## 6. 依赖规则

### 6.1 核心与适配器

`core/` 不导入 `app/`，不直接操作文件、数据库、网络、进程、DOM 或宿主上下文。调用方注入持久化、时间、会话事件、模型与投递能力。`app/shared/` 不反向依赖具体应用。平台差异由平台层或原生桥注入。

### 6.2 UI 所有权

共享页面、组件和交互状态属于 `app/desktop/`。禁止把页面放入 `core/` 和 `app/shared/`，或从桌面公共层导入任一原生壳。原生端不复制跨平台工作台编排和模型配置。两端共用的能力不得按操作系统随意裁剪。

### 6.3 接口抽取尺度

只按现有调用链抽取必要接口，候选边界包括：

| 边界 | 当前用途 | 限制 |
|---|---|---|
| 会话与消息投递 | 现有聊天、社交、主动消息、自省 | 保持会话隔离与投递契约 |
| 会话历史与持久化确认 | 投递确认、恢复 | 保留原有顺序、来源和确认语义 |
| 模型调用 | 聊天、长期记忆整理 | 不新增模型配置体系 |
| 存储仓储 | 各模块读写和版本校验 | 保持当前格式、事务和并发语义 |
| 时间与调度 | 已有 ABS 时间模型和后台任务 | 不增加新的自动任务 |
| 感知 | 现有采集启停、样本处理、能力状态 | 不新增 Windows 采集 |
| 渠道 | 现有连接、收发与重试 | 不改变绑定、回复范围和投递行为 |

优先沿用已有注入点。单个模块使用的接口可以留在模块内部，只有确实跨模块使用时才提升到公共目录。

### 6.4 登记与算法（全项目）

登记与算法是本仓库的结构规则，覆盖每一个会计算的业务模块和应用目录。日程、日记、社交、技能、感知、主动消息、记忆、迁移、ABS，以及 `app/shared`、`app/desktop` 里拥有公式的代码，都按这两层扩展。ABS 只是 2026-12-01 的第一次落地，规格见 [2026-12-01-abs-immunity-curve-design.md](superpowers/specs/2026-12-01-abs-immunity-curve-design.md)。那份规格服从本节，不定义本节。

- **登记**回答「这是什么、怎么被用」：名字、使用条件、绑定哪一个算法、给这个算法的参数。登记文件是该能力的入口。
- **算法**回答「数值怎么来」：只接收登记声明过的输入，返回该能力约定的结果。公式、曲线和算法自己的常数写在算法文件里。

算法放在拥有该能力的目录下的 `algorithms/`。业务算法在 `core/modules/<name>/algorithms/`。某个 APP 或 `app/shared` 自己的计算放在那个目录自己的 `algorithms/`。规则是全项目的，目录仍跟着所有者，不因此把应用层公式搬进 `core/`。

登记可以引用本目录的算法。算法不引用登记表，不读存储，不碰 Host 和 UI。编排、排序和持久化只消费算法已经返回的结果。替换实现时遵守同一份输入输出，只改登记上的绑定。输入输出本身要变时，才一起改调用方和测试。

绑定写在源码里。不把算法名放进可热更新配置，也不做运行时加载器。新写的计算直接按两层落位。改到一块已经写在登记里的公式时，把该公式拆到 `algorithms/`。不为此规则扫描并拆开所有现存文件，也不为没有计算的目录创建空的 `algorithms/`。一个模块的算法留在该模块；两条业务各自计算，就各自一份。不把模块私有算法升到 `core/contracts/` 或 `core/ports/`。

## 7. 行为和验证

- 已接收、已持久化、已执行完成、已发往渠道不能合并成一个成功标记。
- 保留事件序号、来源、身份、游标、租约、幂等键和版本校验等现有约束。
- 保留已取消的渠道工具限制这一现状；不借重构重新增加来源门禁，也不额外扩大权限。
- 保留当前宿主权限行为、主人绑定、访客会话隔离和回复路由，不重新定义安全策略。
- 模块卸载、重载、退出时仍正确释放定时器、订阅、数据库、网络连接和子进程。
- 后台能力不迁到页面生命周期中，不因页面挂载导致重复启动。
- 继续明确不支持、未知、失败和投递不确定等状态，不以空实现伪装支持。

用 `npm run lint:arch` 检查依赖方向，`npm run test:platform` 和 `npm run test:resources` 核对平台与路径，`npm run test:parity` 核对工作台登记和页面。按变更范围补充业务、原生窗口和打包资源测试。构建成功不能替代实机验收。
