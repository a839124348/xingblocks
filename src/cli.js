// cli.js — 星枢命令行
//   node src/cli.js run [assembly.json]       启动拼装体（stdin 逐行输入）
//   node src/cli.js validate [assembly.json]  静态校验（不启动）
//   node src/cli.js selftest                  跑全部积木自测试剂
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Registry } from './registry.js'
import { Runtime } from './runtime.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BLOCKS = path.join(ROOT, 'blocks')
const [, , cmd = 'run', arg] = process.argv

function loadAssembly(p) {
  const file = path.resolve(p || path.join(ROOT, 'assembly.example.json'))
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

try {
  if (cmd === 'run') {
    const assembly = loadAssembly(arg)
    const rt = new Runtime({
      blocksDir: BLOCKS,
      config: assembly.config ?? {},
      log: (line) => console.log(line),
    })
    await rt.start(assembly)
    process.stdin.setEncoding('utf8')
    // 管道输入耗尽 → 等所有在途 handler 跑完再退（不用固定等待时间）
    process.stdin.on('end', async () => {
      await rt.flush()
      await rt.stop()
      process.exit(0)
    })
  } else if (cmd === 'validate') {
    const reg = new Registry()
    const scanned = reg.scan(BLOCKS)
    if (!scanned.ok) { console.error('❌ 积木登记失败:\n  - ' + scanned.errors.join('\n  - ')); process.exit(1) }
    const assembly = loadAssembly(arg)
    const v = reg.validateAssembly(assembly)
    console.log(v.ok
      ? `✅ 拼装校验通过（${reg.size()} 积木登记，${(assembly.links ?? []).length} 连线）`
      : '❌ 校验失败:\n  - ' + v.errors.join('\n  - '))
    process.exit(v.ok ? 0 : 1)
  } else if (cmd === 'selftest') {
    let pass = 0, fail = 0
    for (const name of fs.readdirSync(BLOCKS)) {
      const st = path.join(BLOCKS, name, 'selftest.js')
      if (!fs.existsSync(st)) continue
      const r = spawnSync(process.execPath, [st], { encoding: 'utf8', cwd: ROOT })
      if (r.status === 0) { pass++; console.log('  ✅ ' + name) }
      else {
        fail++
        // 断言失败时 stderr 第一行只是内部栈头，真正的原因在 AssertionError 那一行
        const lines = String(r.stderr || '').split('\n')
        const reason = lines.find((l) => /AssertionError|^\w*Error:/.test(l)) ?? lines.find((l) => l.trim())
        console.error('  ❌ ' + name + ': ' + String(reason || '').trim().slice(0, 200))
      }
    }
    console.log(`自测试剂: ${pass} 过 / ${fail} 败`)
    process.exit(fail ? 1 : 0)
  } else {
    console.log('用法: node src/cli.js run|validate|selftest [assembly.json]')
  }
} catch (e) {
  console.error('❌', e.message)
  process.exit(1)
}