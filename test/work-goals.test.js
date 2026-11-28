import test from 'node:test'
import assert from 'node:assert/strict'
import { currentDoc } from '../src/work/project.js'
import { newGoal, startGoal, pauseGoal, resumeGoal, completeGoal, changeGoal, addSubGoal, completeSubGoal, validateState, summary } from '../src/work/goals.js'

function base() {
  return currentDoc({ projectId: 'P-1', sessionId: 's-1' })
}

test('目标栈：开始第二个目标，第一个自动暂停', () => {
  let s = base()
  s = startGoal(s, newGoal({ id: 'G-1', title: '目标一' }))
  assert.equal(s.current.id, 'G-1')

  s = startGoal(s, newGoal({ id: 'G-2', title: '目标二' }), { reason: '插一个调查' })
  assert.equal(s.current.id, 'G-2')
  assert.equal(s.paused.length, 1)
  assert.equal(s.paused[0].id, 'G-1')
  assert.equal(s.paused[0].status, 'paused')
  assert.match(s.paused[0].pauseReason, /调查/)

  s = resumeGoal(s, 'G-1')
  assert.equal(s.current.id, 'G-1')
  assert.equal(s.paused[0].id, 'G-2')
  assert.equal(validateState(s).ok, true)
})

test('目标栈：完成、放弃、目标变更都留历史', () => {
  let s = base()
  s = startGoal(s, newGoal({ id: 'G-1', title: '目标一' }))
  s = completeGoal(s, 'G-1', 'done')
  assert.equal(s.current, null)
  assert.equal(s.done.length, 1)
  assert.equal(s.done[0].outcome, 'done')

  s = startGoal(s, newGoal({ id: 'G-2', title: '目标二' }))
  s = changeGoal(s, newGoal({ id: 'G-3', title: '目标三' }), '需求变了')
  assert.equal(s.current.id, 'G-3')
  const old = s.done.find((g) => g.id === 'G-2')
  assert.equal(old.outcome, 'abandoned')
  assert.match(old.changeReason, /需求变了/)
  assert.ok(s.history.some((h) => h.type === 'changed'))
})

test('目标栈：子目标独立完成，current 不压', () => {
  let s = base()
  s = startGoal(s, newGoal({ id: 'G-1', title: '大目标' }))
  s = addSubGoal(s, { title: '子目标一', doneWhen: ['测试过'] })
  const subId = s.current.subGoals[0].id
  s = completeSubGoal(s, subId)
  assert.equal(s.current.id, 'G-1')
  assert.equal(s.current.subGoals[0].status, 'done')
  assert.equal(validateState(s).ok, true)
})

test('目标栈：id 重复和非法状态会被校验拦住', () => {
  let s = base()
  s = startGoal(s, newGoal({ id: 'G-1', title: '目标一' }))
  assert.throws(() => startGoal(s, newGoal({ id: 'G-1', title: '重复' })), /id 重复/)

  const bad = JSON.parse(JSON.stringify(s))
  bad.paused.push({ id: 'G-9', title: '坏目标', scope: 'project', status: 'active' })
  const v = validateState(bad)
  assert.equal(v.ok, false)
  assert.ok(v.errors.some((e) => e.includes('paused 里的目标状态')))
})

test('目标栈：summary 给 UI 用', () => {
  let s = base()
  s = startGoal(s, newGoal({ id: 'G-1', title: '大目标', doneWhen: ['能跑'] }))
  s = addSubGoal(s, { title: '子目标一' })
  s = startGoal(s, newGoal({ id: 'G-2', title: '临时调查', scope: 'ad-hoc' }))
  const sum = summary(s)
  assert.equal(sum.current.id, 'G-2')
  assert.equal(sum.current.scope, 'ad-hoc')
  assert.equal(sum.paused.length, 1)
  assert.equal(sum.paused[0].id, 'G-1')
})