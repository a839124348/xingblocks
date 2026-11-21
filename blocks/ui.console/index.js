// ui.console — stream<chunk> → 终端
// config.write 可注入（测试里换成收集器，不去动 process.stdout）
export async function handler(chunk, ctx) {
  if (!chunk) return
  const write = ctx.config.write ?? ((s) => process.stdout.write(s))
  if (typeof chunk.delta === 'string') write(chunk.delta)
  if (chunk.done) write('\n')
}