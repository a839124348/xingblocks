// main/http.js — 主会话的 HTTP 适配器
//
// 只做三件事：解析请求、调 MainService、把 EventBus 的 chunk 转成 NDJSON。
// 领域逻辑不在这里；这里可以随 UI/接口形式替换。
export async function handleMainHttp({ req, res, url, service, bus, send, readBody } = {}) {
  const p = url.pathname

  if (p === '/api/main/state') {
    if (req.method !== 'GET') return send(res, 405, { ok: false, error: 'method not allowed' })
    return send(res, 200, await service.state())
  }

  if (p === '/api/main/chat') {
    if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method not allowed' })
    let body
    try { body = await readBody(req) } catch (e) { return send(res, 400, { ok: false, error: e.message }) }
    const input = String(body?.input ?? '').trim()
    const attachments = Array.isArray(body?.attachments) ? body.attachments : []
    if (!input && !attachments.length) return send(res, 400, { ok: false, error: '需要 { "input": "..." }' })
    if (service.busy) return send(res, 409, { ok: false, error: '主会话正在回复，等这一轮结束' })

    res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' })
    const ctrl = new AbortController()
    res.on('close', () => { if (!res.writableEnded) ctrl.abort() })
    const push = (o) => { try { res.write(JSON.stringify(o) + '\n') } catch { /* 客户端断了 */ } }
    const off = bus.on('main:chunk', (d) => push({ t: 'chunk', delta: d.delta }))
    const offEvent = bus.on('main:event', (e) => push(e))
    try {
      const done = await service.chat(input, { signal: ctrl.signal, attachments })
      push({ t: 'done', ...done })
    } catch (e) {
      push({ t: 'error', error: e.message })
    } finally {
      off()
      offEvent()
      try { res.end() } catch { /* 已断开 */ }
    }
    return
  }

  if (p === '/api/main/clear') {
    if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const r = await service.clear()
      return send(res, 200, r)
    } catch (e) {
      return send(res, e.code === 'MAIN_BUSY' ? 409 : 400, { ok: false, error: e.message })
    }
  }

  return send(res, 404, { ok: false, error: '没有这个主会话接口: ' + p })
}