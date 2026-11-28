// loop.js — ZCode 标准工作循环
//
// 单 Agent 循环：模型 → 工具 → 回执 → 继续模型。
// 模型提前收尾时，只有“任务未清空 / 工具失败 / 明确说未完成”才自动续跑；
// 问用户、等审批、或达到上限就停，避免死循环。

function addUsage(total, next) {
  if (!next || typeof next !== 'object') return total
  for (const k of [
    'prompt_tokens', 'completion_tokens', 'total_tokens',
    'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens',
    'cache_read_input_tokens', 'cache_creation_input_tokens',
  ]) {
    if (next[k] != null) total[k] = (Number(total[k]) || 0) + Number(next[k])
  }
  return total
}

function isExplicitStop(text) {
  const s = String(text || '').trim()
  return /(不要动手|先别做|先别改|只是问|只是聊|先讨论|不要执行|只回答|只解释)/.test(s)
}

function asksUser(text) {
  const s = String(text || '').trim()
  if (/[？?]\s*$/.test(s)) return true
  return /(需要你|请你|请确认|要不要|等你|由你决定|先告诉我|你希望|可以吗)/.test(s)
}

function failedTools(result) {
  return (result?.toolResults || []).filter((r) => r && r.ok === false)
}

function safeOpenTasks(fn) {
  try {
    const list = fn?.()
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

export function zcodeContinuation(result, { openTasks = [] } = {}) {
  if (!result || result.stopReason !== 'end') return null
  const text = String(result.text || '').trim()
  const tasks = Array.isArray(openTasks) ? openTasks : []
  const failed = failedTools(result)
  const blocked = failed.filter((r) => /审批|权限|预检|拒绝|安全拦截/.test(String(r.text || '')))
  if (blocked.length) return null
  if (text && isExplicitStop(text)) return null
  if (!text && !tasks.length && !failed.length) return null

  const unfinished = /(下一步|接下来|尚未完成|还没做|未完成|待办|失败)/.test(text)
  const mustContinue = tasks.length > 0 || failed.length > 0
  // 没有未完成任务时，模型反问用户就停；还有任务/失败回执时，反问也算提前收尾，继续做。
  if (!mustContinue && asksUser(text)) return null
  if (!mustContinue && !unfinished) return null

  const lines = [text ? '【ZCode 继续】上一轮没有通过验收。' : '【ZCode 继续】上一轮没有给出可验收的回答。']
  if (tasks.length) {
    lines.push('未完成任务：')
    for (const t of tasks.slice(0, 8)) {
      const next = t.nextAction ? '（下一步：' + t.nextAction + '）' : ''
      lines.push(`- [${t.status}] ${t.title}${next}`)
    }
  }
  if (failed.length) {
    lines.push('失败的工具回执：')
    for (const r of failed.slice(0, 5)) {
      lines.push('- ' + r.name + '：' + String(r.text || '').replace(/\s+/g, ' ').slice(0, 180))
    }
  }
  if (asksUser(text)) {
    lines.push('不要停下来问用户。能自行验证、可回滚、在项目范围内的事情，直接做并留回执；只有外部凭据、不可逆删除或产品方向这类必须用户授权的事项，才把任务标 blocked 并说明。')
  }
  lines.push('不要用“平台能力不足”代替尝试。档案/任务工具失败时，先按回执换正确参数重试；仍失败才标 blocked，并给出具体工具回执。')
  lines.push('不要汇报、不要总结。先修复失败，再继续做任务；完成一个先更新任务状态，再继续下一个。')
  lines.push('只有全部完成、必须用户决定、或无法继续时才结束。')
  return lines.join('\n')
}

export async function runZWorkLoop({
  runner,
  runArgs = {},
  onStep,
  getOpenTasks = () => [],
  maxContinuations = 3,
  onRound = () => {},
} = {}) {
  if (!runner || typeof runner.run !== 'function') throw new Error('runZWorkLoop 需要 runner')
  let result = await runner.run({ ...runArgs, onStep })
  const usage = addUsage({}, result.usage)
  const toolResults = [...(result.toolResults || [])]
  const toolNames = new Set(result.toolNames || [])
  let toolCalls = Number(result.toolCalls) || 0
  let rounds = 0
  let acceptanceFailed = false
  if (result.stopReason === 'max-steps' && safeOpenTasks(() => getOpenTasks(result)).length) acceptanceFailed = true

  while (rounds < maxContinuations) {
    const openTasks = safeOpenTasks(() => getOpenTasks(result))
    const nextPrompt = zcodeContinuation(result, { openTasks })
    if (!nextPrompt) break
    rounds += 1
    try { onRound({ round: rounds, prompt: nextPrompt, openTasks: openTasks.length }) } catch { /* 观测失败不影响运行 */ }
    const next = await runner.run({
      ...runArgs,
      messages: [...result.history, { role: 'user', content: nextPrompt }],
      onStep,
    })
    addUsage(usage, next.usage)
    toolResults.push(...(next.toolResults || []))
    for (const n of next.toolNames || []) toolNames.add(n)
    toolCalls += Number(next.toolCalls) || 0
    result = next
    if (rounds >= maxContinuations) {
      const stillOpen = safeOpenTasks(() => getOpenTasks(result))
      if (stillOpen.length || failedTools(result).length) acceptanceFailed = true
    }
  }

  let finalText = String(result?.text || '')
  if (acceptanceFailed) {
    const stillOpen = safeOpenTasks(() => getOpenTasks(result))
    const lines = ['', '未完成：' + (stillOpen.length
      ? '任务队列还有 ' + stillOpen.length + ' 个 todo/doing 任务'
      : '还有失败的工具回执没有修复') + '。']
    lines.push('下一步：先更新任务状态，再继续执行；全部完成并验证后再汇报。')
    finalText = finalText.trim() + '\n' + lines.join('\n')
    result = { ...result, text: finalText }
  }

  return {
    ...result,
    usage: Object.keys(usage).length ? usage : null,
    toolResults,
    toolNames: [...toolNames],
    toolCalls,
    continuations: rounds,
    acceptanceFailed,
  }
}