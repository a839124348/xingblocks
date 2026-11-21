import assert from 'node:assert'
import { fileURLToPath } from 'node:url'
import { run } from './index.js'

const ctx = { config: { root: fileURLToPath(new URL('.', import.meta.url)) } }
const r = await run({ path: 'manifest.json' }, ctx)
assert.equal(r.path, 'manifest.json')
assert.ok(r.bytes > 0)
assert.match(r.content, /tool\.read/)

// 越界必须拒
await assert.rejects(() => run({ path: '../../../etc/passwd' }, ctx), /越界/)

console.log('tool.read selftest ✅')