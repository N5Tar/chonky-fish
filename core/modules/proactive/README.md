# 主动消息

[桌面宿主](../../../app/desktop/modules/proactive.js)把主动消息作为隐藏旁白交给当前陪伴会话。旁白带有来源标识，不伪造成主人发言。模型生成的回复显示在主聊天中，会消耗模型额度。

## 会话与持久化

- 桌面模块登记当前会话。要求面板绑定的平台由面板上报会话和焦点。没有有效 `activeSessionId` 时拒绝发送，不猜测其他会话或自动新建。
- [运行时](../../../app/desktop/fish-runtime.js)通过 `runtime.deliver` 检查目标、忙碌与退出状态。投递成功且主聊天未聚焦时才增加主动消息未读。日程、社交和 ABS 不计入。
- 运行态存于产品根下的 `desktop/proactive.json`，功能开关读取 `companion/config.json`。服务使用注入的存储和投递能力。

## 本机接口

仅供桌面回环服务使用，禁止向公网转发。

| 入口 | 用途 |
| --- | --- |
| `PUT /chonkyfish/session` | 登记当前会话和可选的 `panelFocused` |
| `GET /chonkyfish/proactive` | 查看当前会话、未读与近期投递记录 |
| `POST /chonkyfish/proactive` | 请求向绑定会话发送旁白 |

运行 `npm run test:proactive` 和 `node app/desktop/tests/run-abs-proactive.mjs` 检查投递、焦点与未读边界。
