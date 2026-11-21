import assert from 'node:assert'
import { fileURLToPath } from 'node:url'
import { run } from './index.js'

const ctx = { config: { root: fileURLToPath(new URL('.', import.meta.url)) } }
const r = await run({ dir: '.' }, ctx)
assert.equal(r.dir, '.')
assert.ok(r.count >= 3, '至少应该有 manifest/index/selftest 三个文件')
assert.ok(r.entries.some((e) => e === 'manifest.json'))

await assert.rejects(() => run({ dir: '../..' }, ctx), /越界/)

console.log('tool.list selftest ✅')