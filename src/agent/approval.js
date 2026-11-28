// agent/approval.js — 写/执行工具的审批闸门
//
// AgentRunner 在调用高风险工具前 await 这里；HTTP 层收到 /api/agent/approve
// 后 resolve。审批只放行当前这一步，不改变工具本身的 root/only 边界。
import crypto from 'node:crypto'

const DECISIONS = new Set(['allow_once', 'allow_run', 'deny'])

export class ApprovalBroker {
  constructor({ timeoutMs = 120000, onEvent = null, onChange = null } = {}) {
    this.timeoutMs = Math.max(1000, Number(timeoutMs) || 120000)
    this.onEvent = onEvent
    this.onChange = onChange
    this.pending = new Map()
  }

  get size() { return this.pending.size }

  /**
   * 发一次审批请求，返回 allow_once / allow_run / deny。
   * signal 中断或超时都按拒绝处理，绝不默认放行。
   */
  ask({ name, args = {}, risk = 'write', signal, callId = '', timeoutMs = this.timeoutMs, onEvent = null, runId = '', preflight = null, preview = '', reason = '', meta = null } = {}) {
    const approvalId = 'ap-' + crypto.randomUUID().slice(0, 8)
    const ms = Math.max(1000, Number(timeoutMs) || this.timeoutMs)
    const notify = typeof onEvent === 'function' ? onEvent : this.onEvent
    return new Promise((resolve) => {
      let timer
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.pending.delete(approvalId)
      }
      const done = (decision) => {
        if (!this.pending.has(approvalId)) return
        cleanup()
        this.onChange?.()
        resolve(DECISIONS.has(decision) ? decision : 'deny')
      }
      const onAbort = () => {
        done('deny')
        notify?.({ type: 'approval.expired', approvalId, name, reason: 'aborted' })
      }
      if (signal?.aborted) return resolve('deny')
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(approvalId, {
        approvalId, name, args, risk, callId, runId, preflight, preview, reason, meta, done,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + ms).toISOString(),
      })
      this.onChange?.()
      notify?.({
        type: 'approval.required',
        approvalId,
        callId,
        runId,
        name,
        args,
        risk,
        reason,
        preflight,
        preview,
        timeoutMs: ms,
      })
      timer = setTimeout(() => {
        done('deny')
        notify?.({ type: 'approval.expired', approvalId, name, reason: 'timeout' })
      }, ms)
      timer.unref?.()
    })
  }

  /** 查一个挂起审批的元数据（给审计日志用）。 */
  get(approvalId) {
    const item = this.pending.get(String(approvalId || ''))
    if (!item) return null
    return { approvalId: item.approvalId, name: item.name, args: item.args, risk: item.risk, callId: item.callId, runId: item.runId, preflight: item.preflight, preview: item.preview, reason: item.reason, meta: item.meta }
  }

  /** 当前所有挂起审批；给页面刷新后恢复显示，不包含 resolve 函数。 */
  list() {
    return [...this.pending.values()].map((item) => ({
      approvalId: item.approvalId,
      name: item.name,
      args: item.args,
      risk: item.risk,
      callId: item.callId,
      runId: item.runId,
      preflight: item.preflight,
      preview: String(item.preview || '').slice(0, 4000),
      reason: item.reason,
      meta: item.meta,
      createdAt: item.createdAt,
      expiresAt: item.expiresAt,
    }))
  }

  /** 用户点击「允许一次 / 本会话允许 / 拒绝」。 */
  resolve(approvalId, decision) {
    const item = this.pending.get(String(approvalId || ''))
    if (!item) return false
    if (!DECISIONS.has(decision)) throw new Error('审批决定只能是 allow_once / allow_run / deny')
    item.done(decision)
    return true
  }

  /** 项目关闭/服务停止时，把挂起的审批全部按拒绝收掉。 */
  cancelAll(reason = 'cancelled') {
    const ids = [...this.pending.keys()]
    for (const id of ids) {
      const item = this.pending.get(id)
      item.done('deny')
      this.onEvent?.({ type: 'approval.expired', approvalId: id, name: item.name, reason })
    }
    return ids.length
  }
}