import assert from 'node:assert'
import fs from 'node:fs'

const m = JSON.parse(fs.readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'))
assert.equal(m.ports.in[0].type, 'stream<chunk>')
assert.equal(m.ports.in[0].required, true)

const { handler } = await import('./index.js')
let out = ''
await handler({ delta: '你' }, { config: { write: (s) => { out += s } } })
await handler({ delta: '好' }, { config: { write: (s) => { out += s } } })
await handler({ done: true }, { config: { write: (s) => { out += s } } })
assert.equal(out, '你好\n')

console.log('ui.console selftest ✅')