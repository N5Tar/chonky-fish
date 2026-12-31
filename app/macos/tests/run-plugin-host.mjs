/** macOS-only control pipe contract. No NSApplication, live chat, assertion or user home. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { DESKTOP, ROUTES } from '../../../core/contracts/spec.ts'
import { VIEWS } from '../../desktop/nav.ts'
import { nativePluginConfig, petBuildConfig } from '../native-plugin-config.mjs'

if (process.platform !== 'darwin') {
  console.log('SKIP macOS native plugin host')
  process.exit(0)
}
const { desktopPlugins } = await import('../../desktop/modules/index.ts')
const native = desktopPlugins.filter(plugin => plugin.native)
const config = nativePluginConfig(native)
assert.throws(() => nativePluginConfig([...native, native[0]]), /duplicate/)
assert.throws(() => nativePluginConfig(native.slice(1)), /Missing/)
const buildConfig = petBuildConfig()
assert.ok(buildConfig.includes('#define CHONKYFISH_PRODUCT_DIR ".chonkyfish"'))
const server = JSON.parse(buildConfig.match(/^#define CHONKYFISH_PAGE_SERVER (.+)$/m)[1])
assert.equal(server, fileURLToPath(new URL('../../desktop/page-server.ts', import.meta.url)))
const preload = JSON.parse(buildConfig.match(/^#define CHONKYFISH_NODE_COMPILE_CACHE_PRELOAD (.+)$/m)[1])
assert.equal(preload, new URL('../../desktop/compile-cache.mjs', import.meta.url).href)
const pages = buildConfig.match(/^#define CHONKYFISH_PANEL_PAGES (.+)$/m)[1]
assert.doesNotMatch(pages, /view=sense|companion\.events/)
const { routes } = DESKTOP
const expected = {
  home: routes.page, plugins: routes.plugins, [DESKTOP.scheduledTasks.view]: routes.scheduledTasksPage,
  schedule: routes.schedulePage, skills: routes.skillsPage,
  preferences: routes.settingsPage, 'ui-kit': routes.uiKitPage, models: ROUTES.modelsPage, mcp: ROUTES.mcpPage, cua: ROUTES.cuaPage,
}
for (const view of VIEWS) expected[view] = routes.page + '?view=' + view
assert.equal(pages.match(/@\[/g).length, Object.keys(expected).length)
for (const [view, path] of Object.entries(expected)) {
  const owner = desktopPlugins.find(plugin => plugin.views.includes(view))
  assert.ok(pages.includes(`@"${view}": @[@"${path}", @"${owner.id}"]`))
}
const src = fileURLToPath(new URL('../Sources/Pet/', import.meta.url))
const temp = mkdtempSync(join(tmpdir(), 'chonkyfish-plugin-pipe-'))
const file = name => join(temp, name)
try {
  writeFileSync(file('PetBuildConfig.h'), [
    '#define CHONKYFISH_NODE ' + JSON.stringify(process.execPath),
    '#define CHONKYFISH_NODE_COMPILE_CACHE_PRELOAD ' + JSON.stringify(preload),
    '#define CHONKYFISH_PRODUCT_DIR ' + JSON.stringify(DESKTOP.productDir),
    '#define CHONKYFISH_PAGE_SERVER ' + JSON.stringify(file('fixture.mjs')),
    '#define CHONKYFISH_ROUTE_PREFERENCES ' + JSON.stringify(DESKTOP.routes.preferences),
    config,
    '#define CHONKYFISH_STARTUP_TIMEOUT_MS 3000',
    '#define CHONKYFISH_SHUTDOWN_TIMEOUT_MS 2000',
    '#define CHONKYFISH_WORK_AVAILABILITY_TIMEOUT_MS ' + DESKTOP.work.availabilityTimeoutMs,
    '#define CHONKYFISH_WORK_HANDOFF_MAX_FRAME_BYTES ' + DESKTOP.work.companion.maxFrameBytes,
    '#define CHONKYFISH_WORK_HANDOFF_OPS @[' + DESKTOP.work.companion.operations.map(op => '@' + JSON.stringify(op)).join(', ') + ']',
    '#define CHONKYFISH_WORK_REPORT_MAX_EVENT_BYTES ' + DESKTOP.work.companion.maxReportEventBytes,
    '#define CHONKYFISH_WORK_REPORT_KINDS @[' + DESKTOP.work.companion.reportEventKinds.map(kind => '@' + JSON.stringify(kind)).join(', ') + ']',
    '#define CHONKYFISH_PLUGIN_SCHEDULED_TASKS ' + JSON.stringify(DESKTOP.scheduledTasks.pluginId),
    '#define CHONKYFISH_SCHEDULED_TASKS_COMMAND ' + JSON.stringify(DESKTOP.scheduledTasks.command),
    '#define CHONKYFISH_SCHEDULED_TASKS_REPLY ' + JSON.stringify(DESKTOP.scheduledTasks.reply),
    '#define CHONKYFISH_SCHEDULED_TASKS_MAX_BYTES ' + DESKTOP.scheduledTasks.requestBytes,
    '#define CHONKYFISH_SCHEDULED_TASKS_MAX_REQUEST_ID ' + DESKTOP.scheduledTasks.requestIdChars,
    '#define CHONKYFISH_SCHEDULED_WORK_OPS @[' + DESKTOP.scheduledTasks.workOps.map(op => '@' + JSON.stringify(op)).join(', ') + ']',
    '#define CHONKYFISH_SCHEDULED_TASKS_ACTIONS @[' + DESKTOP.scheduledTasks.actions.map(a => '@' + JSON.stringify(a)).join(', ') + ']',
    '#define CHONKYFISH_PLUGIN_CHAT "companion.chat"',
    '#define CHONKYFISH_WORK_ATTACHMENT_DIR ' + JSON.stringify(DESKTOP.files.workAttachments),
  ].join('\n'))
  writeFileSync(file('fixture.mjs'), String.raw`
import { createInterface } from 'node:readline'
import { existsSync, writeFileSync } from 'node:fs'
if (!existsSync('attempt')) {
  writeFileSync('attempt', '1')
  process.stdout.write('PLUGINS={}\nPORT=4531\n')
  process.exit(1)
}
const active = ['pet.avatar', 'pet.quick-chat', 'desktop.preferences', 'companion.schedule', 'desktop.scheduled-tasks']
const plugins = ${JSON.stringify(native.map(({ id, native, version }) => ({ id, native, version })))}
plugins.push({ id: 'companion.schedule', version: '1.0.0', enabled: true, status: 'active', permissions: ['routes', 'tools', 'chat.deliver', 'timer'] })
plugins.push({ id: 'desktop.scheduled-tasks', version: '1.0.0', enabled: true, status: 'active', permissions: ['schedule.manage'] })
active.push(...plugins.filter(row => row.id.startsWith('work.')).map(row => row.id))
plugins.find(row => row.native === 'workBrowser').version = 'stale'
plugins.find(row => row.native === 'avatar').title = '鱼鱼'
plugins.find(row => row.native === 'quickChat').version = 'stale'
plugins.find(row => row.native === 'preferences').native = 'other'
const catalog = Buffer.from('PLUGINS=' + JSON.stringify({ active, revision: 'a', plugins }) + '\n')
const cut = catalog.indexOf('鱼') + 1
process.stdout.write('PORT=3\nPLUGINS={}\n')
process.stdout.write(catalog.subarray(0, cut))
await new Promise(resolve => setTimeout(resolve, 25))
process.stdout.write(catalog.subarray(cut))
process.stdout.write('PORT=70000\nPORT=55oops\nPORT=3456\nPREF:preventIdleSleep=1\n')
const commands = []
for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line)
  commands.push(command)
  if (command.type === 'shutdown') {
    await new Promise(resolve => setTimeout(resolve, 40))
    writeFileSync('drained.json', JSON.stringify(commands))
    process.exit(0)
  }
  if (command.type === 'scheduledTasks.request') {
    process.stdout.write('SCHEDULED_TASKS_RESULT=' + JSON.stringify({ requestId: command.requestId, ok: true, action: command.input.action, items: [] }) + '\n')
    continue
  }
  if (command.enabled) {
    process.stdout.write('PLUGIN_RESULT={"ok":false,"error":"数据只读"}\n')
    continue
  }
  process.stdout.write('PLUGINS=' + JSON.stringify({active:[], revision:'b', plugins}) + '\n')
  process.stdout.write('PLUGIN_RESULT={"ok":true,"revision":"b"}\n')
}
`)
  writeFileSync(file('main.m'), `
#import "PetHostProcess.h"
#import "PetPowerGuard.h"
#import "PetBuildConfig.h"
int main(void) {
    @autoreleasepool {
        NSString *home = NSProcessInfo.processInfo.environment[@"HOME"];
        assert([PetHostProcess.productRoot isEqualToString:[home stringByAppendingPathComponent:@".chonkyfish"]]);
        PetHostProcess *host = [PetHostProcess new];
        assert([host ensureRunningPort] == 0);
        assert(![host isPluginActive:@"pet.avatar"]);
        assert([host ensureRunningPort] == 3456);
        assert([host isPluginActive:@"pet.avatar"]);
        assert(![host isPluginActive:@"pet.quick-chat"]);
        assert(![host isPluginActive:@"desktop.preferences"]);
        assert([host isPluginActive:@"work.workspace"]);
        assert([host isPluginActive:@"work.files"]);
        assert(![host isPluginActive:@"work.handoff"]);
        assert(![host isPluginActive:@"work.handoff.report"]);
        assert(![host isPluginActive:@"work.browser"]);
        assert(![host isPluginActive:@"work.browser.automation"]);
        assert(!PetPowerGuard.shared.preventIdleSleep);
        assert([[host plugin:@"pet.avatar" revision:@"a"][@"title"] isEqual:@"鱼鱼"]);
        assert(![host requestPlugin:@"unknown" enabled:YES revision:@"a"]);
        assert(![host requestPlugin:@"pet.avatar" enabled:YES revision:@"stale"]);
        __block NSDictionary *result = nil;
        id token = [NSNotificationCenter.defaultCenter addObserverForName:ChonkyFishPluginResultNotification object:host
            queue:nil usingBlock:^(NSNotification *n) { result = n.userInfo; }];
        assert([host requestPlugin:@"pet.avatar" enabled:NO revision:@"a"]);
        for (int i=0;i<100 && !result;i++) [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
        assert([result[@"ok"] isEqual:@YES]);
        assert([host plugin:@"pet.avatar" revision:@"b"]);
        assert([host isPluginActive:@"pet.avatar"]);
        assert(![host requestPlugin:@"pet.avatar" enabled:YES revision:@"a"]);
        result = nil;
        assert([host requestPlugin:@"pet.avatar" enabled:YES revision:@"b"]);
        for (int i=0;i<100 && !result;i++) [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
        assert([result[@"ok"] isEqual:@NO]);
        assert([result[@"error"] isEqual:@"数据只读"]);
        assert([host plugin:@"pet.avatar" revision:@"b"]);
        assert([host isScheduledTasksAuthorized]);
        __block NSDictionary *stReply = nil;
        [host requestScheduledTask:@{@"type":@"scheduledTasks.request", @"requestId":@"bad-rev", @"revision":@"stale", @"input":@{@"action":@"list"}} reply:^(NSDictionary *r) { stReply = r; }];
        for (int i=0;i<100 && !stReply;i++) [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
        assert([stReply[@"ok"] isEqual:@NO] && [stReply[@"error"][@"code"] isEqual:@"VERSION_CONFLICT"]);
        stReply = nil;
        [host requestScheduledTask:@{@"type":@"scheduledTasks.request", @"requestId":@"bad-cmd", @"revision":@"b", @"input":@{@"action":@"shell"}} reply:^(NSDictionary *r) { stReply = r; }];
        for (int i=0;i<100 && !stReply;i++) [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
        assert([stReply[@"ok"] isEqual:@NO] && [stReply[@"error"][@"code"] isEqual:@"VALIDATION"]);
        stReply = nil;
        NSString *huge = [@"" stringByPaddingToLength:CHONKYFISH_SCHEDULED_TASKS_MAX_BYTES + 100 withString:@"x" startingAtIndex:0];
        [host requestScheduledTask:@{@"type":@"scheduledTasks.request", @"requestId":@"too-big", @"revision":@"b", @"input":@{@"action":@"create", @"prompt":huge}} reply:^(NSDictionary *r) { stReply = r; }];
        for (int i=0;i<100 && !stReply;i++) [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
        assert([stReply[@"ok"] isEqual:@NO] && [stReply[@"error"][@"code"] isEqual:@"VALIDATION"]);
        stReply = nil;
        [host requestScheduledTask:@{@"type":@"scheduledTasks.request", @"requestId":@"ok-list", @"revision":@"b", @"input":@{@"action":@"list"}} reply:^(NSDictionary *r) { stReply = r; }];
        for (int i=0;i<100 && !stReply;i++) [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
        assert([stReply[@"ok"] isEqual:@YES] && [stReply[@"requestId"] isEqual:@"ok-list"]);
        [NSNotificationCenter.defaultCenter removeObserver:token];
        [host shutdown];
        [host shutdown];
        assert(!host.currentPort && ![host isPluginActive:@"pet.avatar"]);
    }
    return 0;
}`)
  execFileSync('clang', [
    '-fobjc-arc', '-Wall', '-Werror', '-I', src, '-I', temp,
    '-framework', 'Foundation', '-framework', 'IOKit', '-o', file('test'),
    file('main.m'), join(src, 'PetHostProcess.m'), join(src, 'PetPowerGuard.m'),
  ])
  execFileSync(file('test'), [], { cwd: temp, timeout: 10000,
    env: { ...process.env, HOME: temp, CFFIXED_USER_HOME: temp, TMPDIR: temp, TMP: temp, TEMP: temp, DSH_HOME: file('cli'), CHONKYFISH_DESKTOP_HOME: '' } })
  assert.deepEqual(JSON.parse(readFileSync(file('drained.json'), 'utf8')), [
    { type: 'plugins.set', id: 'pet.avatar', enabled: false, revision: 'a' },
    { type: 'plugins.set', id: 'pet.avatar', enabled: true, revision: 'b' },
    { type: 'scheduledTasks.request', requestId: 'ok-list', revision: 'b', input: { action: 'list' } },
    { type: 'shutdown' },
  ])
  console.log('PASS macOS startup recovery, UTF-8 frames, revision checks, rejected save, restart boundary and shutdown')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
