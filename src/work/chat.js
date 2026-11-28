// chat.js — 工作会话的固定头 + 只追加对话
//
// 和主会话不同：这里不做六槽位动态选材，也没有召回工具循环。
// 头部是人格 + 项目规则 + 上次结算；中间是流水；尾部是当前目标锚点。
import { renderRules } from './rules.js'
import { applyAttachments, textWithAttachments } from '../attachments.js'

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

export function formatNow(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} ${WEEK[d.getDay()]}`
}

export function buildWorkAnchor(current, now = new Date()) {
  const goal = current?.current
  return [
    '【当前锚点】',
    `【当前目标】${goal ? goal.title : '没有当前目标'}`,
    goal?.doneWhen?.length ? `【完成标准】${goal.doneWhen.join('；')}` : '',
    goal?.nonGoals?.length ? `【不要做】${goal.nonGoals.join('；')}` : '',
    '【提醒】只做当前目标；需要旧事时先用 chain_search 查链网，要按顺序看当时完整对话用 memory_recall；完成后用 project_archive 更新项目档案。',
    `【现在】${formatNow(now)}`,
  ].filter(Boolean).join('\n')
}

export function buildWorkHead({ project, current, rules, checkpoint = null, workingSummary = '', activeDecisions = [], tasks = [], workspace = '', systemAppend = '' }) {
  const goal = current?.current
  const head = [
    '你是星枢的工作会话助手。',
    `当前项目：${project?.title || ''}（${project?.id || ''}）。`,
    '项目规则（必须遵守）：',
    renderRules(rules) || '（还没有规则）',
    '需要改任务、子目标、决策或规则时，直接用 work_task / work_goal / work_decision / work_rule 工具；先 list 再改，不要只在回答里描述。完成当前目标和结算仍由用户按钮决定。',
    '工具名只能从本轮 tools 列表里选。不要发明 run_task / bash / shell；任务队列用 work_task，执行命令用 run_command，跑临时脚本用 run_node。',
    '更新项目档案用 project_archive：先 list_sections 看结构；update_section 只改已有节（不存在会报错），add_section 才新增，append_log 追加，delete_section 删节（confirm=true），dedupe_sections 合并重复标题（confirm=true，keep=last）；重复标题用 occurrence。不要用 write_file/edit_file 改 project.md。',
    '没有目标也可以先读项目、回答问题或提出方案；要开始一轮工作再 work_goal start。',
    '完成状态以工具回执为准：没做就说没做，给下一步；写完文件用 read_file 或 run_command 回读一次。',
    '【工作方式】不要只做一小步就汇报。只要任务队列里还有 todo/doing，就继续调用工具推进；做完一个先更新任务状态，再接着做下一个。只有目标完成、必须让用户决定、或工具失败无法继续时才结束本轮；不要用“下一步…”代替现在执行。',
    '长驻服务（dev server / watch）用 run_command 的 background:true 启动，读返回的日志和端口，再用前台命令探测；不要在前台等它退出。停止自己的后台进程用 stop_background。',
    '权限模式由用户选择；被预检拦截或权限限制时，直接说明原因并调整方案，不要反复尝试绕过。',
  ]
  if (workspace) head.push('工作区根目录：' + workspace + '\n文件工具只能在这个目录内读写；写入和执行会按当前权限模式和预检规则处理。')
  if (Array.isArray(tasks) && tasks.length) {
    head.push('当前任务队列：\n' + tasks.map((t) => {
      const dep = t.dependsOn?.length ? ' 依赖 ' + t.dependsOn.join('、') : ''
      const next = t.nextAction ? ' 下一步：' + t.nextAction : ''
      const block = t.status === 'blocked' && t.blockedReason ? ' 阻塞：' + t.blockedReason : ''
      return `- [${t.status}] ${t.title}${dep}${next}${block}（${t.id}）`
    }).join('\n'))
    head.push('做事时先把当前任务标成 doing；完成要有 evidence；卡住标 blocked 并写原因。')
  }
  if (checkpoint?.summary && checkpoint.kind !== 'segment') head.push('上次结算：' + checkpoint.summary)
  if (workingSummary) head.push('已压缩的上下文（摘要）：\n' + String(workingSummary))
  if (Array.isArray(activeDecisions) && activeDecisions.length) {
    head.push('仍然生效的决策：\n' + activeDecisions.map((d) => {
      if (typeof d === 'string') return '- ' + d
      const extra = [
        d.why ? '原因：' + d.why : '',
        Array.isArray(d.rejected) && d.rejected.length ? '否掉：' + d.rejected.join('、') : '',
      ].filter(Boolean).join('；')
      return '- ' + (d.d || d.text || '') + (extra ? '（' + extra + '）' : '')
    }).filter((x) => x !== '- ').join('\n'))
  }
  if (systemAppend) head.push(String(systemAppend))
  return head.join('\n')
}

export function buildWorkMessages({ project, current, rules, transcript = [], text = '', checkpoint = null, workingSummary = '', activeDecisions = [], tasks = [], workspace = '', attachments = [], now = new Date(), systemAppend = '' }) {
  const head = buildWorkHead({ project, current, rules, checkpoint, workingSummary, activeDecisions, tasks, workspace, systemAppend })
  const anchor = buildWorkAnchor(current, now)

  const history = (transcript || [])
    .filter((t) => t && (t.role === 'user' || t.role === 'assistant') && t.kind !== 'tool')
    .map((t) => ({ role: t.role, content: String(t.modelContent ?? t.content ?? '') }))
    .filter((m) => m.content.trim())

  // 锚点必须跟着“这一条 user 消息”走，不能单独插成一条 system：
  // 单独插会让它随历史增长而前移，第二次请求的前缀从锚点处就断了，缓存全灭。
  // 同时把“发出去的完整 user 内容”存进 transcript 的 modelContent，
  // 下一轮历史才能原样复现上一轮的前缀。
  const userContent = textWithAttachments(String(text), attachments) + (anchor ? '\n\n' + anchor : '')
  return applyAttachments([
    { role: 'system', content: head },
    ...history,
    { role: 'user', content: userContent },
  ], attachments)
}