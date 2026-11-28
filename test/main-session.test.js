import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MainStore } from '../src/main/store.js'

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xingshu-main-'))
}

test('主会话存档：history 原样往返，坏文件当空', () => {
  const dir = tmp()
  try {
    const s = new MainStore({ root: dir })
    assert.deepEqual(s.history(), [])

    const hist = [
      { role: 'user', content: '第一句（带锚点）' },
      { role: 'assistant', content: '第一答' },
    ]
    s.saveHistory(hist)
    assert.deepEqual(s.history(), hist)

    fs.writeFileSync(s.historyFile, '{坏了', 'utf8')
    assert.deepEqual(s.history(), [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('主会话流水：只追加、按尾取、坏行跳过', () => {
  const dir = tmp()
  try {
    const s = new MainStore({ root: dir })
    s.append({ role: 'user', text: '你好', at: '2026-11-24T01:00:00.000Z' })
    s.append({ role: 'assistant', text: '在', at: '2026-11-24T01:00:01.000Z' })
    fs.appendFileSync(s.transcriptFile, '不是 JSON\n', 'utf8')
    s.append({ role: 'user', text: '第二句' })

    const all = s.transcript()
    assert.equal(all.length, 3)
    assert.equal(all[0].text, '你好')
    assert.equal(all[2].text, '第二句')

    const tail = s.transcript(2)
    assert.deepEqual(tail.map((x) => x.text), ['在', '第二句'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('主会话清空：history 与 transcript 都归零', () => {
  const dir = tmp()
  try {
    const s = new MainStore({ root: dir })
    s.saveHistory([{ role: 'user', content: 'x' }])
    s.append({ role: 'user', text: 'x' })
    s.clear()
    assert.deepEqual(s.history(), [])
    assert.deepEqual(s.transcript(), [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})