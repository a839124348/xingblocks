import assert from 'node:assert'
import fs from 'node:fs'

const m = JSON.parse(fs.readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'))
assert.equal(m.builtin_source.type, 'self', '内省器必须能自驱动')
assert.equal(m.ports.in.length, 0)
assert.equal(m.ports.out[0].name, 'manual')

const { renderManual, builtin } = await import('./index.js')

// 假的登记表：只要 get() 能返回 manifest
const fakeRegistry = {
  get: (id) => ({
    id,
    manifest: {
      title: '假积木 ' + id,
      description: '它干什么',
      ports: { in: [{ name: 'x', type: 'text' }], out: [{ name: 'y', type: 'json' }] },
    },
  }),
}
const assembly = { nodes: { a: 'fake.one', b: 'fake.two' }, links: [{ from: 'a.y', to: 'b.x' }] }

const md = renderManual(fakeRegistry, assembly)
assert.match(md, /2 块积木/)
assert.match(md, /fake\.one/)
assert.match(md, /a\.y → b\.x/)
assert.match(md, /handler/)

let delivered = ''
builtin({ registry: fakeRegistry, assembly, emit: (p, v) => { assert.equal(p, 'manual'); delivered = v } })
assert.equal(delivered, md)

console.log('introspector selftest ✅')