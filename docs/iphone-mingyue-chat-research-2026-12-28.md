# 在 iPhone 上和 Mac 端的溟月继续对话

2026-12-28 · 产品与技术选型调研 · 仅调研，未实现或实机验收

## 结论先看用户离开电脑后的体验

**建议把「扫码连接」做成普通用户的默认入口，把「使用自己的服务器」留给希望自己掌握数据的人。** 两者共用一个 iPhone 主屏幕 Web App（PWA）和一套消息规则。已有 Tailscale、且 Mac 通常开着的用户，可以跳过云端收件箱，走私网直连。

选型最有用的问题是 **「我合上电脑出门，路上发一句话，可以放心锁屏吗？」**

- **有独立收件箱**。手机收到服务器保存成功的回执，就能放心锁屏。界面显示「已暂存，等 Mac 上线」。Mac 恢复运行后取件、生成回复，手机收到提醒，点开能接着聊。托管和自建都能做到。
- **只有组网或隧道**。Mac 睡眠、断网或应用退出时，没有在线的收件人。手机最多保存一条「仅在此设备，待发送」的消息。用户可能需要再次打开 PWA。即使愿意购买高级组网套餐，这点也不变。
- **如果合盖后还要立刻得到新回答**，就需要另一个常在线的溟月运行环境，并解决人格、记忆和会话写入权的同步。本文假设由 Mac 负责生成回复，还需要它在线、应用运行且模型可用才能处理消息。

这里的「中心点」可以只负责介绍两台设备互相连接（协调服务），也可以转发在线流量（网络中继），还可以在双方错开上线时保存消息（存储转发）。**只有最后一种能独立替睡眠中的 Mac 签收。** 各方案都不要求家庭公网 IP 或路由器端口映射。

## 用户要做多少事

以下按「Mac 已安装并能与溟月聊天，iPhone 从零开始」估算。箭头分隔的每项算一个用户任务，包含任务内的菜单操作。等待 DNS 生效的时间和故障排查不计入步数。数字来自下方流程拆解，未做可用性实测。首配数含安装与配对，开启通知另加一步。假设产品提供配对向导、专用聊天入口和相应部署包，这些仍需开发。

| 路线 | 首配估算 | 日常使用与 Mac 离线时的体验 | 谁来管域名和可信 HTTPS | 费用参照（美元）与维护 | 适合谁 |
| --- | ---: | --- | --- | --- | --- |
| A 买托管消息中继，含收件箱 | 5 步 | 点图标即可。Mac 离线可暂存，可补拉已上传的回复 | 服务方提供稳定公网域名和证书，用户免配 | 零售价待定。用户维护低，运营方负责可用性、存储、推送和客服 | 不想装 VPN、不管服务器、经常合盖外出 |
| B 自建同款中继到 VPS | 9 步 | 配好后同 A。VPS 故障时只能留本机待发 | 本方案自备域名和 DNS，自动签发、续期 | 已有闲置资源可能无需新增主机费。新租示例 $4/月起，另计域名和备份。维护高 | 有 VPS、愿意管升级和恢复、想控制留存位置 |
| C 使用 Tailscale 私网与 Serve | 9 步 | VPN 连通时点图标。Mac 离线无法交件或拉新内容 | 无需买域名。私网使用分配的 `*.ts.net` 主机名及自动证书 | Personal 个人用途 $0，Standard 标价 $8/用户/月。维护中等，需管两端登录、访问规则和 VPN | 已在用 Tailscale、能接受常开 Mac、希望消息留在设备上 |
| D Cloudflare Tunnel + Access | 10 步 | 手机免 VPN，Access 会话过期要重新登录。Mac 离线入口失去源站 | 本路线需接入 Cloudflare 的域名，边缘证书由平台管理 | Zero Trust 有 $0 档，域名另计。维护中高，需管 DNS、连接器、登录策略 | 已有域名和 Cloudflare 管理经验、不方便装 VPN |
| E 仅同一局域网，作为对照 | 8 步 | 在家可用，切蜂窝网即失去直达路径。Mac 离线无法交件 | 示例用自有域名、内网 DNS 和 DNS 验证证书，无需公网开放站点 | 可复用网络，另计域名及运维。维护中高 | 只在家里用、已有内网 DNS 的用户 |

### 步数怎样得出

**共同的最后 4 步**　① iPhone 扫 Mac 上的入口码，用 Safari 打开稳定网址 → ② 共享菜单中选「添加到主屏幕」，有「作为网页 App 打开」时开启并添加 → ③ 从图标启动，在手机输入 Mac 显示的短期配对码 → ④ Mac 核对设备和校验信息，确认绑定。需要提醒时，在 PWA 内另点「开启通知」并允许。拒绝不影响聊天。

| 路线 | 共同流程之外的任务 | 合计依据 |
| --- | --- | --- |
| A | Mac 开启托管连接（假设已有服务权益，首次注册、购买另计） | 1 + 4 |
| B | 准备 VPS → 配域名解析 → 部署中继及持久卷 → 配 HTTPS、推送密钥并验证服务 → 在 Mac 填服务地址并绑定 | 5 + 4 |
| C | Mac 安装并登录 Tailscale → iPhone 安装、登录同一私网并允许 VPN → 限制设备访问范围 → 在 Mac 启用 Serve 和 HTTPS → 选择私网入口 | 5 + 4 |
| D | 接入域名 → 建立 Access 应用及允许名单 → Mac 安装并连接隧道 → 发布专用聊天主机名 → Mac 绑定该入口 → 手机完成 Access 登录（在扫码后，必要时从图标重登） | 6 + 4 |
| E | 让两端处于可互访网络 → 配置稳定内网解析 → 部署可信证书与续期 → Mac 限定局域网聊天入口及防火墙 | 4 + 4 |

扫码只带安装地址，配对凭据在主屏幕 App 内使用。这样即使首次安装没有带过 Safari 的本地数据，也无须猜测「刚扫过为什么还没登录」。[WebKit 对 iOS 17.2 的说明](https://webkit.org/blog/14787/webkit-features-in-safari-17-2/)明确提到安装时会复制 Cookie，其他本地存储不随之复制。不能假设各版本都会迁移密钥。后续可以实测省去手输的一次性配对方式。

### 费用怎么读

公开标价按调研时查询的厂商页面记录，未计税、汇率、地区差异和原有模型调用费。步骤少不代表部署便宜，免费套餐也不代表服务商替用户保管消息。

- **托管服务**是待建设或采购的产品形态。未核实有直接兼容溟月的零售服务。作为运营成本参照，[Cloudflare Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/) 最低 $5/账户/月，另有免费额度；可用 [Durable Objects 连接与存储](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)承载中继，按[请求、运行和存储规则](https://developers.cloudflare.com/durable-objects/platform/pricing/)估算。这个起价不能换算成单人订阅价。需先测活跃人数、每人消息量、密文大小、保留时间和重连频率，再加监控、备份与支持成本。
- **自建**以 [DigitalOcean Droplets](https://www.digitalocean.com/pricing/droplets) 的 $4/月入门主机为例，未验证该规格的容量。已有 VPS 时仍要确认余量、备份和出站网络。[Let’s Encrypt](https://letsencrypt.org/about/) 可免费签发证书；局域网方案可用 [DNS-01](https://letsencrypt.org/docs/challenge-types/) 在站点不对公网开放时验证域名。域名续费按后缀和注册商另查。
- **现成网络服务**参照 [Tailscale 价目](https://tailscale.com/pricing)和 [Cloudflare Zero Trust 价目](https://www.cloudflare.com/plans/zero-trust-services/)。方案 C 的个人用户通常可先试免费档。D 的免费档仅作个人试用成本参照。团队分发、嵌入产品转售或承诺服务等级前需单独核实授权与报价。

## 每条路把信任交给谁

| 路线 | 暴露面 | 认证和撤销 | 加密及仍然可见的内容 |
| --- | --- | --- | --- |
| A 托管 | 仅服务方的 PWA 和收件箱入口对公网开放，Mac 主动出站。主要风险是跨用户串信和服务方失陷 | 设备配对，每台设备单独授权，逐会话校验，Mac 可撤销手机。订阅账号不能单独解密历史 | HTTPS/WSS 加设备间正文端到端加密。中继暂存密文，仍可见时间、大小、设备关联等元数据 |
| B VPS | 自己的服务器对公网开放，家中 Mac 仅出站。管理员负责系统、备份和更新 | 与 A 共用设备授权。部署管理凭据与聊天身份分离，关闭公开注册或限制邀请 | 与 A 相同。自掌保留期和日志，但 VPS 控制台、快照和网页发布权限仍需保护 |
| C 私网 | Serve 只向获准私网成员提供专用入口。避免把整个私网都视为本人 | 组网身份与最小访问规则，加应用配对。丢机时撤销两处授权 | WireGuard 保护设备间流量，直连失败经 DERP 转发仍加密；PWA 仍走 HTTPS。协调方掌握设备信息 |
| D 隧道 | 存在公网主机名。先建 Access 再发布隧道，只转到专用入口 | Access 限定本人身份，源端校验身份凭证，加设备配对。失窃时同时撤销登录和配对 | 浏览器到边缘用 TLS，边缘到 Mac 用加密隧道。边缘能处理明文，敏感正文仍应另做设备间加密 |
| E 局域网 | 专用入口仅内网可达，同网其他设备仍可能探测 | 防火墙限制来源，应用层仍要配对、撤销和鉴权 | HTTPS 直达 Mac。避免明文 HTTP、忽略证书告警或引导普通用户安装自签根证书 |

**私网的代价在手机端。** [Tailscale 的协调服务](https://tailscale.com/docs/concepts/control-data-planes)分发连接信息，[直连与转发](https://tailscale.com/docs/reference/connection-types)都保护传输内容。[Serve](https://tailscale.com/docs/features/tailscale-serve) 可自动申请证书，但[证书透明度日志](https://tailscale.com/docs/how-to/set-up-https-certificates)会公开完整设备域名，建议使用不含真实姓名的主机名。可配置[按需 VPN](https://tailscale.com/docs/features/client/ios-vpn-on-demand)，已有公司 VPN 的用户应先查[并用限制](https://tailscale.com/docs/reference/faq/other-vpns)，再决定是否采用。

**隧道的代价在入口管理。** [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/) 通过 Mac 主动出站连接。[发布前提](https://developers.cloudflare.com/tunnel/get-started/)和[边缘证书覆盖范围](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/)决定域名配置。按[官方 Access 指引](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)，漏配 Access 会让互联网用户直接访问已发布应用。[两段 TLS 的边界](https://developers.cloudflare.com/ssl/origin-configuration/ssl-modes/)也要向用户说明。Access 登录过期时，需验证 PWA 收到登录页后能重新认证并继续补拉。

**端到端加密有前提。** 表中应用层加密均为设计要求，需使用经审查的协议和实现，配对时核验设备身份。密钥只留在端点能降低中继数据库泄露的影响，但控制 PWA 发布的人仍能修改浏览器将运行的脚本。应隔离发布与中继管理、减少第三方脚本、审计更新，避免承诺运营者在任何情况下都无法读取内容。Mac 解密后调用远程模型还有独立的数据边界。参见 [OWASP 脚本风险说明](https://cheatsheetseries.owasp.org/cheatsheets/Third_Party_Javascript_Management_Cheat_Sheet.html)和[本项目记忆说明](../README.md#L29)。

## iOS PWA 的实际边界

| 已查证的平台行为 | 对溟月的影响 |
| --- | --- |
| [Apple 的安装步骤](https://support.apple.com/zh-cn/guide/iphone/iphea86e5236/ios)允许从 Safari 添加到主屏幕。[PWA 安装条件](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable)与 [Service Worker 注册](https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerContainer/register)要求安全环境 | 生产安装地址必须是稳定、受 iPhone 信任的 HTTPS 来源。能添加网页快捷方式不能证明推送可用。开发例外 `localhost` 指手机自己，不能拿 Mac 的局域网 HTTP 地址替代。推荐提供独立窗口模式的 Web App 清单、图标和稳定入口 |
| [WebKit 的 iOS Web Push 说明](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)确认 iOS 16.4 起支持主屏幕 Web App 推送，需用户手势申请权限，使用 APNs，无需加入 Apple Developer Program | 以 iOS 16.4 为推送能力下限，实际按能力检测。普通 Safari 标签页只承诺前台聊天。未安装、拒绝权限或系统专注模式下，仍可在重新打开后拉取遗漏消息。锁屏提示可能延迟或不出现 |
| [WebKit 对后台挂起的说明](https://webkit.org/blog/8970/how-web-content-can-affect-power-usage/)指出 iOS 会尽可能暂停后台标签页。[MDN 的连接恢复示例](https://developer.mozilla.org/en-US/docs/Web/API/WebSockets_API/Writing_WebSocket_client_applications)展示了页面恢复时重连的做法 | 主屏幕 App 的精确冻结时机待实测。按锁屏、切应用、换网后 WebSocket 或 SSE 随时可能失效设计。不能靠定时心跳、收到关闭事件或[后台同步 API](https://developer.mozilla.org/en-US/docs/Web/API/Background_Synchronization_API)保证消息送达 |
| [Apple 推送文档](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers)要求收到传统 Web Push 后及时展示可见通知，静默使用可能失去权限。[iOS 18.4 起的声明式推送](https://webkit.org/blog/16535/meet-declarative-web-push/)允许系统直接显示通知 | 传统方式可短暂唤起 Service Worker 展示通知，声明式可作增强。两者都不承诺唤醒聊天页面、恢复长连接、静默拉完整历史或唤醒 Mac |
| [RFC 8030 第 5 节](https://www.rfc-editor.org/rfc/rfc8030.html#section-5)区分推送服务接受和实际投递，并规定推送有有效期 | 提醒可能迟到或过期。业务消息保留期独立设置；推送成功不能作为已读或删除消息的依据 |

### 一条消息从发送到看见

假设你在地铁上问溟月「昨天聊到哪儿了？」，发完就锁屏。能否在下次点开时看见完整答复，取决于以下五个环节。

1. **手机发送。** 手机为本条消息生成稳定标识，先保留待发副本，再提交带设备和会话标识的消息。A/B 由中继持久保存密文后回执「已暂存」；C/D/E 由 Mac 上的服务持久接收后回执「Mac 已接收」。确定未发出时标「仅在此设备」，提交后未获回执时标「待确认」。下次打开先查状态，再用原标识重试。
2. **Mac 处理。** A/B 的 Mac 主动连中继，恢复联网时取件，复核设备仍有效、会话未重置、消息未过期，持久记录去重结果后确认接收。由 Mac 排定同一会话的处理顺序。电脑和手机同时发言时按 Mac 确认的顺序合并。结果未知的轮次先核对记录，避免重复触发模型。
3. **先存回复，再发提醒。** Mac 先保存最终回复与顺序号。A/B 将加密回复同步到独立收件箱，确认可拉取后由中继发 Web Push；C/D/E 由 Mac 保存并直接出站推送，需能访问 Apple 推送服务。流式片段只改善前台体验，后台不逐字推送。推送失败不回滚回复。
4. **锁屏期间。** 系统或 Service Worker 展示「溟月有新消息」，默认隐藏正文。通知不等待取正文成功，也不要求手机当时能连私网。即便提醒到了，C/D/E 仍可能因 Mac 后来休眠、VPN 断开或手机已离家而暂时读不到内容。明确展示恢复条件。
5. **点通知或自行回前台。** 打开绑定会话，重新鉴权，按本机最后连续保存的序号补拉。前台先订阅并缓存新事件，再补齐缺口、按标识合并，避免拉取与订阅之间漏消息。恢复网络或发现序号跳跃时同样处理；重连采用退避。已读单独确认。超过保留期时提示缺口，等 Mac 在线后按授权补历史。

推送发送端管理 VAPID 凭据和每台设备的订阅，保护[订阅端点](https://developer.mozilla.org/en-US/docs/Web/API/PushSubscription/endpoint)，不要写入日志。按上述 Apple 文档，出站网络须能访问 `*.push.apple.com`；遇到 HTTP 410 清理失效订阅，下一次前台核对权限并引导恢复。私网或 Access 保护下的安装、订阅和通知点击全流程均需真机确认。

## 与现有桌面端的衔接

按仓库工作树核对（基线 `48dc0ce`）。本文把「溟月」理解为 Mac 桌宠的「悄悄话」，先支持本人已配对设备的文本续聊。工作台项目、远程操控、语音、文件和全部历史同步暂不纳入首期估算。

- [桌面页面服务](../app/desktop/page-server.js#L218)监听本机回环地址。[聊天入口](../app/desktop/chat-http.js#L38)提供快照、发送和 SSE 等操作，在 DSH 托管只读状态下拒绝写入。[返回 202 的位置](../app/desktop/chat-http.js#L63)只表示已受理，无法证明远端持久存储或对方已读。可以沿用前台快照与事件流思路，另行定义远程收件与确认。
- [模型运行路径](../app/desktop/fish-runtime.js#L517)可接入记忆、工作转交和工具循环。[Pi 权限说明](../app/desktop/pi-host.js#L18)明确其可能以启动用户权限读写文件、执行命令，无沙箱且不预先确认。即使手机只显示文本框，直接转发到现有发送入口也可能扩大权限。
- **上线前提**是提供独立、最小权限的聊天入口。保留 Mac 侧人格与经授权的对话上下文，按手机来源在服务端禁用工具、工作转交和全权限回退，过滤工具输出、敏感历史与内部状态。无法保证隔离或桌面处于只读时明确拒绝，不能绕道提交。禁止将整个本机页面服务、DSH 路由或工作台端口放上公网或私网代理。
- 配对码短期、一次性、限制尝试次数。Mac 可查看和撤销设备。撤销需使登录、活跃连接、推送订阅和未处理请求同时失效，无法远程抹去已下载的副本。所有连接校验来源、身份和会话权限，限制消息大小与频率，日志不含正文和密钥。参照 [OWASP WebSocket 安全指引](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html)。

## 推荐分层与未决问题

**默认买服务**　普通用户只看到「连接 iPhone」，安装后标明「Mac 在线」「已暂存」「需要重新连接」。如果没有现成兼容服务，需先由产品方运营或采购并集成托管收件箱。不要让用户自行拼装云资源。已有组网服务、无需离线收件的人可选择 C。没有托管能力时可先用 C 验证体验，但应清楚标注 Mac 必须在线。

**进阶自建**　设置中提供「使用自己的服务器」，沿用托管版的安装和配对流程。部署包应覆盖证书续期、持久存储、推送配置、升级、备份恢复和连通性检查。D 留给已有隧道和域名的用户，E 只供家庭内网使用。避免把五套网络配置放在普通用户首次启动页。

### 需要先决定

- [ ] **合盖承诺**　允许延后回答，还是必须全天候即时回答？后者会改变运行位置、模型费用和记忆同步方案。
- [ ] **会话范围**　手机能否读配对前的聊天、桌面主动消息和工作汇报？Mac 重置会话后，旧队列应退回还是由用户选择继续？建议默认拒绝跨会话投递。
- [ ] **隐私和恢复**　谁负责发布 PWA，谁保管密钥？密文、元数据、离线队列与备份分别保留多久？暂存的提问能否撤回？丢失手机、两端都重装或停订后如何恢复、导出和删除？
- [ ] **付费与运营**　目标用户愿为免 VPN、离线收件支付多少？服务可用地区、数据存放区域、支持成本和停服迁移方案是什么？当前没有用户付费意愿数据或实测容量。

### 需要实测才能定案

| 验证场景 | 通过标准 |
| --- | --- |
| 普通用户首次安装、拒绝通知、重装或换机 | 无需理解证书和端口即可完成 A；记录实际点击数、耗时和失败点。拒绝通知仍能聊天，旧设备可撤销 |
| 真机锁屏、切后台、系统回收、专注模式、断网再开、Wi-Fi 切蜂窝 | 分开记录提醒到达率和打开后补齐率。即使推送过期，保留期内重开后仍无缺漏或重复 |
| Mac 合盖、应用退出、处理中断电、回执丢失、会话重置 | A/B 能区分暂存与 Mac 接收，C/D/E 不误报已发送。恢复后无重复轮次、无旧消息串入新会话 |
| 目标地区家庭宽带与蜂窝网、公司 VPN、Access 过期、证书续期 | 分别验证入口、重新登录、推送出站和补拉。记录直连与转发延迟、服务可达性和恢复步骤，不预设具体秒数 |
| 手机撤销、未授权设备、跨账号、要求读文件或调用工作台 | 授权失效后不再收发，不能看到其他会话或触发受限工具。检查日志与锁屏无正文泄露 |

建议先让非技术用户独立完成一次安装配对，再让他们在 Mac 合盖时发消息、锁屏，等 Mac 恢复后读到回复。前者决定入口够不够简单，后者决定独立收件箱值不值得付费。
