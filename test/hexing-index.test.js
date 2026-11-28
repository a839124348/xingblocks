import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { hexingIndex } from '../src/hexing.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CORE = path.resolve(ROOT, '..', 'AI-SF-14-开源记忆系统-MVP', 'src')
const hasCore = fs.existsSync(path.join(CORE, 'chain.js'))
const require = createRequire(import.meta.url)

function rmTree(dir) {
  if (!fs.existsSync(dir)) return
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    if (fs.statSync(p).isDirectory()) rmTree(p)
    else fs.unlinkSync(p)
  }
  fs.rmdirSync(dir)
}

test('索引：空库返回空', { skip: !hasCore }, () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-empty-'))
  try {
    assert.deepEqual(hexingIndex({ hexingData: data }), [])
  } finally { rmTree(data) }
})

test('索引：空链多时压成一行并截断', { skip: !hasCore }, () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-empty-many-'))
  try {
    const { ChainStore } = require(path.join(CORE, 'chain.js'))
    const chains = new ChainStore(data)
    for (let i = 1; i <= 7; i++) chains.create('空链' + i, '核星')
    const rows = hexingIndex({ hexingData: data })
    assert.equal(rows.length, 1)
    assert.match(rows[0].state, /空链（7）/)
    assert.match(rows[0].state, /等 2 条/)
  } finally { rmTree(data) }
})

test('索引：有链时一行一条，只放状态不放事实', { skip: !hasCore }, () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-chains-'))
  try {
    const { ChainStore } = require(path.join(CORE, 'chain.js'))
    const chains = new ChainStore(data)
    chains.create('测试链', '核星')
    chains.append('测试链', { text: '第一件事', at: '2026-11-21 10:00', who: 'ai' })
    chains.create('空链A', '核星')
    chains.create('空链B', '核星')

    const rows = hexingIndex({ hexingData: data })
    assert.equal(rows.length, 2, JSON.stringify(rows))
    assert.equal(rows[0].id, '测试链')
    assert.match(rows[0].state, /节/)
    assert.ok(!/第一件事/.test(rows[0].state), '索引不该塞事实')
    assert.equal(rows[1].id, '空链')
    assert.match(rows[1].state, /空链A/)
    assert.match(rows[1].state, /空链B/)
  } finally { rmTree(data) }
})