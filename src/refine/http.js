// refine/http.js — 通用提炼 LLM 的 HTTP 适配器
//
// 只做请求解析和结果返回；候选处理在 service / store / librarian。
export async function handleRefineHttp({ req, res, url, service, autoService, send, readBody, mainTurns } = {}) {
  const p = url.pathname

  if (p === '/api/refine/state') {
    if (req.method !== 'GET') return send(res, 405, { ok: false, error: 'method not allowed' })
    return send(res, 200, {
      ...service.state(),
      auto: autoService ? autoService.state() : null,
    })
  }

  if (p === '/api/refine/inbox') {
    if (req.method !== 'GET') return send(res, 405, { ok: false, error: 'method not allowed' })
    return send(res, 200, service.inbox({
      status: url.searchParams.get('status') || '',
      limit: url.searchParams.get('limit') || 50,
    }))
  }

  if (p === '/api/refine/inbox/status') {
    if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const body = await readBody(req)
      return send(res, 200, service.setStatus(String(body?.id || ''), String(body?.status || '')))
    } catch (e) {
      return send(res, 400, { ok: false, error: e.message })
    }
  }

  if (p === '/api/refine/chat') {
    if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const body = await readBody(req)
      let turns = body?.turns
      if ((!Array.isArray(turns) || !turns.length) && body?.main === true) {
        if (typeof mainTurns !== 'function') throw new Error('主会话流水不可用')
        const limit = Math.max(1, Math.min(200, Number(body.limit) || 40))
        turns = await mainTurns(limit)
      }
      const ids = (Array.isArray(turns) ? turns : []).map((t) => t?.id).filter(Boolean)
      const out = await service.chat({ turns, source: body?.source || 'main' })
      // 手动提炼过的轮次，从自动队列撤掉；不让同一段聊天提炼两次。
      if (body?.manual === true && autoService) autoService.clearQueuedTurns(ids)
      return send(res, 200, out)
    } catch (e) {
      return send(res, 400, { ok: false, error: e.message })
    }
  }

  if (p === '/api/refine/settlement') {
    if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const body = await readBody(req)
      const out = await service.settlement({
        package: body?.package,
        project: body?.project ?? null,
        rules: body?.rules ?? null,
        projectDir: body?.projectDir ?? '',
      })
      if (body?.manual === true && autoService) {
        autoService.clearQueuedSettlement(body?.package?.checkpointId || '')
      }
      return send(res, 200, out)
    } catch (e) {
      return send(res, 400, { ok: false, error: e.message })
    }
  }

  if (p === '/api/refine/apply') {
    if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const body = await readBody(req)
      const out = await service.apply(String(body?.id || ''), { projectDir: body?.projectDir ?? '' })
      return send(res, out.ok ? 200 : 400, out)
    } catch (e) {
      return send(res, 400, { ok: false, error: e.message })
    }
  }

  if (p === '/api/refine/chain-header') {
    if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method not allowed' })
    try {
      const body = await readBody(req)
      return send(res, 200, await service.chainHeader(String(body?.name || '')))
    } catch (e) {
      return send(res, 400, { ok: false, error: e.message })
    }
  }

  return send(res, 404, { ok: false, error: '没有这个提炼接口: ' + p })
}