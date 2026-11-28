// shared/event-bus.js — 轴程框架 · 公共工具层
//
// 模块间通信的唯一通道（领域:动作）。单个 handler 抛错不影响其他 handler。
export class EventBus {
  constructor() { this.listeners = new Map() }

  on(event, handler) {
    if (!event || typeof handler !== 'function') return () => {}
    const arr = this.listeners.get(event) || []
    arr.push(handler)
    this.listeners.set(event, arr)
    return () => this.off(event, handler)
  }

  off(event, handler) {
    const arr = this.listeners.get(event)
    if (!arr) return
    const i = arr.indexOf(handler)
    if (i >= 0) arr.splice(i, 1)
    if (!arr.length) this.listeners.delete(event)
  }

  emit(event, data) {
    const arr = this.listeners.get(event)
    if (!arr || !arr.length) return
    for (const h of [...arr]) {
      try { h(data) } catch (e) { console.error('[EventBus] handler error @' + event, e) }
    }
  }

  once(event, handler) {
    const off = this.on(event, (data) => { off(); handler(data) })
    return off
  }

  removeAll(event) {
    if (event) this.listeners.delete(event)
    else this.listeners.clear()
  }

  debug() { return [...this.listeners.keys()] }
}

export const eventBus = new EventBus()
export default eventBus