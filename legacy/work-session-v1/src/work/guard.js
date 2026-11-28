// work/guard.js — 防止模型把“没做的执行”写成“已完成”
//
// 只做确定性检查：本轮工具调用数/工具名/工具回执，和回答里的完成式对照。
// 不判断语义对错，只判断“有没有对应的、成功的工具回执”。
const WRITE_CLAIM = /(?:已(?:经)?(?:写入|创建|新增|修改|删除|移动|保存)|(?:写入|创建|修改|删除|移动)(?:了|完成|成功)|写好了|新增了)/i
const EXEC_CLAIM = /(?:已(?:经)?(?:启动|运行|执行|测试|截图|通过|监听|部署)|(?:启动|运行|测试|截图)(?:了|完成|成功)|跑通了|搞定了|tests?\s*\d+\s*\/\s*pass\s*\d+|exit\s+0|HTTP\s*200|实测\s*200|监听\s*:?\s*\d+|服务(?:已)?(?:启动|起来|监听))/i
const TEST_CLAIM = /(?:tests?\s*\d+\s*\/\s*pass\s*\d+|pass\s*\d+|全部通过|测试通过|npm test)/i

const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'move_file', 'delete_file', 'run_node', 'run_command', 'project_archive'])
const EXEC_TOOLS = new Set(['run_command', 'run_node', 'screenshot'])
const WRITE_NAMES = new Set(['write_file', 'edit_file', 'move_file', 'delete_file', 'project_archive'])

export function looksLikeExecutionClaim(text) {
  return WRITE_CLAIM.test(String(text || '')) || EXEC_CLAIM.test(String(text || ''))
}

function honestDisclosure(s) {
  return /(?:没有|未)(?:实际)?调用(?:任何)?工具|没有工具回执|未调用工具/.test(s)
}

function badResult(r) {
  return /Error:|失败|为空|回读校验失败|没有执行/i.test(String(r?.text || ''))
}

export function guardAnswer(text, meta) {
  return inspectAnswer(text, meta).message || String(text || '')
}

/**
 * 只检查，不改写模型原文。
 * 返回 { ok, answer, reasons, next, message }；message 为空表示没有发现问题。
 * 页面把 message 放在回答下方作为状态行，不再整段替换回答。
 */
export function inspectAnswer(text, meta) {
  const s = String(text || '')
  const toolCalls = typeof meta === 'number' ? Number(meta) : Number(meta?.toolCalls || 0)
  const toolNames = typeof meta === 'object' && Array.isArray(meta?.toolNames) ? meta.toolNames : []
  const toolResults = typeof meta === 'object' && Array.isArray(meta?.toolResults) ? meta.toolResults : []
  if (!looksLikeExecutionClaim(s)) return { ok: true, answer: s, reasons: [], next: '', message: '' }
  if (honestDisclosure(s)) return { ok: true, answer: s, reasons: [], next: '', message: '' }

  const has = (names, okOnly = true) => {
    const set = names instanceof Set ? names : new Set(names)
    if (toolResults.length) {
      return toolResults.some((r) => r && r.ok === okOnly && set.has(String(r.name || '')) && !badResult(r))
    }
    return toolNames.some((n) => set.has(String(n)))
  }
  const emptyWrite = toolResults.some((r) => r?.ok && WRITE_NAMES.has(String(r.name || '')) && /(?:bytes"?\s*[:=]\s*0\b|文件为空|为空)/i.test(String(r.text || '')))
  const execText = toolResults.filter((r) => r?.ok && EXEC_TOOLS.has(String(r.name || ''))).map((r) => String(r.text || '')).join('\n')

  const warnings = []
  if (toolCalls <= 0) {
    warnings.push('本轮没有调用任何工具；下面提到的“已写入/已启动/已测试/已通过”等执行结果没有工具回执，不能当作已完成。')
  } else {
    if (WRITE_CLAIM.test(s) && !has(WRITE_TOOLS)) {
      warnings.push('回答提到写入/新增/修改文件，但本轮没有成功的写入工具回执。')
    }
    if (emptyWrite) {
      warnings.push('写入工具回执显示文件为空；下面的完成声明不成立。')
    }
    if (EXEC_CLAIM.test(s) && !has(EXEC_TOOLS)) {
      warnings.push('回答提到运行/测试/启动/截图，但本轮没有成功的执行工具回执。')
    }
    const testOk = /exit\s+0/i.test(execText)
      || /(?:tests?\s+\d+\s*\/\s*)?pass(?:ed)?\s*\d+[^\n]*fail\s+0/i.test(execText)
    if (toolResults.length && TEST_CLAIM.test(s) && !testOk) {
      warnings.push('回答提到测试通过，但执行回执里没有 exit 0 / tests passed 证据。')
    }
  }
  if (!warnings.length) return { ok: true, answer: s, reasons: [], next: '', message: '' }

  const reasons = warnings.map((w) => w.replace(/^⚠️\s*/, '').replace(/。$/, ''))
  const next = emptyWrite
    ? '重新写入非空内容，并回读确认。'
    : toolCalls <= 0
      ? '先实际读取/写入/运行，再汇报结果。'
      : TEST_CLAIM.test(s) && toolResults.length
        ? '重跑测试，确认 exit 0 / fail 0 再汇报。'
        : '看最后一条工具错误，修正后重试。'
  return {
    ok: false,
    answer: s,
    reasons,
    next,
    message: '未完成：' + reasons.join('；') + '\n下一步：' + next,
  }
}