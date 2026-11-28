import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { WorkService } from '../src/work/service.js'
import { WORK_TASK_TOOL, runWorkTaskTool } from '../src/work/task-tool.js'
import {
  WORK_GOAL_TOOL, WORK_DECISION_TOOL, WORK_RULE_TOOL,
  runWorkGoalTool, runWorkDecisionTool, runWorkRuleTool,
} from '../src/work/plan-tools.js'

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xingshu-plan-'))
}

function rmTree(dir) {
  if (!fs.existsSync(dir)) return
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    if (fs.statSync(p).isDirectory()) rmTree(p)
    else fs.unlinkSync(p)
  }
  fs.rmdirSync(dir)
}

test('对话管理：work_task 完成任务必须有 evidence', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    svc.create(path.join(root, 'TaskEvidence'), { id: 'TE-1', title: '任务证据' })
    runWorkGoalTool({ action: 'start', title: '做任务' }, { service: svc })
    const added = runWorkTaskTool({ action: 'add', title: '写测试' }, { service: svc })
    const id = added.data.task.id
    assert.throws(() => runWorkTaskTool({ action: 'complete', id }, { service: svc }), /evidence/)
    assert.throws(() => runWorkTaskTool({ action: 'complete', id, evidence: ['完成'] }, { service: svc }), /太笼统/)
    assert.throws(() => runWorkTaskTool({ action: 'complete', id, evidence: ['未解决：禁删规则阻挡'] }, { service: svc }), /未解决项/)
    runWorkTaskTool({ action: 'complete', id, evidence: ['npm test 通过'] }, { service: svc })
    assert.equal(svc.state().tasks.find((t) => t.id === id).status, 'done')
  } finally { rmTree(root) }
})

test('对话管理：evidence 带未解决项的假完成任务可审计重开', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    svc.create(path.join(root, 'TaskAudit'), { id: 'TA-1', title: '任务审计' })
    runWorkGoalTool({ action: 'start', title: '做任务' }, { service: svc })
    const added = runWorkTaskTool({ action: 'add', title: '清理档案' }, { service: svc })
    const id = added.data.task.id
    // 模拟旧版本留下的假完成：证据自己写着未解决。
    svc.task('status', { id, status: 'done', evidence: ['残留重复标题未解决，禁删规则阻挡'] })
    const r = runWorkTaskTool({ action: 'audit' }, { service: svc })
    assert.match(r.text, /已重新打开 1 个/)
    assert.equal(svc.state().tasks.find((t) => t.id === id).status, 'todo')
    assert.match(svc.state().tasks.find((t) => t.id === id).nextAction, /list_sections/)
  } finally { rmTree(root) }
})
test('对话管理：work_goal 可以开始目标、加子目标、暂停和恢复', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    svc.create(path.join(root, 'Plan'), { id: 'P-PLAN', title: '计划' })
    assert.equal(svc.state().goals.current, null)

    const started = runWorkGoalTool({
      action: 'start',
      title: '做输入法',
      doneWhen: ['能打字'],
      nonGoals: ['不做皮肤'],
    }, { service: svc })
    assert.match(started.text, /已开始目标/)
    const goal = svc.state().goals.current
    assert.equal(goal.title, '做输入法')
    assert.deepEqual(goal.doneWhen, ['能打字'])

    runWorkGoalTool({ action: 'subgoal_add', title: '先做词库', doneWhen: ['有基础词'] }, { service: svc })
    const sub = svc.state().goals.subGoals.find((s) => s.title === '先做词库')
    assert.ok(sub)
    runWorkGoalTool({ action: 'subgoal_done', id: sub.id }, { service: svc })
    assert.equal(svc.state().goals.subGoals.find((s) => s.id === sub.id).status, 'done')

    runWorkGoalTool({ action: 'pause', reason: '先停一下' }, { service: svc })
    assert.equal(svc.state().goals.current, null)
    assert.ok(svc.state().goals.paused.some((g) => g.id === goal.id))
    runWorkGoalTool({ action: 'resume', id: goal.id, reason: '继续' }, { service: svc })
    assert.equal(svc.state().goals.current.id, goal.id)

    assert.ok(!WORK_GOAL_TOOL.function.parameters.properties.action.enum.includes('complete'))
  } finally { rmTree(root) }
})

test('对话管理：work_decision / work_rule 写进当前项目', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    svc.create(path.join(root, 'Plan'), { id: 'P-PLAN', title: '计划' })
    svc.goal('start', { title: '做输入法' })

    const d = runWorkDecisionTool({
      action: 'add',
      d: '用简拼',
      why: '输入更快',
      rejected: ['全拼'],
    }, { service: svc })
    assert.match(d.text, /已记录决策/)
    const decisions = svc.state().decisions
    assert.equal(decisions.length, 1)
    assert.equal(decisions[0].d, '用简拼')
    assert.deepEqual(decisions[0].rejected, ['全拼'])

    const r = runWorkRuleTool({
      action: 'add',
      level: 'must',
      when: '改代码前',
      do: '先读相关文件',
    }, { service: svc })
    assert.match(r.text, /已新增规则/)
    const rule = svc.state().rules.list.find((x) => x.do === '先读相关文件')
    assert.ok(rule)
    assert.equal(rule.source, '工作会话模型')

    runWorkRuleTool({
      action: 'replace',
      id: rule.id,
      level: 'should',
      when: '改代码前',
      do: '先读相关文件，再改最小范围',
    }, { service: svc })
    assert.equal(svc.state().rules.list.find((x) => x.id === rule.id).level, 'should')
    runWorkRuleTool({ action: 'retire', id: rule.id, why: '验证' }, { service: svc })
    assert.equal(svc.state().rules.list.find((x) => x.id === rule.id).status, 'retired')
  } finally { rmTree(root) }
})

test('对话管理：work_task 支持 update / remove', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    svc.create(path.join(root, 'Plan'), { id: 'P-PLAN', title: '计划' })
    svc.goal('start', { title: '做输入法' })

    runWorkTaskTool({ action: 'add', title: '写词库', nextAction: '先列字' }, { service: svc })
    const task = svc.state().tasks[0]
    assert.ok(task)
    runWorkTaskTool({
      action: 'update',
      id: task.id,
      title: '写基础词库',
      nextAction: '先列常用字',
      dependsOn: [],
    }, { service: svc })
    const updated = svc.state().tasks.find((t) => t.id === task.id)
    assert.equal(updated.title, '写基础词库')
    assert.equal(updated.nextAction, '先列常用字')

    runWorkTaskTool({ action: 'remove', id: task.id }, { service: svc })
    assert.equal(svc.state().tasks.some((t) => t.id === task.id), false)
    assert.ok(WORK_TASK_TOOL.function.parameters.properties.action.enum.includes('remove'))
  } finally { rmTree(root) }
})

test('对话管理：没有目标时任务工具拒绝 add', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    svc.create(path.join(root, 'Plan'), { id: 'P-PLAN', title: '计划' })
    assert.throws(() => {
      runWorkTaskTool({ action: 'add', title: '先做任务' }, { service: svc })
    }, /work_goal start/)
  } finally { rmTree(root) }
})

test('对话管理：工具集里能看到结构管理工具', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    svc.create(path.join(root, 'Plan'), { id: 'P-PLAN', title: '计划' })
    svc.goal('start', { title: '做输入法' })
    const set = svc._toolset(svc.active, { model: {}, models: [], web: { enabled: false } }, null, { onEvent: () => {} })
    const names = set.tools.map((t) => t.function.name)
    assert.ok(names.includes('work_goal'))
    assert.ok(names.includes('work_rule'))
    assert.ok(names.includes('work_decision'))
    assert.ok(names.includes('work_task'))
    assert.equal(set.toolMeta.work_goal.risk, 'state')
    assert.equal(set.toolMeta.work_rule.risk, 'state')
    assert.equal(set.toolMeta.work_decision.risk, 'state')
  } finally { rmTree(root) }
})