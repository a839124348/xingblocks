import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { run } from './index.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-write-'))
try {
  const ctx = { config: { root } }
  const r = await run({ path: 'sub/a.txt', content: '你好' }, ctx)
  assert.equal(r.path, 'sub/a.txt')
  assert.equal(r.bytes, 6)
  assert.equal(fs.readFileSync(path.join(root, 'sub', 'a.txt'), 'utf8'), '你好')

  await assert.rejects(() => run({ path: '../escape.txt', content: 'x' }, ctx), /越界/)
  await assert.rejects(() => run({ path: 'b.txt' }, ctx), /content/)
} finally {
  // 不用 rmSync(recursive)：这台机器上会原生崩溃
  fs.unlinkSync(path.join(root, 'sub', 'a.txt'))
  fs.rmdirSync(path.join(root, 'sub'))
  fs.rmdirSync(root)
}

console.log('tool.write selftest ✅')