// canvas.ops — agent.tool 调用的画布工具
//
// 一次调用一个 op（由 tools 声明里的 op 字段带进来）。
// 改完立刻整份校验，不过就回滚，文件不动。
import fs from 'node:fs'
import { applyOp } from '../../src/canvas-ops.js'

export async function run(args, ctx) {
  const canvasPath = ctx?.config?.canvasPath
  const blocksDir = ctx?.config?.blocksDir
  if (!canvasPath || !blocksDir) throw new Error('canvas.ops 缺配置：canvasPath / blocksDir')

  const raw = JSON.parse(fs.readFileSync(canvasPath, 'utf8'))
  const op = args?.__op ?? args?.op
  const r = applyOp(blocksDir, raw, op, args ?? {})

  if (r.doc) fs.writeFileSync(canvasPath, JSON.stringify(r.doc, null, 2), 'utf8')
  return r.result
}