// 自测试剂：验证"承诺"——manifest 说的形态，实现是否兑现
import assert from 'node:assert'
import fs from 'node:fs'

const m = JSON.parse(fs.readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'))
assert.equal(m.ports.in.length, 0, 'cli 触发器不该有 in 端口')
assert.equal(m.ports.out[0].type, 'text')
assert.equal(m.builtin_source.type, 'stdin', '没有内置源就自驱动不起来')

const mod = await import('./index.js')
assert.equal(typeof mod.builtin, 'function')
assert.equal(typeof mod.handler, 'function')

console.log('trigger.cli selftest ✅')