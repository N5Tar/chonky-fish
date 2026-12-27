// 008 uses a single persistent, read-only Python index for the whole run.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const root = new URL('./', import.meta.url)
export function fingerprint() {
  const hash = createHash('sha256')
  for (const name of ['search.py', 'algorithms/rerank.py', 'fixtures.py', '../run-episodic-scale.py',
                      '../../../../.ai/episodic-005/corpus.json', '../../../../.ai/episodic-005/tokenizer.json',
                      '../../../../.ai/episodic-005/model_int8.onnx']) {
    hash.update(readFileSync(new URL(name, root)))
  }
  return hash.digest('hex')
}

export async function createSearch() {
  const proc = spawn('python', ['-B', '-X', 'utf8', fileURLToPath(new URL('search.py', root)), '--serve'],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]()
  async function read() {
    const { value, done } = await lines.next()
    assert.ok(!done, 'Index exited before replying')
    return JSON.parse(value)
  }
  assert.equal((await read()).size, 10000)
  return {
    async query(args) {
      proc.stdin.write(JSON.stringify(args) + '\n')
      const { records } = await read()
      assert.ok(Array.isArray(records) && records.length <= 1)
      return records
    },
    close() { proc.stdin.end() },
  }
}
