(async()=>{
  const check = (v,msg)=>{ if (!v) throw new Error(msg) }
  // Hidden WebKit views throttle timers. Drain tasks through the same queue as React.
  const channel = new MessageChannel()
  const tick = ()=>new Promise(resolve=>{channel.port1.onmessage=resolve;channel.port2.postMessage(null)})
  const find = selector=>document.querySelector(selector)
  const button = find('#toggleDetails')
  const git = {repo:true,quick:'commitPush',dirty:1,entries:[{path:'app.js',status:' M'}],files:[{path:'app.js',added:16204,deleted:63}],
    branch:'main',primary:true,main:'main',remote:'origin',version:'v1',compare:'origin/main',refs:['origin/main'],count:1,added:16204,deleted:63}
  const state = {revision:1,details:true,deviceName:'我的 Mac',projects:[{id:'p',name:'项目',path:'/tmp/repo'}],
    threads:[{id:'a',projectId:'p',contextUsage:{used:8100,size:10000},title:'对话',provider:'codex',draft:'',messages:[],status:'idle'}],
    providers:{codex:{available:true},agy:{available:true}},followUpMode:'steer',supportsWorktrees:true}
  const callsSeen = []
  function answer() {
    for (const m of calls.splice(0)) {
      callsSeen.push(m)
      const result = {requestId:m.requestId,ok:true}
      if (m.type==='snapshot') result.state=state
      else if (m.type==='loadRefs') result.git={currentBranch:'main',isRepo:true,refs:[{name:'main'}],worktrees:[]}
      else if (m.type==='threadDetails') {
        check(m.threadId==='a' && m.projectId==='p','wrong thread')
        result.data=m.input.action==='shortcuts'?{scripts:[]}:m.input.action==='info'?{git,cwd:'/tmp/repo',scripts:[]}:
          m.input.action==='imports'?{scripts:[{name:'启动',command:'npm start',icon:'play'},{name:'打包',command:'npm run build',icon:'build'}]}:
          m.input.action==='patch'?{text:'+++ b/app.js\n+hello'}:
          {jobs:[],servers:[{pid:41,port:51337,host:'localhost',name:'node',source:'智能体',url:'http://localhost:51337'}]}
      } else continue
      window.receiveWork(result)
    }
  }
  async function settle() { for (let n=0;n<12;n++){answer();await tick()} }
  const click = async selector=>{check(find(selector),'missing '+selector);find(selector).click();await settle()}
  async function choose(name, text) {
    const button = find('.dt-dialog .cf-dropdown-trigger[aria-label="'+name+'"]')
    check(button?.offsetWidth, 'missing custom menu '+name)
    button.click()
    const menu = document.getElementById(button.getAttribute('aria-controls'))
    const option = [...menu.querySelectorAll('[role=option]')].find(opt=>opt.textContent===text)
    check(option, 'missing option '+text)
    option.click()
    await settle()
    check(button.textContent===text, 'lost selection '+name)
  }
  const byName = name=>[...document.querySelectorAll('.dt-card button')].find(b=>b.textContent.includes(name))
  await settle()
  const inline = find('#conversation').clientWidth>=987
  check(!button.hidden && !!find('.dt-card')===inline,'initial layout '+JSON.stringify(callsSeen))
  if (!inline) await click('#toggleDetails')
  check(find('.dt-card').offsetWidth===280,'card width')
  const context = find('.dt-context')
  check(context?.textContent.includes('81%') && context.dataset.tone==='warning' &&
    context.title.includes('8,100') && context.title.includes('10,000'), 'missing native context usage')
  check(byName('我的 Mac') && byName('在 Cursor 中打开') && byName('main') && byName('localhost:51337'),'missing detail rows '+find('.dt-card').textContent)
  check(find('.dt-counts').textContent==='+16,204−63','change counts')
  if (inline) check(find('.composer').getBoundingClientRect().right+31 <= find('.dt-card').getBoundingClientRect().left,'overlap')
  const terminal = ()=>byName('在终端中打开')
  const opened = ()=>window.detailCalls.filter(m=>m.action==='openEditor')
  check(terminal()?.title==='/tmp/repo' && !terminal().disabled,'project terminal unavailable')
  terminal().click()
  await settle()
  check(opened().at(-1)?.id==='com.apple.Terminal' && opened().at(-1).cwd==='/tmp/repo','project terminal')
  check(byName('在 Cursor 中打开') && !window.detailCalls.some(m=>m.key==='preferred'),'terminal replaced preferred editor')
  await click('[title="选择编辑器"]')
  await click('.dt-menu button:last-child')
  check(opened().length===2 && opened().at(-1).id==='com.apple.Terminal' &&
    window.detailCalls.some(m=>m.key==='preferred' && m.value==='com.apple.Terminal'),'editor selection')
  check(find('.dt-card').textContent.split('在终端中打开').length===2,'duplicate terminal action')
  await click('[title="选择编辑器"]')
  await click('.dt-menu button:first-child')
  byName('添加项目脚本').click()
  await settle()
  check(find('.dt-dialog:modal textarea'),'script editor')
  const icon = find('.dt-dialog .cf-dropdown-trigger[aria-label="脚本图标"]')
  check(icon?.offsetWidth && icon.textContent === '运行','script menu not enhanced')
  icon.click()
  const list = document.getElementById(icon.getAttribute('aria-controls'))
  const pos = list.getBoundingClientRect()
  check(list.closest('dialog:modal') && list.contains(document.elementFromPoint(pos.left+12,pos.top+14)), 'script popup clipped')
  list.querySelectorAll('[role=option]')[1].click()
  await settle()
  check(icon.textContent==='测试', 'script option lost')
  await click('.dt-dialog header button')
  await click('.dt-import')
  await choose('选择要导入的脚本','打包')
  check(find('.dt-dialog textarea').value==='npm run build' &&
    find('.dt-dialog .cf-dropdown-trigger[aria-label="脚本图标"]').textContent==='构建','stale imported script')
  await click('.dt-dialog header button')
  byName('提交并推送').click()
  await settle()
  check(find('.dt-warn') && find('.dt-dialog .dt-list input:checked'),'commit selection')
  await click('.dt-dialog header button')
  check(!callsSeen.some(m=>m.input?.action==='git'),'cancelled commit executed')
  byName('改动').click()
  await settle()
  check(find('.dt-patch .added')?.textContent==='+hello','changed file')
  check(find('.dt-dialog .cf-dropdown-trigger[aria-label="对比基准"]')?.offsetWidth, 'native compare picker')
  await click('.dt-dialog header button')
  byName('main').click()
  await settle()
  check(!find('#branchMenu').hidden,'branch picker')
  find('#branchSearch').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
  await settle()
  find('.dt-card').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))
  await settle()
  await click('.dt-menu button')
  check(!byName('我的 Mac'),'customize')
  const toggleTerminal = [...document.querySelectorAll('.dt-menu [role=menuitemcheckbox]')].find(b=>b.textContent==='终端')
  toggleTerminal.click()
  await settle()
  check(!terminal() && byName('在 Cursor 中打开'),'terminal visibility changed the editor row')
  toggleTerminal.click()
  await settle()
  check(terminal(),'terminal visibility was not restored')
  document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
  await settle()
  await click('#toggleDetails')
  check(!find('.dt-card'),'close')
  document.dispatchEvent(new KeyboardEvent('keydown',{key:'b',metaKey:true,shiftKey:true,bubbles:true}))
  await settle()
  check(find('.dt-card') && !byName('我的 Mac'),'shortcut and hidden rows')
  async function checkout(fields) {
    state.threads=[{...state.threads[0],...fields}]
    state.revision++
    window.receiveWork({type:'update',state:structuredClone(state)})
    await settle()
    if (!button.hidden && !find('.dt-card')) await click('#toggleDetails')
  }
  await checkout({workspaceId:'w',envMode:'worktree',worktreePath:null})
  const count=opened().length
  check(terminal()?.title==='/tmp/repo' && !terminal().disabled,'pending worktree blocked project terminal')
  terminal().click()
  await settle()
  check(opened().length===count+1 && opened().at(-1).cwd==='/tmp/repo','pending checkout did not use project root')
  const worktreePath="/tmp/fish-测试 John's worktree"
  await checkout({worktreePath,status:'running'})
  check(terminal()?.title===worktreePath && !terminal().disabled,'worktree terminal unavailable')
  terminal().click()
  await settle()
  check(opened().length===count+2 && opened().at(-1).cwd===worktreePath && opened().at(-1).id==='com.apple.Terminal',
    'terminal did not use the live worktree')
  await checkout({worktreeCleaned:true,status:'completed'})
  check(terminal()?.title==='/tmp/repo' && !byName('添加项目脚本') && !byName('提交并推送'),
    'removed checkout redirected other actions')
  terminal().click()
  await settle()
  check(opened().length===count+3 && opened().at(-1).cwd==='/tmp/repo','removed checkout opened a stale directory')
  await checkout({worktreeCleaned:false,worktreeUnavailable:true})
  check(terminal()?.title==='/tmp/repo' && !terminal().disabled,'missing checkout blocked the terminal')
  Object.assign(git,{remote:null,head:'abc',quick:'publish'})
  await checkout({worktreeUnavailable:false,envMode:'local'})
  check(terminal()?.title===worktreePath && byName('添加项目脚本'),'existing checkout did not restore the panel')
  byName('发布仓库').click()
  await settle()
  await choose('服务商','GitLab')
  await choose('协议','SSH')
  await click('.dt-dialog header button')
  check(!callsSeen.some(m=>['git','saveScript'].includes(m.input?.action)), 'changing dropdown submitted the form')
  await checkout({messages:[
    {id:'ag1',role:'agent',title:'旧任务 A',status:'completed',provider:'codex'},
    {id:'ag2',role:'agent',title:'运行任务',status:'running',provider:'codex',agentAvatar:'whale'},
    {id:'ag3',role:'agent',title:'旧任务 B',status:'failed',provider:'codex',agentAvatar:'shell'},
  ]})
  const runningGroup = find('.dt-agent-group[data-group="running"]')
  const finishedGroup = find('.dt-agent-group[data-group="finished"]')
  check(runningGroup && runningGroup.querySelector('.dt-agent-toggle')?.getAttribute('aria-expanded')==='true' &&
    runningGroup.textContent.includes('运行中1') && runningGroup.textContent.includes('运行任务'), 'running agent group expanded by default')
  check(runningGroup.querySelector('.dt-agent-avatar')?.dataset.character==='whale', 'running detail agent did not use agentAvatar snapshot')
  check(finishedGroup && finishedGroup.querySelector('.dt-agent-toggle')?.getAttribute('aria-expanded')==='false' &&
    finishedGroup.textContent.includes('已结束2') && !finishedGroup.textContent.includes('旧任务 A'), 'finished agent group collapsed by default')
  finishedGroup.querySelector('.dt-agent-toggle').click()
  await settle()
  const finishedRows = [...finishedGroup.querySelectorAll('.dt-agent-list .dt-row')]
  const finishedLabels = finishedRows.map(r=>r.querySelector('button').textContent)
  check(finishedGroup.querySelector('.dt-agent-toggle').getAttribute('aria-expanded')==='true' &&
    finishedLabels[0]==='旧任务 B未完成' && finishedLabels[1]==='旧任务 A', 'finished group expands newest-first with status')
  check(finishedRows[0].querySelector('.dt-agent-avatar')?.dataset.character==='shell' &&
    finishedRows[1].querySelector('.dt-agent-avatar')?.dataset.character==='headphones', 'finished detail agents did not preserve snapshot and legacy fallback')
  await checkout({messages:[
    {id:'ag1',role:'agent',title:'旧任务 A',status:'completed',provider:'codex',agentAvatar:'puffer'},
    {id:'ag2',role:'agent',title:'运行任务',status:'running',provider:'codex',agentAvatar:'starfish'},
    {id:'ag3',role:'agent',title:'旧任务 B',status:'failed',provider:'codex',agentAvatar:'shell'},
  ]})
  check(find('.dt-agent-group[data-group="running"] .dt-agent-avatar')?.dataset.character==='starfish', 'detail signature did not refresh on agentAvatar update')
  const dtThumb = find('.dt-agent-group[data-group="running"] .dt-agent-avatar')
  const prevDtSurface = document.documentElement.style.getPropertyValue('--fish-avatar-surface')
  document.documentElement.style.setProperty('--fish-avatar-surface', 'linear-gradient(135deg, rgb(20, 40, 60), rgb(80, 100, 120))')
  check(getComputedStyle(dtThumb).backgroundImage.includes('linear-gradient'), 'dt-agent-avatar should respect --fish-avatar-surface')
  if (prevDtSurface) document.documentElement.style.setProperty('--fish-avatar-surface', prevDtSurface)
  else document.documentElement.style.removeProperty('--fish-avatar-surface')

  // Session switch reuse, isolation, stale-response guard, modal reset and invalidation.
  const hold = []
  const switchState = {
    revision: state.revision + 1, panelRevision: 1, details: true, deviceName: '我的 Mac',
    projects: [{id:'p',name:'项目',path:'/tmp/repo'},{id:'p2',name:'二',path:'/tmp/repo2'}],
    threads: [
      {id:'a',projectId:'p',workspaceId:'',title:'会话A',provider:'codex',draft:'',status:'idle',
        messages:[{id:'agA',role:'agent',title:'代理A',status:'running',provider:'codex'}]},
      {id:'b',projectId:'p',workspaceId:'',title:'会话B',provider:'codex',draft:'',status:'idle',
        messages:[{id:'agB',role:'agent',title:'代理B',status:'running',provider:'agy'}]},
      {id:'c',projectId:'p2',workspaceId:'',title:'会话C',provider:'codex',draft:'',status:'idle',
        messages:[{id:'agC',role:'agent',title:'代理C',status:'completed',provider:'dsh'}]},
    ],
    providers: state.providers, followUpMode:'steer', supportsWorktrees:true,
  }
  const replySwitch = m=>{
    if (m.type==='loadRefs') return window.receiveWork({requestId:m.requestId,ok:true,git:{currentBranch:m.projectId==='p2'?'dev':'main',isRepo:true,refs:[],worktrees:[]}})
    if (m.type!=='threadDetails') return
    const cwd = m.projectId==='p2'?'/tmp/repo2':'/tmp/repo'
    if (m.input.action==='shortcuts') return window.receiveWork({requestId:m.requestId,ok:true,data:{scripts:[{id:'s-'+m.projectId,name:'脚本-'+m.projectId,command:'echo hi',icon:'play'}]}})
    if (m.input.action==='info') return window.receiveWork({requestId:m.requestId,ok:true,data:{
      cwd, git:{...git,remote:'origin',branch:m.projectId==='p2'?'dev':'main',quick:'commitPush'},
      scripts:[{id:'s-'+m.projectId,name:'脚本-'+m.projectId,command:'echo hi',icon:'play'}],
      repositories:[{name:'sub',branch:'main',dirty:0,pinned:m.threadId==='a'}],
    }})
    if (m.input.action==='runtime') return window.receiveWork({requestId:m.requestId,ok:true,data:{
      jobs:[], servers:[{pid:50,port:m.threadId==='a'?4101:m.threadId==='b'?4102:4103,host:'localhost',name:'srv-'+m.threadId,source:'智能体',url:'http://localhost:4101'}],
    }})
  }
  async function settleSwitch(deferThread) {
    for (let n=0;n<10;n++) {
      for (const m of calls.splice(0)) {
        callsSeen.push(m)
        if (deferThread && m.type==='threadDetails' && m.threadId===deferThread) hold.push(m)
        else replySwitch(m)
      }
      await tick()
    }
  }
  const selectThread = async (title, deferThread)=>{
    const item = [...document.querySelectorAll('#projects button')].find(el=>el.textContent.includes(title))
    check(item, 'missing sidebar thread '+title)
    item.click()
    await settleSwitch(deferThread)
    if (!button.hidden && !find('.dt-card')) { button.click(); await settleSwitch(deferThread) }
  }
  window.receiveWork({type:'update',state:structuredClone(switchState)})
  await settleSwitch()
  if (!button.hidden && !find('.dt-card')) { button.click(); await settleSwitch() }
  const cardNode = find('.dt-card')
  check(cardNode?.textContent.includes('代理A') && cardNode.textContent.includes('4101'), 'thread A initial details')
  // Open a modal on A, switch to sibling B (same cwd): modal resets, no remount, Git & scripts immediate, A private data isolated, B agent immediate.
  byName('提交并推送').click()
  await settleSwitch()
  check(!!find('.dt-dialog:modal'), 'expected commit modal on A')
  const countBeforeB = callsSeen.length
  await selectThread('会话B', 'b')
  const cardB = find('.dt-card')
  if (inline) check(cardB === cardNode, 'details card remounted on sibling switch')
  check(!find('.dt-dialog:modal'), 'modal leaked across thread switch')
  check(cardB.textContent.includes('代理B') && !cardB.textContent.includes('代理A'), 'wrong agent shown on sibling B')
  check(cardB.textContent.includes('main') && cardB.textContent.includes('脚本-p') && !cardB.textContent.includes('正在加载项目信息'), 'shared git/scripts did not render immediately on sibling B')
  check(!cardB.textContent.includes('4101'), 'thread A private server leaked to B')
  // Cross-project switch to C (deferred): must not show p1 git/scripts/server/agents.
  await selectThread('会话C', 'c')
  const cardC = find('.dt-card')
  check(cardC.textContent.includes('已结束1') && !cardC.textContent.includes('代理A') && !cardC.textContent.includes('代理B') &&
    !cardC.textContent.includes('脚本-p') && !cardC.textContent.includes('4101') && !cardC.textContent.includes('4102'), 'project p1 data leaked into p2')
  // Flush B's slow responses while viewing C: must NOT overwrite C!
  const remaining = []
  for (const m of hold.splice(0)) {
    if (m.threadId==='b') replySwitch(m)
    else remaining.push(m)
  }
  hold.push(...remaining)
  await settleSwitch('c')
  check(!find('.dt-card').textContent.includes('4102') && !find('.dt-card').textContent.includes('代理B') && find('.dt-card').textContent.includes('已结束1'), 'slow B response overwrote C')
  // Return to A within freshness window: restores full A state immediately with 0 extra info/runtime RPCs.
  hold.length = 0
  const reqBeforeReturn = callsSeen.slice(countBeforeB).length
  const aMark = callsSeen.length
  await selectThread('会话A')
  const aReqs = callsSeen.slice(aMark).filter(m=>m.type==='threadDetails' && m.threadId==='a')
  check((!inline || find('.dt-card') === cardNode) && find('.dt-card').textContent.includes('4101') && find('.dt-card').textContent.includes('代理A'), 'warm return to A lost state or remounted')
  check(aReqs.length===0 && reqBeforeReturn>=0, 'warm return to A issued redundant RPCs: '+JSON.stringify(aReqs))
  // panelRevision invalidation forces fresh scripts/info fetch.
  switchState.revision++
  switchState.panelRevision++
  const revMark = callsSeen.length
  window.receiveWork({type:'update',state:structuredClone(switchState)})
  await settleSwitch()
  check(callsSeen.slice(revMark).some(m=>m.type==='threadDetails' && m.input?.action==='info'), 'panelRevision bump did not refresh info')

  // Non-repo GitNonRepoStatus ({ repo: false, quick: 'init', version, entries: [], files: [] }), scripts, and gitError regression.
  let infoMode = 'nonrepo'
  const nonRepoVersion = 'nonrepo-v1'
  const nonRepoScript = { id: 's-nonrepo', name: '启动检查', command: 'echo ok', icon: 'play' }
  const replyMode = m => {
    if (m.type === 'loadRefs') return window.receiveWork({ requestId: m.requestId, ok: true, git: { isRepo: false, currentBranch: null, defaultBranch: null, refs: [], worktrees: [] } })
    if (m.type !== 'threadDetails') return
    if (m.input.action === 'shortcuts') return window.receiveWork({ requestId: m.requestId, ok: true, data: { scripts: [nonRepoScript] } })
    if (m.input.action === 'runtime') return window.receiveWork({ requestId: m.requestId, ok: true, data: { jobs: [], servers: [] } })
    if (m.input.action === 'git') {
      check(m.input.op === 'init' && m.input.version === nonRepoVersion, 'init git request lost version or op: ' + JSON.stringify(m.input))
      return window.receiveWork({ requestId: m.requestId, ok: true, data: {} })
    }
    if (m.input.action === 'info') {
      const data = infoMode === 'nonrepo'
        ? { cwd: '/tmp/plain', tree: false, scripts: [nonRepoScript], git: { repo: false, quick: 'init', version: nonRepoVersion, entries: [], files: [] }, repositories: [], gitError: '' }
        : infoMode === 'error'
          ? { cwd: '/tmp/plain', tree: false, scripts: [nonRepoScript], git: undefined, repositories: [], gitError: '无法读取 Git 状态。' }
          : { cwd: '/tmp/plain', tree: false, scripts: [nonRepoScript], git: { ...git, repo: true, branch: 'main', remote: 'origin', quick: 'commitPush' }, repositories: [], gitError: '' }
      return window.receiveWork({ requestId: m.requestId, ok: true, data })
    }
  }
  async function settleMode() {
    for (let n = 0; n < 10; n++) {
      for (const m of calls.splice(0)) { callsSeen.push(m); replyMode(m) }
      await tick()
    }
  }
  const plainState = {
    ...switchState,
    revision: switchState.revision + 1,
    panelRevision: switchState.panelRevision + 1,
    projects: [{ id: 'plain', name: '普通目录', path: '/tmp/plain' }],
    threads: [{ id: 'plain-t', projectId: 'plain', title: '非仓会话', provider: 'codex', status: 'completed', turnId: 'tp1', draft: '', messages: [] }],
  }
  window.receiveWork({ type: 'update', state: structuredClone(plainState) })
  await settleMode()
  if (!button.hidden && !find('.dt-card')) { button.click(); await settleMode() }
  check(find('.dt-card')?.textContent.includes('启动检查'), 'non-repo scripts missing')
  check(!!byName('初始化 Git 仓库'), 'GitNonRepoStatus was dropped; init Git entry missing')
  byName('初始化 Git 仓库').click()
  await settleMode()
  check(find('.dt-dialog:modal')?.textContent.includes('初始化 Git 仓库'), 'init dialog did not open for non-repo')
  const confirmInit = find('.dt-dialog:modal footer button.dt-primary')
  check(!!confirmInit, 'init dialog primary button missing')
  const initMark = callsSeen.length
  confirmInit.click()
  await settleMode()
  check(callsSeen.slice(initMark).some(m => m.type === 'threadDetails' && m.input?.action === 'git' && m.input.op === 'init' && m.input.version === nonRepoVersion),
    'confirming init dialog did not send git init with original version')

  // Error scenario: gitError surfaces while keeping scripts visible.
  infoMode = 'error'
  plainState.revision++
  plainState.panelRevision++
  window.receiveWork({ type: 'update', state: structuredClone(plainState) })
  await settleMode()
  check(find('.dt-card')?.textContent.includes('无法读取 Git 状态。') && find('.dt-card')?.textContent.includes('启动检查'),
    'gitError or scripts lost in error scenario')

  // Normal Git repo scenario: restores branch & action while keeping scripts.
  infoMode = 'repo'
  plainState.revision++
  plainState.panelRevision++
  window.receiveWork({ type: 'update', state: structuredClone(plainState) })
  await settleMode()
  check(find('.dt-card')?.textContent.includes('main') && find('.dt-card')?.textContent.includes('提交并推送') && find('.dt-card')?.textContent.includes('启动检查'),
    'normal Git repo or scripts missing after recovery')
  return true
})()
