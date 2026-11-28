import test from 'node:test'
import assert from 'node:assert/strict'
import { SLOTS, DEFAULT_SLOT_MANIFEST, validateSlotManifest, resolveSlotOrder, renderSlotValues } from '../src/assembler.js'
import { currentDoc } from '../src/work/project.js'
import { newGoal, startGoal, completeGoal } from '../src/work/goals.js'
import { registerSettler, settle, validateSettlement, listSettlers } from '../src/work/settle.js'

function doneState() {
  let s = currentDoc({ projectId: 'P-1', sessionId: 's-1' })
  s = startGoal(s, newGoal({ id: 'G-1', title: '目标一' }))
  s = completeGoal(s, 'G-1', 'done')
  return s
}

test('槽位：默认 manifest 通过，顺序等于六槽位', () => {
  const v = validateSlotManifest(DEFAULT_SLOT_MANIFEST)
  assert.equal(v.ok, true, v.errors.join('；'))
  assert.deepEqual(resolveSlotOrder(DEFAULT_SLOT_MANIFEST).order, SLOTS)
})

test('槽位：可以加自定义槽位，按 after 链排序', () => {
  const custom = [
    { id: 'persona', anchor: 'first', stability: 'static' },
    { id: 'manual', after: 'persona', stability: 'rare' },
    { id: 'index', after: 'manual', stability: 'session' },
    { id: 'history', after: 'index', stability: 'append' },
    { id: 'tool_state', after: 'history', stability: 'turn' },
    { id: 'material', after: 'tool_state', stability: 'turn' },
    { id: 'input', anchor: 'last', stability: 'turn' },
  ]
  const v = validateSlotManifest(custom)
  assert.equal(v.ok, true, v.errors.join('；'))
  assert.deepEqual(resolveSlotOrder(custom).order, ['persona', 'manual', 'index', 'history', 'tool_state', 'material', 'input'])

  const rendered = renderSlotValues(custom, { persona: 'P', history: 'H', tool_state: 'T', input: 'I' })
  assert.deepEqual(rendered.map((x) => x.id), ['persona', 'history', 'tool_state', 'input'])
})

test('槽位：高频槽位插到稳定槽位前面会被拒', () => {
  const bad = [
    { id: 'persona', anchor: 'first', stability: 'static' },
    { id: 'tool_state', after: 'persona', stability: 'turn' },
    { id: 'manual', after: 'tool_state', stability: 'rare' },
    { id: 'index', after: 'manual', stability: 'session' },
    { id: 'history', after: 'index', stability: 'append' },
    { id: 'material', after: 'history', stability: 'turn' },
    { id: 'input', anchor: 'last', stability: 'turn' },
  ]
  const v = validateSlotManifest(bad)
  assert.equal(v.ok, false)
  assert.ok(v.errors.some((e) => e.includes('槽位顺序不对')))
})

test('槽位：缺 history 会被拒', () => {
  const bad = [
    { id: 'persona', anchor: 'first', stability: 'static' },
    { id: 'manual', after: 'persona', stability: 'rare' },
    { id: 'input', anchor: 'last', stability: 'turn' },
  ]
  const v = validateSlotManifest(bad)
  assert.equal(v.ok, false)
  assert.ok(v.errors.some((e) => e.includes('history')))
})

test('结算：默认结算器一目标一节点', () => {
  const s = doneState()
  const pkg = settle({ state: s, completedGoals: ['G-1'], checkpointId: 'C-001' })
  assert.equal(pkg.chainNodes.length, 1)
  assert.equal(pkg.chainNodes[0].goalId, 'G-1')
  assert.equal(pkg.chainNodes[0].goal, '目标一')
  assert.match(pkg.summary, /目标一/)
  assert.equal(validateSettlement(pkg).ok, true)
})

test('结算：可以换结算器，宿主不写死策略', () => {
  registerSettler('marker', ({ completedGoals, checkpointId }) => ({
    checkpointId,
    completedGoals,
    chainNodes: completedGoals.map((id) => ({
      goalId: id, goal: '自定义', outcome: 'done',
      decisions: [], artifacts: [], rawIds: [], status: 'active',
    })),
    rulesDelta: { add: [], replace: [], retire: [] },
    archivePatch: '',
    summary: 'marker-settler',
    evidence: [],
  }))
  assert.ok(listSettlers().includes('marker'))

  const s = doneState()
  const pkg = settle({ state: s, completedGoals: ['G-1'], checkpointId: 'C-002' }, { settler: 'marker' })
  assert.equal(pkg.summary, 'marker-settler')
})

test('结算：完成目标没有链节点会被拒；决策缺 why 会被拒', () => {
  registerSettler('bad-coverage', ({ checkpointId }) => ({
    checkpointId, completedGoals: ['G-1'], chainNodes: [],
    rulesDelta: { add: [], replace: [], retire: [] },
    archivePatch: '', summary: '', evidence: [],
  }))
  const s = doneState()
  assert.throws(() => settle({ state: s, completedGoals: ['G-1'], checkpointId: 'C-003' }, { settler: 'bad-coverage' }), /没有链节点/)

  const pkg = {
    checkpointId: 'C-004',
    completedGoals: ['G-1'],
    chainNodes: [{
      goalId: 'G-1', goal: '目标一', outcome: 'done',
      decisions: [{ d: '选了 B' }],
      artifacts: [], rawIds: [], status: 'active',
    }],
    rulesDelta: { add: [], replace: [], retire: [] },
    archivePatch: '', summary: '', evidence: [],
  }
  const v = validateSettlement(pkg)
  assert.equal(v.ok, false)
  assert.ok(v.errors.some((e) => e.includes('缺 why')))
})