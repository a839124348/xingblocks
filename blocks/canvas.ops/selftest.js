// 自测试剂：在临时目录里跑一遍"看 → 加 → 连 → 校验 → 删"
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { run } from './index.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-ops-'))
const blocksDir = fileURLToPath(new URL('../../blocks', import.meta.url))
const canvasPath = path.join(root, 'canvas.json')

const empty = {
  version: '0.2',
  nodes: {
    n1: { block: 'trigger.cli', at: [60, 120] },
    n2: { block: 'context.assemble', at: [260, 120] },
  },
  links: [],
  view: { x: 0, y: 0, k: 1 },
}
fs.writeFileSync(canvasPath, JSON.stringify(empty), 'utf8')

const ctx = { config: { canvasPath, blocksDir } }
const call = (args) => run(args, ctx)

try {
  const d = await call({ __op: 'describe' })
  assert.equal(d.ok, true)
  assert.match(d.message, /n1 = trigger\.cli/)
  assert.match(d.message, /待命|状态/)

  const c1 = await call({ __op: 'connect', from: 'n1.input', to: 'n2.trigger' })
  assert.equal(c1.ok, true, JSON.stringify(c1))

  const c2 = await call({ __op: 'connect', from: 'n1.input', to: 'n2.manual' })
  assert.equal(c2.ok, true)

  // 类型不闭合：text → messages
  const bad = await call({ __op: 'connect', from: 'n1.input', to: 'n3.messages' })
  assert.equal(bad.ok, false)

  const add = await call({ __op: 'add_node', block: 'llm.echo' })
  assert.equal(add.ok, true)
  assert.equal(add.alias, 'n3')

  const link2 = await call({ __op: 'connect', from: 'n2.messages', to: 'n3.messages' })
  assert.equal(link2.ok, true)

  const check = await call({ __op: 'check' })
  assert.equal(check.ok, true)

  const del = await call({ __op: 'remove_node', alias: 'n3' })
  assert.equal(del.ok, true)

  const after = JSON.parse(fs.readFileSync(canvasPath, 'utf8'))
  assert.deepEqual(after.nodes.n3, undefined)
  assert.equal(after.links.length, 2, '删节点要连带删线')

  console.log('canvas.ops selftest ✅')
} finally {
  fs.unlinkSync(canvasPath)
  fs.rmdirSync(root)
}