// ui/shared/event-bus.js — 轴程框架 · 公共工具层（浏览器）
// 模块间通信唯一通道；事件名用 领域:动作。
(function (global) {
  'use strict'

  function EventBus() {
    this.listeners = new Map()
  }

  EventBus.prototype.on = function (event, handler) {
    if (!event || typeof handler !== 'function') return function () {}
    const arr = this.listeners.get(event) || []
    arr.push(handler)
    this.listeners.set(event, arr)
    return () => this.off(event, handler)
  }

  EventBus.prototype.off = function (event, handler) {
    const arr = this.listeners.get(event)
    if (!arr) return
    const i = arr.indexOf(handler)
    if (i >= 0) arr.splice(i, 1)
    if (!arr.length) this.listeners.delete(event)
  }

  EventBus.prototype.emit = function (event, data) {
    const arr = this.listeners.get(event)
    if (!arr || !arr.length) return
    for (const h of [...arr]) {
      try { h(data) } catch (e) { console.error('[EventBus] handler error @' + event, e) }
    }
  }

  EventBus.prototype.once = function (event, handler) {
    const off = this.on(event, (data) => { off(); handler(data) })
    return off
  }

  EventBus.prototype.removeAll = function (event) {
    if (event) this.listeners.delete(event)
    else this.listeners.clear()
  }

  EventBus.prototype.debug = function () { return [...this.listeners.keys()] }

  global.EventBus = global.EventBus || new EventBus()
  global.EventBusClass = EventBus
})(typeof window !== 'undefined' ? window : globalThis)