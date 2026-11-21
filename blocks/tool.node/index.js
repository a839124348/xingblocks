// tool.node — 用 node 跑一个脚本（不经过 shell）
//
// 为什么不给 shell：写积木只需要"写文件 + 跑自测"，不需要 rm / curl / powershell。
// 能力给到够用为止，越界的手段就不给。
import { spawn } from 'node:child_process'
import { resolveRoot, inside, rel } from '../../src/fsroot.js'

const MAX_OUT = 8000

export async function run(args, ctx) {
  const root = resolveRoot(ctx)
  const abs = inside(root, args?.script, ctx?.config?.only)
  const argv = Array.isArray(args?.args) ? args.args.map(String) : []
  const timeoutMs = Math.min(120000, Math.max(1000, Number(args?.timeoutMs) || 30000))

  return await new Promise((resolve, reject) => {
    const cap = (s) => (s.length > MAX_OUT ? s.slice(0, MAX_OUT) + '\n…（输出截断）' : s)
    let out = ''
    let err = ''

    let child
    try {
      child = spawn(process.execPath, [abs, ...argv], { cwd: root, windowsHide: true })
    } catch (e) {
      return reject(e)
    }

    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已经退了 */ }
      resolve({ ok: false, timedOut: true, script: rel(root, abs), stdout: cap(out), stderr: cap(err) })
    }, timeoutMs)

    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0, exitCode: code, script: rel(root, abs), stdout: cap(out), stderr: cap(err) })
    })
  })
}