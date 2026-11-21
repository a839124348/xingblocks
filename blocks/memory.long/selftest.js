import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { recall, handler } from './index.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-long-'))
const store = path.join(dir, 'mem.jsonl')

const shared = new Map()
const ctx = {
  config: { store, topK: 3, maxChars: 600 },
  state: { shared: { get: (k) => shared.get(k), set: (k, v) => shared.set(k, v) } },
  emit: () => {},
  fail: (e) => { throw e },
}

try {
  // 空库：取不到资料（local 后端，recall 现在是 async）
  assert.equal(await recall('我喜欢蓝色', { store }, ctx), '')

  // 回答到了：写，并把刚才的提问配上
  await handler('记住了', ctx)
  const line = JSON.parse(fs.readFileSync(store, 'utf8').trim())
  assert.match(line.text, /\[我\] 我喜欢蓝色/)
  assert.match(line.text, /\[它\] 记住了/)

  // 再取：能翻出来
  assert.match(await recall('我喜欢什么颜色', { store }, ctx), /蓝色/)

  console.log('memory.long selftest ✅')
} finally {
  if (fs.existsSync(store)) fs.unlinkSync(store)
  fs.rmdirSync(dir)
}