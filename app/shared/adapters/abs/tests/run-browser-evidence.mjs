import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { browseEvidenceKey, shellWords } from '../browser-evidence.js'

assert.deepEqual(shellWords('python3 "a b" \'c d\' e\\ f'), ['python3', 'a b', 'c d', 'e f'])
assert.deepEqual(shellWords('x ""'), ['x', ''])
for (const command of ['echo a; rm b', 'echo a && echo b', 'echo a | head', 'echo $(id)', 'echo `id`', 'echo "unclosed', 'echo a\necho b', 'echo a > out']) {
  assert.equal(shellWords(command), null, command)
}

const script = resolve('fixture profile', 'tools', 'cdp.py')
const cdp = "'" + script.replaceAll("'", "'\\''") + "'"
const ws = 'ws://127.0.0.1:9333/devtools/page/abc'
const command = `python3 ${cdp} ${ws} eval "document.title"`
const key = (cmd, output = '大肥鱼 - 首页') => browseEvidenceKey({ command: cmd }, output, script)
const verified = key(command)
assert.match(verified, /^[a-f0-9]{64}$/)
assert.equal(key(command), verified, 'the same expression and output dedupe by key')
assert.notEqual(key(command, '另一页'), verified)
for (const output of ['', 'null', 'undefined', 'Traceback (most recent call last)']) {
  assert.equal(key(command, output), null, output)
}
for (const invalid of [
  `python3 ${cdp} ${ws} goto "https://example.org"`,
  `python3 /tmp/cdp.py ${ws} eval "document.title"`,
  `python3 ${cdp} ws://example.com/devtools eval "document.title"`,
  command + ' | head -1',
  command + '; rm -f x',
]) assert.equal(key(invalid), null, invalid)
console.log('PASS ABS shell parsing and browser evidence')
