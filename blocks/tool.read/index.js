// tool.read — 读文件（唯一入口是 run(args)，由 agent.tool 调用）
import fs from 'node:fs'
import { resolveRoot, inside, rel } from '../../src/fsroot.js'

export async function run(args, ctx) {
  const root = resolveRoot(ctx)
  const abs = inside(root, args?.path)
  const st = fs.statSync(abs)
  if (st.isDirectory()) throw new Error('这是目录，不是文件：' + args.path)
  let content = fs.readFileSync(abs, 'utf8')
  const truncated = content.length > 20000
  if (truncated) content = content.slice(0, 20000)
  return { path: rel(root, abs), bytes: st.size, truncated, content }
}