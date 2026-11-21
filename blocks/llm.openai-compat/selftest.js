// 自测试剂：起一个假的 OpenAI 服务，验证流式拆包和 done 收尾。
// 不联网、不要 key——真正的 key 只在真实运行时才需要。
import assert from 'node:assert'
import http from 'node:http'

const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    assert.equal(body.stream, true, 'llm 积木必须走流式')
    assert.equal(req.headers.authorization, 'Bearer test-key')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const parts = ['你', '好', '呀']
    for (const p of parts) {
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: p } }] }) + '\n\n')
    }
    res.write('data: [DONE]\n\n')
    res.end()
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
process.env.SELFTEST_KEY = 'test-key'

const { handler } = await import('./index.js')
const chunks = []
let answer = null
const shared = new Map()
await handler(
  [{ role: 'user', content: 'hi' }],
  {
    config: { baseURL: `http://127.0.0.1:${port}/v1`, model: 'stub', apiKeyEnv: 'SELFTEST_KEY' },
    emit: (port, v) => { if (port === 'chunk') chunks.push(v); if (port === 'answer') answer = v },
    fail: (e) => { throw e },
    state: { shared: { get: (k) => shared.get(k), set: (k, v) => shared.set(k, v) } },
  },
)

server.close()
assert.equal(answer, '你好呀')
assert.equal(chunks.filter((c) => c.delta).map((c) => c.delta).join(''), '你好呀')
assert.equal(chunks.at(-1).done, true)
assert.match(shared.get('history').at(-1).content, /你好呀/)
console.log('llm.openai-compat selftest ✅')