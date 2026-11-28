// ui/shared/registry.js — 轴程框架 · 公共工具层（浏览器）
// 模块规范：__meta{ name, layer, depends[], version } + init/start/stop/destroy
// 状态机：registered → inited → started → stopped → destroyed
(function (global) {
  'use strict'

  function ModuleRegistry() {
    this.modules = new Map()
  }

  ModuleRegistry.prototype.register = function (module) {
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

  ModuleRegistry.prototype.get = function (name) {
    return this.modules.get(name)?.module || null
  }

  ModuleRegistry.prototype.has = function (name) {
    return this.modules.has(name)
  }

  ModuleRegistry.prototype.init = function (name) {
    const rec = this.modules.get(name)
    if (!rec) return { ok: false, reason: '未注册: ' + name }
    if (rec.state !== 'registered') return { ok: false, reason: '状态错误(' + rec.state + ')，期望 registered' }
    for (const d of rec.meta.depends) {
      if (!this.modules.has(d)) return { ok: false, reason: '缺少依赖模块: ' + d }
    }
    try {
      if (rec.module.init) rec.module.init()
      rec.state = 'inited'
      return { ok: true }
    } catch (e) {
      return { ok: false, reason: 'init 抛错: ' + e.message }
    }
  }

  ModuleRegistry.prototype.start = function (name) {
    const rec = this.modules.get(name)
    if (!rec) return { ok: false, reason: '未注册: ' + name }
    if (rec.state !== 'inited') return { ok: false, reason: '状态错误(' + rec.state + ')，期望 inited（先 init）' }
    try {
      if (rec.module.start) rec.module.start()
      rec.state = 'started'
      return { ok: true }
    } catch (e) {
      return { ok: false, reason: 'start 抛错: ' + e.message }
    }
  }

  ModuleRegistry.prototype.stop = function (name) {
    const rec = this.modules.get(name)
    if (!rec) return { ok: false, reason: '未注册: ' + name }
    if (rec.state !== 'started') return { ok: false, reason: '状态错误(' + rec.state + ')，期望 started' }
    try {
      if (rec.module.stop) rec.module.stop()
      rec.state = 'stopped'
      return { ok: true }
    } catch (e) {
      return { ok: false, reason: 'stop 抛错: ' + e.message }
    }
  }

  ModuleRegistry.prototype.destroy = function (name) {
    const rec = this.modules.get(name)
    if (!rec) return { ok: false, reason: '未注册: ' + name }
    if (rec.state !== 'stopped' && rec.state !== 'inited') {
      return { ok: false, reason: '状态错误(' + rec.state + ')，期望 stopped / inited' }
    }
    try {
      if (rec.module.destroy) rec.module.destroy()
      this.modules.delete(name)
      return { ok: true }
    } catch (e) {
      return { ok: false, reason: 'destroy 抛错: ' + e.message }
    }
  }

  ModuleRegistry.prototype.boot = function () {
    for (const n of this.modules.keys()) {
      const r = this.init(n)
      if (!r.ok) return r
    }
    for (const n of this.modules.keys()) {
      const r = this.start(n)
      if (!r.ok) return r
    }
    return { ok: true, count: this.modules.size }
  }

  ModuleRegistry.prototype.status = function () {
    const out = {}
    for (const [n, rec] of this.modules) {
      out[n] = { layer: rec.meta.layer, state: rec.state, version: rec.meta.version, depends: rec.meta.depends }
    }
    return out
  }

  global.ModuleRegistry = global.ModuleRegistry || new ModuleRegistry()
  global.ModuleRegistryClass = ModuleRegistry
})(typeof window !== 'undefined' ? window : globalThis)