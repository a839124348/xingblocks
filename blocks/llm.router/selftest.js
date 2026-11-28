import assert from 'node:assert'
import fs from 'node:fs'

const m = JSON.parse(fs.readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'))
assert.equal(m.ports.in[0].type, 'messages')
assert.equal(m.ports.out[0].type, 'stream<chunk>')
assert.ok(m.ports.out.some((p) => p.name === 'answer' && p.type === 'text'), 'answer 口给存档用')

const { handler } = await import('./index.js')
const chunks = []
const answers = []
const shared = new Map()
await handler(
  [{ role: 'system', content: 's' }, { role: 'user', content: '你好' }],
  {
    config: { forceMock: true },
    emit: (port, v) => { if (port === 'chunk') chunks.push(v); if (port === 'answer') answers.push(v) },
    state: { shared: { get: (k) => shared.get(k), set: (k, v) => shared.set(k, v) } },
  },
)

assert.ok(chunks.filter((c) => c.delta).length > 0, '要发流式 delta')
assert.equal(chunks.at(-1).done, true, '最后必须是 done')
assert.match(answers[0], /\[echo\] 你好/)
assert.equal(shared.get('history').at(-1).role, 'assistant')

console.log('llm.router selftest ✓')