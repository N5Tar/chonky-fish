import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const panel = readFileSync(new URL('../../../windows/native/Panel.cs', import.meta.url), 'utf8')
const workspace = readFileSync(new URL('../../../windows/native/Workspace.cs', import.meta.url), 'utf8')
const program = readFileSync(new URL('../../../windows/native/Program.cs', import.meta.url), 'utf8')

test('Windows 只接受精确来源与目标，并在工作台 loaded 后派发一次目标', () => {
  assert.match(panel, /if \(!IsActive \|\| view\.Visibility != Visibility\.Visible\) return/)
  assert.match(panel, /MinWidth = 720/)
  assert.match(panel, /count != 3 \|\| names\.Distinct\(StringComparer\.Ordinal\)\.Count\(\) != 3[\s\S]{0,260}SetEquals\(new\[\] \{ "type", "view", "target" \}\)/)
  assert.match(panel, /sourceView = host\.Pages\.FirstOrDefault\(entry => entry\.Value == e\.Source\)\.Key[\s\S]{0,160}viewEl\.GetString\(\) != sourceView/)
  assert.match(panel, /new\[\] \{ "monitor", "sessions" \}/)
  assert.match(program, /new Welcome\([\s\S]{0,320}\(\) => OpenWorkspace\(\)\)/)

  const moduleMethod = workspace.match(/public async Task OpenModuleAsync\(string target\)[\s\S]*?\n    }\n\n    private void CancelScheduledJumps/)?.[0]
  assert.ok(moduleMethod, 'OpenModuleAsync should remain a bounded one-shot dispatcher')
  assert.match(moduleMethod, /pendingModuleTarget = target;[\s\S]{0,100}if \(dispatchingModuleTarget\) return/)
  assert.equal([...moduleMethod.matchAll(/ready\.Task\.WaitAsync\(/g)].length, 1)
  assert.match(moduleMethod, /var next = pendingModuleTarget;\s+pendingModuleTarget = null;/)
  assert.match(moduleMethod, /Browser\.Source == Page/)
  assert.match(moduleMethod, /location\.href === \{JsonSerializer\.Serialize\(Page\)\}/)
  assert.match(moduleMethod, /catch \(Exception\)[\s\S]*pendingModuleTarget = null;[\s\S]*dispatchingModuleTarget = false;/)
  assert.doesNotMatch(moduleMethod, /_ = OpenModuleAsync\(/)
  assert.match(workspace, /if \(type == "loaded"\) \{ ready\.TrySetResult\(\); return; \}/)
  assert.match(workspace, /if \(type == "pageError" && smoke\)/)
  assert.match(workspace, /ready\.TrySetException\(error\)/)
})
