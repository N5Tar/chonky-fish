import assert from 'node:assert/strict'
import { inspectPrivateDirectory } from '../../../shared/platform/private-fs.ts'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { usageCache } from '../usage/cache.ts'
import { scan } from '../usage/reader.ts'
import { usageService } from '../usage/service.ts'
import { summarize } from '../usage/algorithms/history.ts'
import { parseRateTable } from '../usage/algorithms/pricing.ts'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { cursorEvents } from '../usage/algorithms/cursor.ts'
import { cursorHistory, readCursorQuota } from '../usage/cursor.ts'
import { cursorLimits, agyLimits, codexLimits, grokLimits, prepaid } from '../usage/algorithms/limits.ts'
import { chartData, grouped, percent, quotaBar, quotaStripItem, resetText, sum, visibleQuotaProviders } from '../../ui/work/algorithms/usage.ts'
import { openWorkspace } from '../store.ts'
import { workRunner } from '../runner.ts'
import { openDatabase } from '../database.ts'
import { cursorModels, grokModels } from '../models.ts'
import { dshModels } from '../protocol/agy.ts'

function temp(t, close) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(),'fish-usage-')))
  if (close) t.after(close)
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}))
  return dir
}

test('Codex and agy windows keep reset times, Grok is not assumed to be free, CNY and USD stay separate', () => {
  const time = Date.now(), reset = new Date(time).toISOString()
  assert.deepEqual(codexLimits({rateLimits:{primary:{usedPercent:45,windowDurationMins:300,resetsAt:time/1000}}}),
    [{label:'5 小时',remaining:55,resetsAt:time,minutes:300}])
  assert.deepEqual(agyLimits({command:{data:{groups:[{name:'Gemini',buckets:[
    {window:'weekly',remaining_fraction:.75,reset_time:reset},{window:'weekly'}]}]}}}),
    [{label:'Gemini · 每周',remaining:75,resetsAt:time,minutes:10080}])
  assert.deepEqual(grokLimits({config:{}}),[])
  assert.equal(grokLimits({config:{creditUsagePercent:14}})[0].remaining,86)
  const balances = prepaid({is_available:true,balance_infos:['CNY','USD'].map(currency=>
    ({currency,total_balance:'3.2500',topped_up_balance:'3.10',granted_balance:'0.15'}))})
  assert.equal(balances.balances.length,2)
  assert.equal(balances.balances[0].remaining,'3.2500')
  assert.throws(()=>prepaid({balance_infos:[]}))
})

test('usage reader reconciles repeated Codex cumulative counts, Grok reported costs and multi-frame DSH logs',async t=>{
  const root = temp(t)
  const now = Date.now(), ts = new Date(now).toISOString(), secret = randomUUID()
  const sources = ['dsh','grok','codex'].map(driver=>({id:driver,driver,dirs:[join(root,driver)]}))
  for (const s of sources) mkdirSync(s.dirs[0])
  const frame = (seq) => zstdCompressSync(JSON.stringify({ type:'assistant/message',seq,time:now,
    data:{message:{id:'msg'+seq,source:{model:'deepseek-v4-flash'},content:[secret]},
      usage:{inputTokens:40,cacheReadTokens:30,outputTokens:10,cacheWriteTokens:20}}})+'\n')
  writeFileSync(join(root,'dsh','session.v4.jsonl.zstd'),Buffer.concat([frame(1),frame(2),frame(1)]))
  const turn = JSON.stringify({timestamp:now,params:{sessionId:secret,update:{sessionUpdate:'turn_completed',prompt_id:'p',
    usage:{inputTokens:70,cachedReadTokens:25,outputTokens:30,reasoningTokens:20,costUsdTicks:1000000000}}}})
  writeFileSync(join(root,'grok','updates.jsonl'),turn+'\n'+turn+'\n')
  const usage = {input_tokens:70,cached_input_tokens:30,output_tokens:30,reasoning_output_tokens:15}
  const event = {type:'event_msg',payload:{type:'token_count',info:{last_token_usage:usage,total_token_usage:usage}}}
  writeFileSync(join(root,'codex','test.jsonl'),[{type:'session_meta',payload:{id:secret}},
    {type:'turn_context',payload:{model:'gpt-6.3-astra'}}, event,event].map(r=>JSON.stringify({...r,timestamp:ts})).join('\n'))
  const result = await scan(sources,0)
  assert.deepEqual(result.warnings,[])
  const rates = parseRateTable({'gpt-6.3-astra':{input_cost_per_token:1,cache_read_input_token_cost:.5,output_cost_per_token:2}})
  const options = {days:1,now,prices:{}}
  const data = summarize(result.sources,options,rates)
  assert.equal(JSON.stringify(data).includes(secret),false)
  assert.equal(data.rows.length,3)
  const all = sum(data.rows)
  assert.equal(all.total,400)
  assert.equal(all.unpriced,2)
  assert.equal(all.sessions,3)
  assert.equal(all.cost,115.1)
  assert.equal(all.savings,15)
  assert.equal(all.reasoning,35)
  const price = {inputCostPerMillionTokens:10,outputCostPerMillionTokens:20}
  const override = summarize(result.sources,{...options,prices:{'deepseek-v4-flash':price}},rates)
  assert.equal(sum(override.rows).unpriced,0)
  assert.ok(sum(override.rows).cost>all.cost)
  for (const days of [1,7,30,90]) {
    const chart = chartData(data.rows,sources,data.since,days,'total')
    assert.equal(chart.times.length,days===1?24:days)
    assert.ok(chart.series.every(s=>!s.path.includes('NaN')))
  }
})

test('a disabled grant never reads credentials, probes the CLI or scans history',async t=>{
  const service = usageService()
  t.after(()=>service.close())
  const providers = [{id:'dsh',driver:'dsh',plugin:false,usageAccess:true},{id:'agy',driver:'agy',plugin:true,usageAccess:false}]
  for(const mode of ['limits','history']) {
    const data = await service.query({mode,days:7},providers,()=>assert.fail('No runtime allowed'))
    assert.equal(data.providers.length,2)
    if (mode==='history') assert.deepEqual(data.rows,[])
  }
  await assert.rejects(service.query({days:5},[],()=>{}))
})

test('DSH and Grok models are bound to their own ACP session ids and provider constraints',()=>{
  const value = '["deepseek-official","deepseek-v4-flash"]'
  const rows = dshModels({configOptions:[{id:'model',currentValue:value,options:[{options:[{value},{value:'["another","same"]'}]}]}]})
  assert.deepEqual(rows.map(m=>m.id),['deepseek-v4-flash'])
  assert.deepEqual(cursorModels('Available models\n\n\x1b[32mcomposer-2\x1b[0m - Composer 2 (current, default)\nfast - Fast\n\nTip: use ...'),[
    { id:'composer-2',name:'Composer 2',isDefault:true },{ id:'fast',name:'Fast' },
  ])
  assert.deepEqual(grokModels('Available models:\n * grok-4.6 (default)\n - grok-4.5').map(m=>m.id),['grok-4.6','grok-4.5'])
})

for (const version of [17,18,22]) test('new driver identities and cascading deletes survive an upgrade from v'+version, t=>{
  const dir = temp(t, () => work.close())
  let work = openDatabase(dir)
  work.db.exec("INSERT INTO project(id,name,path,device,inode) VALUES('p','project','/tmp','1','1')")
  const insert = (name)=>work.db.prepare("INSERT INTO thread(id,projectId,provider,updatedAt) VALUES(?,'p',?,'today')").run(name,name)
  insert('codex')
  work.db.exec("INSERT INTO turn(id,threadId,inputId,status,updatedAt,provider) VALUES('a','codex','b','completed','today','codex')")
  // Reconstruct previous constraints without using the production migration.
  work.db.exec('PRAGMA foreign_keys=OFF; ALTER TABLE turn DROP COLUMN retrySuggested')
  for(const table of ['thread','turn']) {
    const schema=work.db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(table).sql
    const allowed = version === 17 ? "'codex','agy'" : version === 18 ? "'codex','agy','dsh','grok'" : "'codex','agy','dsh','grok','cursor'"
    work.db.exec(schema.replace(/^CREATE TABLE [^(]+/, 'CREATE TABLE legacy')
      .replace(/\bprovider TEXT(?: NOT NULL)?/, "$& CHECK(provider IN (" + allowed + "))"))
    work.db.exec('INSERT INTO legacy SELECT * FROM '+table+'; DROP TABLE '+table+'; ALTER TABLE legacy RENAME TO '+table)
  }
  if (version < 19) assert.throws(()=>insert('cursor'))
  assert.throws(()=>insert('unregistered'))
  work.db.exec('CREATE INDEX legacy_chronology ON turn(threadId,updatedAt)')
  if (version===17) work.db.exec('DROP TABLE usagePreferences')
  else work.db.exec("INSERT INTO usagePreferences VALUES(1,'{}')")
  work.db.exec('PRAGMA user_version='+version)
  work.close()
  work = openDatabase(dir)
  insert('dsh')
  insert('grok')
  insert('cursor')
  if (version>=18) assert.equal(work.db.prepare('SELECT value FROM usagePreferences').get().value,'{}')
  assert.ok(work.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='legacy_chronology'").get())
  insert('unregistered')
  work.db.exec("UPDATE turn SET provider='unregistered' WHERE id='a'")
  assert.equal(work.db.prepare('SELECT retrySuggested FROM turn').get().retrySuggested,0)
  assert.equal(work.db.prepare('SELECT count(*) n FROM turn').get().n,1)
  work.db.exec('DELETE FROM project')
  assert.equal(work.db.prepare('SELECT count(*) n FROM turn').get().n,0)
  assert.deepEqual(work.db.prepare('PRAGMA foreign_key_check').all(),[])
})

test('cache survives work host restarts without original paths, message bodies, session or request IDs', t=>{
  const dir=join(temp(t),DESKTOP.files.workDirectory)
  inspectPrivateDirectory(dir,{create:true})
  const path=join(dir,'stats.sqlite')
  const marker=randomUUID()
  let cache=usageCache(path)
  const saved=cache.put(marker,'one',[{ timestampMs:10,model:'test',sessionId:marker,dedupeKey:marker,totals:{input:5},message:marker }])
  cache.close()
  cache=usageCache(path)
  assert.equal(JSON.stringify(cache.get(marker,'one')).includes(marker),false)
  assert.equal(cache.get(marker,'one')[0].sessionId,saved[0].sessionId)
  assert.equal(cache.get(marker,'two'),undefined)
  cache.prune(new Set())
  assert.equal(cache.get(marker,'one'),undefined)
  cache.close()
})

test('usage bridge works without a thread and restores period, metric, filters and custom prices', async t=>{
  const directory = temp(t, () => ws.close())
  const open = () => openWorkspace({directory,protectedRoots:[],runner:workRunner(directory,p=>p.id==='work.usage')})
  let ws=open()
  const command = args=>ws.handle({type:'providerSettings',requestId:randomUUID(),input:{action:'usage',...args}})
  const value = {metric:'tokens',days:30,hidden:['grok'],prices:{custom:{
    inputCostPerMillionTokens:1,outputCostPerMillionTokens:2,cacheReadCostPerMillionTokens:.1,cacheWriteCostPerMillionTokens:.2,
  }}}
  assert.equal((await command({mode:'preferences',value})).ok,true)
  assert.equal((await command({mode:'preferences',value:{...value,days:365}})).ok,false)
  const result = await command({mode:'index',days:1})
  assert.equal(result.data.providers.length,5)
  assert.ok(result.data.providers.every(row=>!row.plugin && !row.access))
  await ws.close()
  ws=open()
  assert.deepEqual((await command({mode:'preferences'})).data,value)
  assert.deepEqual((await command({mode:'history',days:30})).data.rows,[])
})

test('limits share requests for five minutes after completion, keep good results on failure and purge on revoke', async t=>{
  let now = 1000000, requests = 0, gate = Promise.withResolvers()
  const service = usageService(null, { clock:()=>now, readQuota:async ()=>{ requests++; return gate.promise } })
  t.after(()=>service.close())
  const providers = [{id:'agy',driver:'agy',plugin:true,usageAccess:true,available:true}]
  const query = (mode='limits',refresh=false)=>service.query({mode,days:7,refresh},providers,()=>({}))
  const a = query(), b = query('limits',true)
  await Promise.resolve()
  assert.equal(requests,1)
  assert.equal((await query('index')).providers[0].pending,true)
  now+=3000
  gate.resolve({ windows:[{remaining:47}] })
  assert.deepEqual(await a,await b)
  now+=299999
  await query()
  assert.equal((await query('index')).providers[0].pending,false)
  assert.equal(requests,1)
  now++
  gate=Promise.withResolvers()
  const updated = query()
  const cached = (await query('index')).providers[0]
  assert.equal(cached.windows[0].remaining,47)
  assert.ok(cached.pending)
  gate.reject(new Error())
  const stale=(await updated).providers[0]
  assert.match(stale.notice,/上次/)
  assert.equal(stale.checked,1003000)
  assert.equal(requests,2)
  gate=Promise.withResolvers()
  gate.resolve({windows:[{remaining:42}]})
  await query('limits',true)
  assert.equal(requests,3)
  assert.equal((await query('index')).providers[0].windows[0].remaining,42)
  service.invalidate('agy')
  assert.equal((await query('index')).providers[0].windows,undefined)
})

test('period summaries are shared for a minute, survive restart provisionally and respect provider scope', async t=>{
  const dir=temp(t, () => service.close())
  inspectPrivateDirectory(join(dir,DESKTOP.files.workDirectory),{create:true})
  let now=Date.now()
  const providers=[{id:'codex',driver:'codex',plugin:true,usageAccess:true,generation:'one'}]
  let service=usageService(dir,{clock:()=>now})
  const query=(days,provisional=false,refresh=false)=>service.query({mode:'history',days,provisional,refresh},providers,()=>({env:{},homePath:dir}))
  const first=await query(7)
  now+=200
  await query(30)
  assert.equal((await query(7)).now,first.now)
  now+=61000
  assert.equal((await query(7,true)).refreshing,true)
  const second=await query(7)
  assert.equal(second.now,now)
  await service.close()
  service=usageService(dir,{clock:()=>now})
  const saved=await query(7,true)
  assert.equal(saved.refreshing,true)
  assert.equal(saved.now,second.now)
  providers[0].generation='two'
  now+=50
  assert.equal((await query(7,true)).refreshing,false)
  now+=10
  assert.equal((await query(7,false,true)).now,now)
})

test('Cursor quota, account scope, billing rows and pacing match the dashboard contract', async t=>{
  const now = 1800000000000
  const limits = {billingCycleStart:String(now-120*60000),billingCycleEnd:String(now+120*60000),
    planUsage:{totalPercentUsed:10,autoPercentUsed:10}}
  const windows=cursorLimits(limits)
  assert.equal(windows.length,1)
  assert.equal(windows[0].label,'')
  assert.deepEqual(quotaBar(windows[0],now),{remaining:90,tick:50,pace:'under'})
  assert.equal(quotaBar({...windows[0],remaining:44},now).pace,'ahead')
  const e={timestamp:String(now),model:'cursor-gpt-5-high',conversationId:'chat',tokenUsage:{
    inputTokens:12,outputTokens:8,cacheReadTokens:100,totalCents:7}}
  const rows=cursorEvents([[e,e],[e]],2,'s',now-1000,now)
  assert.equal(rows.length,2)
  assert.equal(rows[0].reportedCostUsd,.07)
  assert.notEqual(rows[0].dedupeKey,rows[1].dedupeKey)
  const calls=[]
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(init.redirect,'error')
    assert.equal(new URL(url).origin,'https://api2.cursor.sh')
    const name=url.split('/').at(-1)
    if (name==='GetFilteredUsageEvents') calls.push(JSON.parse(init.body))
    return Response.json({exchange_user_api_key:{accessToken:'test'},GetCurrentPeriodUsage:limits,
      GetTeams:{teams:[{id:7}]},GetMe:{userId:80},GetFilteredUsageEvents:{totalUsageEventsCount:1,usageEventsDisplay:[e]}}[name])
  })
  const runtime={env:{CURSOR_API_KEY:'example'}}
  assert.deepEqual((await readCursorQuota(runtime)).windows,windows)
  assert.equal((await cursorHistory(runtime,now-100,now)).length,2)
  assert.deepEqual(calls.map(c=>[c.teamId,c.userId]),[[undefined,undefined],[7,80]])
})

test('工作台底部余量条算法：过滤可见提供方并汇总峰值已用百分比、预充值余额与异常告警态', () => {
  const list = [
    { id: 'agy', driver: 'agy', access: true, plugin: true },
    { id: 'codex', driver: 'codex', access: true, plugin: true },
    { id: 'cursor', driver: 'cursor', access: true, plugin: true },
    { id: 'disabled', driver: 'grok', access: false, plugin: true },
    { id: 'noPlugin', driver: 'dsh', access: true, plugin: false },
  ]
  assert.deepEqual(visibleQuotaProviders(list, ['cursor']).map(p => p.id), ['agy', 'codex'])

  const agy = quotaStripItem({
    windows: [
      { label: '5 小时', remaining: 56, resetsAt: 1000 },
      { label: '每周', remaining: 16.6, resetsAt: 2000 },
    ],
    notice: '更新失败，仍显示上次查询结果。',
  })
  assert.equal(agy.kind, 'percent')
  assert.equal(agy.used, 83)
  assert.equal(agy.tone, 'normal')
  assert.equal(agy.notice, '更新失败，仍显示上次查询结果。')
  assert.deepEqual(agy.windows.map(w => [w.label, w.used, w.remaining]), [
    ['5 小时', 44, 56],
    ['每周', 83, 17],
  ])

  const exhausted = quotaStripItem({ windows: [{ label: '总体', remaining: 3 }] })
  assert.equal(exhausted.kind, 'percent')
  assert.equal(exhausted.used, 97)
  assert.equal(exhausted.tone, 'danger')

  const prepaidCny = quotaStripItem({
    available: true,
    balances: [
      { currency: 'USD', remaining: '2.50', gift: '0', paid: '2.50' },
      { currency: 'CNY', remaining: '18.40', gift: '3.40', paid: '15.00' },
    ],
  })
  assert.equal(prepaidCny.kind, 'balance')
  assert.equal(prepaidCny.text, '¥18.40')
  assert.equal(prepaidCny.unavailable, false)

  const prepaidDown = quotaStripItem({
    available: false,
    balances: [{ currency: 'USD', remaining: '0.00', gift: '0', paid: '0' }],
  })
  assert.equal(prepaidDown.kind, 'balance')
  assert.equal(prepaidDown.text, '$0.00')
  assert.equal(prepaidDown.unavailable, true)

  assert.deepEqual(quotaStripItem({ pending: true }), { kind: 'pending', notice: '' })
  assert.deepEqual(quotaStripItem({ pending: false, notice: '查询失败' }), { kind: 'warning', notice: '查询失败' })
  assert.deepEqual(quotaStripItem({}), { kind: 'warning', notice: '' })
})

test('usage algorithms: seeded invariants for session dedupe, grouping, charts, pacing and strip fallbacks', () => {
  const rng = seed => () => {
    seed = (seed + 0x6d2b79f5) | 0
    const t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    return (((t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t) >>> 0) / 4294967296
  }
  const pathNums = d => (d.match(/-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi) || []).map(Number)
  assert.equal(sum([]).sessions, 0)
  assert.deepEqual(grouped([], 'model', 'cost'), [])
  assert.equal(percent(5, 0), 0)
  assert.equal(resetText(undefined, 1000), '')
  assert.equal(resetText(1000, 1000), '等待额度更新')
  assert.deepEqual(quotaBar({ remaining: 40, minutes: 0, resetsAt: 5000 }, 1000), { remaining: 40, tick: null, pace: null })
  assert.equal(quotaBar({ remaining: 50, resetsAt: 1000 + 3300000, minutes: 100 }, 1000).pace, 'on')
  assert.equal(quotaBar({ remaining: 50, resetsAt: 1000 + 2700000, minutes: 100 }, 1000).pace, 'on')
  assert.deepEqual(quotaStripItem({ pending: true, notice: 'x' }), { kind: 'pending', notice: '' })
  assert.equal(chartData([{ id: 'p', time: 0, total: 21 }, { id: 'p', time: 0 }], [{ id: 'p' }], 0, 1, 'total').series[0].values[0], 0)

  for (let seed = 1; seed <= 30; seed++) {
    const r = rng(seed), pick = xs => xs[Math.floor(r() * xs.length)]
    const now = 1800000000000, days = pick([1, 7, 30, 90]), count = days === 1 ? 24 : days
    const d = new Date(now)
    d.setMinutes(0, 0, 0)
    if (days !== 1) d.setHours(0)
    const start = +d
    const times = Array.from({ length: count }, (_, i) => {
      const t = new Date(start)
      return days === 1 ? t.setTime(+t + i * 3600000) : t.setDate(t.getDate() + i)
    })
    const ids = ['codex', 'agy', 'dsh', 'cursor']
    const providers = ids.slice(0, Math.floor(r() * 5)).map(id => ({ id, access: r() < 0.7, plugin: r() < 0.7 }))
    const rows = Array.from({ length: Math.floor(r() * 20) }, () => ({
      id: pick(ids), model: pick(['m-a', 'm-b']), time: pick(times),
      sessions: Array.from({ length: Math.floor(r() * 4) }, () => pick([0, 1, 's0'])),
      total: Math.floor(r() * 20), cost: +(r() * 5).toFixed(3), ...(r() < 0.75 ? { requests: 1 } : {}),
    }))
    const total = sum(rows)
    assert.equal(total.sessions, new Set(rows.flatMap(row => row.sessions)).size, `seed=${seed}`)
    for (const metric of ['cost', 'total']) {
      const byModel = grouped(rows, 'model', metric), byTime = grouped(rows, 'time', metric)
      assert.equal(byModel.reduce((a, g) => a + g.total, 0), total.total)
      assert.ok(Math.abs(byTime.reduce((a, g) => a + g.cost, 0) - total.cost) <= 1e-6 * Math.max(1, total.cost))
      for (let i = 1; i < byModel.length; i++) assert.ok(byModel[i - 1][metric] > byModel[i][metric] || byModel[i - 1].total >= byModel[i].total)
      for (let i = 1; i < byTime.length; i++) assert.ok(byTime[i - 1].key > byTime[i].key)
      const chart = chartData(rows, providers, start, days, metric)
      assert.equal(chart.times.length, count)
      assert.ok(chart.labels[0] > chart.labels[1] && chart.labels[1] > chart.labels[2] && chart.labels[3] === 0)
      for (const s of chart.series) assert.ok(chart.labels[0] >= Math.max(...s.values) && s.path.startsWith('M0 ') && pathNums(s.path).every(Number.isFinite))
      const emptyPath = chartData([], [{ id: 'codex' }], start, days, metric).series[0].path
      assert.ok(pathNums(emptyPath).filter((_, i) => i % 2).every(y => y === 100))
    }
    const bar = quotaBar({ remaining: (r() - 0.2) * 140, resetsAt: r() < 0.3 ? undefined : now + (r() - 0.3) * 7200000, minutes: r() < 0.3 ? 0 : 120 }, now)
    assert.ok(Number.isInteger(bar.remaining) && bar.remaining >= 0 && bar.remaining <= 100)
    assert.ok(bar.tick === null ? bar.pace === null : Number.isInteger(bar.tick) && bar.tick >= 0 && bar.tick <= 100 && ['ahead', 'under', 'on'].includes(bar.pace))
    const notice = pick(['warn', 123, undefined]), hasWin = r() < 0.4, hasCny = r() < 0.5, available = r() < 0.5, pending = r() < 0.5
    const balances = [null, { currency: 'USD', remaining: null }, { currency: 'EUR', remaining: '9.50' }, ...(hasCny ? [{ currency: 'CNY', remaining: '0.00' }] : [])]
    const item = quotaStripItem({ windows: [null, { remaining: NaN }, ...(hasWin ? [{ remaining: (r() - 0.2) * 130 }] : [])], balances: r() < 0.7 ? balances : [], available, pending, notice })
    assert.equal(item.notice, item.kind === 'pending' ? '' : typeof notice === 'string' ? notice : '')
    if (hasWin) assert.ok(item.kind === 'percent' && item.windows.every(w => w.used + w.remaining === 100) && item.tone === (item.used >= 95 ? 'danger' : 'normal'))
    else if (item.kind === 'balance') assert.deepEqual([item.text, item.unavailable, item.balances.length], [hasCny ? '¥0.00' : '$9.50', !available, hasCny ? 2 : 1])
    else assert.equal(item.kind, pending ? 'pending' : 'warning')
  }
})
