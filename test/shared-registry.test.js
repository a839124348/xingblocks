import test from 'node:test'
import assert from 'node:assert/strict'
import { EventBus } from '../src/shared/event-bus.js'
import { ModuleRegistry } from '../src/shared/registry.js'

test('轴程 EventBus：订阅/取消/一次性；单个 handler 抛错不影响其他', () => {
  const bus = new EventBus()
  const got = []
  const off = bus.on('main:chunk', (d) => got.push(d.delta))
  bus.on('main:chunk', () => { throw new Error('坏 handler') })
  bus.on('main:chunk', (d) => got.push('B' + d.delta))

  bus.emit('main:chunk', { delta: 'a' })
  bus.emit('main:chunk', { delta: 'b' })
  off()
  bus.emit('main:chunk', { delta: 'c' })

  assert.deepEqual(got, ['a', 'Ba', 'b', 'Bb', 'Bc'])

  let onceCount = 0
  bus.once('main:done', () => { onceCount += 1 })
  bus.emit('main:done')
  bus.emit('main:done')
  assert.equal(onceCount, 1)
})

test('轴程 Registry：registered → inited → started → stopped → destroyed', async () => {
  const reg = new ModuleRegistry()
  const order = []
  const mod = {
    __meta: { name: 'demo', layer: '独立模块', depends: [], version: '1.0.0' },
    init() { order.push('init') },
    start() { order.push('start') },
    stop() { order.push('stop') },
    destroy() { order.push('destroy') },
  }
  assert.equal(reg.register(mod).ok, true)
  assert.equal(reg.register(mod).ok, false, '重名应拒绝')

  assert.equal((await reg.init('demo')).ok, true)
  assert.equal((await reg.init('demo')).ok, false, '重复 init 应拒绝')
  assert.equal((await reg.start('demo')).ok, true)
  assert.equal(reg.status().demo.state, 'started')
  assert.equal((await reg.stop('demo')).ok, true)
  assert.equal((await reg.destroy('demo')).ok, true)
  assert.deepEqual(order, ['init', 'start', 'stop', 'destroy'])
  assert.equal(reg.has('demo'), false)
})

test('轴程 Registry：缺依赖不 init', async () => {
  const reg = new ModuleRegistry()
  reg.register({
    __meta: { name: 'child', layer: '独立模块', depends: ['missing'], version: '1.0.0' },
    init() {},
  })
  const r = await reg.init('child')
  assert.equal(r.ok, false)
  assert.match(r.reason, /缺少依赖/)
})