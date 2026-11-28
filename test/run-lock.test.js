import test from 'node:test'
import assert from 'node:assert/strict'
import { RunLock } from '../src/work/run-lock.js'

test('RunLock：同一时刻只允许一个 run，释放后才能再开', () => {
  const lock = new RunLock()
  assert.equal(lock.active, false)
  lock.begin({ runId: 'run-1', kind: 'chat', goalId: 'G-1' })
  assert.equal(lock.active, true)
  assert.equal(lock.runId, 'run-1')
  assert.throws(() => lock.begin({ runId: 'run-2' }), /当前正在运行/)
  assert.throws(() => lock.assertIdle('切项目'), /不能切项目/)

  assert.equal(lock.end('run-2'), false, '不能释放别人的 run')
  assert.equal(lock.active, true)
  assert.equal(lock.end('run-1'), true)
  assert.equal(lock.active, false)
  lock.begin({ runId: 'run-3' })
  assert.equal(lock.end(), true, '不带 runId 时释放当前 run')
  assert.equal(lock.active, false)
})