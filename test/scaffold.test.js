import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createBlockScaffold } from '../src/scaffold.js'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'scaffold-'))
}
function clean(dir) {
  // 不用 rmSync(recursive)：这台机器上会原生崩溃（0xC0000409）
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    if (fs.statSync(p).isDirectory()) {
      for (const f of fs.readdirSync(p)) fs.unlinkSync(path.join(p, f))
      fs.rmdirSync(p)
    } else fs.unlinkSync(p)
  }
  fs.rmdirSync(dir)
}

const good = {
  id: 'demo.scaffold',
  title: '骨架测试',
  description: '只用来验证创建流程',
  ports: { in: [{ name: 'trigger', type: 'text', required: true }], out: [{ name: 'result', type: 'json' }] },
}

test('创建骨架：三个文件都落盘，manifest 带端口', () => {
  const dir = tmpDir()
  try {
    const r = createBlockScaffold(dir, good)
    assert.equal(r.ok, true)
    for (const f of ['manifest.json', 'index.js', 'selftest.js']) {
      assert.ok(fs.existsSync(path.join(dir, 'demo.scaffold', f)), '缺 ' + f)
    }
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'demo.scaffold', 'manifest.json'), 'utf8'))
    assert.equal(m.ports.in[0].type, 'text')
    assert.equal(m.ports.out[0].type, 'json')
    assert.ok(m.ports.err.length, 'err 端口是送的，不填也有')
    assert.ok(m.description)
  } finally { clean(dir) }
})

test('没有说明就不许建（AI 靠它认识积木）', () => {
  const dir = tmpDir()
  try {
    const r = createBlockScaffold(dir, { ...good, description: '' })
    assert.equal(r.ok, false)
    assert.match(r.errors.join(), /缺说明/)
  } finally { clean(dir) }
})

test('id 不合法、类型不合法、没有出口，都拒', () => {
  const dir = tmpDir()
  try {
    assert.match(createBlockScaffold(dir, { ...good, id: 'Bad ID' }).errors.join(), /id/)
    assert.match(createBlockScaffold(dir, { ...good, ports: { out: [{ name: 'o', type: 'nope' }] } }).errors.join(), /类型不合法/)
    assert.match(createBlockScaffold(dir, { ...good, ports: { out: [] } }).errors.join(), /至少要有 1 个出口/)
  } finally { clean(dir) }
})

test('同名积木不覆盖', () => {
  const dir = tmpDir()
  try {
    assert.equal(createBlockScaffold(dir, good).ok, true)
    const r = createBlockScaffold(dir, good)
    assert.equal(r.ok, false)
    assert.match(r.errors.join(), /已存在/)
  } finally { clean(dir) }
})

test('骨架的自测是失败的——这是设计，不是 bug', () => {
  const dir = tmpDir()
  try {
    createBlockScaffold(dir, good)
    const idx = fs.readFileSync(path.join(dir, 'demo.scaffold', 'index.js'), 'utf8')
    assert.match(idx, /还没实现/)
    const st = fs.readFileSync(path.join(dir, 'demo.scaffold', 'selftest.js'), 'utf8')
    assert.match(st, /assert\.equal\(notImplemented, false/)
  } finally { clean(dir) }
})