import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const menu = readFileSync(new URL('../../../macos/Sources/Pet/PetMenu.m', import.meta.url), 'utf8')
const work = readFileSync(new URL('../../../macos/Sources/Pet/WorkWindow.m', import.meta.url), 'utf8')
const nativeTest = readFileSync(new URL('../../../macos/tests/work-window.m', import.meta.url), 'utf8')
const scheduledTest = readFileSync(new URL('../../../macos/tests/scheduled-tasks-window.m', import.meta.url), 'utf8')

test('macOS 只接受受信任主框架的精确来源与目标，并在工作台 ready 后消费一次目标', () => {
  assert.match(menu, /web != HomeWindow\.contentView/)
  assert.match(menu, /!message\.frameInfo\.isMainFrame/)
  assert.match(menu, /requireKey && !HomeWindow\.isKeyWindow/)
  assert.match(menu, /!\[host isPluginActive:@CHONKYFISH_PLUGIN_WORK\]/)
  assert.match(menu, /body\.count == 2[\s\S]{0,240}\[view isEqual:body\[@"view"\]\][\s\S]{0,180}targetValue isEqual:@"monitor"/)
  assert.match(menu, /if \(valid && explicitTarget\) OpenWorkWindowForModule\(targetValue\)/)
  assert.match(work, /if \(_pendingModuleTarget\.length\)[\s\S]{0,300}_pendingModuleTarget = nil[\s\S]{0,220}openWorkModule\?\.\(target\)/)
  assert.match(work, /if \(!\[module isEqual:@"monitor"\] && !\[module isEqual:@"sessions"\]\) return/)
  assert.match(nativeTest, /for \(NSNumber \*width in @\[@1100, @720\]\)/)
  assert.match(nativeTest, /data-open-work=chat/)
  assert.ok(nativeTest.includes('[data-open-work=home][data-work-target=monitor'))
  assert.ok(nativeTest.includes("document.getElementById('sessionsNav').click()"))
  assert.match(scheduledTest, /data-open-work=\\"scheduled-tasks\\"/)
  assert.match(scheduledTest, /data-work-target=\\"monitor\\"/)
  assert.ok(scheduledTest.includes("document.getElementById('sessionsNav').click()"))
})
