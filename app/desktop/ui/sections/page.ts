// 每次只渲染当前已启用的桌面页面。
export type DesktopSectionView = 'wallet' | 'settings' | 'diary' | 'social'

interface SectionSpec {
  readonly icon: string
  readonly title: string
  readonly subtitle: string
  readonly html: string
}

const sections: Readonly<Record<DesktopSectionView, SectionSpec>> = {
  wallet: {
    icon: '🐚',
    title: '鱼鱼的零花钱',
    subtitle: '贝壳、小卖部和收支小账本，都归鱼鱼自己管。',
    html: `
      <div class="cf-balance"><span>当前余额</span><b id="wallet-big">128 <i>贝壳</i></b></div>
      <div class="cf-row"><span>给鱼鱼发零花钱</span><div class="cf-btns"><button type="button" data-add="10">+10</button><button type="button" data-add="30">+30</button><button type="button" data-add="50">+50</button></div></div>
      <div class="cf-inline"><input id="custom-money" type="number" min="1" max="10000" placeholder="自定义贝壳数"/><button class="primary" id="custom-add" type="button">发给鱼鱼</button></div>
      <div class="cf-row"><span>鱼鱼小卖部</span></div>
      <div class="cf-items">
        <div class="cf-item"><span>🍚 香喷喷白饭 · 12 贝壳</span><button type="button" data-spend="12" data-item="香喷喷白饭">购买</button></div>
        <div class="cf-item"><span>🧋 甜甜奶茶 · 25 贝壳</span><button type="button" data-spend="25" data-item="甜甜奶茶">购买</button></div>
        <div class="cf-item"><span>🎀 蓝色蝴蝶结 · 40 贝壳</span><button type="button" data-spend="40" data-item="蓝色蝴蝶结">购买</button></div>
      </div>
      <div class="cf-ledger-head"><span>收支小账本</span><button type="button" id="clear-ledger">清空记录</button></div>
      <div class="cf-ledger" id="ledger-list"></div>
      <div class="cf-note">🔒 这是角色养成用的虚拟零花钱，不涉及真实支付；记录保存在本机。</div>`,
  },
  settings: {
    icon: '💙',
    title: '人格设定',
    subtitle: '名字和补充人格会作为 system prompt 的补充交给模型，下一轮对话生效。',
    html: `
      <div class="cf-field"><label for="fish-name">鱼鱼的名字</label><input id="fish-name" maxlength="18" value="大肥鱼" placeholder="比如：大肥鱼"/></div>
      <div class="cf-field"><label for="fish-prompt">补充人格设定</label><textarea id="fish-prompt" rows="6" placeholder="例如：你是一只蓝色的、喜欢吃白饭的大肥鱼，嘴硬心软，经常想摸鱼……"></textarea><small>这里的补充设定会作为 system prompt 的补充交给模型（修改后下一轮对话生效）。</small></div>
      <div class="cf-field"><label for="fish-profile-directory">个人档案目录</label><input id="fish-profile-directory" maxlength="4096" placeholder="留空使用默认目录" spellcheck="false" autocomplete="off"/><small id="fish-profile-directory-default">默认使用大肥鱼 home 下的「个人资料」目录。保存时自动创建目录，不移动已有资料。</small></div>
      <div class="cf-field"><span>常驻速览</span><small>每轮对话会将个人档案目录里的 <code id="fish-profile-overview-file"></code> 加入 system prompt。直接编辑文件即可更新。文件缺失或为空时跳过。</small></div>
      <div class="cf-note">名字、人格、钱包和账本保存在本机。</div>
      <div class="cf-actions"><button class="cf-ghost" type="button" id="reset-persona">恢复默认</button><button class="primary" type="button" id="save-persona">保存</button></div>`,
  },
  diary: {
    icon: '📔',
    title: '鱼鱼的日记',
    subtitle: '一天一篇，由鱼鱼自己调用日记工具写下；面板只读。',
    html: `
      <div class="cf-diary-head"><span>鱼鱼写过的日记：<b id="diary-count">0</b>篇</span><button class="cf-refresh" id="diary-refresh" type="button">刷新</button></div>
      <div class="cf-diary-dates" id="diary-dates"></div>
      <h3 class="cf-diary-title" id="diary-title">选一篇看看</h3>
      <div class="cf-diary-body" id="diary-body">还没有写过日记。</div>
      <div class="cf-note">🔒 日记保存在本机。面板只读，写日记由鱼鱼自己调用 diary 工具完成，不会上传。</div>`,
  },
  social: {
    icon: '💬',
    title: '鱼鱼的社交',
    subtitle: '主人私聊跟随主会话，访客独立会话；回复自动投递本轮来源。',
    html: `
      <div class="cf-social-head"><span id="social-summary">正在读取社交连接…</span><button class="cf-refresh" id="social-refresh" type="button">刷新</button></div>
      <div id="social-catalog" class="cf-social-catalog" aria-label="社交渠道"></div>
      <div id="social-detail" hidden>
        <button class="cf-refresh" id="social-back" type="button">← 返回渠道列表</button>
        <div class="cf-social-detail-head"><div><h2 id="social-detail-title" tabindex="-1">渠道详情</h2><p id="social-detail-description"></p></div><button class="cf-refresh" id="social-new" type="button">新增连接</button></div>
        <div class="cf-social-status" id="social-status"></div>
        <div class="cf-social-block">
          <div class="cf-social-title"><span>已配置连接</span></div>
          <div class="cf-social-list" id="social-list"></div>
        </div>
        <div class="cf-social-block">
          <div class="cf-social-title"><span>待投递会话</span><b id="social-unread-count">0</b></div>
          <div class="cf-social-list" id="social-notices"></div>
        </div>
        <div class="cf-note">用绑定码认领主人后，主人私聊进入当前大肥鱼主会话；其他发送者与群聊使用独立会话。聊天正文不添加渠道、发送者或通知标签。鱼鱼的正常回复由后台自动发送至本轮来源，桌面聊天输入不会自动外发。忙碌时消息排队；「重试投递」只重试尚未成功入会话的消息。</div>
      </div>
      <form class="cf-social-form" id="social-form" autocomplete="off" hidden>
        <button class="cf-refresh" id="social-cancel" type="button">← 返回渠道详情</button>
        <div class="cf-social-title"><span id="social-form-title">新增连接</span></div>
        <div class="cf-social-grid">
          <div class="cf-field"><label for="social-id">连接 ID</label><input id="social-id" maxlength="80" placeholder="discord-main"/></div>
          <div class="cf-field"><label for="social-platform">平台</label><select id="social-platform"><option value="dingtalk">钉钉</option><option value="discord">Discord</option></select></div>
        </div>
        <div class="cf-social-grid">
          <div class="cf-field"><label for="social-provider">接入方式</label><select id="social-provider"><option value="onebots-discord">OneBots（Discord）</option><option value="dingtalk-stream">钉钉 Stream</option></select></div>
          <div class="cf-field" id="social-onebot-token-field"><label for="social-token-env">凭证环境变量名</label><input id="social-token-env" maxlength="128" placeholder="DISCORD_ONEBOT_TOKEN"/></div>
        </div>
        <div class="cf-field" id="social-onebot-endpoint-field"><label for="social-endpoint">连接地址（ws:// 或本机 wss://）</label><input id="social-endpoint" maxlength="2048" placeholder="ws://127.0.0.1:3001/"/></div>
        <div id="social-dingtalk-fields" hidden>
          <div class="cf-field"><label for="social-client-id">Client ID（AppKey）</label><input id="social-client-id" maxlength="256" placeholder="企业内部应用的 AppKey" disabled/></div>
          <div class="cf-field"><label for="social-client-secret">Client Secret</label><input id="social-client-secret" type="password" maxlength="8192" autocomplete="new-password" placeholder="输入密钥；已保存时留空保留" disabled/></div>
          <div class="cf-field"><label for="social-robot-code">Robot Code（必填）</label><input id="social-robot-code" maxlength="256" placeholder="填写机器人 Robot Code，不默认使用 Client ID" required disabled/></div>
          <div class="cf-note">创建钉钉企业内部应用，启用机器人并选择 Stream 模式，然后发布应用。支持机器人单聊与群聊 @机器人。连接后在渠道详情生成绑定码，用你的钉钉私聊发送给机器人认领主人。主人私聊跟随主会话，访客与群聊独立；正文不添加来源标签，正常回复由后台自动发送。密钥保存在本机，不回显；编辑留空保留。新增、迁移旧配置或更改连接 ID / Client ID / Robot Code 时需重新输入密钥。</div>
        </div>
        <div class="cf-actions"><button class="cf-ghost" type="button" id="social-delete">删除这条</button><button class="primary" type="button" id="social-save">保存</button></div>
        <div class="cf-note">保存即启用。钉钉密钥保存在本机，不回显；Discord 凭证填写环境变量名。</div>
        <div id="social-form-error" class="cf-social-error" role="alert" hidden></div>
      </form>`,
  },
}

const sectionCache = new Map<string, string>(
  (Object.entries(sections) as [DesktopSectionView, SectionSpec][]).map(([view, { icon, title, subtitle, html }]) => [
    view,
    `<div id="cf-content-host" class="cf-section-view">
  <div class="cf-page"><div class="cf-page-inner">
    <header class="cf-page-head">
      <div class="cf-page-icon" aria-hidden="true">${icon}</div>
      <div><h1 class="cf-page-title">${title}</h1><p class="cf-page-sub">${subtitle}</p></div>
    </header>
    <main class="cf-page-body"><div class="cf-section" id="${view}-panel">${html}
    </div></main>
  </div></div>
  <div class="toast" id="toast" role="status"></div>
  <div class="dfy-confirm" id="dfy-confirm" hidden>
    <div class="dfy-confirm-card" role="dialog" aria-modal="true" aria-labelledby="dfy-confirm-text">
      <p id="dfy-confirm-text"></p>
      <div class="dfy-confirm-actions">
        <button type="button" class="ghost-btn" id="dfy-confirm-cancel">取消</button>
        <button type="button" class="primary" id="dfy-confirm-ok">确定</button>
      </div>
    </div>
  </div>
</div>`,
  ]),
)

export function sectionHtml(view: string): string {
  const html = sectionCache.get(view)
  if (html === undefined) throw new Error('Unknown desktop section')
  return html
}
