// agent.tool — 工具循环
//
// 模型说"我要调 X"，这里执行，把结果喂回去，直到它给出回答。
// 两道保险（都是 v0 用真实事故换来的）：
//   1. 停滞检测：连续 stallLimit 次拿到一样的结果 → 判定原地打转，停
//   2. 强制交账：任何非正常结束都多跑一次"收尾调用"，输出四段，绝不返回占位符
import { pathToFileURL } from 'node:url'
import { chat } from '../../src/openai.js'

const DEFAULTS = { maxRounds: 12, stallLimit: 4 }

export async function handler(input, ctx) {
  const messages = (Array.isArray(input) ? input : input?.messages ?? []).slice()
  const specs = Array.isArray(ctx.config.tools) ? ctx.config.tools : []
  const defs = specs.map((s) => ({
    type: 'function',
    function: { name: s.name, description: s.description, parameters: s.parameters ?? { type: 'object', properties: {} } },
  }))
  const byName = new Map(specs.map((s) => [s.name, s]))

  const maxRounds = Number(ctx.config.maxRounds) || DEFAULTS.maxRounds
  const stallLimit = Number(ctx.config.stallLimit) || DEFAULTS.stallLimit

  // 观察者：画布用它实时显示"AI 正在干什么"。出错不影响主流程。
  const notify = (e) => { try { ctx.config.onEvent?.(e) } catch { /* 忽略 */ } }

  const usageSum = { hit: 0, miss: 0 }
  const trail = []   // 每次工具调用的签名，用来判"有没有前进"
  let answer = ''
  let stopReason = ''

  notify({ type: 'start', rounds: maxRounds })

  for (let round = 1; round <= maxRounds; round++) {
    const { message: msg, usage } = await chat(ctx.config, { messages, tools: defs })
    if (usage) {
      usageSum.hit += usage.prompt_cache_hit_tokens ?? usage.cache_read_input_tokens ?? 0
      usageSum.miss += usage.prompt_cache_miss_tokens ?? usage.cache_creation_input_tokens ?? usage.prompt_tokens ?? 0
    }
    const calls = msg.tool_calls ?? []

    if (calls.length === 0) {
      answer = msg.content ?? ''
      break
    }

    messages.push({ role: 'assistant', content: msg.content ?? '', tool_calls: calls })

    for (const call of calls) {
      const name = call.function?.name
      const spec = byName.get(name)
      let args = {}
      let result
      try {
        args = JSON.parse(call.function.arguments || '{}')
      } catch {
        args = {}
      }
      notify({ type: 'tool', phase: 'call', round, name, args })

      try {
        if (!spec) throw new Error('没有这个工具：' + name)
        result = await runTool(spec, args, ctx)
      } catch (e) {
        result = { error: e.message }
      }

      const text = JSON.stringify(result)
      messages.push({ role: 'tool', tool_call_id: call.id, content: text })
      trail.push(name + ':' + shortHash(text))
      notify({
        type: 'tool',
        phase: 'result',
        round,
        name,
        ok: !result?.error,
        preview: text.slice(0, 400),
      })
    }

    const tail = trail.slice(-stallLimit)
    if (tail.length === stallLimit && tail.every((s) => s === tail[0])) {
      stopReason = `连续 ${stallLimit} 次拿到一样的结果，判断在原地打转`
      break
    }
  }

  {
    const den = usageSum.hit + usageSum.miss
    if (den) {
      ctx.state.shared.set('last.usage', { prompt_cache_hit_tokens: usageSum.hit, prompt_cache_miss_tokens: usageSum.miss })
      ctx.log('缓存命中: ' + usageSum.hit + '/' + den + '（' + Math.round(usageSum.hit / den * 100) + '%）')
    }
  }

  if (!answer) {
    notify({ type: 'handover', reason: stopReason || `到了 ${maxRounds} 轮还没得出结论` })
    answer = await handOver(ctx, messages, stopReason || `到了 ${maxRounds} 轮还没得出结论`)
  }

  for (const ch of answer) ctx.emit('chunk', { delta: ch })
  ctx.emit('answer', answer)
  ctx.emit('chunk', { done: true })
  notify({ type: 'answer', text: answer })

  const hist = ctx.state.shared.get('history') ?? []
  ctx.state.shared.set('history', [...hist, { role: 'assistant', content: answer }])
}

/** 调一个工具积木：动态 import 它的入口，调 run(args, ctx) */
async function runTool(spec, args, ctx) {
  const block = ctx.registry.get(spec.block)
  if (!block) throw new Error('工具积木没登记：' + spec.block)
  const mod = await import(pathToFileURL(block.entry).href)
  if (typeof mod.run !== 'function') throw new Error(spec.block + ' 没有导出 run(args)')
  // 工具的权限边界跟主配置走：root 是读的边界，only 是写的边界。
  // spec.op 让同一块积木承担多个工具名（画布操作就是这样）；toolEnv 传平台侧上下文。
  const input = spec.op ? { ...args, __op: spec.op } : args
  const env = { root: ctx.config.root, only: ctx.config.toolOnly, ...(ctx.config.toolEnv ?? {}) }
  return await mod.run(input, { config: env })
}

/** 收尾调用：不带工具，只要四段交账 */
async function handOver(ctx, messages, reason) {
  const nudge = [
    ...messages,
    {
      role: 'user',
      content: `（${reason}。现在停止使用工具，直接用四段话交账：1 做成了什么 2 关键发现 3 还剩什么 4 卡在哪。）`,
    },
  ]
  try {
    const { message: m } = await chat(ctx.config, { messages: nudge, tools: [] })
    return m.content?.trim() || '（模型没有给出交账内容）'
  } catch (e) {
    return `（${reason}；交账调用也失败了：${e.message}）`
  }
}

/** 短哈希：判"结果有没有变"够用，不做安全用途 */
function shortHash(s) {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16)
}