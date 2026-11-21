// 自测试剂：假模型先要求读文件，拿到结果后再回答。
// 验证的是"循环真的转了、工具真的执行了、结果真的喂回去了"，不联网。
import assert from 'node:assert'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tool-'))
fs.writeFileSync(path.join(root, 'a.txt'), 'hello', 'utf8')
const toolEntry = fileURLToPath(new URL('../tool.read/index.js', import.meta.url))

let calls = 0
const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    calls++
    res.writeHead(200, { 'content-type': 'application/json' })

    if (calls === 1) {
      assert.equal(body.tools.length, 1, '第一次请求必须带上工具定义')
      assert.equal(body.tools[0].function.name, 'read_file')
      res.end(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }],
          },
        }],
      }))
      return
    }

    // 第二枪：必须看到 tool 角色的结果，而且内容里真的读到了 hello
    const toolMsg = body.messages.find((m) => m.role === 'tool')
    assert.ok(toolMsg, '没有把工具结果喂回去')
    assert.match(toolMsg.content, /hello/)
    // 这一枪仍然带着工具定义：是模型自己决定"不再调工具、直接回答"
    assert.equal(body.tools.length, 1)
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '读到了 hello' } }] }))
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
process.env.AGENT_TEST_KEY = 'k'

const { handler } = await import('./index.js')
const chunks = []
let answer = ''
const shared = new Map()

try {
  await handler([{ role: 'user', content: '读一下 a.txt' }], {
    config: {
      baseURL: `http://127.0.0.1:${port}/v1`,
      model: 'stub',
      apiKeyEnv: 'AGENT_TEST_KEY',
      root,
      tools: [{
        block: 'tool.read',
        name: 'read_file',
        description: '读文件',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      }],
      maxRounds: 4,
      stallLimit: 2,
    },
    registry: { get: (id) => (id === 'tool.read' ? { entry: toolEntry, manifest: { ports: {} } } : null) },
    emit: (p, v) => { if (p === 'chunk') chunks.push(v); if (p === 'answer') answer = v },
    state: { shared: { get: (k) => shared.get(k), set: (k, v) => shared.set(k, v) } },
  })

  assert.equal(answer, '读到了 hello')
  assert.equal(chunks.filter((c) => c.delta).map((c) => c.delta).join(''), '读到了 hello')
  assert.equal(chunks.at(-1).done, true)
  assert.equal(calls, 2, '应该是两枪：要工具 → 给回答')
  assert.equal(shared.get('history').at(-1).role, 'assistant')
  console.log('agent.tool selftest ✅')
} finally {
  server.close()
  fs.unlinkSync(path.join(root, 'a.txt'))
  fs.rmdirSync(root)
}