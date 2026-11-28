// work/plan-tools.js — 让模型用对话管理工作会话结构
//
// 目标/子目标/决策/规则都走 WorkService 的既有方法，不直接写文件。
// 完成当前目标和结算仍由用户按钮决定；这里只做“加/改/暂停/恢复/退休”。

export const WORK_GOAL_TOOL = {
  type: 'function',
  function: {
    name: 'work_goal',
    description: '管理工作会话目标与子目标。先 list；start 开始新目标；change 修改当前目标；pause/resume 暂停或恢复；subgoal_add/subgoal_done 管理子目标。完成当前目标/结算仍由用户按钮决定，不要调用这里完成目标。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'start', 'change', 'pause', 'resume', 'subgoal_add', 'subgoal_done'],
        },
        id: { type: 'string', description: 'resume / subgoal_done 用的目标或子目标 id' },
        title: { type: 'string', description: 'start/change/subgoal_add 的标题' },
        doneWhen: { type: 'array', items: { type: 'string' }, description: '完成标准' },
        nonGoals: { type: 'array', items: { type: 'string' }, description: '不要做的事' },
        reason: { type: 'string', description: 'pause/resume/change 的原因' },
      },
      required: ['action'],
    },
  },
}

export const WORK_DECISION_TOOL = {
  type: 'function',
  function: {
    name: 'work_decision',
    description: '记录当前目标下仍然生效的决策。add 需要 d（选了什么）和 why（为什么），rejected 可选；list 查看。决策只追加，结算时进链节点。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add'] },
        d: { type: 'string', description: '做了什么决定' },
        why: { type: 'string', description: '为什么这样决定' },
        rejected: { type: 'array', items: { type: 'string' }, description: '否掉的方案' },
      },
      required: ['action'],
    },
  },
}

export const WORK_RULE_TOOL = {
  type: 'function',
  function: {
    name: 'work_rule',
    description: '管理项目规则卡。list/add/replace/retire；add 需要 level/when/do；replace 需要 id + 新的 level/when/do；retire 需要 id + why。规则只收“以后怎么做”，不收故事。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'replace', 'retire'] },
        id: { type: 'string', description: 'replace/retire 的规则 id' },
        level: { type: 'string', enum: ['must', 'never', 'should'] },
        when: { type: 'string', description: '什么场景适用' },
        do: { type: 'string', description: '具体动作' },
        why: { type: 'string', description: 'retire 的原因' },
      },
      required: ['action'],
    },
  },
}

function goalSummary(state = {}) {
  const goals = state.goals || {}
  const g = goals.current
  const lines = []
  if (!g) lines.push('当前没有目标。')
  else {
    lines.push(`当前目标：${g.title}（${g.id}）`)
    if (g.doneWhen?.length) lines.push('完成标准：' + g.doneWhen.join('；'))
    if (g.nonGoals?.length) lines.push('不要做：' + g.nonGoals.join('；'))
    const subs = g.subGoals || goals.subGoals || []
    if (subs.length) {
      lines.push('子目标：')
      for (const s of subs) lines.push(`- [${s.status || 'todo'}] ${s.title}（${s.id}）`)
    }
  }
  const paused = goals.paused || []
  if (paused.length) lines.push('暂停的目标：' + paused.map((x) => `${x.title}（${x.id}）`).join('；'))
  const done = goals.done || []
  if (done.length) lines.push('已完成目标：' + done.length + ' 个')
  return lines.join('\n')
}

export function runWorkGoalTool(args = {}, { service } = {}) {
  if (!service) throw new Error('work_goal 缺 service')
  const action = String(args.action || 'list')
  if (action === 'list') return { text: goalSummary(service.state()), data: service.state() }

  let state
  if (action === 'start' || action === 'change') {
    const title = String(args.title || '').trim()
    if (!title) throw new Error(action + ' 需要 title')
    state = service.goal(action, {
      title,
      doneWhen: args.doneWhen,
      nonGoals: args.nonGoals,
      reason: args.reason || '',
    })
  } else if (action === 'pause') {
    state = service.goal('pause', { reason: args.reason || '' })
  } else if (action === 'resume') {
    const id = String(args.id || '').trim()
    if (!id) throw new Error('resume 需要 id')
    state = service.goal('resume', { id, reason: args.reason || '' })
  } else if (action === 'subgoal_add') {
    const title = String(args.title || '').trim()
    if (!title) throw new Error('subgoal_add 需要 title')
    state = service.goal('subgoal_add', { title, doneWhen: args.doneWhen })
  } else if (action === 'subgoal_done') {
    const id = String(args.id || '').trim()
    if (!id) throw new Error('subgoal_done 需要 id')
    state = service.goal('subgoal_done', { id })
  } else {
    throw new Error('未知目标动作：' + action)
  }

  const verb = {
    start: '已开始目标', change: '已修改当前目标', pause: '已暂停当前目标',
    resume: '已恢复目标', subgoal_add: '已新增子目标', subgoal_done: '已完成子目标',
  }[action] || '已更新目标'
  return { text: verb + '。\n' + goalSummary(state), data: state }
}

function decisionSummary(state = {}) {
  const list = Array.isArray(state.decisions) ? state.decisions : []
  if (!list.length) return '（当前没有生效决策）'
  return '生效决策：\n' + list.map((d) => {
    const extra = [d.why ? '原因：' + d.why : '', d.rejected?.length ? '否掉：' + d.rejected.join('、') : '']
      .filter(Boolean).join('；')
    return `- ${d.d || d.text || ''}（${d.id || ''}${extra ? '；' + extra : ''}）`
  }).join('\n')
}

export function runWorkDecisionTool(args = {}, { service } = {}) {
  if (!service) throw new Error('work_decision 缺 service')
  const action = String(args.action || 'list')
  if (action === 'list') {
    const state = service.state()
    return { text: decisionSummary(state), data: state }
  }
  if (action !== 'add') throw new Error('未知决策动作：' + action)
  const state = service.decision({ d: args.d, why: args.why, rejected: args.rejected })
  return { text: '已记录决策。\n' + decisionSummary(state), data: state }
}

function ruleSummary(state = {}) {
  return state.rules?.rendered || '（规则卡为空）'
}

export function runWorkRuleTool(args = {}, { service } = {}) {
  if (!service) throw new Error('work_rule 缺 service')
  const action = String(args.action || 'list')
  if (action === 'list') {
    const state = service.state()
    return { text: ruleSummary(state), data: state }
  }

  let state
  if (action === 'add') {
    state = service.rules('add', {
      level: args.level,
      when: args.when,
      do: args.do,
      source: '工作会话模型',
    })
  } else if (action === 'replace') {
    const id = String(args.id || '').trim()
    if (!id) throw new Error('replace 需要 id')
    if (!args.level || !args.when || !args.do) throw new Error('replace 需要完整的 level / when / do')
    state = service.rules('replace', {
      id,
      level: args.level,
      when: args.when,
      do: args.do,
      source: '工作会话模型',
    })
  } else if (action === 'retire') {
    const id = String(args.id || '').trim()
    if (!id) throw new Error('retire 需要 id')
    state = service.rules('retire', { id, why: args.why || '' })
  } else {
    throw new Error('未知规则动作：' + action)
  }

  const verb = { add: '已新增规则', replace: '已替换规则', retire: '已退休规则' }[action] || '已更新规则'
  return { text: verb + '。\n' + ruleSummary(state), data: state }
}