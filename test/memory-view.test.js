import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { memoryOverview, memoryChain, memorySearch, memoryHeart, memoryHeartSetEnabled, memoryRaw } from '../src/memory.js'
import { hexingHeartText } from '../src/hexing.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CORE = path.resolve(ROOT, '..', 'AI-SF-14-开源记忆系统-MVP', 'src')
const hasCore = fs.existsSync(path.join(CORE, 'store.js'))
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

function emptyData() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xingmem-'))
}

test('记忆总览：空库也能开，不报错', { skip: !hasCore }, () => {
  const data = emptyData()
  try {
    const o = memoryOverview({ hexingData: data })
    assert.equal(o.ok, true)
    assert.equal(o.store.days, 0)
    assert.equal(o.store.records, 0)
    assert.deepEqual(o.chains, [])
    assert.equal(o.draft.pending, 0)
    assert.equal(o.heart.enabled, false)
  } finally { rmTree(data) }
})

test('记忆总览：写入后原文条数/天数对得上，检索找得回来', { skip: !hasCore }, async () => {
  const data = emptyData()
  try {
    const { Store } = require(path.join(CORE, 'store.js'))
    new Store(data).append([
      { t: '2026-11-21 10:32', s: '我', c: '我叫小明，在做一个积木平台', cid: 'test', v: 1, type: 'human', origin: 'human' },
      { t: '2026-11-21 10:33', s: '星枢', c: '记住了，你叫小明', cid: 'test', v: 1, type: 'ai', origin: 'ai' },
    ])

    const o = memoryOverview({ hexingData: data })
    assert.equal(o.store.days, 1)
    assert.equal(o.store.records, 2)
    assert.equal(o.store.firstDay, '2026-11-21')

    const r = await memorySearch({ hexingData: data }, '我叫什么名字', { limit: 5 })
    assert.equal(r.ok, true)
    assert.ok(r.hits.length >= 1, '应该能翻出「小明」那条')
    assert.match(r.hits.map((h) => h.text).join(' '), /小明/)
  } finally { rmTree(data) }
})

test('记忆总览：链列表带链头状态，点开能看到节点', { skip: !hasCore }, () => {
  const data = emptyData()
  try {
    const { ChainStore } = require(path.join(CORE, 'chain.js'))
    const chains = new ChainStore(data)
    chains.create('测试链', '核星')
    chains.append('测试链', [{ text: '第一件事' }, { text: '第二件事' }, { text: '第三件事' }, { text: '第四件事' }, { text: '第五件事' }])

    const o = memoryOverview({ hexingData: data })
    assert.equal(o.chains.length, 1)
    assert.equal(o.chains[0].name, '测试链')
    assert.equal(o.chains[0].nodes, 5)
    assert.equal(o.chains[0].needHeader, true, '≥5 节且没头，应该提示补头')

    const c = memoryChain({ hexingData: data }, '测试链')
    assert.equal(c.ok, true)
    assert.equal(c.nodes.length, 5)
    assert.equal(c.nodes[4].text, '第五件事')
    assert.equal(memoryChain({ hexingData: data }, '不存在的链').ok, false)

    for (let i = 6; i <= 20; i++) chains.append('测试链', { text: '第' + i + '件事' })
    const digest = memoryChain({ hexingData: data }, '测试链', { full: false })
    assert.equal(digest.digest, true, '大链默认给头尾+中间摘要')
    assert.ok(digest.nodes.length < 20)
    assert.match(digest.nodes[0].text, /第一件事/)
    assert.match(digest.nodes.at(-1).text, /第20件事/)
  } finally { rmTree(data) }
})

test('记忆总览：日记能读，默认关', { skip: !hasCore }, () => {
  const data = emptyData()
  try {
    const { Heart } = require(path.join(CORE, 'heart.js'))
    const heart = new Heart(data)

    assert.equal(memoryHeart({ hexingData: data }).state.enabled, false)
    assert.deepEqual(memoryHeart({ hexingData: data }).entries, [])

    heart.setEnabled(true, 'user')
    const w = heart.append({ t: '2026-11-21 21:00', text: '今天把记忆总览做完了' })
    assert.equal(w.ok, true, JSON.stringify(w))

    const h = memoryHeart({ hexingData: data }, { date: '2026-11-21' })
    assert.equal(h.state.enabled, true)
    assert.equal(h.entries.length, 1)
    assert.match(h.entries[0].text, /记忆总览/)
    assert.equal(h.days[0].date, '2026-11-21')
  } finally { rmTree(data) }
})

test('日记开关：用户打开后写入生效，关掉后拒绝；开时进资料，关时不进', { skip: !hasCore }, () => {
  const data = emptyData()
  try {
    const { Heart } = require(path.join(CORE, 'heart.js'))
    const heart = new Heart(data)

    // 关着：资料里没有，写入被拒
    assert.equal(hexingHeartText({ hexingData: data }, { maxChars: 500 }), '')
    assert.equal(heart.append({ text: '关着也想写' }).ok, false)

    // 用户打开
    const on = memoryHeartSetEnabled({ hexingData: data }, true, 'user')
    assert.equal(on.ok, true, JSON.stringify(on))
    assert.equal(on.enabled, true)
    assert.equal(heart.append({ text: '今天开了日记，想记一下' }).ok, true)

    // 开着：读得到，也进当天资料
    assert.equal(memoryHeart({ hexingData: data }).entries.length, 1)
    assert.match(hexingHeartText({ hexingData: data }, { maxChars: 500 }), /开了日记/)

    // 用户关掉：写入重新被拒，资料不再带
    const off = memoryHeartSetEnabled({ hexingData: data }, false, 'user')
    assert.equal(off.enabled, false)
    assert.equal(heart.append({ text: '关了还想写' }).ok, false)
    assert.equal(hexingHeartText({ hexingData: data }, { maxChars: 500 }), '')
  } finally { rmTree(data) }
})

test('记忆总览：从链节点找原文，按同分钟 + 文本重合', { skip: !hasCore }, () => {
  const data = emptyData()
  try {
    const { Store } = require(path.join(CORE, 'store.js'))
    new Store(data).append([
      { t: '2026-11-21 10:32', s: '我', c: '我叫小明，在做一个积木平台', cid: 'test', v: 1, type: 'human', origin: 'human' },
      { t: '2026-11-21 12:00', s: '我', c: '中午吃了面', cid: 'test', v: 1, type: 'human', origin: 'human' },
    ])

    const r = memoryRaw({ hexingData: data }, { t: '2026-11-21 10:32', q: '我叫小明' })
    assert.equal(r.ok, true)
    assert.ok(r.hits.length >= 1)
    assert.match(r.hits[0].text, /小明/)
    assert.ok(r.hits[0].id, '原文要带 id')
  } finally { rmTree(data) }
})