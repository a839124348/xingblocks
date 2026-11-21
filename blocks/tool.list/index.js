// tool.list — 列目录（隐藏文件不列，最多 300 条）
import fs from 'node:fs'
import { resolveRoot, inside, rel } from '../../src/fsroot.js'

export async function run(args, ctx) {
  const root = resolveRoot(ctx)
  const abs = inside(root, args?.dir ?? '.')
  const all = fs.readdirSync(abs, { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.'))
    .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
  return {
    dir: rel(root, abs),
    count: all.length,
    shown: Math.min(all.length, 300),
    entries: all.slice(0, 300).map((e) => (e.isDirectory() ? e.name + '/' : e.name)),
  }
}