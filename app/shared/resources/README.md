# 桌面资源管理

[规格](../../../core/contracts/spec.ts)定义目录名、文件名、路由、限额与配置默认值。[资源管理器](index.ts)负责布局、配置读写和页面所需的路径投影。

## 资料布局

`createResources({ homeRoot, env })` 使用[统一解析器](../platform/desktop-home.ts)。显式 `homeRoot` 优先于 `env.CHONKYFISH_DESKTOP_HOME`，未指定时 macOS 使用 `~/.chonkyfish/`，Windows 使用 `%LOCALAPPDATA%\ChonkyFish`。传入产品根即可，勿预先追加 `companion/`。`DSH_HOME` 只影响独立 CLI 和目录保护。

```text
<产品根>/
  companion/            resources.home
    state.json          面板状态
    config.json         业务配置
    个人资料/           默认个人档案
    日记/               每日 Markdown
    小鱼塘/             鱼鱼工作区
    abs/                ABS 状态与审计
    skills/             技能库
  desktop/              桌面私有目录
    chat-session.json   陪伴会话
    proactive.json      主动消息运行态
    work/
      workspace.sqlite  工作台数据库
```

[桌面装配](../../desktop/page-server.ts)为主动消息单独提供私有目录中的运行态路径。启用记录和偏好也属于桌面私有目录。应用不会自动搬迁、导入或回退到其他资料根。

旧版留下的 `companion/events.db` 原地保留。桌面宿主不再创建、读取、写入、迁移或删除该库。

## config.json

```json
{
  "version": 1,
  "proactive": { "enabled": true },
  "diary": {
    "enabled": true,
    "maxContentChars": 50000
  }
}
```

- 读取时忽略未知字段，非法值回退到默认值。旧版 `eventEngine` 配置不生效。
- 写入是「临时文件 + rename」原子写；`updateConfig(patch)` 深合并后落盘。
- 文件缺失时由 `ensureLayout()` 写入默认值；已存在的文件不会被覆盖。
- 运行时可通过 `GET /chonkyfish/config`（仅本机回环访问）查看、`PUT /chonkyfish/config` 局部更新。
- `proactive.enabled` 每次发送前重读，改完即时生效。
- `diary`：`maxContentChars` 1000–200000；`diary.enabled` 是启动时读取的，改完需重新启动桌面宿主；
  `maxContentChars` 每次写入时重读。旧配置中的 `enabledPresets` 已移除，读取或更新时忽略，不再限制工具可见的预设。

## 对外接口

```js
const resources = createResources({ env: process.env })
resources.home / resources.homeRoot / resources.paths
resources.routes / resources.limits / resources.versions / resources.spec
resources.getConfig() / await resources.updateConfig(patch)
await resources.ensureLayout({ logger })
resources.clientState()   // 注入页面：home / preset / routes / paths（不含 token）
```

`paths.workspace` 是鱼鱼工作区的唯一根，`paths.diary` 是日记目录。页面使用 `clientState()` 提供的路径。

## 验证

运行 `npm run test:resources` 和 `npm run test:platform` 核对资源投影、目录布局与平台边界。
