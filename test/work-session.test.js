import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { appendTurn, readTurns, writeCheckpoint, listCheckpoints, loadCheckpoint } from '../src/work/session.js'

function rmTree(dir) {
  if (!fs.existsSync(dir)) return
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    if (fs.statSync(p).isDirectory()) rmTree(p)
    else fs.unlinkSync(p)
  }
  fs.rmdirSync(dir)
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xingsess-'))
}

test('会话流水：只追加、能读尾、坏行跳过', () => {
  const dir = tmpDir()
  const file = path.join(dir, 'transcript.jsonl')
  try {
    const a = appendTurn(file, { role: 'user', content: '你好' })
    appendTurn(file, { role: 'assistant', content: '在' })
    appendTurn(file, { role: 'tool', content: '{"ok":true}', kind: 'tool' })
    assert.ok(a.id.startsWith('t-'))

    const all = readTurns(file)
    assert.equal(all.turns.length, 3)
    assert.equal(all.bad, 0)
    assert.equal(all.turns[2].kind, 'tool')

    const tail = readTurns(file, { tail: 2 })
    assert.equal(tail.turns.length, 2)
    assert.equal(tail.turns[0].role, 'assistant')

    fs.appendFileSync(file, '{坏行\n', 'utf8')
    const withBad = readTurns(file)
    assert.equal(withBad.turns.length, 3)
    assert.equal(withBad.bad, 1)
  } finally { rmTree(dir) }
})

test('会话流水：非法 role 和空内容被拒', () => {
  const dir = tmpDir()
  const file = path.join(dir, 'transcript.jsonl')
  try {
    assert.throws(() => appendTurn(file, { role: 'robot', content: 'x' }), /role/)
    assert.throws(() => appendTurn(file, { role: 'user', content: '  ' }), /content/)
  } finally { rmTree(dir) }
})

test('检查点：写、列、读，坏 id 被拒', () => {
  const dir = tmpDir()
  try {
    const c = writeCheckpoint(dir, {
      checkpointId: 'C-001',
      projectId: 'P-1',
      sessionId: 's-1',
      completedGoals: ['G-1'],
      summary: '做完了第一版',
      rulesDelta: { add: [{ id: 'R-001' }], replace: [], retire: [] },
    })
    assert.equal(c.ok, true)
    assert.ok(fs.existsSync(c.file))

    const list = listCheckpoints(dir)
    assert.equal(list.length, 1)
    assert.equal(list[0].checkpointId, 'C-001')
    assert.match(list[0].rulesChanges, /\+1/)

    const loaded = loadCheckpoint(dir, 'C-001')
    assert.deepEqual(loaded.completedGoals, ['G-1'])
    assert.match(loaded.summary, /第一版/)

    assert.throws(() => writeCheckpoint(dir, { checkpointId: 'bad id' }), /checkpointId/)
  } finally { rmTree(dir) }
})