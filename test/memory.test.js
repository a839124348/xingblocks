import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Runtime } from '../src/runtime.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BLOCKS = path.join(ROOT, 'blocks')

function assembly(store, out) {
  return {
    nodes: {
      t: { block: 'trigger.cli' },
      mem: { block: 'memory.long' },
      c: { block: 'context.assemble' },
      l: { block: 'llm.echo' },
      u: { block: 'ui.console' },
    },
    links: [
      { from: 't.input', to: 'c.trigger' },
      { from: 'mem.recall', to: 'c.memory', pull: true },
      { from: 'c.messages', to: 'l.messages' },
      { from: 'l.chunk', to: 'u.display' },
      { from: 'l.answer', to: 'mem.answer', deferred: true },
    ],
    config: {
      c: { system_prompt: '你是星绪。' },
      mem: { store, topK: 3, maxChars: 800 },
      u: { write: (s) => out.push(s) },
    },
  }
}

test('长期记忆：一块积木，两个时机', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-e2e-'))
  const store = path.join(tmp, 'mem.jsonl')
  const out = []

  try {
    const rt = new Runtime({ blocksDir: BLOCKS, config: {}, startBuiltins: false, log: () => {} })
    await rt.start(assembly(store, out))

    // 第一轮：库是空的 → 没资料；回答完 → 写一条
    rt.bus.emit('t.input', '我喜欢蓝色')
    await rt.flush()
    assert.match(out.join(''), /我喜欢蓝色/)
    assert.equal(fs.readFileSync(store, 'utf8').trim().split('\n').length, 1, '第一轮存档一条')

    // 第二轮：应该把第一轮捞出来，贴在本轮输入前面
    let cMsgs = null
    rt.onEvent = (e) => {
      if (e.type === 'node' && e.phase === 'end' && e.alias === 'c') {
        cMsgs = e.outputs.find((o) => o.port === 'messages')?.value
      }
    }
    out.length = 0
    rt.bus.emit('t.input', '我喜欢什么颜色')
    await rt.flush()
    rt.onEvent = null

    assert.ok(cMsgs, '要拿到拼装产物')
    const last = String(cMsgs.at(-1).content)
    assert.match(last, /【背景资料】/, '第二轮要带资料')
    assert.match(last, /蓝色/, '资料里要有第一轮的内容')
    assert.match(last, /资料结束】[\s\S]*我喜欢什么颜色$/, '资料在前，原句在最后')
    assert.ok(!out.join('').includes('【背景资料】'), '假模型不该把资料念回去')
    assert.equal(fs.readFileSync(store, 'utf8').trim().split('\n').length, 2, '第二轮再存一条')

    // 只追加：第一行没被改写
    const first = JSON.parse(fs.readFileSync(store, 'utf8').trim().split('\n')[0])
    assert.match(first.text, /我喜欢蓝色/)
  } finally {
    if (fs.existsSync(store)) fs.unlinkSync(store)
    fs.rmdirSync(tmp)
  }
})

test('没记忆时一切照旧：只有本轮，没有背景资料', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-none-'))
  const store = path.join(tmp, 'mem.jsonl')
  const out = []
  try {
    const rt = new Runtime({ blocksDir: BLOCKS, config: {}, startBuiltins: false, log: () => {} })
    await rt.start(assembly(store, out))
    let cMsgs = null
    rt.onEvent = (e) => {
      if (e.type === 'node' && e.phase === 'end' && e.alias === 'c') {
        cMsgs = e.outputs.find((o) => o.port === 'messages')?.value
      }
    }
    rt.bus.emit('t.input', '随便说一句')
    await rt.flush()
    rt.onEvent = null

    const last = String(cMsgs.at(-1).content)
    assert.equal(last, '随便说一句', '空库时不该出现资料块')
  } finally {
    if (fs.existsSync(store)) fs.unlinkSync(store)
    fs.rmdirSync(tmp)
  }
})