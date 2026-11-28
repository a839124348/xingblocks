import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { hexingRecall, hexingRemember } from '../src/hexing.js'
import { runChainSearch, runMemoryRecall } from '../src/agent/memory-tools.js'

const require = createRequire(import.meta.url)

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

test('链网检索工具：找得到链节点和原文引用', { skip: !hasCore }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'hexing-chain-'))
  const cfg = { hexingData: data, hexingCore: CORE }
  try {
    const { ChainStore } = require(path.join(CORE, 'chain.js'))
    const store = new ChainStore(data)
    store.create('项目', '核星')
    store.append('项目', {
      t: '2026-11-26 10:00',
      type: 'event',
      text: '输入法一期：词表和域内排序已落地',
      refs: ['t-1', 't-2'],
      projectDir: 'D:/项目/示例',
    })
    const r = await runChainSearch({ query: '输入法', limit: 3 }, { cfg })
    assert.match(r.text, /输入法一期/)
    assert.match(r.text, /原文引用 2/)
    assert.equal(r.data.count, 1)
    assert.deepEqual(r.data.results[0].refs, ['t-1', 't-2'])
  } finally {
    rmTree(data)
  }
})

test('memory_recall：按顺序取回连续旧对话', { skip: !hasCore }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'hexing-recall-'))
  const cfg = { hexingData: data, hexingCore: CORE, sessionId: 'xingshu' }
  try {
    hexingRemember(cfg, { user: '第一句', answer: '第一答' })
    hexingRemember(cfg, { user: '第二句', answer: '第二答' })
    const r = await runMemoryRecall({ mode: 'tail', limit: 5000 }, { cfg })
    assert.match(r.text, /第一句/)
    assert.match(r.text, /第二句/)
    assert.equal(r.data.count, 4)
    assert.equal(r.data.mode, 'tail')
  } finally {
    rmTree(data)
  }
})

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