// work/task-tool.js — 给工作会话模型的任务队列工具
//
// 模型可以自己拆任务、标进行中、完成、阻塞、写下一步。
// 真正落盘仍走 WorkService.task → tasks.js，不直接写文件。
import { hasUnresolvedEvidence } from './tasks.js'

export const WORK_TASK_TOOL = {
  type: 'function',
  function: {
    name: 'work_task',
    description: '管理当前目标的任务队列。先 list 看现状；add 加任务；update 改标题/下一步/依赖；start 标进行中；complete 要 evidence；block 卡住写 reason；remove 删除。不要把目标拆成空泛口号。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'audit', 'add', 'update', 'start', 'complete', 'block', 'next', 'remove'],
          description: 'list / add / update / start / complete / block / next / remove',
        },
        id: { type: 'string', description: '任务 id（update/start/complete/block/next/remove 必填）' },
        title: { type: 'string', description: 'add/update 时的任务标题' },
        dependsOn: { type: 'array', items: { type: 'string' }, description: 'add 时依赖的任务 id' },
        nextAction: { type: 'string', description: '下一步做什么' },
        evidence: {
          oneOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'string' } },
          ],
          description: 'complete 时的证据/结果',
        },
        reason: { type: 'string', description: 'block 时的阻塞原因' },
      },
      required: ['action'],
    },
  },
}

function formatTasks(tasks = [], counts = null) {
  const lines = []
  if (counts) lines.push(`任务：todo ${counts.todo} · doing ${counts.doing} · blocked ${counts.blocked} · done ${counts.done}`)
  for (const t of tasks) {
    const bits = [`[${t.status}] ${t.title} (${t.id})`]
    if (t.dependsOn?.length) bits.push('依赖 ' + t.dependsOn.join('、'))
    if (t.nextAction) bits.push('下一步：' + t.nextAction)
    if (t.blockedReason) bits.push('阻塞：' + t.blockedReason)
    lines.push('- ' + bits.join('；'))
  }
  return lines.join('\n') || '（任务队列为空）'
}

export function runWorkTaskTool(args = {}, { service } = {}) {
  if (!service) throw new Error('work_task 缺 service')
  const action = String(args.action || 'list')
  if (action !== 'list' && action !== 'audit' && !service.state().goals?.current) {
    throw new Error('还没有当前目标，先用 work_goal start 开始一个目标')
  }
  if (action === 'list') {
    const r = service.tasks()
    return { text: formatTasks(r.tasks, r.counts), data: r }
  }
  if (action === 'audit') {
    const r = service.task('audit')
    const list = r.reopened || []
    return {
      text: list.length
        ? '已重新打开 ' + list.length + ' 个假完成任务：\n' + list.map((t) => '- ' + t.title).join('\n')
        : '没有需要重新打开的任务。',
      data: r,
    }
  }
  if (action === 'add') {
    const r = service.task('add', {
      title: args.title,
      dependsOn: args.dependsOn,
      nextAction: args.nextAction,
    })
    return { text: '已新增任务：' + (r.task?.title || '') + '\n' + formatTasks(r.tasks, r.taskCounts), data: r }
  }
  const id = String(args.id || '').trim()
  if (!id) throw new Error('这个动作需要任务 id')
  if (action === 'update') {
    if (args.title == null && args.nextAction == null && args.dependsOn == null) {
      throw new Error('update 至少要改 title / nextAction / dependsOn 之一')
    }
    const r = service.task('update', {
      id,
      title: args.title,
      nextAction: args.nextAction,
      dependsOn: args.dependsOn,
    })
    return { text: '已更新任务。\n' + formatTasks(r.tasks, r.taskCounts), data: r }
  }
  if (action === 'remove') {
    const r = service.task('remove', { id })
    return { text: '已删除任务。\n' + formatTasks(r.tasks, r.taskCounts), data: r }
  }
  if (action === 'start') {
    const r = service.task('status', { id, status: 'doing', nextAction: args.nextAction })
    return { text: '已开始。\n' + formatTasks(r.tasks, r.taskCounts), data: r }
  }
  if (action === 'complete') {
    const evidence = (Array.isArray(args.evidence) ? args.evidence : [args.evidence])
      .map((x) => String(x || '').trim()).filter(Boolean)
    if (!evidence.length) throw new Error('complete 需要 evidence：写测试结果、命令/回执、文件回读或可核验的结果')
    const weak = /^(done|ok|完成|好了|无|没有|未说明|n\/a|na)$/i
    if (!evidence.some((x) => !weak.test(x))) throw new Error('evidence 太笼统：写具体测试/命令/回读结果，不能只写“完成”')
    if (evidence.some(hasUnresolvedEvidence)) {
      throw new Error('evidence 里还有未解决项（未解决/无法/禁删/残留/占位/作废/失败/exit 非0），不能标 done；继续处理或标 blocked')
    }
    const r = service.task('status', { id, status: 'done', evidence, nextAction: args.nextAction })
    return { text: '已完成。\n' + formatTasks(r.tasks, r.taskCounts), data: r }
  }
  if (action === 'block') {
    const r = service.task('status', { id, status: 'blocked', blockedReason: args.reason || args.nextAction || '未说明' })
    return { text: '已标记阻塞。\n' + formatTasks(r.tasks, r.taskCounts), data: r }
  }
  if (action === 'next') {
    const r = service.task('update', { id, nextAction: args.nextAction })
    return { text: '已更新下一步。\n' + formatTasks(r.tasks, r.taskCounts), data: r }
  }
  throw new Error('未知任务动作：' + action)
}