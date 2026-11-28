// runtime.js — 装配与驱动
//
// 启动顺序：scan → validate → wire → 起内置源 → 待命。
// A/B 语义（SPEC §6）：in 端口有连线 → 内置源禁用；无连线 → 内置源接管。
// 多输入聚合：按"第一个 required 且已连线的 in 端口"驱动，其余端口保留最新值。
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Registry } from './registry.js'
import { Bus } from './bus.js'
import { normalize } from './assembly.js'

export class Runtime {
  constructor({ blocksDir, config = {}, log = () => {}, startBuiltins = true, onEvent, builtinFilter }) {
    this.blocksDir = blocksDir
    this.config = config
    this.log = log
    this.startBuiltins = startBuiltins
    this.onEvent = onEvent
    this.builtinFilter = builtinFilter
    this.outBuf = new Map()   // alias → 这次调用里 emit 出去的东西（给轨迹用）
    this.waiting = new Map()  // alias → { port, timer }：等某个 join 端口到位
    this.registry = new Registry()
    this.state = { shared: new MapStore() }
    this.deadLetter = []
    this.started = new Map() // alias → block module
    this.wiredIn = new Map() // alias → Set<portName>
    this.pending = new Map() // alias → { port: value }
    this.chain = new Map() // alias → Promise（串行化，防重入）
    this.bus = new Bus({ deliver: (a, p, v) => this.dispatch(a, p, v) })
    this.assembly = null
  }

  async start(assembly) {
    const norm = normalize(assembly)
    // 归一化之后的形状才是运行时看到的形状（introspector 也读它）
    this.assembly = {
      version: norm.version,
      nodes: norm.nodes,
      links: norm.links,
      config: { ...this.config, ...norm.config },
    }
    this.config = this.assembly.config
    assembly = this.assembly

    const scanned = this.registry.scan(this.blocksDir)
    if (!scanned.ok) throw new Error('积木登记失败:\n  - ' + scanned.errors.join('\n  - '))

    const v = this.registry.validateAssembly(assembly)
    if (!v.ok) throw new Error('拼装校验失败:\n  - ' + v.errors.join('\n  - '))

    // 记录每个节点被连线的 in 端口
    for (const link of assembly.links ?? []) {
      const [alias, port] = String(link.to).split('.')
      if (!this.wiredIn.has(alias)) this.wiredIn.set(alias, new Set())
      this.wiredIn.get(alias).add(port)
    }

    // 载入全部积木
    for (const [alias, id] of Object.entries(assembly.nodes)) {
      const block = this.registry.get(id)
      const mod = await import(pathToFileURL(block.entry).href)
      this.started.set(alias, { block, mod, ctx: this.#makeCtx(alias, block) })
    }

    this.bus.wire(assembly.links ?? [])

    // 起内置源：没有任何 in 端口被连线的节点才自驱动
    for (const [alias, { block, mod, ctx }] of this.started) {
      if (!this.startBuiltins) break
      if (this.builtinFilter && !this.builtinFilter(block.id)) continue
      const wired = this.wiredIn.get(alias)?.size ?? 0
      if (wired > 0) continue
      if (block.manifest.builtin_source?.type === 'none') continue
      if (typeof mod.builtin !== 'function') continue
      this.log(`▶ ${alias}(${block.id}) 触发器启动 [内置源]`)
      await mod.builtin(ctx)
    }

    const driven = [...this.wiredIn.keys()]
    this.log(`✔ 装配完成：${this.registry.size()} 积木登记，${Object.keys(assembly.nodes).length} 节点，${(assembly.links ?? []).length} 连线${driven.length ? `，总线驱动 ${driven.join(',')}` : ''}`)
    return this
  }

  /**
   * 直接注入一次输入（测试、脚本、AI 代笔用）。绕过连线与驱动端口判定，
   * 因为注入方不在总线上，没有"上游"可言。
   */
  async inject(alias, port, value) {
    const node = this.started.get(alias)
    if (!node) throw new Error('没有这个节点：' + alias)
    const bucket = this.pending.get(alias) ?? {}
    bucket[port] = value
    this.pending.set(alias, bucket)
    const run = (this.chain.get(alias) ?? Promise.resolve()).then(() => this.#invoke(alias, value))
    this.chain.set(alias, run.catch(() => {}))
    return run
  }

  /** 总线投递：聚合 → 触发 handler */
  dispatch(alias, port, value) {
    const node = this.started.get(alias)
    if (!node) return
    const bucket = this.pending.get(alias) ?? {}
    bucket[port] = value
    this.pending.set(alias, bucket)

    const drivers = this.#drivers(alias)
    if (!drivers.includes(port)) {
      this.#resumeWaiter(alias)   // 等待中的 join 端口可能到了
      return
    }

    // 这个节点声明了要等其他端口（例如拼装要等记忆把资料送来）
    if (this.#needsJoin(alias, bucket)) return this.#armWaiter(alias, port)
    return this.#fire(alias)
  }

  /** 还缺哪些 join 端口？ */
  #needsJoin(alias, bucket) {
    const join = this.started.get(alias).block.manifest.join
    if (!join?.ports?.length) return false
    const wired = this.wiredIn.get(alias) ?? new Set()
    return join.ports.some((p) => wired.has(p) && bucket[p] === undefined)
  }

  /** 起等：最多等 timeoutMs，超时就先跑（并记一行日志） */
  #armWaiter(alias, port) {
    if (this.waiting.has(alias)) return
    const join = this.started.get(alias).block.manifest.join
    const ms = Number(join?.timeoutMs) || 2000
    const timer = setTimeout(() => {
      this.waiting.delete(alias)
      this.log(`[${alias}] 等 ${(join?.ports ?? []).join('/')} 超时（${ms}ms），先跑`)
      this.#fire(alias)
    }, ms)
    timer.unref?.()
    this.waiting.set(alias, { port, timer })
  }

  /** join 端口到了：齐了就放行 */
  #resumeWaiter(alias) {
    const w = this.waiting.get(alias)
    if (!w) return
    const bucket = this.pending.get(alias) ?? {}
    if (this.#needsJoin(alias, bucket)) return
    clearTimeout(w.timer)
    this.waiting.delete(alias)
    return this.#fire(alias)
  }

  /** 真正调用：组装入参、清一次性端口、排队执行 */
  #fire(alias) {
    const node = this.started.get(alias)
    const bucket = this.pending.get(alias) ?? {}
    const wired = [...(this.wiredIn.get(alias) ?? [])]
    // 单输入：直接给原值（积木写起来最自然）；多输入：按端口名给对象
    const input = wired.length === 1
      ? bucket[wired[0]]
      : Object.fromEntries(wired.map((p) => [p, bucket[p]]))

    // 一次性端口：用掉就清，免得上一轮的值留到下一轮冒充"这一轮的回答"
    for (const p of node.block.manifest.ports?.in ?? []) {
      if (p.ephemeral) delete bucket[p.name]
    }

    const run = (this.chain.get(alias) ?? Promise.resolve()).then(() => this.#invoke(alias, input))
    this.chain.set(alias, run.catch(() => {}))
    return run
  }

  async #invoke(alias, input) {
    const { block, mod, ctx } = this.started.get(alias)
    if (typeof mod.handler !== 'function') return

    const t0 = Date.now()
    this.outBuf.set(alias, [])
    this.onEvent?.({ type: 'node', phase: 'start', alias, block: block.id, input })

    try {
      await mod.handler(input, ctx)
      const outputs = this.outBuf.get(alias) ?? []
      this.onEvent?.({ type: 'node', phase: 'end', alias, block: block.id, ms: Date.now() - t0, outputs })
    } catch (e) {
      this.onEvent?.({ type: 'node', phase: 'error', alias, block: block.id, ms: Date.now() - t0, error: e.message })
      this.#fail(alias, block, e)
    } finally {
      this.outBuf.delete(alias)
    }
  }

  /**
   * 驱动端口是一组，不是一个：
   * 任一"必需的已连线端口"到达都会触发一次调用。
   * 这样一块积木可以在不同时机做不同的事（例如长期记忆：本轮到达时查，回答到达时写）。
   * 没有必需端口时，退化为"任一已连线端口"。
   */
  #drivers(alias) {
    const { block } = this.started.get(alias)
    const wired = this.wiredIn.get(alias) ?? new Set()
    const ins = block.manifest.ports?.in ?? []
    const required = ins.filter((p) => p.required && wired.has(p.name)).map((p) => p.name)
    if (required.length) return required
    return ins.filter((p) => wired.has(p.name)).map((p) => p.name)
  }

  #makeCtx(alias, block) {
    const ctxConfig = { ...(this.config?.[alias] ?? {}) }
    const self = this
    return {
      alias,
      id: block.id,
      config: ctxConfig,
      registry: this.registry,
      get assembly() { return self.assembly },
      state: this.state,
      log: (...a) => self.log(`[${alias}]`, ...a),
      emit(port, value) {
        const declared = (block.manifest.ports?.out ?? []).some((p) => p.name === port)
        if (!declared) self.log(`[${alias}] 警告: 向未声明的端口 ${port} 发送`)
        const buf = self.outBuf.get(alias)
        if (buf) buf.push({ port, value })
        self.bus.emit(`${alias}.${port}`, value)
      },
      progress(event) {
        const fn = self.state.shared.get('agent.progress')
        if (typeof fn === 'function') {
          try { fn(event) } catch { /* 观测失败不影响节点 */ }
        }
      },
      fail(err) {
        self.#fail(alias, block, err)
      },
    }
  }

  #fail(alias, block, err) {
    const e = err instanceof Error ? err : new Error(String(err))
    const errPort = (block.manifest.ports?.err ?? [])[0]
    const wired = errPort && this.bus.routes.has(`${alias}.${errPort.name}`)
    if (wired) {
      this.bus.emit(`${alias}.${errPort.name}`, e)
      return
    }
    // 未接错误处理积木 → 死信队列（宪法 6：错误永不静默）
    this.deadLetter.push({ alias, id: block.id, error: e.message, at: new Date().toISOString() })
    this.log(`✖ ${alias}(${block.id}) 出错，落死信: ${e.message}`)
  }

  /** 等所有在途 handler 跑完（测试与优雅退出用）。两轮覆盖链上新增的节点。 */
  async flush() {
    for (let i = 0; i < 2; i++) {
      await Promise.all([...this.chain.values()])
    }
  }

  async stop() {
    for (const [, w] of this.waiting) clearTimeout(w.timer)
    this.waiting.clear()
    for (const [alias, { mod, ctx }] of this.started) {
      try { await mod.stop?.(ctx) } catch (e) { this.log(`[${alias}] stop 失败: ${e.message}`) }
    }
    this.started.clear()
  }
}

/** 外部化状态：积木无状态（宪法 5），状态住在这里 */
class MapStore {
  #m = new Map()
  get(k) { return this.#m.get(k) }
  set(k, v) { this.#m.set(k, v); return v }
  has(k) { return this.#m.has(k) }
  delete(k) { return this.#m.delete(k) }
  keys() { return [...this.#m.keys()] }
}

/** 解析积木入口（供外部工具用） */
export function blockEntry(block) {
  return block.entry
}

export function assertDir(p) {
  if (!fs.existsSync(p)) throw new Error('目录不存在: ' + p)
  return path.resolve(p)
}