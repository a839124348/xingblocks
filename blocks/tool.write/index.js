// tool.write — 写文件（目录不存在会建，覆盖已有文件）
import fs from 'node:fs'
import path from 'node:path'
import { resolveRoot, inside, rel } from '../../src/fsroot.js'

export async function run(args, ctx) {
  const root = resolveRoot(ctx)
  const abs = inside(root, args?.path, ctx?.config?.only)
  if (typeof args?.content !== 'string') throw new Error('content 必须是字符串')
  if (!args.content.trim()) throw new Error('content 为空，未写入；要创建空文件请明确说明')
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, args.content, 'utf8')
  return { path: rel(root, abs), bytes: Buffer.byteLength(args.content, 'utf8') }
}