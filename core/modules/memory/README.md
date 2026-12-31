# 桌面长期记忆

桌宠和工作台使用[共享记忆工具](episode-tools.ts)，分开存储。桌宠由[桌面记忆模块](../../../app/desktop/modules/memory.js)订阅会话事件，工作台通过[工作记忆模块](../../../app/desktop/work/memories/)按项目管理。具体读写权限与整理时机见[长期记忆设计](../../../docs/desktop-episodic-memory-design-v1.md)。

- 桌宠使用[陪伴提取规则](extract-companion-memory/SKILL.md)，工作台使用[工作提取规则](extract-work-memory/SKILL.md)。旧版文件技能与会话索引不再作为桌面入口。
- 桌宠记忆和工作台记忆有独立开关。聊天记录、模型服务商记录与长期记忆的生命周期各自独立。
- 使用 `npm run test:memory` 验证文件契约，`npm run test:memory:runtime` 验证桌面运行时。
