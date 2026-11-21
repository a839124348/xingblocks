import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { run } from './index.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const CORE = path.resolve(ROOT, '..', 'AI-SF-14-开源记忆系统-MVP', 'src')
if (!fs.existsSync(path.join(CORE, 'heart.js'))) {
  console.log('memory.heart selftest ⏭  跳过：本机没有开源核星内核（HEXING_CORE 可指定）')
  process.exit(0)
}

const require = createRequire(import.meta.url)
const { Heart } = require(path.join(CORE, 'heart.js'))

function rmTree(dir) {
  if (!fs.existsSync(dir)) return
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    if (fs.statSync(p).isDirectory()) rmTree(p)
    else fs.unlinkSync(p)
  }
  fs.rmdirSync(dir)
}

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-heart-'))
const ctx = { config: { hexingData: data } }

try {
  // 1) 默认关：状态对，写入被拒
  const st = await run({ __op: 'state' }, ctx)
  assert.equal(st.ok, true, JSON.stringify(st))
  assert.equal(st.enabled, false)
  assert.match((await run({ __op: 'write', text: '今天很好' }, ctx)).error, /没开/)

  // 2) 用户打开（模拟记忆页的开关，不是模型）
  const heart = new Heart(data)
  assert.equal(heart.setEnabled(true, 'user').ok, true)

  // 3) 写一条，回看得到
  const w = await run({ __op: 'write', text: '今天把日记接进了星枢，心里踏实了一点' }, ctx)
  assert.equal(w.ok, true, JSON.stringify(w))
  assert.equal(w.kept, 1)

  const rd = await run({ __op: 'read' }, ctx)
  assert.equal(rd.count, 1, JSON.stringify(rd))
  assert.match(rd.entries[0].text, /踏实/)

  // 4) 搜得到；超长拒写
  const s = await run({ __op: 'search', q: '日记' }, ctx)
  assert.ok(s.hits.length >= 1, JSON.stringify(s))
  const long = await run({ __op: 'write', text: '长'.repeat(151) }, ctx)
  assert.match(long.error, /150/)

  // 5) 重复写不落两条
  await run({ __op: 'write', text: '今天把日记接进了星枢，心里踏实了一点' }, ctx)
  assert.equal((await run({ __op: 'read' }, ctx)).count, 1)

  console.log('memory.heart selftest ✅')
} finally {
  rmTree(data)
}