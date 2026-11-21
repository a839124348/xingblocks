// introspector — 启动时生成组装体说明书
// 它描述的是"当前这份拼装体"，不是一份写死的文档：改了连线，说明书跟着变。
export async function handler() {}

/** 供测试与外部复用：纯函数，给定登记表和连线表产出 markdown */
export function renderManual(registry, assembly) {
  const nodes = assembly?.nodes ?? {}
  const links = assembly?.links ?? []
  const lines = ['# 组装体说明书', '']
  lines.push(`你由 ${Object.keys(nodes).length} 块积木拼成，共 ${links.length} 条连线。积木之间互不认识，只认端口类型。`, '')

  lines.push('## 积木')
  for (const [alias, id] of Object.entries(nodes)) {
    const b = registry.get(id)
    const title = b?.manifest?.title ?? id
    const desc = b?.manifest?.description ?? ''
    const fmt = (ps) => (ps?.length ? ps.map((p) => `${p.name}:${p.type}`).join(', ') : '无')
    lines.push(`- \`${alias}\` = \`${id}\`（${title}）`)
    lines.push(`  - 入：${fmt(b?.manifest?.ports?.in)}`)
    lines.push(`  - 出：${fmt(b?.manifest?.ports?.out)}`)
    if (desc) lines.push(`  - ${desc}`)
  }

  lines.push('', '## 连线')
  if (links.length === 0) lines.push('（没有连线：所有积木都在 A 模式独立运行）')
  for (const l of links) lines.push(`- ${l.from} → ${l.to}`)

  lines.push('', '## 怎么给自己加一块积木')
  lines.push('1. 建目录 `blocks/<id>/`：`manifest.json`（端口与类型）+ `index.js`（`export async function handler(input, ctx)`）+ `selftest.js`')
  lines.push('2. 在 assembly 的 `nodes` 加别名、`links` 加连线。类型不闭合会在 validate 阶段被拒，不会等到运行时才炸。')
  lines.push('3. `node src/cli.js validate` → `node src/cli.js selftest` → `node src/cli.js run`')

  lines.push('', '## 三条不能违反的')
  lines.push('- 积木无状态：状态写 `ctx.state.shared`，不要存在模块变量里')
  lines.push('- 错误不静默：用 `ctx.fail(err)`，或接到 err 端口；没有归宿的落死信队列')
  lines.push('- 输出端口必须先声明：`ctx.emit` 到未声明的端口会告警')

  return lines.join('\n')
}

export function builtin(ctx) {
  ctx.emit('manual', renderManual(ctx.registry, ctx.assembly))
}