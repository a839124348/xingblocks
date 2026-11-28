// shared/registry.js — 轴程框架 · 公共工具层
//
// 模块规范：__meta{ name, layer, depends[], version } + init/start/stop/destroy
// 状态机：registered → inited → started → stopped → destroyed
// 生命周期允许返回 Promise；注册器会 await，避免 stop 时还有异步清理没做完。
export class ModuleRegistry {
  constructor() { this.modules = new Map() }

  register(module) {
    if (!module || typeof module !== 'object') return { ok: false, reason: '模块必须是对象' }
    const meta = module.__meta || {}
    const name = String(meta.name || '').trim()
    if (!name) return { ok: false, reason: '模块缺 __meta.name' }
    if (this.modules.has(name)) return { ok: false, reason: '模块已注册: ' + name }
    meta.layer = meta.layer || '独立模块'
    meta.depends = Array.isArray(meta.depends) ? meta.depends : []
    meta.version = meta.version || '1.0.0'
    this.modules.set(name, { meta, module, state: 'registered' })
    return { ok: true, name }
  }

  get(name) { return this.modules.get(name)?.module ?? null }
  has(name) { return this.modules.has(name) }

  async init(name) {
    const rec = this.modules.get(name)
    if (!rec) return { ok: false, reason: '未注册: ' + name }
    if (rec.state !== 'registered') return { ok: false, reason: '状态错误(' + rec.state + ')，期望 registered' }
    for (const d of rec.meta.depends) {
      if (!this.modules.has(d)) return { ok: false, reason: '缺少依赖模块: ' + d }
    }
    try {
      if (rec.module.init) await rec.module.init()
      rec.state = 'inited'
      return { ok: true }
    } catch (e) {
      return { ok: false, reason: 'init 抛错: ' + e.message }
    }
  }

  async start(name) {
    const rec = this.modules.get(name)
    if (!rec) return { ok: false, reason: '未注册: ' + name }
    if (rec.state !== 'inited') return { ok: false, reason: '状态错误(' + rec.state + ')，期望 inited（先 init）' }
    try {
      if (rec.module.start) await rec.module.start()
      rec.state = 'started'
      return { ok: true }
    } catch (e) {
      return { ok: false, reason: 'start 抛错: ' + e.message }
    }
  }

  async stop(name) {
    const rec = this.modules.get(name)
    if (!rec) return { ok: false, reason: '未注册: ' + name }
    if (rec.state !== 'started') return { ok: false, reason: '状态错误(' + rec.state + ')，期望 started' }
    try {
      if (rec.module.stop) await rec.module.stop()
      rec.state = 'stopped'
      return { ok: true }
    } catch (e) {
      return { ok: false, reason: 'stop 抛错: ' + e.message }
    }
  }

  async destroy(name) {
    const rec = this.modules.get(name)
    if (!rec) return { ok: false, reason: '未注册: ' + name }
    if (rec.state !== 'stopped' && rec.state !== 'inited') {
      return { ok: false, reason: '状态错误(' + rec.state + ')，期望 stopped / inited' }
    }
    try {
      if (rec.module.destroy) await rec.module.destroy()
      this.modules.delete(name)
      return { ok: true }
    } catch (e) {
      return { ok: false, reason: 'destroy 抛错: ' + e.message }
    }
  }

  async boot() {
    const names = [...this.modules.keys()]
    for (const n of names) {
      const r = await this.init(n)
      if (!r.ok) return r
    }
    for (const n of names) {
      const r = await this.start(n)
      if (!r.ok) return r
    }
    return { ok: true, count: names.length }
  }

  status() {
    const out = {}
    for (const [n, rec] of this.modules) {
      out[n] = {
        layer: rec.meta.layer,
        state: rec.state,
        version: rec.meta.version,
        depends: rec.meta.depends,
      }
    }
    return out
  }
}

export const moduleRegistry = new ModuleRegistry()
export default moduleRegistry