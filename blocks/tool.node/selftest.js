import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { run } from './index.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-node-'))
const script = path.join(root, 'ok.mjs')
const bad = path.join(root, 'bad.mjs')
fs.writeFileSync(script, 'console.log("hi", process.argv[2] ?? "")\n', 'utf8')
fs.writeFileSync(bad, 'process.exit(3)\n', 'utf8')

try {
  const ctx = { config: { root } }

  const r1 = await run({ script: 'ok.mjs', args: ['x'] }, ctx)
  assert.equal(r1.ok, true)
  assert.match(r1.stdout, /hi x/)

  const r2 = await run({ script: 'bad.mjs' }, ctx)
  assert.equal(r2.ok, false)
  assert.equal(r2.exitCode, 3)

  await assert.rejects(() => run({ script: '../outside.mjs' }, ctx), /越界/)
} finally {
  fs.unlinkSync(script)
  fs.unlinkSync(bad)
  fs.rmdirSync(root)
}

console.log('tool.node selftest ✅')