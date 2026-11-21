// bus.js — 无状态总线：只知道"从哪个端口到哪个端口"
//
// 每条边一个有界队列（默认 64），溢出默认覆盖最旧值（SPEC §5）。
// 总线不 import 积木、不理解消息内容、不决定调度顺序之外的任何事。
export class Bus {
  /**
   * @param {object} opts
   * @param {(alias:string, port:string, value:any)=>void} opts.deliver 投递回调（由 Runtime 提供）
   * @param {number} [opts.capacity] 每条边的队列上限
   */
  constructor({ deliver, capacity = 64 }) {
    this.deliver = deliver
    this.capacity = capacity
    this.routes = new Map() // 'alias.port' → [{ alias, port }]
    this.stats = { emitted: 0, delivered: 0, overflow: 0 }
  }

  /** 按连线表建路由。links 已通过 Registry 校验。 */
  wire(links) {
    this.routes.clear()
    for (const link of links) {
      const from = String(link.from).split('.').slice(0, 2).join('.')
      const [alias, port] = String(link.to).split('.')
      if (!this.routes.has(from)) this.routes.set(from, [])
      this.routes.get(from).push({ alias, port })
    }
    return this
  }

  /** 从某个输出端口发出一条消息 */
  emit(fromRef, value) {
    this.stats.emitted++
    const targets = this.routes.get(fromRef)
    if (!targets) return // 没接线：静默丢弃（A 模式下这是正常情况）
    for (const t of targets) {
      this.stats.delivered++
      // 有界队列：超容量时覆盖最旧
      t.queue ??= []
      if (t.queue.length >= this.capacity) { t.queue.shift(); this.stats.overflow++ }
      t.queue.push(value)
      // 出队即投递（同步），保证同一 tick 内顺序稳定
      while (t.queue.length > 0) this.deliver(t.alias, t.port, t.queue.shift())
    }
  }
}