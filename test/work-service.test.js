import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WorkService } from '../src/work/service.js'
import { backupBeforeWrite, rollbackRun, lastWriteRun, writeSummary } from '../src/work/write-journal.js'
import { appendWorkEvent, readWorkEvents } from '../src/work/events.js'
import { snapshotTree, diffSnapshot } from '../src/work/tree-snapshot.js'
import { runWorkSessionTool } from '../src/agent/work-session-tool.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function rmTree(dir) {
  if (!fs.existsSync(dir)) return
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    if (fs.statSync(p).isDirectory()) rmTree(p)
    else fs.unlinkSync(p)
  }
  fs.rmdirSync(dir)
}

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xingworksvc-'))
}

test('工作服务：建项目、开目标、加规则、写检查点', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'Demo')
    let s = svc.create(dir, { id: 'P-1', title: '演示' })
    assert.equal(s.ok, true)
    assert.equal(s.active, true)
    assert.equal(s.project.id, 'P-1')
    assert.equal(s.goals.current, null)

    s = svc.goal('start', { title: '做第一版', doneWhen: ['测试过'] })
    assert.equal(s.goals.current.title, '做第一版')

    s = svc.goal('subgoal_add', { title: '项目文件夹' })
    const sub = s.goals.subGoals[0]
    s = svc.goal('subgoal_done', { id: sub.id })
    assert.equal(s.goals.subGoals[0].status, 'done')

    s = svc.rules('add', { level: 'never', when: '任何时候', do: '不要删项目档案' })
    assert.equal(s.rules.count, 1)
    assert.match(s.rules.rendered, /待审/)

    s = svc.decision({ d: '状态卡常驻', why: '压缩不能丢标准', rejected: ['只改摘要提示词'] })
    assert.equal(s.decisions.length, 1)
    assert.equal(s.decisions[0].rejected[0], '只改摘要提示词')

    const c = svc.checkpoint({
      checkpointId: 'C-001',
      completedGoals: [],
      chainNodes: [],
      summary: '第一次检查点',
    })
    assert.equal(c.checkpoints.length, 1)
    assert.equal(c.checkpoints[0].checkpointId, 'C-001')

    const goalId = s.goals.current.id
    s = svc.goal('complete', { id: goalId, outcome: 'done' })
    const st = svc.settleRun({ completedGoals: [goalId], checkpointId: 'C-002' })
    assert.equal(st.package.chainNodes.length, 1)
    assert.equal(st.package.chainNodes[0].goalId, goalId)
    assert.ok(st.checkpoints.some((x) => x.checkpointId === 'C-002'))
    assert.ok(st.goals.compacted.includes(goalId), '结算后应标记已压缩')
    assert.ok(st.context && st.context.tokens >= 0)
    assert.equal(st.package.chainNodes[0].decisions[0].d, '状态卡常驻')
    assert.match(st.package.summary, /状态卡常驻/)
  } finally { rmTree(root) }
})

test('工作服务：完成目标时 autoSettle 自动压缩并写检查点', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'AutoSettle')
    svc.create(dir, { id: 'P-A', title: '自动结算' })
    let s = svc.goal('start', { title: '做完这一件事', doneWhen: ['有结果'] })
    const id = s.goals.current.id
    s = svc.goal('complete', { id, outcome: 'done', autoSettle: true })
    assert.ok(s.package, 'autoSettle 应返回结算包')
    assert.equal(s.settled, true)
    assert.equal(s.completedGoalId, id)
    assert.ok((s.checkpoints || []).length >= 1)
    assert.ok((s.goals.compacted || []).includes(id), '完成后应标记已压缩')
    assert.ok(s.package.summary, '摘要应保存在结算包/检查点里')
    assert.equal(s.workingSummary, '', '结算后不把旧目标摘要继续挂在当前目标')
  } finally { rmTree(root) }
})

test('工作模板：新建项目预填规则、目标和任务队列', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    const s = svc.create(path.join(root, 'Tpl'), {
      id: 'TPL-1',
      title: '模板项目',
      templateId: 'feature-dev',
    })
    assert.equal(s.rules.count, 4)
    assert.match(s.rules.rendered, /写文件前/)
    assert.equal(s.goals.current.title, '完成本轮功能开发')
    assert.equal(s.goals.current.doneWhen.length, 3)
    assert.equal(s.taskCounts.todo, 4)
    assert.ok(s.tasks.every((t) => t.goalId === s.goals.current.id))
    assert.equal(svc.templates().templates.find((t) => t.id === 'feature-dev').name, '功能开发')
  } finally { rmTree(root) }
})

test('主会话工具：work_session 可建/开/查工作会话', async () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    const created = await runWorkSessionTool({
      action: 'create',
      dir: path.join(root, 'FromMain'),
      id: 'FM-1',
      title: '主会话派活',
      templateId: 'bug-fix',
    }, { work: svc })
    assert.match(created.text, /已创建并打开工作会话/)
    assert.equal(svc.state().project.id, 'FM-1')
    assert.equal(svc.state().taskCounts.todo, 4)
    const status = await runWorkSessionTool({ action: 'status' }, { work: svc })
    assert.match(status.text, /当前目标/)
    const list = await runWorkSessionTool({ action: 'list' }, { work: svc })
    assert.match(list.text, /主会话派活/)
  } finally { rmTree(root) }
})

test('工作服务：权限模式决定询问，预检只做硬拦截', async () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root, blocksDir: path.join(ROOT, 'blocks') })
    svc.create(path.join(root, 'Guard'), { id: 'G-1', title: '预检' })
    const settings = { model: {}, models: [], web: { enabled: false } }
    const events = []
    const set = svc._toolset(svc.active, settings, null, { onEvent: (e) => events.push(e), runId: 'run-g' })

    // 默认自动编辑：普通写入直接做，不再逐次询问。
    assert.equal(svc.state().permissions.mode, 'edit')
    assert.equal(await set.approve({ name: 'write_file', args: { path: 'a.txt' }, risk: 'write' }), 'allow')
    assert.ok(!events.some((e) => e.type === 'approval.required'))

    // 项目档案是硬拦截，不进入审批。
    await assert.rejects(() => set.approve({ name: 'write_file', args: { path: 'project.md' }, risk: 'write' }), /安全预检拦截/)

    // 自动编辑下，脚本执行仍要问。
    fs.writeFileSync(path.join(svc.active.dir, 'del.mjs'), "import fs from 'node:fs'\nfs.rmSync('a.txt')\n", 'utf8')
    const pending = set.approve({ name: 'run_node', args: { script: 'del.mjs' }, risk: 'exec' })
    await new Promise((r) => setTimeout(r, 30))
    const ask = events.find((e) => e.type === 'approval.required')
    assert.ok(ask, '执行脚本要弹确认')
    assert.equal(ask.risk, 'exec')
    assert.match(ask.reason, /自动编辑模式/)
    svc.approve(ask.approvalId, 'deny')
    assert.equal(await pending, 'deny')

    // 完全访问不再问；预检 review 只留事件，不改变执行。
    svc.setPermissionMode('yolo')
    const before = events.filter((e) => e.type === 'approval.required').length
    assert.equal(await set.approve({ name: 'run_node', args: { script: 'del.mjs' }, risk: 'exec' }), 'allow')
    assert.equal(events.filter((e) => e.type === 'approval.required').length, before)

    // 只读模式是拒绝，不是“问一下”。
    svc.setPermissionMode('plan')
    await assert.rejects(() => set.approve({ name: 'write_file', args: { path: 'a.txt' }, risk: 'write' }), /只读模式/)
    await assert.rejects(() => set.approve({ name: 'run_node', args: { script: 'del.mjs' }, risk: 'exec' }), /只读模式/)

    // 标准模式：写文件仍然要确认。
    svc.setPermissionMode('build')
    const pendingWrite = set.approve({ name: 'write_file', args: { path: 'b.txt' }, risk: 'write' })
    await new Promise((r) => setTimeout(r, 30))
    const askWrite = events.filter((e) => e.type === 'approval.required').at(-1)
    assert.ok(askWrite && askWrite.name === 'write_file')
    svc.approve(askWrite.approvalId, 'deny')
    assert.equal(await pendingWrite, 'deny')
  } finally { rmTree(root) }
})

test('工作服务：写/改文件前发改动预览事件', async () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root, blocksDir: path.join(ROOT, 'blocks'), reviewTool: async () => null })
    const dir = path.join(root, 'Preview')
    svc.create(dir, { id: 'P-PREVIEW', title: '预览' })
    svc.goal('start', { title: '改文件' })
    fs.writeFileSync(path.join(dir, 'a.txt'), 'old\n', 'utf8')
    const settings = { model: {}, models: [], web: { enabled: false } }
    const events = []
    const set = svc._toolset(svc.active, settings, null, { onEvent: (e) => events.push(e), runId: 'run-preview' })

    const edited = await set.runTool('edit_file', { path: 'a.txt', oldText: 'old', newText: 'new' }, { callId: 'c1' })
    assert.equal(edited.verified, true)
    assert.ok(edited.bytes > 0)
    const p1 = events.find((e) => e.type === 'tool.preview' && e.callId === 'c1')
    assert.ok(p1, 'edit_file 应有预览事件')
    assert.match(p1.preview, /- old/)
    assert.match(p1.preview, /\+ new/)

    const written = await set.runTool('write_file', { path: 'b.txt', content: 'hello\n' }, { callId: 'c2' })
    assert.equal(written.verified, true)
    assert.ok(written.bytes > 0)
    const p2 = events.find((e) => e.type === 'tool.preview' && e.callId === 'c2')
    assert.ok(p2, 'write_file 应有预览事件')
    assert.match(p2.preview, /新建 b\.txt/)

    await assert.rejects(() => set.runTool('write_file', { path: 'empty.txt', content: '  ' }, {}), /content 为空/)
    await assert.rejects(() => set.runTool('edit_file', { path: 'a.txt', oldText: 'new', newText: '' }, {}), /编辑后文件为空/)
  } finally { rmTree(root) }
})

test('工作服务：本会话允许会写进项目，重开还在', async () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root, blocksDir: path.join(ROOT, 'blocks'), reviewTool: async () => null })
    const dir = path.join(root, 'Perm')
    svc.create(dir, { id: 'P-PERM', title: '权限' })
    svc.goal('start', { title: '跑脚本' })
    const settings = { model: {}, models: [], web: { enabled: false } }
    const events = []
    const set = svc._toolset(svc.active, settings, null, { onEvent: (e) => events.push(e), runId: 'run-p' })
    fs.writeFileSync(path.join(dir, 'del.mjs'), "import fs from 'node:fs'\nfs.rmSync('x.txt')\n", 'utf8')
    const pending = set.approve({ name: 'run_node', args: { script: 'del.mjs' }, risk: 'exec' })
    await new Promise((r) => setTimeout(r, 30))
    const ask = events.find((e) => e.type === 'approval.required')
    assert.ok(ask)
    svc.approve(ask.approvalId, 'allow_run')
    assert.equal(await pending, 'allow_run')
    assert.ok(fs.existsSync(path.join(dir, '.session', 'permissions.json')))

    svc.close()
    const again = new WorkService({ root })
    again.open(dir)
    assert.equal(again.state().permissions.allowedTools.includes('run_node'), true, '重开后仍允许')
  } finally { rmTree(root) }
})

test('MCP：没有配置时 mcp_list 明确返回空，不启动进程', async () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root, mcpConfig: path.join(root, 'mcp.json') })
    const r = await svc.mcp.list()
    assert.match(r.text, /没有配置 MCP 服务器/)
    assert.equal(svc.mcp.clients.size, 0)
  } finally { rmTree(root) }
})

test('工作服务：移动/删除文件能回滚', async () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root, blocksDir: path.join(ROOT, 'blocks'), reviewTool: async () => null })
    const dir = path.join(root, 'Ops')
    svc.create(dir, { id: 'P-OPS', title: '文件操作' })
    svc.goal('start', { title: '移动删除' })
    const settings = { model: {}, models: [], web: { enabled: false } }
    const set = svc._toolset(svc.active, settings, null, { onEvent: () => {}, runId: 'run-ops' })
    fs.writeFileSync(path.join(dir, 'a.txt'), 'keep', 'utf8')
    await set.runTool('move_file', { from: 'a.txt', to: 'sub/b.txt' }, {})
    assert.equal(fs.existsSync(path.join(dir, 'a.txt')), false)
    assert.equal(fs.readFileSync(path.join(dir, 'sub', 'b.txt'), 'utf8'), 'keep')
    assert.equal(svc.state().writes.paths, 2)
    const rb = svc.rollbackLastRun()
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'keep')
    assert.equal(fs.existsSync(path.join(dir, 'sub', 'b.txt')), false)
    assert.ok(rb.rollback.restored.includes('a.txt'))
  } finally { rmTree(root) }
})

test('工作服务：任务队列增删改与状态', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'Tasks')
    svc.create(dir, { id: 'P-T', title: '任务' })
    svc.goal('start', { title: '做长任务' })
    let s = svc.task('add', { title: '查资料', nextAction: '列三个来源' })
    const id = s.task.id
    assert.equal(s.taskCounts.todo, 1)
    s = svc.task('status', { id, status: 'doing' })
    assert.equal(s.taskCounts.doing, 1)
    s = svc.task('status', { id, status: 'done', evidence: '来源清单已保存' })
    assert.equal(s.taskCounts.done, 1)
    assert.match(s.tasks[0].evidence.join(','), /来源清单/)
    s = svc.task('remove', { id })
    assert.equal(s.taskCounts.total, 0)
  } finally { rmTree(root) }
})

test('工作服务：流水只追加；切项目/关闭', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'Demo')
    svc.create(dir, { id: 'P-1', title: '演示' })
    svc.appendTurn({ role: 'user', content: '你好' })
    svc.appendTurn({ role: 'assistant', content: '在' })
    const r = svc.readTurns({ tail: 1 })
    assert.equal(r.turns.length, 1)
    assert.equal(r.turns[0].role, 'assistant')

    assert.equal(svc.close().closed, true)
    assert.equal(svc.state().active, false)
    assert.throws(() => svc.goal('pause'), /还没有打开/)
  } finally { rmTree(root) }
})

test('工作服务：扫描/查找项目目录', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    svc.create(path.join(root, 'Alpha'), { id: 'A-1', title: '阿尔法' })
    svc.create(path.join(root, 'Beta'), { id: 'B-1', title: '贝塔' })
    assert.equal(svc.scan().length, 2)
    const hit = svc.find('阿尔法')
    assert.equal(hit.length, 1)
    assert.equal(hit[0].id, 'A-1')
  } finally { rmTree(root) }
})

test('工作服务：当前目标不能结算', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    svc.create(path.join(root, 'Demo'), { id: 'P-1', title: '演示' })
    const s = svc.goal('start', { title: '当前目标' })
    const id = s.goals.current.id
    assert.throws(() => svc.settleRun({ completedGoals: [id] }), /当前目标不压/)
  } finally { rmTree(root) }
})

test('工作服务：digest 带项目、目标、最后回复时间和压缩摘要', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    svc.create(path.join(root, 'Digest'), { id: 'D-1', title: '摘要项目' })
    svc.goal('start', { title: '做摘要' })
    svc.appendTurn({ role: 'user', content: '开始做', at: '2026-11-26T01:02:00.000Z' })
    svc.appendTurn({ role: 'assistant', content: '做完了第一步', at: '2026-11-26T01:03:00.000Z' })
    const d = svc.digest()
    assert.equal(d.active, true)
    assert.equal(d.project.title, '摘要项目')
    assert.equal(d.goal.title, '做摘要')
    assert.equal(d.lastAssistantAt, '2026-11-26T01:03:00.000Z')
    assert.match(d.text, /最后一次回复：2026-11-26 \d{2}:03/)
    assert.match(d.text, /当前目标：做摘要/)
  } finally { rmTree(root) }
})

test('工作服务：snapshot 一次返回状态、可见流水和事件', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    svc.create(path.join(root, 'Snapshot'), { id: 'SN-1', title: '快照' })
    const s = svc.goal('start', { title: '做快照' })
    const gid = s.goals.current.id
    svc.appendTurn({ role: 'user', content: '第一轮', goalId: gid })
    svc.appendTurn({ role: 'assistant', content: '第一回', goalId: gid })
    const before = svc.snapshot({ turns: 10, events: 10 })
    assert.equal(before.active, true)
    assert.equal(before.turns.length, 2)
    assert.ok(Array.isArray(before.events))
    assert.ok(Array.isArray(before.approvals))

    svc.compressSegment({ summary: '快照段摘要' })
    const after = svc.snapshot({ turns: 10, events: 10 })
    assert.equal(after.turns.length, 0, '已压缩的 turn 不再进 UI 可见流水')
    assert.equal(after.rounds.visibleCurrentGoal, 0)
    assert.equal(after.rounds.compactedCurrentGoal, 1)
    assert.match(after.workingSummary, /快照段摘要/)
  } finally { rmTree(root) }
})

test('工作服务：结算链节点带 chain/title/state 和原始 turn id', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    svc.create(path.join(root, 'Raw'), { id: 'RAW-1', title: '原文链' })
    const s = svc.goal('start', { title: '做原文链接' })
    const gid = s.goals.current.id
    const u = svc.appendTurn({ role: 'user', content: '开始', goalId: gid })
    const a = svc.appendTurn({ role: 'assistant', content: '做了一步', goalId: gid })
    svc.goal('complete', { id: gid, outcome: 'done' })
    const st = svc.settleRun({ completedGoals: [gid] })
    const node = st.package.chainNodes[0]
    assert.equal(node.chain, '项目链-RAW-1')
    assert.equal(node.title, '做原文链接')
    assert.equal(node.state, '已完成')
    assert.ok(node.rawIds.includes(u.id))
    assert.ok(node.rawIds.includes(a.id))
    assert.equal(node.rawRefs[0].source, 'work')
    assert.equal(node.rawRefs[0].projectId, 'RAW-1')
    assert.ok(node.rawRefs.every((r) => r.at))
  } finally { rmTree(root) }
})

test('工作服务：state 带轮数和缓存命中', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    svc.create(path.join(root, 'Stats'), { id: 'S-1', title: '统计' })
    const s = svc.goal('start', { title: '做统计' })
    const gid = s.goals.current.id
    svc.appendTurn({ role: 'user', content: '第一轮', goalId: gid })
    svc.appendTurn({ role: 'assistant', content: '第一轮回', goalId: gid })
    svc.appendTurn({ role: 'user', content: '第二轮', goalId: gid })
    svc.appendTurn({ role: 'user', content: '旧目标', goalId: 'G-old' })
    svc._writeAgentState(svc.active, {
      status: 'done',
      usage: { prompt_cache_hit_tokens: 90, prompt_cache_miss_tokens: 10 },
    })
    const st = svc.state()
    assert.equal(st.rounds.currentGoal, 2)
    assert.equal(st.rounds.total, 3)
    assert.equal(st.rounds.visibleCurrentGoal, 2)
    assert.equal(st.rounds.visibleTotal, 3)
    assert.equal(st.rounds.compactedCurrentGoal, 0)
    assert.equal(st.cache.hit, 90)
    assert.equal(st.cache.miss, 10)
    assert.equal(st.cache.percent, 90)
  } finally { rmTree(root) }
})

test('工作服务：按 refs 精确读回项目原文', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'RawRefs')
    svc.create(dir, { id: 'R-1', title: '原文引用' })
    const a = svc.appendTurn({ role: 'user', content: '这一条要能按 id 找回' })
    const b = svc.appendTurn({ role: 'assistant', content: '这一条也要' })
    const r = svc.rawByRefs(dir, [a.id, b.id, 't-missing'])
    assert.equal(r.ok, true)
    assert.equal(r.turns.length, 2)
    assert.equal(r.turns[0].content, '这一条要能按 id 找回')
    assert.deepEqual(r.missing, ['work:R-1:t-missing'])
    assert.equal(r.refs[0].source, 'work')
    assert.equal(r.refs[0].projectId, 'R-1')
    assert.equal(r.turns[0].ref.id, a.id)
    const formatted = svc.rawByRefs(dir, ['work:R-1:' + a.id])
    assert.equal(formatted.turns.length, 1)
    assert.equal(formatted.turns[0].content, '这一条要能按 id 找回')
    assert.equal(formatted.refs[0].projectId, 'R-1')
    assert.throws(() => svc.rawByRefs(path.join(root, 'Outside'), [a.id]), /已登记项目/)
  } finally { rmTree(root) }
})

test('工作服务：对话打 goalId；结算后旧目标进结算包摘要', async () => {
  const root = tmpRoot()
  const old = process.env.XINGBLOCKS_STUB
  process.env.XINGBLOCKS_STUB = '1'
  try {
    const svc = new WorkService({ root })
    svc.create(path.join(root, 'Demo'), { id: 'P-1', title: '演示' })
    let s = svc.goal('start', { title: '第一件事' })
    const g1 = s.goals.current.id
    const r1 = await svc.chat('开始第一件事')
    assert.equal(r1.turns[0].goalId, g1)
    assert.equal(r1.turns[1].goalId, g1)
    assert.match(r1.turns[0].modelContent, /当前目标.*第一件事/)
    assert.match(r1.turns[0].modelContent, /【现在】\d{4}-\d{2}-\d{2} \d{2}:\d{2}/)
    assert.equal(r1.turns[0].content, '开始第一件事')

    s = svc.goal('complete', { id: g1, outcome: 'done' })
    const settled = svc.settleRun({ completedGoals: [g1] })
    assert.ok(settled.goals.compacted.includes(g1))
    assert.match(settled.package.summary, /第一件事/)

    svc.goal('start', { title: '第二件事' })
    const r2 = await svc.chat('开始第二件事')
    assert.ok(r2.turns[0].goalId && r2.turns[0].goalId !== g1)
    assert.ok(r2.context.tokens > 0)
  } finally {
    if (old === undefined) delete process.env.XINGBLOCKS_STUB
    else process.env.XINGBLOCKS_STUB = old
    rmTree(root)
  }
})

test('工作服务：没在跑时可以切项目，目标留在原项目', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    const aDir = path.join(root, 'A')
    svc.create(aDir, { id: 'A-1', title: '项目 A' })
    svc.goal('start', { title: '进行中' })
    const b = svc.create(path.join(root, 'B'), { id: 'B-1', title: '项目 B' })
    assert.equal(b.project.id, 'B-1')
    // 目标没有丢：回到 A 还能看到。
    svc.open(aDir)
    assert.equal(svc.state().goals.current.title, '进行中')

    // 真正运行中才拦切换。
    svc._runActive = true
    assert.throws(() => svc.open(path.join(root, 'B')), /正在运行|等待审批/)
    svc._runActive = false
  } finally { rmTree(root) }
})

test('工作服务：95% 上下文会拦住对话', async () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root, window: 10 })
    svc.create(path.join(root, 'Demo'), { id: 'P-1', title: '演示' })
    svc.goal('start', { title: '目标' })
    await assert.rejects(() => svc.chat('这句话会超过十个 token'), /上下文已到/)
  } finally { rmTree(root) }
})

test('工作服务：完结闸门要证据，并追加项目档案', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'Demo')
    svc.create(dir, { id: 'P-1', title: '演示' })
    svc.goal('start', { title: '收尾目标' })

    assert.throws(() => svc.finish({}), /证据/)
    const r = svc.finish({ evidence: ['npm test 通过', '截图: _accept.png'] })
    assert.equal(r.finish.archiveUpdated, true)
    assert.equal(r.goals.current, null)
    assert.equal(r.goals.done.length, 1)
    assert.ok(r.goals.compacted.includes(r.finish.goalId))
    assert.ok(r.package.evidence.includes('npm test 通过'))

    const md = fs.readFileSync(path.join(dir, 'project.md'), 'utf8')
    assert.match(md, /完成：收尾目标/)
    assert.match(md, /## 追加日志/)
    assert.match(md, /状态：✅ 已完结/)
  } finally { rmTree(root) }
})

test('工作服务：工具集带本地文件/脚本、子代理和审批元数据', async () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root, blocksDir: path.join(ROOT, 'blocks') })
    svc.create(path.join(root, 'Tools'), { id: 'P-TOOL', title: '工具' })
    svc.goal('start', { title: '用工具' })
    const settings = { model: {}, models: [], web: { enabled: false } }
    const set = svc._toolset(svc.active, settings, null, { onEvent: () => {}, runId: 'run-x' })
    const names = set.tools.map((t) => t.function.name)
    assert.ok(names.includes('read_file'))
    assert.ok(names.includes('write_file'))
    assert.ok(names.includes('run_node'))
    assert.ok(names.includes('subagent'))
    assert.ok(names.includes('subagent_many'))
    assert.ok(names.includes('grep'))
    assert.ok(names.includes('glob'))
    assert.ok(names.includes('edit_file'))
    assert.ok(names.includes('run_command'))
    assert.ok(names.includes('git_status'))
    assert.ok(names.includes('git_diff'))
    assert.ok(names.includes('move_file'))
    assert.ok(names.includes('delete_file'))
    assert.ok(names.includes('screenshot'))
    assert.ok(names.includes('mcp_list'))
    assert.ok(names.includes('mcp_call'))
    assert.equal(set.toolMeta.write_file.risk, 'write')
    assert.equal(set.toolMeta.run_node.risk, 'exec')
    assert.equal(set.toolMeta.subagent.risk, 'read')
    assert.equal(set.toolMeta.subagent.parallelSafe, true)
    assert.equal(set.toolMeta.subagent_many.parallelSafe, true)
    assert.equal(set.toolMeta.work_task.risk, 'state')
    assert.equal(set.toolMeta.work_goal.risk, 'state')
    assert.equal(set.toolMeta.work_decision.risk, 'state')
    assert.equal(set.toolMeta.work_rule.risk, 'state')
    assert.equal(set.toolMeta.memory_recall.risk, 'read')
    assert.equal(set.toolAliases.run_task, 'work_task')
    await assert.rejects(() => set.runTool('nonsense', {}, {}), /没有这个工具：nonsense/)
    assert.ok(names.includes('work_goal'))
    assert.ok(names.includes('work_decision'))
    assert.ok(names.includes('work_rule'))
    assert.ok(names.includes('chain_search'))
    assert.ok(names.includes('memory_recall'))
    assert.ok(names.includes('project_archive'))

    fs.writeFileSync(path.join(svc.active.dir, 'a.txt'), 'old', 'utf8')
    await set.runTool('write_file', { path: 'a.txt', content: 'new' }, { signal: undefined })
    assert.equal(fs.readFileSync(path.join(svc.active.dir, 'a.txt'), 'utf8'), 'new')
    assert.equal(svc.state().writes.paths, 1)
    const rb = svc.rollbackLastRun()
    assert.equal(rb.rollback.restored[0], 'a.txt')
    assert.equal(fs.readFileSync(path.join(svc.active.dir, 'a.txt'), 'utf8'), 'old')

    fs.writeFileSync(path.join(svc.active.dir, 'mut.mjs'), "import fs from 'node:fs'\nfs.writeFileSync('n.txt','x')\n", 'utf8')
    const set2 = svc._toolset(svc.active, settings, null, { onEvent: () => {}, runId: 'run-y' })
    const ran = await set2.runTool('run_node', { script: 'mut.mjs' }, { signal: undefined })
    assert.equal(ran.ok, true)
    assert.equal(fs.existsSync(path.join(svc.active.dir, 'n.txt')), true)
    const rb2 = svc.rollbackLastRun()
    assert.equal(rb2.rollback.removed.includes('n.txt'), true)
    assert.equal(fs.existsSync(path.join(svc.active.dir, 'n.txt')), false)
  } finally { rmTree(root) }
})

test('工作服务：未完成目标段压缩保留因果字段并墓碑旧流水', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'Segment')
    svc.create(dir, { id: 'P-S', title: '压段' })
    const s0 = svc.goal('start', { title: '长任务', doneWhen: ['端到端测试过'] })
    const goalId = s0.goals.current.id
    const u1 = svc.appendTurn({ role: 'user', content: '先查资料', goalId })
    svc.appendTurn({ role: 'assistant', content: '查到了三个来源', goalId })
    svc.appendTurn({ role: 'user', content: '做实现', goalId })
    svc.appendTurn({ role: 'assistant', content: '实现了第一版', goalId })
    svc.decision({ d: '先做最小闭环', why: '避免一次性铺太大', rejected: ['先做完整插件系统'] })
    const t1 = svc.task('add', { title: '查资料', nextAction: '补第二个来源' })
    svc.task('status', { id: t1.task.id, status: 'done', evidence: ['三个来源已保存'] })
    svc.task('add', { title: '补测试', nextAction: '跑 npm test' })

    const r = svc.compressSegment({ reason: 'manual' })
    assert.equal(r.segments.length, 1)
    const seg = r.segments[0]
    assert.equal(seg.goalId, goalId)
    assert.equal(seg.rounds, 2)
    assert.ok(seg.rawIds.includes(u1.id))
    assert.match(seg.summary, /先做最小闭环/)
    assert.match(seg.summary, /先做完整插件系统/)
    assert.ok(seg.open.some((x) => /补测试/.test(x)))
    assert.ok(seg.next.some((x) => /npm test/.test(x)))
    assert.equal(r.decisions.length, 0, '已压段的决策不再占固定头')
    assert.match(r.workingSummary, /先做最小闭环/)

    const cp = JSON.parse(fs.readFileSync(path.join(dir, '.session', 'checkpoints', seg.checkpointId + '.json'), 'utf8'))
    assert.equal(cp.kind, 'segment')
    assert.equal(cp.outcome, 'active')
    assert.deepEqual(cp.rawIds, seg.rawIds)
    assert.equal(cp.done.includes('任务完成：查资料'), true)

    svc.goal('complete', { id: goalId, outcome: 'done' })
    const settled = svc.settleRun({ completedGoals: [goalId] })
    assert.equal(settled.package.chainNodes[0].decisions[0].d, '先做最小闭环', '完结时不能丢掉段里的决策')
    assert.match(settled.package.summary, /先做最小闭环/)
  } finally { rmTree(root) }
})

test('工作服务：压缩摘要按目标隔离，不把旧目标摘要带进新目标', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    svc.create(path.join(root, 'SummaryScope'), { id: 'SS-1', title: '摘要隔离' })
    let s = svc.goal('start', { title: '目标 A' })
    const a = s.goals.current.id
    svc.appendTurn({ role: 'user', content: 'A 的第一轮', goalId: a })
    svc.appendTurn({ role: 'assistant', content: 'A 的回复', goalId: a })
    s = svc.compressSegment({ summary: 'A 的摘要' })
    assert.match(s.workingSummary, /A 的摘要/)

    s = svc.goal('start', { title: '目标 B' })
    const b = s.goals.current.id
    svc.appendTurn({ role: 'user', content: 'B 的第一轮', goalId: b })
    svc.appendTurn({ role: 'assistant', content: 'B 的回复', goalId: b })
    s = svc.compressSegment({ summary: 'B 的摘要' })
    assert.match(s.workingSummary, /B 的摘要/)
    assert.doesNotMatch(s.workingSummary, /A 的摘要/, '新目标不能带旧目标的摘要')
  } finally { rmTree(root) }
})

test('工作服务：遗留 running 状态标为中断，可放弃', async () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'Resume')
    svc.create(dir, { id: 'P-R', title: '恢复' })
    svc.goal('start', { title: '长任务' })
    fs.mkdirSync(path.join(dir, '.session'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.session', 'agent-state.json'), JSON.stringify({
      version: 1,
      status: 'running',
      runId: 'run-test',
      step: 2,
      goalId: svc.state().goals.current.id,
      text: '继续做',
      messages: [
        { role: 'user', content: '继续做' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: '结果' },
      ],
    }), 'utf8')
    const s = svc.state()
    assert.equal(s.agent.status, 'interrupted')
    assert.equal(s.agent.step, 2)
    assert.equal(s.agent.hasMessages, true)
    assert.equal(s.agent.tools[0].name, 'read_file')
    assert.equal(s.agent.tools[0].preview, '结果')
    const r = await svc.resumeStream({ mode: 'discard' })
    assert.equal(r.discarded, true)
    assert.equal(r.agent.status, 'discarded')
  } finally { rmTree(root) }
})

test('工作服务：写入日志能按运行回滚，且不能写 .session', () => {
  const root = tmpRoot()
  try {
    const dir = path.join(root, 'W')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'a.txt'), 'old', 'utf8')
    backupBeforeWrite(dir, 'a.txt', 'run-1')
    fs.writeFileSync(path.join(dir, 'a.txt'), 'new', 'utf8')
    backupBeforeWrite(dir, 'b.txt', 'run-1')
    fs.writeFileSync(path.join(dir, 'b.txt'), 'created', 'utf8')

    const sum = writeSummary(dir)
    assert.equal(sum.lastRunId, 'run-1')
    assert.equal(sum.paths, 2)
    assert.deepEqual(sum.files.map((f) => [f.path, f.action]), [['a.txt', 'modified'], ['b.txt', 'created']])
    assert.equal(lastWriteRun(dir), 'run-1')

    const r = rollbackRun(dir, 'run-1')
    assert.deepEqual(r.restored, ['a.txt'])
    assert.deepEqual(r.removed, ['b.txt'])
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'old')
    assert.equal(fs.existsSync(path.join(dir, 'b.txt')), false)
    assert.equal(lastWriteRun(dir), '', '回滚后不应再提示撤销')

    fs.writeFileSync(path.join(dir, 'c.txt'), 'x', 'utf8')
    backupBeforeWrite(dir, 'c.txt', 'run-3', { op: 'delete' })
    const del = writeSummary(dir)
    assert.equal(del.files[0].path, 'c.txt')
    assert.equal(del.files[0].action, 'deleted')

    assert.throws(() => backupBeforeWrite(dir, '.session/x.txt', 'run-2'), /不合法/)
  } finally { rmTree(root) }
})

test('运行脚本快照：改/建的文件都能回滚', () => {
  const root = tmpRoot()
  try {
    const dir = path.join(root, 'S')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'a.txt'), 'old', 'utf8')
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'same', 'utf8')
    const snap = snapshotTree(dir, 'run-s')
    fs.writeFileSync(path.join(dir, 'a.txt'), 'new', 'utf8')
    fs.writeFileSync(path.join(dir, 'b.txt'), 'created', 'utf8')
    const changes = diffSnapshot(dir, snap, 'run-s')
    assert.equal(changes.find((c) => c.path === 'a.txt').type, 'changed')
    assert.equal(changes.find((c) => c.path === 'b.txt').type, 'added')
    const r = rollbackRun(dir, 'run-s')
    assert.deepEqual(r.restored, ['a.txt'])
    assert.deepEqual(r.removed, ['b.txt'])
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'old')
    assert.equal(fs.existsSync(path.join(dir, 'b.txt')), false)

    // 第二次快照只复制变化文件，没变的继续引用第一次的备份。
    fs.writeFileSync(path.join(dir, 'a.txt'), 'old2', 'utf8')
    const snap2 = snapshotTree(dir, 'run-t')
    assert.match(snap2.files.get('a.txt'), /run-t/)
    assert.match(snap2.files.get('keep.txt'), /run-s/)
  } finally { rmTree(root) }
})

test('工作事件：只记 UI 事件，可按尾部回放', () => {
  const root = tmpRoot()
  try {
    const dir = path.join(root, 'E')
    fs.mkdirSync(dir, { recursive: true })
    assert.equal(appendWorkEvent(dir, { type: 'text.delta', delta: 'x' }), false, '逐字事件不落盘')
    appendWorkEvent(dir, { type: 'run.start', runId: 'run-1', text: 'go' })
    appendWorkEvent(dir, { type: 'tool.start', runId: 'run-1', name: 'read_file', callId: 'c1' })
    appendWorkEvent(dir, { type: 'tool.result', runId: 'run-1', name: 'read_file', callId: 'c1', preview: 'ok' })
    appendWorkEvent(dir, { type: 'text.chunk', runId: 'run-1', delta: 'hello' })
    appendWorkEvent(dir, { type: 'reasoning.chunk', runId: 'run-1', delta: '先想一下' })
    const all = readWorkEvents(dir)
    assert.equal(all.length, 5)
    assert.equal(all[1].type, 'tool.start')
    assert.equal(all[1].name, 'read_file')
    assert.equal(all[3].type, 'text.chunk')
    assert.equal(all[3].delta, 'hello')
    assert.equal(all[4].type, 'reasoning.chunk')
    assert.equal(all[4].delta, '先想一下')
    const tail = readWorkEvents(dir, { tail: 2 })
    assert.equal(tail.length, 2)
    assert.equal(tail.at(-1).type, 'reasoning.chunk')
  } finally { rmTree(root) }
})

test('工作服务：结算后发 work:settled，通用提炼可订阅', () => {
  const root = tmpRoot()
  try {
    const events = []
    const bus = { emit: (name, data) => events.push([name, data]) }
    const svc = new WorkService({ root, bus })
    const dir = path.join(root, 'Demo')
    svc.create(dir, { id: 'P-1', title: '演示' })
    svc.goal('start', { title: '做第一版', doneWhen: ['测试过'] })
    const id = svc.state().goals.current.id
    svc.goal('complete', { id, outcome: 'done' })
    svc.settleRun({ completedGoals: [id], checkpointId: 'C-9' })
    const hit = events.find((x) => x[0] === 'work:settled')
    assert.ok(hit, '应发 work:settled')
    assert.equal(hit[1].checkpointId, 'C-9')
    assert.equal(hit[1].package.checkpointId, 'C-9')
  } finally { rmTree(root) }
})

test('工作服务：停止当前运行会中断并释放锁，之后能再发', async () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'AbortRun')
    svc.create(dir, { id: 'AB-1', title: '停止' })
    svc.goal('start', { title: '跑一个长任务' })
    let started
    const ready = new Promise((resolve) => { started = resolve })
    svc._runAgentLoop = async ({ runArgs }) => {
      started()
      await new Promise((resolve, reject) => {
        if (runArgs.signal.aborted) return reject(runArgs.signal.reason || new Error('aborted'))
        runArgs.signal.addEventListener('abort', () => reject(runArgs.signal.reason || new Error('aborted')), { once: true })
      })
      return { text: '', toolResults: [] }
    }

    const running = svc.chatStream('长任务', { onEvent: () => {} }).catch((e) => e)
    await ready
    assert.equal(svc.state().stoppable, true)
    assert.equal(svc.abortRun().ok, true)
    const err = await running
    assert.match(String(err?.message || err), /用户停止|aborted/)
    assert.equal(svc.state().run, null, '停止后运行锁必须释放')
    assert.equal(svc.state().stoppable, false)
    assert.equal(svc.agentInfo(svc.active).status, 'interrupted')

    // 再发一轮：不做真实模型调用，只确认 run 锁没有卡住。
    svc._runAgentLoop = async () => ({ text: '第二轮结束', toolResults: [] })
    const second = await svc.chatStream('再来一轮', { onEvent: () => {} })
    assert.equal(second.answer, '第二轮结束')
  } finally { rmTree(root) }
})

test('工作服务：运行互斥拦住并发对话、压段、结算、完结和切项目', async () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'Busy')
    svc.create(dir, { id: 'B-1', title: '互斥' })
    svc.goal('start', { title: '跑一个长任务' })

    svc._runActive = true
    await assert.rejects(() => svc.chat('再来一轮'), /正在运行/)
    assert.throws(() => svc.compressSegment({}), /正在运行/)
    assert.throws(() => svc.settleRun({}), /正在运行/)
    assert.throws(() => svc.finish({ evidence: ['x'] }), /正在运行/)
    assert.throws(() => svc.open(dir), /正在运行/)
    assert.throws(() => svc.close(), /正在运行/)
    assert.equal(svc.state().run.kind, 'legacy', 'state 应暴露当前 run')
    svc._runActive = false
    assert.equal(svc.state().run, null)
  } finally { rmTree(root) }
})

test('工作服务：审批单在 state 里可见，刷新不丢，决定后清文件', async () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'Approval')
    svc.create(dir, { id: 'AP-1', title: '审批' })
    svc.goal('start', { title: '改文件' })
    svc.setPermissionMode('build')
    const settings = { model: {}, models: [], web: { enabled: false } }
    const set = svc._toolset(svc.active, settings, null, { onEvent: () => {}, runId: 'run-ap' })
    const pending = set.approve({ name: 'write_file', args: { path: 'a.txt' }, risk: 'write' })
    await new Promise((r) => setTimeout(r, 30))

    const s = svc.state()
    assert.equal(s.approvals.length, 1)
    assert.equal(s.approvals[0].name, 'write_file')
    assert.match(s.approvals[0].approvalId, /^ap-/)
    const file = path.join(dir, '.session', 'pending-approvals.json')
    assert.equal(fs.existsSync(file), true, '待审批应落盘，刷新后 state 才能恢复')

    assert.equal(svc.approve(s.approvals[0].approvalId, 'deny'), true)
    assert.equal(await pending, 'deny')
    assert.equal(svc.state().approvals.length, 0)
    assert.equal(fs.existsSync(file), false, '决定后应清掉落盘文件')
  } finally { rmTree(root) }
})

test('工作服务：进程重启后的旧审批标 stale，不假装还能批', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'StaleApproval')
    svc.create(dir, { id: 'SA-1', title: '旧审批' })
    fs.writeFileSync(path.join(dir, '.session', 'pending-approvals.json'), JSON.stringify({
      version: 1,
      approvals: [{ approvalId: 'ap-old', name: 'run_node', risk: 'exec', callId: 'c-old' }],
    }), 'utf8')

    const again = new WorkService({ root })
    const s = again.open(dir)
    assert.equal(s.approvals.length, 0)
    assert.equal(s.approvalsStale.length, 1)
    assert.equal(s.approvalsStale[0].name, 'run_node')
    assert.equal(fs.existsSync(path.join(dir, '.session', 'pending-approvals.json')), false)
  } finally { rmTree(root) }
})

test('工作服务：finish 中途失败回滚目标、档案和检查点', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'FinishTx')
    svc.create(dir, { id: 'FT-1', title: '完结事务' })
    svc.goal('start', { title: '不能半提交' })
    const archiveBefore = fs.readFileSync(path.join(dir, 'project.md'), 'utf8')
    const checkpointsBefore = fs.readdirSync(path.join(dir, '.session', 'checkpoints')).sort()

    svc.settleRun = () => { throw new Error('settle boom') }
    assert.throws(() => svc.finish({ evidence: ['npm test 通过'] }), /settle boom/)
    const s = svc.state()
    assert.equal(s.goals.current.title, '不能半提交', '失败后目标要回到未完成')
    assert.equal(fs.readFileSync(path.join(dir, 'project.md'), 'utf8'), archiveBefore, '失败后档案不能变')
    assert.deepEqual(fs.readdirSync(path.join(dir, '.session', 'checkpoints')).sort(), checkpointsBefore, '失败后不能留下检查点')

    delete svc.settleRun
    const ok = svc.finish({ evidence: ['npm test 通过'] })
    assert.equal(ok.finish.archiveUpdated, true)
    assert.equal(svc.state().goals.current, null)
  } finally { rmTree(root) }
})

test('工作服务：settleRun 档案写失败会回滚目标、current 和检查点', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root, archiveWriter: () => { throw new Error('archive boom') } })
    const dir = path.join(root, 'SettleTx')
    svc.create(dir, { id: 'ST-1', title: '结算事务' })
    const s = svc.goal('start', { title: '不能半结算' })
    const gid = s.goals.current.id
    svc.appendTurn({ role: 'user', content: '做完了', goalId: gid })
    svc.goal('complete', { id: gid, outcome: 'done' })
    const archiveBefore = fs.readFileSync(path.join(dir, 'project.md'), 'utf8')

    assert.throws(() => svc.settleRun({ completedGoals: [gid], checkpointId: 'C-TX' }), /archive boom/)
    const after = svc.state()
    assert.equal(after.goals.compacted.includes(gid), false, '失败不能标记已结算')
    assert.equal(after.checkpoints.length, 0, '失败不能留下检查点')
    assert.equal(fs.readFileSync(path.join(dir, 'project.md'), 'utf8'), archiveBefore, '失败不能改档案')
  } finally { rmTree(root) }
})

test('工作服务：finish 全部提交后才发 work:settled，失败不发', () => {
  const root = tmpRoot()
  try {
    const events = []
    const bus = { emit: (name, data) => events.push([name, data]) }
    const svc = new WorkService({ root, bus })
    const dir = path.join(root, 'FinishEvent')
    svc.create(dir, { id: 'FE-1', title: '完结事件' })
    svc.goal('start', { title: '要完结' })
    let st = svc.finish({ evidence: ['npm test 通过'] })
    assert.ok(events.some(([name]) => name === 'work:settled'))
    assert.equal(st.finish.archiveUpdated, true)

    const events2 = []
    const bus2 = { emit: (name, data) => events2.push([name, data]) }
    const dir2 = path.join(root, 'FinishEventFail')
    const svc2 = new WorkService({ root, bus: bus2, archiveWriter: () => { throw new Error('boom') } })
    svc2.create(dir2, { id: 'FE-2', title: '完结失败' })
    svc2.goal('start', { title: '失败也不发' })
    assert.throws(() => svc2.finish({ evidence: ['x'] }), /boom/)
    assert.equal(events2.some(([name]) => name === 'work:settled'), false)
  } finally { rmTree(root) }
})
test('工作服务：还有 todo 任务时，一小步收尾会触发继续执行', async () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    svc.create(path.join(root, 'Continue'), { id: 'CT-1', title: '继续工作' })
    const s = svc.goal('start', { title: '做完整件事' })
    const goalId = s.goals.current.id
    const t = svc.task('add', { title: '第二个任务', nextAction: '写测试' })
    const taskId = t.task.id
    const a = svc.active

    assert.equal(svc._shouldContinue({
      stopReason: 'end', text: '第一步做完了。', toolResults: [], toolCalls: 1,
    }, a, goalId), true, '还有 todo 时不能停在“第一步完成”')
    assert.equal(svc._shouldContinue({
      stopReason: 'end', text: '要我继续吗？', toolResults: [], toolCalls: 1,
    }, a, goalId), false, '问用户时不要自动续跑')
    assert.equal(svc._shouldContinue({
      stopReason: 'end', text: '完成。', toolResults: [{ ok: false, text: '审批拒绝' }], toolCalls: 1,
    }, a, goalId), false, '被审批拒绝时不要硬续')
    assert.match(svc._continueMessage(a, goalId), /第二个任务/)

    let calls = 0
    const runner = {
      async run(args) {
        calls += 1
        const history = [...args.messages, { role: 'assistant', content: calls === 1 ? '第一步做完了。' : '全部完成。' }]
        if (calls === 1) {
          return {
            text: '第一步做完了。', stopReason: 'end', history,
            toolResults: [{ name: 'read_file', ok: true, text: 'ok' }],
            toolCalls: 1, toolNames: ['read_file'],
          }
        }
        svc.task('status', { id: taskId, status: 'done', evidence: ['测试通过'] })
        return {
          text: '全部完成。', stopReason: 'end', history,
          toolResults: [{ name: 'write_file', ok: true, text: 'ok' }],
          toolCalls: 1, toolNames: ['write_file'],
        }
      },
    }
    const r = await svc._runWithContinuation({
      runner,
      runArgs: { messages: [{ role: 'user', content: '开始' }] },
      a,
      goalId,
      onStep: async () => {},
      maxContinuations: 1,
    })
    assert.equal(calls, 2)
    assert.equal(r.continuations, 1)
    assert.equal(r.toolResults.length, 2)
    assert.ok(r.toolNames.includes('read_file') && r.toolNames.includes('write_file'))
  } finally { rmTree(root) }
})

test('工作服务：run_node 绕过预检改 project.md/.session 会被撤销', async () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root, blocksDir: path.join(ROOT, 'blocks') })
    const dir = path.join(root, 'ProtectedRun')
    svc.create(dir, { id: 'PR-1', title: '执行保护' })
    svc.goal('start', { title: '跑脚本' })
    const archiveBefore = fs.readFileSync(path.join(dir, 'project.md'), 'utf8')
    const transcriptBefore = fs.readFileSync(path.join(dir, '.session', 'transcript.jsonl'), 'utf8')
    fs.writeFileSync(path.join(dir, 'bad.mjs'), [
      "import fs from 'node:fs'",
      "fs.writeFileSync('project.md', 'HACK')",
      "fs.writeFileSync('.session/transcript.jsonl', 'HACK')",
    ].join('\n'), 'utf8')

    const settings = { model: {}, models: [], web: { enabled: false } }
    const set = svc._toolset(svc.active, settings, null, { onEvent: () => {}, runId: 'run-protected' })
    await assert.rejects(
      () => set.runTool('run_node', { script: 'bad.mjs' }, {}),
      /受保护文件/,
    )
    assert.equal(fs.readFileSync(path.join(dir, 'project.md'), 'utf8'), archiveBefore)
    assert.equal(fs.readFileSync(path.join(dir, '.session', 'transcript.jsonl'), 'utf8'), transcriptBefore)

    fs.writeFileSync(path.join(dir, 'badcmd.js'), "require('fs').writeFileSync('project.md', 'HACK2')\n", 'utf8')
    await assert.rejects(
      () => set.runTool('run_command', { command: 'node', args: ['badcmd.js'] }, {}),
      /受保护文件/,
    )
    assert.equal(fs.readFileSync(path.join(dir, 'project.md'), 'utf8'), archiveBefore)
  } finally { rmTree(root) }
})

test('工作服务：执行保护不误伤运行时流水和后台日志', async () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root, blocksDir: path.join(ROOT, 'blocks') })
    const dir = path.join(root, 'RuntimeLogs')
    svc.create(dir, { id: 'RL-1', title: '运行日志' })
    svc.goal('start', { title: '跑正式命令' })
    fs.writeFileSync(path.join(dir, 'runtime-log.mjs'), [
      "import fs from 'node:fs'",
      "fs.mkdirSync('.session/background', { recursive: true })",
      "fs.appendFileSync('.session/write-journal.jsonl', 'runtime\\n')",
      "fs.appendFileSync('.session/agent-events.jsonl', 'runtime\\n')",
      "fs.writeFileSync('.session/agent-state.json', '{\"version\":1}')",
      "fs.appendFileSync('.session/background/bg-test.log', 'runtime\\n')",
    ].join('\n'), 'utf8')

    const settings = { model: {}, models: [], web: { enabled: false } }
    const set = svc._toolset(svc.active, settings, null, { onEvent: () => {}, runId: 'run-runtime-logs' })
    const r = await set.runTool('run_node', { script: 'runtime-log.mjs' }, {})
    assert.ok(r, '运行时日志写入不应被当成受保护文件篡改')
    assert.match(fs.readFileSync(path.join(dir, '.session', 'write-journal.jsonl'), 'utf8'), /runtime/)
    assert.match(fs.readFileSync(path.join(dir, '.session', 'background', 'bg-test.log'), 'utf8'), /runtime/)
  } finally { rmTree(root) }
})

test('工作服务：压缩后旧 agent-state 失效，不能拿旧 messages 续跑', async () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    const dir = path.join(root, 'Invalidate')
    svc.create(dir, { id: 'IV-1', title: '失效' })
    const s = svc.goal('start', { title: '长任务' })
    const goalId = s.goals.current.id
    svc.appendTurn({ role: 'user', content: '先做一步', goalId })
    svc.appendTurn({ role: 'assistant', content: '做完一步', goalId })
    fs.writeFileSync(path.join(dir, '.session', 'agent-state.json'), JSON.stringify({
      version: 1,
      status: 'interrupted',
      runId: 'run-old',
      goalId,
      text: '先做一步',
      messages: [
        { role: 'system', content: '旧固定头' },
        { role: 'user', content: '先做一步' },
        { role: 'assistant', content: '做完一步' },
      ],
    }), 'utf8')

    svc.compressSegment({ summary: '这一段已经压缩' })
    assert.equal(svc.state().agent.status, 'discarded')
    assert.equal(svc.state().agent.hasMessages, false)
    await assert.rejects(() => svc.resumeStream({ mode: 'continue' }), /没有可继续的运行/)
  } finally { rmTree(root) }
})

test('工作服务：续跑重建固定头，不沿用旧 system 和旧锚点', () => {
  const root = tmpRoot()
  try {
    const svc = new WorkService({ root })
    svc.create(path.join(root, 'ResumeHead'), { id: 'RH-1', title: '续跑头' })
    svc.goal('start', { title: '当前目标' })
    svc.rules('add', { level: 'must', when: '任何时候', do: '续跑必须用新规则' })
    const st = {
      text: '继续做',
      messages: [
        { role: 'system', content: '旧固定头，不能再用' },
        { role: 'user', content: '继续做\n\n【当前锚点】\n【当前目标】旧目标' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: '文件内容' },
        { role: 'user', content: '【ZCode 继续】还有任务没做完' },
      ],
    }
    const out = svc._resumeMessages(svc.active, st)
    assert.equal(out[0].role, 'system')
    assert.match(out[0].content, /续跑必须用新规则/)
    assert.doesNotMatch(out[0].content, /旧固定头/)
    assert.match(out[1].content, /【当前目标】当前目标/)
    assert.doesNotMatch(out[1].content, /旧目标/)
    assert.equal(out[2].role, 'assistant')
    assert.equal(out[3].role, 'tool')
    assert.equal(out[4].role, 'user')
    assert.match(out[4].content, /【ZCode 继续】/, '续跑合成消息不能被原用户话覆盖')
  } finally { rmTree(root) }
})