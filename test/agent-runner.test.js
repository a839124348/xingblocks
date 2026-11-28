import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentRunner } from '../src/agent/runner.js'
import { ToolScheduler } from '../src/agent/scheduler.js'
import { DEFAULT_MAX_STEPS, MAX_MAX_STEPS, resolveStepLimit } from '../src/agent/limits.js'
import { Registry } from '../src/registry.js'
import { collectLocalTools, localToolDefs, localToolMeta, runLocalTool } from '../src/agent/local-tools.js'
import { runSubagent, runSubagentMany } from '../src/agent/subagent.js'
import { assessTool } from '../src/agent/preflight.js'
import { runWorkspaceTool } from '../src/agent/workspace-tools.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function tc(id, name, args = {}) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } }
}

test('工具步数：默认 100，显式/环境变量优先，最高 200', () => {
  assert.equal(DEFAULT_MAX_STEPS, 100)
  assert.equal(MAX_MAX_STEPS, 200)
  assert.equal(resolveStepLimit(), 100)
  assert.equal(resolveStepLimit(''), 100)
  assert.equal(resolveStepLimit(4), 4)
  assert.equal(resolveStepLimit(undefined, '150'), 150)
  assert.equal(resolveStepLimit(999), 200)
  assert.equal(new AgentRunner().maxSteps, 100)
})

test('AgentRunner: stream text + tool events + result backfill', async () => {
  const events = []
  let round = 0
  const runner = new AgentRunner({
    maxSteps: 4,
    streamFn: async (_cfg, { messages, onEvent }) => {
      round++
      if (round === 1) {
        onEvent({ type: 'text', delta: 'search first' })
        return { text: 'search first', toolCalls: [tc('c1', 'web_search', { query: 'x' })], usage: { prompt_tokens: 10 } }
      }
      assert.ok(messages.some((m) => m.role === 'tool' && m.tool_call_id === 'c1'))
      onEvent({ type: 'text', delta: 'done' })
      return { text: 'done', toolCalls: [], usage: { prompt_tokens: 5, completion_tokens: 2 } }
    },
  }).withConfig({ model: 'test' })

  const r = await runner.run({
    messages: [{ role: 'user', content: 'go' }],
    tools: [{ type: 'function', function: { name: 'web_search' } }],
    toolMeta: { web_search: { risk: 'network', parallelSafe: true } },
    runTool: async () => ({ text: 'result' }),
    onEvent: (e) => events.push(e),
  })

  assert.equal(r.text, 'done')
  assert.equal(r.stopReason, 'end')
  assert.equal(r.toolCalls, 1)
  assert.equal(r.history.at(-1).role, 'assistant')
  assert.equal(r.usage.prompt_tokens, 15)
  assert.ok(events.some((e) => e.type === 'text.delta' && e.delta === 'search first'))
  assert.ok(events.some((e) => e.type === 'tool.start' && e.name === 'web_search'))
  assert.ok(events.some((e) => e.type === 'tool.result' && e.ok === true))
  assert.equal(events.at(-1).type, 'turn.end')
})

test('AgentRunner: reasoning chunks are kept separate from answer text', async () => {
  const events = []
  const runner = new AgentRunner({
    streamFn: async (_cfg, { onEvent }) => {
      onEvent({ type: 'reasoning', delta: '先检查依赖，' })
      onEvent({ type: 'reasoning', delta: '再跑测试。' })
      onEvent({ type: 'text', delta: '答案' })
      return { text: '答案', toolCalls: [], usage: null }
    },
  }).withConfig({})
  const r = await runner.run({
    messages: [{ role: 'user', content: 'go' }],
    runTool: async () => ({ text: '' }),
    onEvent: (e) => events.push(e),
  })
  assert.equal(r.text, '答案')
  assert.ok(events.some((e) => e.type === 'reasoning.chunk' && e.delta === '先检查依赖，'))
  assert.ok(events.some((e) => e.type === 'reasoning.chunk' && e.delta === '再跑测试。'))
  assert.ok(events.some((e) => e.type === 'text.delta' && e.delta === '答案'))
})

test('ToolScheduler: read parallel, write serial', async () => {
  let active = 0
  let maxActive = 0
  const runTool = async (_name, _args, { callId }) => {
    active++
    maxActive = Math.max(maxActive, active)
    await new Promise((r) => setTimeout(r, 15))
    active--
    return { text: 'ok:' + callId }
  }
  const scheduler = new ToolScheduler({ maxParallel: 3 })
  const calls = [
    tc('a', 'read_a'),
    tc('b', 'read_b'),
    tc('c', 'write_c'),
    tc('d', 'write_d'),
  ]
  const meta = {
    read_a: { risk: 'read', parallelSafe: true },
    read_b: { risk: 'read', parallelSafe: true },
    write_c: { risk: 'write', parallelSafe: false },
    write_d: { risk: 'write', parallelSafe: false },
  }
  const results = await scheduler.run(calls, { toolMeta: meta, runTool })
  assert.equal(results.length, 4)
  assert.equal(results.map((x) => x.text).join('|'), 'ok:a|ok:b|ok:c|ok:d')
  assert.ok(maxActive >= 2, 'read tools should run in parallel')
  assert.ok(maxActive <= 3, 'parallel cap')
})

test('AgentRunner: tool failure becomes a tool result', async () => {
  let round = 0
  const runner = new AgentRunner({
    maxSteps: 3,
    streamFn: async () => {
      round++
      if (round === 1) return { text: '', toolCalls: [tc('x', 'web_fetch', { url: 'https://x' })], usage: null }
      return { text: 'tool failed, but the turn finished.', toolCalls: [], usage: null }
    },
  }).withConfig({})
  const events = []
  const r = await runner.run({
    messages: [{ role: 'user', content: 'x' }],
    tools: [],
    runTool: async () => { throw new Error('network down') },
    onEvent: (e) => events.push(e),
  })
  assert.equal(r.text, 'tool failed, but the turn finished.')
  assert.ok(events.some((e) => e.type === 'tool.error'))
})

test('ToolScheduler: write/exec requires approval', async () => {
  let executed = 0
  const events = []
  const scheduler = new ToolScheduler()
  const results = await scheduler.run([tc('w1', 'write_file', { path: 'a.txt' })], {
    toolMeta: { write_file: { risk: 'write', parallelSafe: false } },
    runTool: async () => { executed++; return { text: 'ok' } },
    approve: async () => 'deny',
    onEvent: (e) => events.push(e),
  })
  assert.equal(executed, 0, 'denied tool must not run')
  assert.equal(results[0].denied, true)
  assert.match(results[0].text, /\u5ba1\u6279\u62d2\u7edd/)
  assert.ok(events.some((e) => e.type === 'tool.denied'))

  const ok = await scheduler.run([tc('w2', 'write_file', { path: 'a.txt' })], {
    toolMeta: { write_file: { risk: 'write', parallelSafe: false } },
    runTool: async () => { executed++; return { text: 'ok' } },
    approve: async () => 'allow_once',
  })
  assert.equal(executed, 1, 'approved tool runs once')
  assert.equal(ok[0].text, 'ok')
})

test('Local tools: manifest tools[] are callable inside project root', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-local-tools-'))
  const reg = new Registry()
  reg.scan(path.join(ROOT, 'blocks'))
  const specs = collectLocalTools(reg)
  const defs = localToolDefs(specs)
  const meta = localToolMeta(specs)
  assert.ok(defs.some((d) => d.function.name === 'read_file'))
  assert.ok(defs.some((d) => d.function.name === 'write_file'))
  assert.ok(!defs.some((d) => d.function.name.startsWith('canvas_')))
  assert.ok(!defs.some((d) => d.function.name.startsWith('heart_')))
  assert.equal(meta.write_file.risk, 'write')
  assert.equal(meta.run_node.risk, 'exec')
  try {
    fs.writeFileSync(path.join(root, 'a.txt'), 'hello', 'utf8')
    const r1 = await runLocalTool(specs, 'read_file', { path: 'a.txt' }, { root, only: '' })
    assert.match(r1.content, /hello/)
    const r2 = await runLocalTool(specs, 'write_file', { path: 'sub/b.txt', content: 'world' }, { root, only: '' })
    assert.equal(r2.path, 'sub/b.txt')
    assert.equal(fs.readFileSync(path.join(root, 'sub', 'b.txt'), 'utf8'), 'world')
    await assert.rejects(() => runLocalTool(specs, 'write_file', { path: 'empty.txt', content: '  ' }, { root, only: '' }), /content 为空/)
    await assert.rejects(() => runLocalTool(specs, 'read_file', { path: '../x' }, { root, only: '' }), /\u8d8a\u754c/)
    fs.writeFileSync(path.join(root, 'secret.txt'), 'hidden', 'utf8')
    await assert.rejects(() => runLocalTool(specs, 'read_file', { path: 'secret.txt' }, { root, only: '', deny: ['secret.txt'] }), /\u7981\u6b62/)
  } finally {
    for (const p of [path.join(root, 'secret.txt'), path.join(root, 'sub', 'b.txt'), path.join(root, 'a.txt')]) {
      if (fs.existsSync(p)) fs.unlinkSync(p)
    }
    if (fs.existsSync(path.join(root, 'sub'))) fs.rmdirSync(path.join(root, 'sub'))
    fs.rmdirSync(root)
  }
})

test('Subagent: isolated messages, result only', async () => {
  const events = []
  const seen = []
  const r = await runSubagent({ task: 'check one thing', maxSteps: 2 }, {
    settings: { models: [], model: {} },
    model: { model: 'parent' },
    tools: [],
    runTool: async () => ({ text: 'unused' }),
    onEvent: (e) => events.push(e),
    streamFn: async (_cfg, { messages }) => {
      seen.push(messages)
      return { text: 'sub result', toolCalls: [], usage: { total_tokens: 3 } }
    },
  })
  assert.equal(r.text, 'sub result')
  assert.equal(r.data.usage.total_tokens, 3)
  assert.equal(seen.length, 1)
  assert.ok(seen[0].some((m) => m.role === 'system' && /sub/i.test(m.content)))
  assert.ok(!seen[0].some((m) => String(m.content).includes('parent history')))
  assert.ok(events.some((e) => e.type === 'subagent.start'))
  assert.ok(events.some((e) => e.type === 'subagent.end' && e.ok === true))
})

test('SubagentMany: parallel tasks, merged and deduped', async () => {
  let n = 0
  const r = await runSubagentMany({ tasks: [{ task: 'first' }, { task: 'second' }] }, {
    settings: { models: [], model: {} },
    model: { model: 'parent' },
    tools: [],
    runTool: async () => ({ text: 'unused' }),
    streamFn: async () => {
      n++
      return { text: 'shared line\nresult ' + n + '\nsource https://example.com/x', toolCalls: [], usage: { total_tokens: 2 } }
    },
  })
  assert.match(r.text, /\u3010\u5b50\u4efb\u52a1 1/)
  assert.match(r.text, /\u3010\u5b50\u4efb\u52a1 2/)
  assert.equal((r.text.match(/shared line/g) || []).length, 1, 'duplicate lines removed')
  assert.match(r.text, /result 1/)
  assert.match(r.text, /result 2/)
  assert.equal(r.data.tasks, 2)
  assert.equal(r.data.ok, 2)
  assert.equal(r.data.usage.total_tokens, 4)
  assert.equal(r.data.sources.length, 1)
  assert.equal((r.text.match(/https:\/\/example.com\/x/g) || []).length, 2, 'source line once in body + once in merged list')
})

test('Preflight: protected paths blocked, destructive scripts reviewed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-preflight-'))
  try {
    assert.equal(assessTool('write_file', { path: 'a.txt' }, { root }).verdict, 'allow')
    assert.equal(assessTool('write_file', { path: 'project.md' }, { root }).verdict, 'block')
    assert.equal(assessTool('write_file', { path: '.session/x' }, { root }).verdict, 'block')
    fs.writeFileSync(path.join(root, 'safe.mjs'), "import fs from 'node:fs'\nfs.writeFileSync('out.txt','x')\n", 'utf8')
    fs.writeFileSync(path.join(root, 'del.mjs'), "import fs from 'node:fs'\nfs.rmSync('x',{recursive:true})\n", 'utf8')
    fs.writeFileSync(path.join(root, 'sys.mjs'), "import {execSync} from 'node:child_process'\nexecSync('powershell rm x')\n", 'utf8')
    assert.equal(assessTool('run_node', { script: 'safe.mjs' }, { root }).verdict, 'allow')
    assert.equal(assessTool('run_node', { script: 'del.mjs' }, { root }).verdict, 'review')
    assert.equal(assessTool('run_node', { script: 'sys.mjs' }, { root }).verdict, 'block')
    assert.equal(assessTool('run_node', { script: "import fs from 'node:fs'\nfs.rmSync('x')" }, { root }).verdict, 'review')
  } finally {
    for (const f of ['safe.mjs', 'del.mjs', 'sys.mjs']) {
      const p = path.join(root, f)
      if (fs.existsSync(p)) fs.unlinkSync(p)
    }
    fs.rmdirSync(root)
  }
})

test('Workspace tools: glob/grep/edit and commands', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-workspace-tools-'))
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true })
    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'const alpha = 1\n// beta\n', 'utf8')
    fs.writeFileSync(path.join(root, 'b.txt'), 'alpha beta\n', 'utf8')

    const g = await runWorkspaceTool('glob', { pattern: 'src/**/*.js' }, { root })
    assert.match(g.text, /src\/a\.js/)
    const s = await runWorkspaceTool('grep', { pattern: 'alpha', glob: '*.js' }, { root })
    assert.match(s.text, /src\/a\.js:1/)
    const e = await runWorkspaceTool('edit_file', { path: 'src/a.js', oldText: 'alpha', newText: 'gamma' }, { root })
    assert.equal(e.data.replacements, 1)
    assert.match(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), /gamma/)
    fs.writeFileSync(path.join(root, 'move.txt'), 'move me', 'utf8')
    const mv = await runWorkspaceTool('move_file', { from: 'move.txt', to: 'moved.txt' }, { root })
    assert.equal(mv.data.to, 'moved.txt')
    assert.equal(fs.existsSync(path.join(root, 'moved.txt')), true)
    await runWorkspaceTool('delete_file', { path: 'moved.txt' }, { root })
    assert.equal(fs.existsSync(path.join(root, 'moved.txt')), false)
    assert.equal(assessTool('delete_file', { path: 'x' }, { root }).verdict, 'review')
    assert.equal(assessTool('move_file', { from: 'a', to: 'b' }, { root }).verdict, 'allow')
    await assert.rejects(() => runWorkspaceTool('glob', { pattern: '*', path: '..' }, { root }), /越界/)

    const r = await runWorkspaceTool('run_command', { command: 'node', args: ['--version'] }, { root })
    assert.match(r.text, /^v\d+\./m)
    const npm = await runWorkspaceTool('run_command', { command: 'npm', args: ['--version'] }, { root })
    assert.match(npm.text, /exit 0/)
    assert.match(npm.text, /\d+\.\d+\.\d+/)
    await assert.rejects(() => runWorkspaceTool('run_command', { command: '', args: [] }, { root }), /命令不能为空/)

    assert.equal(assessTool('run_command', { command: 'npm', args: ['test'] }, { root }).verdict, 'review')
    assert.equal(assessTool('run_command', { command: 'rm', args: ['-rf', '.'] }, { root }).verdict, 'block')
    assert.equal(assessTool('run_command', { command: 'node', args: ['..\\x'] }, { root }).verdict, 'block')
    assert.equal(assessTool('run_command', { command: 'echo x > ..\\outside.txt' }, { root }).verdict, 'block')
    assert.equal(assessTool('run_command', { command: 'echo x > C:\\Windows\\outside.txt' }, { root }).verdict, 'block')
  } finally {
    for (const f of [path.join(root, 'src', 'a.js'), path.join(root, 'b.txt')]) {
      if (fs.existsSync(f)) fs.unlinkSync(f)
    }
    if (fs.existsSync(path.join(root, 'src'))) fs.rmdirSync(path.join(root, 'src'))
    fs.rmdirSync(root)
  }
})

test('AgentRunner: tool aliases are resolved before scheduling', async () => {
  let round = 0
  const seen = []
  const events = []
  const runner = new AgentRunner({
    maxSteps: 3,
    streamFn: async (_cfg, { messages }) => {
      round++
      if (round === 1) return { text: '', toolCalls: [tc('c1', 'run_task', { action: 'list' })], usage: null }
      assert.ok(messages.some((m) => m.role === 'tool' && m.tool_call_id === 'c1'))
      return { text: 'done', toolCalls: [], usage: null }
    },
  }).withConfig({})
  const r = await runner.run({
    messages: [{ role: 'user', content: 'go' }],
    toolAliases: { run_task: 'work_task' },
    runTool: async (name) => { seen.push(name); return { text: 'ok' } },
    onEvent: (e) => events.push(e),
  })
  assert.equal(r.text, 'done')
  assert.deepEqual(seen, ['work_task'])
  assert.ok(events.some((e) => e.type === 'tool.alias' && e.from === 'run_task' && e.to === 'work_task'))
})

test('Workspace tools: background command returns PID and can be stopped', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-background-'))
  try {
    const r = await runWorkspaceTool('run_command', {
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 5000)'],
      background: true,
    }, { root })
    assert.equal(r.data.background, true)
    assert.ok(r.data.pid > 0)
    assert.match(r.data.logPath, /^\.session\/background\//)
    const stopped = await runWorkspaceTool('stop_background', { pid: r.data.pid }, { root })
    assert.equal(stopped.data.stopped, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('AgentRunner: older tool results are compressed, recent ones kept', async () => {
  let round = 0
  const runner = new AgentRunner({
    maxSteps: 4,
    streamFn: async () => {
      round++
      if (round <= 3) return { text: '', toolCalls: [tc('t' + round, 'read_file', { path: 'a' })], usage: null }
      return { text: 'done', toolCalls: [], usage: null }
    },
  }).withConfig({})
  const r = await runner.run({
    messages: [{ role: 'user', content: 'go' }],
    tools: [],
    runTool: async () => ({ text: 'x'.repeat(2000) }),
  })
  const tools = r.history.filter((m) => m.role === 'tool')
  assert.equal(tools.length, 3)
  assert.match(tools[0].content, /\u65e7\u5de5\u5177\u7ed3\u679c\u5df2\u538b\u7f29/)
  assert.ok(tools[0].content.length < 1500)
  assert.equal(tools[2].content.length, 2000, 'recent tool result stays intact')
})