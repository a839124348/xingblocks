import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Registry } from '../src/registry.js'
import { Runtime } from '../src/runtime.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BLOCKS = path.join(ROOT, 'blocks')
const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'assembly.example.json'), 'utf8'))

test('示例拼装体通过静态校验', () => {
  const reg = new Registry()
  const s = reg.scan(BLOCKS)
  assert.ok(s.ok, s.errors.join('\n'))
  const v = reg.validateAssembly(example)
  assert.ok(v.ok, v.errors.join('\n'))
  assert.ok(reg.size() >= 5, '登记的积木应该不少于 5 块')
})

test('类型不闭合在拼装时就被拒（不是运行时才炸）', () => {
  const reg = new Registry()
  reg.scan(BLOCKS)
  const bad = {
    nodes: { t: 'trigger.cli', l: 'llm.echo' },
    links: [{ from: 't.input', to: 'l.messages' }], // text → messages
  }
  const v = reg.validateAssembly(bad)
  assert.equal(v.ok, false)
  assert.match(v.errors.join('\n'), /类型不闭合/)
})

test('未登记的积木 / 不存在的端口被拒', () => {
  const reg = new Registry()
  reg.scan(BLOCKS)
  assert.equal(reg.validateAssembly({ nodes: { x: 'nope.block' }, links: [] }).ok, false)
  const v = reg.validateAssembly({
    nodes: { t: 'trigger.cli', c: 'context.assemble' },
    links: [{ from: 't.data', to: 'c.trigger' }],
  })
  assert.equal(v.ok, false)
  assert.match(v.errors.join('\n'), /没有这个输出端口/)
})

test('成环被拒', () => {
  const reg = new Registry()
  reg.scan(BLOCKS)
  const v = reg.validateAssembly({
    nodes: { a: 'context.assemble', b: 'llm.echo' },
    links: [
      { from: 'a.messages', to: 'b.messages' },
      { from: 'b.answer', to: 'a.trigger' }, // text → text，正好闭合
    ],
  })
  assert.equal(v.ok, false)
  assert.match(v.errors.join('\n'), /成环/)
})

test('端到端：一句输入走完全链路', async () => {
  const out = []
  const rt = new Runtime({
    blocksDir: BLOCKS,
    config: { ...example.config, l: { forceMock: true }, u: { write: (s) => out.push(s) } },
    startBuiltins: false, // 测试里不挂 stdin
  })
  await rt.start(example)

  rt.bus.emit('t.input', '你好')
  await rt.flush()

  const text = out.join('')
  assert.match(text, /\[echo\] 你好/)
  assert.ok(text.endsWith('\n'), 'done 之后要换行')
  assert.match(rt.state.shared.get('last.answer'), /\[echo\] 你好/, '最终回答要单独落一份完整 answer，不能只靠流式 chunk 拼接')

  // 历史 = 本轮 user（渲染后原样）+ 助手回复
  const hist = rt.state.shared.get('history')
  assert.equal(hist.length, 2)
  assert.equal(hist[0].role, 'user')
  assert.equal(hist[0].content, '你好')
  assert.equal(hist[1].role, 'assistant')
})

test('第二轮的请求以第一轮的整条请求为前缀', async () => {
  const seen = []
  const rt = new Runtime({
    blocksDir: BLOCKS,
    config: { ...example.config, l: {}, u: { write: () => {} } },
    startBuiltins: false,
  })
  await rt.start(example)

  // 截获 llm.echo 的入参：包一层
  const node = rt.started.get('l')
  const orig = node.mod.handler
  node.mod = { ...node.mod, handler: async (messages, ctx) => { seen.push(messages); return orig(messages, ctx) } }

  rt.bus.emit('t.input', '第一句')
  await rt.flush()
  rt.bus.emit('t.input', '第二句')
  await rt.flush()

  assert.equal(seen.length, 2)
  assert.deepEqual(seen[1].slice(0, seen[0].length), seen[0], '前缀被改写了，缓存会从断点起全部失效')
})

test('handler 抛错且 err 未接线 → 落死信，不静默', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xing-'))
  const names = ['src.stub', 'boom']
  try {
    writeBlock(tmp, 'src.stub', {
      id: 'src.stub', title: '源', description: '测试用',
      ports: { in: [], out: [{ name: 'input', type: 'text' }], err: [{ name: 'error', type: 'error' }] },
    }, 'export async function handler() {}')

    writeBlock(tmp, 'boom', {
      id: 'boom', title: '故意炸', description: '测试用',
      ports: { in: [{ name: 'trigger', type: 'text', required: true }], out: [], err: [{ name: 'error', type: 'error' }] },
    }, 'export async function handler() { throw new Error("炸了") }')

    const rt = new Runtime({ blocksDir: tmp, startBuiltins: false })
    await rt.start({
      nodes: { s: 'src.stub', b: 'boom' },
      links: [{ from: 's.input', to: 'b.trigger' }],
    })
    rt.bus.emit('s.input', 'x')
    await rt.flush()

    assert.equal(rt.deadLetter.length, 1)
    assert.match(rt.deadLetter[0].error, /炸了/)
  } finally {
    // 不用 rmSync(recursive)：这台机器上 fs.cpSync/rmSync 会原生崩溃（0xC0000409）
    for (const name of names) {
      const d = path.join(tmp, name)
      for (const f of fs.readdirSync(d)) fs.unlinkSync(path.join(d, f))
      fs.rmdirSync(d)
    }
    fs.rmdirSync(tmp)
  }
})

/** 在指定目录写一块最小积木（manifest + 实现） */
function writeBlock(dir, name, manifest, code) {
  const d = path.join(dir, name)
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({
    version: '0.1.0', capabilities: [], builtin_source: { type: 'none' }, ...manifest,
  }))
  fs.writeFileSync(path.join(d, 'index.js'), code)
}