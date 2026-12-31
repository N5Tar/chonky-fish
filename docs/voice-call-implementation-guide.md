# 桌面语音接入与维护

## 入口

- [输入组件](../app/desktop/ui/companion/voice-composer.ts)与[语音控制器](../app/desktop/voice/bootstrap.ts)经[桌面打包器](../app/desktop/voice-bundle.ts)生成语音脚本。Windows 在打包时预生成，macOS 开发应用由桌面宿主提供。
- [语音服务](../app/desktop/modules/voice.ts)处理合成、租约与打断。[会话适配器](../app/desktop/voice/conversation.ts)连接当前陪伴会话。输入、播放和资源释放规则见[核心契约](../core/modules/voice/CONTRACT.md)。
- [原生识别桥](../app/desktop/voice/native-bridge.ts)连接 macOS 的 SFSpeechRecognizer 或 Windows 的 System.Speech。使用前检查系统权限、麦克风和识别语言。插件停用后不应继续采集或试听。切换或关闭会话时释放音频、订阅和租约。无法确认接收结果时不能自动重发。

## 后台任务

[桌面任务模块](../app/desktop/modules/tasks.ts)通过 `desktop-loop` 启动独立任务。`fish_task_start` 返回任务句柄，用 `fish_task_list` 和 `fish_task_inspect` 查询，取消时用 `fish_task_cancel` 并携带最新版本。版本冲突时重新检查。取消等待不等于任务停止，接收回执不等于完成证据。详见[任务契约](../core/modules/tasks/CONTRACT.md)。

## 桌面端复用入口

使用纯 ESM 核心，注入平台和应用端口。宿主上下文、系统桥和 DOM 留在适配层。

```js
import { createVoiceService, DEFAULT_VOICE_CONFIG } from '../core/modules/voice/index.ts'

const voice = createVoiceService({
  capture, recognition, conversation, synthesis, playback,
  ownership, audio, clock, ids, config: DEFAULT_VOICE_CONFIG,
})

startButton.onclick = () => {
  const unlock = playback.unlock() // 必须在用户点击栈中执行
  void unlock.then(unlockResult => voice.start(target, { unlockResult, selection }))
}
const unsubscribe = voice.subscribe(renderCallBar)
// 会话重置：await voice.hangup() 后再切换目标，保留旧输入与短期核对。
// 应用退出：await voice.dispose()，再释放装配层资源。
```

输入形状：

```js
const target = {
  runtimeId: 'desktop:runtime-generation',
  conversationId: 'opaque-conversation-id',
  bindingRevision: '1',
}
// selection 是 recognition 端口在能力检查中提供、于通话开始固定的选择。
```

| 参数 | 类型 | 必需 | 职责 |
| --- | --- | --- | --- |
| `capture` | 对象 | 是 | 16 kHz 采样时钟、VAD 事件、切片和停止 |
| `recognition` | 对象 | 是 | 能力检查和完整片段转写 |
| `conversation` | 对象 | 是 | 目标校验、独立引用、投递、接收核对和规范化事件 |
| `synthesis` | 对象 | 是 | 文本合成、不直接控制播放设备 |
| `playback` | 对象 | 是 | 用户手势解锁、播放、可等待的停止和释放 |
| `ownership` | 对象 | 是 | 单通话所有权、续租和释放 |
| `audio` | 对象 | 是 | 音频句柄、引用和共享内存预算 |
| `clock` | 对象 | 是 | 单调时钟及定时器 |
| `ids` | 对象 | 是 | `createId(kind)` 生成稳定操作身份 |
| `config` | 对象 | 否 | 经版本校验的语音偏好；默认见核心配置模块 |

每个方法和事件的准确字段见 [实现契约](../core/modules/voice/CONTRACT.md)。`unknown` 不能当作失败自动重试；取消本地等待也不代表宿主未接收。

## 通话回归要点

- **开始和结束。** 单个按钮控制持续收音和当前通话的自动播报。普通文字发送不启动播报。反复开关、切换会话、插件停用后都要检查麦克风、播放、监听和租约是否释放。
- **闲置后重开。** 重新核对识别能力。准备期间挂断或重置，迟到的回调不得再次打开麦克风。分别验证采集、识别、合成和播放失败时的提示，检查按钮图标在实际宿主里可见。
- **插话与重连。** 新输入不等旧回复或后台任务结束。只播放当前通话内已提交且尚未消费的片段。被打断或撤销的回复不能续播，重连不能重复播放历史消息或聚合终稿。
- **提交与任务。** 接收结果不明时按原输入标识核对，不自动重发，也不阻塞下一句。挂断后，独立后台任务应能继续查询，取消须走任务协议。
- **真实设备。** 分别用耳机和扬声器验证回声、连续打断、权限撤销与设备切换。记录系统、设备和未通过场景，避免把历史插件的验收结果套用到当前桌面端。

## 验证

`npm run test:voice`、`npm run test:desktop:voice` 和 `npm run test:tasks` 分别覆盖语音契约、桌面装配与后台任务。`node app/windows/tests/run-settings-packaging.mjs` 检查 Windows 预构建脚本与资源装配。两端构建见 [macOS](../app/macos/README.md) 和 [Windows](../app/windows/README.md)。

模型、原生识别和通话设备需要独立验收。模拟输入无法验证真实麦克风、回声消除、连续打断或真实云端识别质量。
