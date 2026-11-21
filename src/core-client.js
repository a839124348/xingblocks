// core-client.js — 接核星（星核引擎 HTTP）
//
// 读：POST /recall   免认证，直接可用
// 写：POST /ingest   需要 source + password（或平台 pk_ 秘钥）
//
// 这两个接口的形状是从引擎源码里读出来的，不是猜的：
//   /recall  { type: 'hybrid'|'semantic'|'exact', query, limit } → { results: [{block, anchor, score, snippet, content}] }
//   /ingest  { source, password, kind, session_id, payload: {question, answer, occurred_at} } → { accepted, ... }

export function coreCfg(cfg = {}) {
  return {
    url: String(cfg.coreUrl || 'http://127.0.0.1:16889').replace(/\/+$/, ''),
    source: String(cfg.coreSource || '星枢'),
    password: String(cfg.corePassword || ''),
    timeoutMs: Number(cfg.coreTimeoutMs) || 8000,
  }
}

async function post(c, path, body) {
  const r = await fetch(c.url + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(c.timeoutMs),
  })
  let j = null
  try { j = await r.json() } catch { /* 非 JSON */ }
  if (!r.ok) throw new Error(`核星 ${path} 返回 ${r.status}：${j?.reason || ''}`)
  return j
}

/** 读：拿相关的旧事。免认证。 */
export async function coreRecall(cfg, query, { limit = 3 } = {}) {
  const c = coreCfg(cfg)
  const j = await post(c, '/recall', { type: 'hybrid', query: String(query ?? ''), limit })
  return (j?.results ?? []).map((x) => ({
    block: x.block,
    anchor: x.anchor,
    score: x.score,
    text: String(x.snippet || x.content || '').replace(/\s+/g, ' ').slice(0, 220),
  }))
}

/** 写：直接写进某个区块的锚点。写完立刻能被 /recall 找到，不需要提炼进程。 */
export async function coreRemember(cfg, { block, anchor, content }) {
  const c = coreCfg(cfg)
  if (!c.password) {
    throw new Error('核星写入需要凭据：在记忆节点的配置里填 corePassword（平台 pk_ 秘钥或自建核星的口令）')
  }
  return await post(c, '/remember', {
    source: c.source,
    password: c.password,
    block,
    anchor,
    content,
  })
}

/** 写：把这一轮塞进接收队列，交给提炼。需要凭据。 */
export async function coreIngestTurn(cfg, { question, answer, sessionId }) {
  const c = coreCfg(cfg)
  if (!c.password) {
    throw new Error('核星写入需要凭据：在记忆节点的配置里填 corePassword（或平台 pk_ 秘钥）')
  }
  const j = await post(c, '/ingest', {
    source: c.source,
    password: c.password,
    kind: 'conversation',
    session_id: sessionId || 'xingshu',
    payload: { question, answer, occurred_at: new Date().toISOString() },
  })
  return j
}

/** 探活：给界面显示"核星在不在" */
export async function coreHealth(cfg) {
  const c = coreCfg(cfg)
  try {
    const r = await fetch(c.url + '/health', { signal: AbortSignal.timeout(3000) })
    const j = await r.json()
    return { ok: r.ok, version: j?.version, blocks: j?.blocks, vectors: j?.vectors }
  } catch (e) {
    return { ok: false, error: e.message }
  }
}