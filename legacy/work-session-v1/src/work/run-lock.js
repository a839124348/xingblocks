// run-lock.js — 工作会话的运行互斥
//
// 一个工作会话同一时刻只能有一个 run。聊天、续跑、结算、压缩、完结、
// 切项目都要先过这里；读状态和审批不受影响。
export class RunLock {
  constructor() {
    this.current = null
  }

  get active() {
    return !!this.current
  }

  get runId() {
    return this.current?.runId || ''
  }

  begin({ runId = '', kind = 'run', goalId = '' } = {}) {
    if (this.current) {
      const e = new Error(
        `当前正在运行（${this.current.runId || this.current.kind}），不能同时${kind === 'run' ? '开始新的运行' : '执行' + kind}`,
      )
      e.code = 'WORK_BUSY'
      e.statusCode = 409
      throw e
    }
    this.current = {
      runId: String(runId || ''),
      kind: String(kind || 'run'),
      goalId: String(goalId || ''),
      startedAt: new Date().toISOString(),
    }
    return this.current
  }

  end(runId = '') {
    if (!this.current) return false
    if (runId && this.current.runId && String(runId) !== this.current.runId) return false
    this.current = null
    return true
  }

  assertIdle(action = '操作') {
    if (!this.current) return
    const e = new Error(
      `当前正在运行（${this.current.runId || this.current.kind}），不能${action}；等它结束或先中断`,
    )
    e.code = 'WORK_BUSY'
    e.statusCode = 409
    throw e
  }

  snapshot() {
    return this.current ? { ...this.current } : null
  }
}