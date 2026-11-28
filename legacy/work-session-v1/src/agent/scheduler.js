// agent/scheduler.js — 工具调度器
//
// 只读/联网工具可并发，写/执行工具串行；每个工具有超时、取消、结果上限。
// 结果按模型调用顺序回填，避免并发完成顺序打乱 tool_call_id。
const DEFAULT_META = {
  risk: 'read',
  parallelSafe: true,
  timeoutMs: 30_000,
  resultBudget: 8000,
}

function parseArgs(call) {
  try { return JSON.parse(call.function?.arguments || '{}') } catch { return {} }
}

export function resultText(value) {
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value?.text === 'string') return value.text
  try { return JSON.stringify(value) } catch { return String(value) }
}

function clip(text, max) {
  const s = String(text ?? '')
  const n = Math.max(1000, Number(max) || DEFAULT_META.resultBudget)
  return s.length > n ? s.slice(0, n) + '\n…（工具结果已截断）' : s
}

export class ToolScheduler {
  constructor({ maxParallel = 3, log = () => {} } = {}) {
    this.maxParallel = Math.max(1, Number(maxParallel) || 3)
    this.log = log
  }

  metaFor(name, toolMeta = {}) {
    return { ...DEFAULT_META, ...(toolMeta?.[name] || {}) }
  }

  async run(calls, { toolMeta = {}, runTool, signal, onEvent, approve } = {}) {
    if (!Array.isArray(calls) || !calls.length) return []
    const results = new Map()
    let batch = []

    const emit = (e) => { try { onEvent?.(e) } catch { /* 观测失败不影响执行 */ } }

    const runOne = async (call) => {
      const name = call.function?.name || ''
      const args = parseArgs(call)
      const meta = this.metaFor(name, toolMeta)
      const callId = String(call.id || 'call-' + calls.indexOf(call))
      // 每个工具都过权限闸门。读工具会在里面直接 allow，不会打扰用户；
      // 这样 plan / yolo / 项目规则才能统一生效，而不是只对 write/exec 生效。
      if (typeof approve === 'function' && meta.permission !== false) {
        let decision = 'deny'
        let approvalError = ''
        let blockCode = ''
        try {
          decision = await approve({ callId, name, args, risk: meta.risk, meta })
        } catch (e) {
          approvalError = e?.message || String(e)
          blockCode = String(e?.code || '')
        }
        const allowed = decision === true || decision === 'allow' || decision === 'allow_once' || decision === 'allow_run'
        if (!allowed) {
          let text
          if (blockCode === 'PREFLIGHT_BLOCKED') {
            text = '[预检拦截] ' + approvalError + '。没有执行工具；这是硬性安全拦截，不是审批拒绝。'
          } else if (blockCode === 'PERMISSION_DENIED') {
            text = '[权限限制] ' + approvalError + '。没有执行工具；先调整方案，或让用户切换权限模式。'
          } else {
            text = approvalError
              ? '[执行前拦截] ' + approvalError + '。没有执行工具；先调整方案或向用户说明。'
              : '[审批拒绝] 未执行工具 ' + name + '。需要时先向用户说明将要做什么，再请求审批。'
          }
          results.set(callId, { callId, name, ok: false, text, denied: true })
          if (!signal?.aborted) {
            if (blockCode === 'PREFLIGHT_BLOCKED') emit({ type: 'tool.blocked', callId, name, reason: approvalError })
            else emit({ type: 'tool.denied', callId, name, reason: approvalError || 'denied', limited: blockCode === 'PERMISSION_DENIED' })
          }
          return
        }
      }
      emit({ type: 'tool.start', callId, name, args, risk: meta.risk, timeoutMs: meta.timeoutMs })
      const ctrl = new AbortController()
      const onAbort = () => ctrl.abort(signal?.reason)
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      let timer
      try {
        const timed = new Promise((_, reject) => {
          timer = setTimeout(() => {
            ctrl.abort(new Error('工具超时'))
            reject(new Error('工具超时：' + name + ' 超过 ' + meta.timeoutMs + 'ms'))
          }, Math.max(1000, Number(meta.timeoutMs) || DEFAULT_META.timeoutMs))
        })
        const work = runTool(name, args, {
          callId,
          signal: ctrl.signal,
          onProgress: (message) => emit({ type: 'tool.progress', callId, name, message: String(message || '') }),
        })
        const value = await Promise.race([work, timed])
        const raw = resultText(value)
        const text = clip(raw, meta.resultBudget)
        const retention = meta.retention || (meta.risk === 'write' || meta.risk === 'exec' ? 'evidence' : 'temporary')
        results.set(callId, { callId, name, ok: true, text, retention, usage: value?.data?.usage || value?.usage || null })
        emit({ type: 'tool.result', callId, name, ok: true, preview: text.slice(0, 500), truncated: text.length < raw.length })
      } catch (e) {
        const text = 'Error: ' + (e?.message || String(e))
        results.set(callId, { callId, name, ok: false, text })
        emit({ type: 'tool.error', callId, name, error: e?.message || String(e) })
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
    }

    const flush = async () => {
      if (!batch.length) return
      const queue = batch.slice()
      batch = []
      const workers = Array.from({ length: Math.min(this.maxParallel, queue.length) }, async () => {
        while (queue.length) {
          const call = queue.shift()
          await runOne(call)
        }
      })
      await Promise.all(workers)
    }

    for (const call of calls) {
      const meta = this.metaFor(call.function?.name || '', toolMeta)
      if (meta.parallelSafe && meta.risk !== 'write' && meta.risk !== 'exec') {
        batch.push(call)
      } else {
        await flush()
        await runOne(call)
      }
    }
    await flush()

    return calls.map((call) => {
      const callId = String(call.id || '')
      return results.get(callId) || {
        callId,
        name: call.function?.name || '',
        ok: false,
        text: 'Error: 工具结果缺失',
      }
    })
  }
}