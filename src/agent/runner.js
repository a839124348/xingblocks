// agent/runner.js — 共用 AgentRunner
//
// 模型流式输出 → 工具调用 → 调度执行 → 结果回填 → 继续模型。
// 只负责运行时；项目规则、结算、记忆由调用方提供。
import { chatStreamEvents } from '../openai.js'
import { ToolScheduler } from './scheduler.js'
import { DEFAULT_MAX_STEPS, resolveStepLimit } from './limits.js'

function addUsage(sum, usage) {
  if (!usage) return
  for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens',
    'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens',
    'cache_read_input_tokens', 'cache_creation_input_tokens']) {
    if (usage[k] != null) sum[k] = (Number(sum[k]) || 0) + Number(usage[k])
  }
}

/** 旧工具结果只留摘要：临时结果压得更狠，证据类保留更久；最近两批保持完整。 */
function trimOldToolResults(history, retentionByCall = new Map(), { keepRecent = 2, temporaryBudget = 600, evidenceBudget = 1800 } = {}) {
  const idx = []
  for (let i = 0; i < history.length; i++) if (history[i]?.role === 'tool') idx.push(i)
  const recent = new Set(idx.slice(-keepRecent))
  for (const i of idx) {
    if (recent.has(i)) continue
    const s = String(history[i].content || '')
    const budget = retentionByCall.get(String(history[i].tool_call_id || '')) === 'evidence' ? evidenceBudget : temporaryBudget
    if (s.length <= budget) continue
    history[i] = {
      ...history[i],
      content: s.slice(0, budget) + '\n…（旧工具结果已压缩；需要原文重新查一次）',
    }
  }
}

export class AgentRunner {
  constructor({
    streamFn = chatStreamEvents,
    scheduler = new ToolScheduler(),
    maxSteps = DEFAULT_MAX_STEPS,
    log = () => {},
  } = {}) {
    this.streamFn = streamFn
    this.scheduler = scheduler
    this.maxSteps = resolveStepLimit(maxSteps)
    this.log = log
  }

  async run({
    messages,
    tools = [],
    toolMeta = {},
    toolAliases = {},
    runTool,
    signal,
    onEvent = () => {},
    onStep,
    approve,
    maxSteps = this.maxSteps,
  } = {}) {
    if (typeof runTool !== 'function') throw new Error('AgentRunner 需要 runTool')
    const emit = (e) => { try { onEvent(e) } catch { /* 观测失败不影响执行 */ } }
    const history = (Array.isArray(messages) ? messages : []).slice()
    const usage = {}
    const retentionByCall = new Map()
    const steps = resolveStepLimit(maxSteps, this.maxSteps)
    let final = ''
    let sawText = false
    let stopReason = 'end'
    let toolCallCount = 0
    const toolNames = []
    const toolResults = []
    const aliases = toolAliases && typeof toolAliases === 'object' ? toolAliases : {}

    for (let step = 1; step <= steps; step++) {
      const r = await this.streamFn(this._cfg || {}, {
        messages: history,
        tools,
        signal,
        onEvent: (e) => {
          if (e.type === 'text') {
            sawText = true
            emit({ type: 'text.delta', delta: e.delta })
          } else if (e.type === 'reasoning') {
            emit({ type: 'reasoning.chunk', delta: e.delta })
          }
        },
      })
      // streamFn 的配置由 _cfg 注入；见 withConfig。
      addUsage(usage, r.usage)
      const rawCalls = Array.isArray(r.toolCalls) ? r.toolCalls : []
      const calls = rawCalls.map((c) => {
        const from = String(c?.function?.name || '')
        const to = aliases[from]
        if (!to || to === from) return c
        emit({ type: 'tool.alias', callId: c.id, from, to })
        return { ...c, function: { ...(c.function || {}), name: to } }
      })
      toolCallCount += calls.length
      for (const c of calls) {
        const n = String(c?.function?.name || '')
        if (n) toolNames.push(n)
      }
      if (!calls.length) {
        final = String(r.text || '').trim()
        break
      }

      history.push({ role: 'assistant', content: r.text || '', tool_calls: calls })
      const results = await this.scheduler.run(calls, {
        toolMeta,
        signal,
        onEvent: emit,
        runTool,
        approve,
      })
      for (const x of results) {
        addUsage(usage, x.usage)
        if (x.retention) retentionByCall.set(String(x.callId || ''), x.retention)
        toolResults.push({
          name: String(x.name || ''),
          ok: x.ok === true,
          text: String(x.text || '').slice(0, 4000),
        })
        history.push({ role: 'tool', tool_call_id: x.callId, content: x.text })
      }
      trimOldToolResults(history, retentionByCall)
      try {
        await onStep?.({ step, history: history.slice(), usage: Object.keys(usage).length ? { ...usage } : null })
        emit({ type: 'checkpoint', step })
      } catch (e) {
        emit({ type: 'checkpoint.error', step, error: e.message || String(e) })
      }
      if (step === steps) stopReason = 'max-steps'
    }

    if (!final && stopReason === 'max-steps') {
      const r = await this.streamFn(this._cfg || {}, {
        messages: [...history, { role: 'user', content: '工具步骤已达上限，请停止调用工具，直接汇报当前结果、依据和未完成项。' }],
        tools: [],
        signal,
        onEvent: (e) => {
          if (e.type === 'text') {
            sawText = true
            emit({ type: 'text.delta', delta: e.delta })
          } else if (e.type === 'reasoning') {
            emit({ type: 'reasoning.chunk', delta: e.delta })
          }
        },
      })
      addUsage(usage, r.usage)
      final = String(r.text || '').trim()
    }
    if (!final) {
      final = '（模型没有给出最终回答）'
      stopReason = 'empty'
    }
    if (!sawText) emit({ type: 'text.delta', delta: final })
    history.push({ role: 'assistant', content: final })

    const out = { text: final, usage: Object.keys(usage).length ? usage : null, history, stopReason, toolCalls: toolCallCount, toolNames: [...new Set(toolNames)], toolResults }
    emit({ type: 'turn.end', text: final, usage: out.usage, stopReason })
    return out
  }

  /** 给 streamFn 注入模型配置，避免每个调用点都传一遍。 */
  withConfig(cfg) {
    this._cfg = cfg
    return this
  }
}