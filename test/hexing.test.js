import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { hexingRecall, hexingRemember } from '../src/hexing.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CORE = path.resolve(ROOT, '..', 'AI-SF-14-开源记忆系统-MVP', 'src')
const hasCore = fs.existsSync(path.join(CORE, 'store.js'))

function rmTree(dir) {
  if (!fs.existsSync(dir)) return
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    if (fs.statSync(p).isDirectory()) rmTree(p)
    else fs.unlinkSync(p)
  }
  fs.rmdirSync(dir)
}

test('开源核星后端：空库查不到，写入后查得到', { skip: !hasCore }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'hexing-'))
  const cfg = { hexingData: data }
  try {
    const before = await hexingRecall(cfg, '小明', { limit: 3 })
    assert.equal(before.hits.length, 0, '空库不该有结果')

    const w = hexingRemember(cfg, { user: '我叫小明，记住这个名字', answer: '记住了' })
    assert.equal(w.ok, true, JSON.stringify(w))
    assert.equal(w.added, 2)

    const after = await hexingRecall(cfg, '我叫什么名字', { limit: 3 })
    assert.ok(after.hits.length >= 1, '应该能翻出来')
    assert.match(after.hits.map((h) => h.text).join(' '), /小明/)
  } finally {
    rmTree(data)
  }
})