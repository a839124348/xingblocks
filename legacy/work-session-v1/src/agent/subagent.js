// agent/subagent.js — 子代理工具
//
// 只拿结果：子代理有自己的 messages 和工具循环，不继承主会话上下文；
// 外层只收到它的最终结果，不把子代理的思考过程塞回主历史。
import { AgentRunner } from './runner.js'

export const SUBAGENT_TOOL = {
  type: 'function',
  function: {
    name: 'subagent',
    description: '开一个隔离子代理去做一件明确的小任务。子代理不继承当前对话，只返回结果、证据和未完成项。适合并行查资料、独立核对、拆分长任务。',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '要子代理完成的具体任务' },
        focus: { type: 'string', description: '重点检查什么，可空' },
        evidence: { type: 'string', description: '需要什么形式的证据，可空' },
        maxSteps: { type: 'integer', description: '最多工具步数，默认 4，最大 8' },
      },
      required: ['task'],
    },
  },
}

export const SUBAGENT_MANY_TOOL = {
  type: 'function',
  function: {
    name: 'subagent_many',
    description: '并行跑多个独立子任务，把结果合并、去掉重复行后只返回一份汇总。适合同时查几个方向或分别核对几件事。',
    parameters: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: '要并行执行的子任务，最多 4 个',
          items: {
            type: 'object',
            properties: {
              task: { type: 'string' },
              focus: { type: 'string' },
              evidence: { type: 'string' },
            },
            required: ['task'],
          },
        },
        maxSteps: { type: 'integer', description: '每个子代理最多工具步数，默认 3，最大 6' },
      },
      required: ['tasks'],
    },
  },
}

function pickSubagentModel(settings, fallback) {
  const id = String(settings?.subagent?.modelId || '')
  if (!id) return fallback
  return (settings.models || []).find((m) => m.id === id) || fallback
}

export async function runSubagent(args = {}, {
  settings,
  model,
  tools = [],
  toolMeta = {},
  runTool,
  signal,
  onEvent = () => {},
  maxSteps = 4,
  log = () => {},
  streamFn,
} = {}) {
  const task = String(args.task || '').trim()
  if (!task) throw new Error('子代理需要 task')
  if (typeof runTool !== 'function') throw new Error('子代理需要 runTool')

  const focus = String(args.focus || '').trim()
  const evidence = String(args.evidence || '').trim()
  const steps = Math.max(1, Math.min(8, Number(args.maxSteps) || Number(maxSteps) || 4))
  const messages = [
    {
      role: 'system',
      content: [
        '你是星枢的子代理，只负责被交办的子任务。',
        '不继承父会话历史，不写项目档案，不做结算，不再调用 subagent。',
        '只返回可核验的结果：做了什么、依据/来源、没完成什么。',
        '需要工具就用工具；不能确认的事明确说不确定，不要编。',
      ].join('\n'),
    },
    {
      role: 'user',
      content: [
        '子任务：' + task,
        focus ? '重点：' + focus : '',
        evidence ? '证据要求：' + evidence : '',
      ].filter(Boolean).join('\n'),
    },
  ]

  onEvent({ type: 'subagent.start', task, maxSteps: steps })
  const runner = new AgentRunner({
    maxSteps: steps,
    log,
    ...(typeof streamFn === 'function' ? { streamFn } : {}),
  }).withConfig(pickSubagentModel(settings, model))
  let toolCount = 0
  try {
    const result = await runner.run({
      messages,
      tools,
      toolMeta,
      runTool,
      signal,
      onEvent: (e) => {
        if (e.type === 'tool.start') {
          toolCount++
          onEvent({ type: 'subagent.progress', stage: 'tool', name: e.name, callId: e.callId })
        } else if (e.type === 'tool.result') {
          onEvent({ type: 'subagent.progress', stage: 'result', name: e.name, callId: e.callId, ok: e.ok })
        } else if (e.type === 'turn.end') {
          onEvent({ type: 'subagent.progress', stage: 'done', tools: toolCount })
        }
      },
    })
    onEvent({ type: 'subagent.end', ok: true, tools: toolCount, usage: result.usage || null })
    return {
      text: String(result.text || '').trim(),
      data: { usage: result.usage || null, tools: toolCount, stopReason: result.stopReason },
    }
  } catch (e) {
    onEvent({ type: 'subagent.end', ok: false, error: e.message || String(e), tools: toolCount })
    throw e
  }
}

function addUsage(sum, usage) {
  if (!usage) return
  for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens',
    'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens',
    'cache_read_input_tokens', 'cache_creation_input_tokens']) {
    if (usage[k] != null) sum[k] = (Number(sum[k]) || 0) + Number(usage[k])
  }
}

function normLineKey(line) {
  const t = String(line || '').trim()
  if (!t) return ''
  return t
    .replace(/^[-*•·\d.、)\s]+/, '')
    .replace(/[。；;，,]+$/, '')
    .trim()
    .toLowerCase()
}

function dedupeLines(text) {
  const seen = new Set()
  const out = []
  for (const line of String(text || '').split('\n')) {
    const key = normLineKey(line)
    if (key && seen.has(key)) continue
    if (key) seen.add(key)
    out.push(line)
  }
  return out.join('\n').trim()
}

function extractUrls(text) {
  const out = new Set()
  for (const m of String(text || '').matchAll(/https?:\/\/[^\s)\]）>",]+/g)) {
    out.add(m[0].replace(/[.,;:]+$/, ''))
  }
  return [...out]
}

/** 并行跑多个子任务，合并成一份去重后的结果。单个失败不拖垮整组。 */
export async function runSubagentMany(args = {}, {
  settings,
  model,
  tools = [],
  toolMeta = {},
  runTool,
  signal,
  onEvent = () => {},
  maxSteps = 3,
  log = () => {},
  streamFn,
} = {}) {
  const tasks = (Array.isArray(args.tasks) ? args.tasks : [])
    .map((t) => (typeof t === 'string' ? { task: t } : t))
    .filter((t) => String(t?.task || '').trim())
    .slice(0, 4)
  if (!tasks.length) throw new Error('subagent_many 需要至少一个 task')
  const steps = Math.max(1, Math.min(6, Number(args.maxSteps) || Number(maxSteps) || 3))
  onEvent({ type: 'subagent.start', task: 'multiple', tasks: tasks.length, maxSteps: steps })

  const settled = await Promise.allSettled(tasks.map((t, i) => runSubagent(
    { ...t, maxSteps: steps },
    { settings, model, tools, toolMeta, runTool, signal, onEvent, maxSteps: steps, log, streamFn },
  )))
  const usage = {}
  const sections = []
  const urls = new Set()
  let okCount = 0
  settled.forEach((r, i) => {
    const title = '【子任务 ' + (i + 1) + '：' + String(tasks[i].task).slice(0, 120) + '】'
    if (r.status === 'fulfilled') {
      okCount++
      addUsage(usage, r.value.data?.usage)
      const body = String(r.value.text || '').trim()
      for (const u of extractUrls(body)) urls.add(u)
      sections.push(title + '\n' + body)
    } else {
      sections.push(title + '\n失败：' + (r.reason?.message || String(r.reason)))
    }
  })
  let text = dedupeLines(sections.join('\n\n'))
  if (urls.size) text += '\n\n【合并来源】\n' + [...urls].map((u) => '- ' + u).join('\n')
  onEvent({ type: 'subagent.end', ok: okCount > 0, tasks: tasks.length, okCount, usage: Object.keys(usage).length ? usage : null })
  return {
    text,
    data: {
      usage: Object.keys(usage).length ? usage : null,
      tasks: tasks.length,
      ok: okCount,
      sources: [...urls],
    },
  }
}