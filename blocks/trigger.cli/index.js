// trigger.cli — 内置源：读 stdin 每行 → emit('input', line)
// 无 in 端口，handler 不会被总线驱动；接上别的触发器时整块拔掉。
export async function handler() {}

export function builtin(ctx) {
  process.stdin.setEncoding('utf8')
  let buf = ''
  process.stdin.on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '')
      buf = buf.slice(i + 1)
      if (line.trim()) ctx.emit('input', line)
    }
  })
  // 管道输入的末行常常没有换行符：结束时把残留发出去，否则最后一句会被吞
  process.stdin.on('end', () => {
    const line = buf.replace(/\r$/, '')
    buf = ''
    if (line.trim()) ctx.emit('input', line)
  })
}