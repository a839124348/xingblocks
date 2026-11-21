// 星枢 · 上下文组装器（M0）
//
// 一个纯函数：给定原料，产出这一次请求的 messages，同时给出"这一轮选了什么、丢了什么"。
// 不读盘、不发请求、不存状态 —— 同样输入必须产出同样字节，否则缓存不成立。
//
// 槽位顺序 = 变化频率升序。位置即缓存成本：越靠前的东西越不该变。

/** 槽位编号，顺序即语义（见 docs/01-上下文六槽位.md） */
export const SLOTS = ['persona', 'manual', 'index', 'history', 'material', 'input']

/** 粗估 token：CJK 一字≈1，其余 3.5 字符≈1。只用于预算决策，不用于计费。 */
export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  let cjk = 0
  for (const ch of text) if (ch.codePointAt(0) >= 0x2e80) cjk++
  return cjk + Math.ceil((text.length - cjk) / 3.5)
}

/** 一条素材 = 一个可独立取舍的单元。priority 越大越先被砍。 */
function normMaterial(m) {
  if (typeof m === 'string') return { id: '', text: m, priority: 0 }
  return { id: String(m.id ?? ''), text: String(m.text ?? ''), priority: Number(m.priority ?? 0) }
}

/** 把一条素材渲染成文本块。id 进注释头，方便模型引用、也方便人排查。 */
function renderMaterial(item) {
  return item.id ? `【${item.id}】\n${item.text}` : item.text
}

/**
 * 组装一次请求。
 *
 * @param {object} input
 * @param {string} input.persona      ① 人格：我是谁、怎么说话（几乎不变）
 * @param {string} input.manual       ② 自知：组装体说明书（随积木变化）
 * @param {Array}  input.index        ③ 索引：全量板块状态行，每项 {id,title,state}（随状态变化）
 * @param {Array}  input.history      ④ 历史：只追加的 {role,content}（只增不改）
 * @param {Array}  input.material     ⑤ 选材：本轮加载的板块内容（每轮重算）
 * @param {string} input.input        ⑥ 输入：本轮原话
 * @param {number} [input.maxTokens]  总预算；不传则不裁剪
 * @param {number} [input.minHistoryTurns] 预算再紧也至少保留的轮数，默认 1
 * @returns {{messages: Array, report: object}}
 */
export function assemble(input) {
  const {
    persona = '',
    manual = '',
    index = [],
    history = [],
    material = [],
    input: userInput = '',
    maxTokens,
    minHistoryTurns = 1,
  } = input ?? {}

  // ── ① ② ③ 固定前缀：三段分开渲染，各自可以独立变化，互不牵连 ──
  const personaText = String(persona)
  const manualText = manual ? `---\n以下是你的运行环境说明书（你由这些积木拼装而成）：\n\n${String(manual)}` : ''
  const indexText = renderIndex(index)

  // ── ④ 历史：只读，不在这里改写 ──
  let hist = Array.isArray(history) ? history.slice() : []
  // ── ⑤ 选材：按优先级从低到高准备被砍顺序 ──
  let mat = Array.isArray(material) ? material.map(normMaterial).filter((m) => m.text) : []

  let droppedMaterial = []
  let droppedHistoryTurns = 0

  // ── 预算裁剪：先砍素材（整条），再砍最老的历史（整轮） ──
  // 绝不动 ①②③⑥：索引不全 = 唯一不可恢复的失败（见 docs）。
  if (Number.isFinite(maxTokens) && maxTokens > 0) {
    const fixed =
      estimateTokens(personaText) + estimateTokens(manualText) + estimateTokens(indexText) +
      estimateTokens(String(userInput))
    let total = fixed + sumTokens(hist) + sumTokensMaterial(mat)

    // 砍素材：priority 大的先走；同优先级从后往前（后选的通常更边缘）
    const order = mat
      .map((m, i) => ({ m, i }))
      .sort((a, b) => (b.m.priority - a.m.priority) || (b.i - a.i))
    for (const { m } of order) {
      if (total <= maxTokens) break
      const t = estimateTokens(renderMaterial(m))
      total -= t
      droppedMaterial.push({ id: m.id, tokens: t })
      mat = mat.filter((x) => x !== m)
    }

    // 砍历史：整轮砍（user+assistant 成对），保住最近 minHistoryTurns 轮
    while (total > maxTokens && countTurns(hist) > minHistoryTurns) {
      const cut = oldestTurnSlice(hist)
      if (!cut) break
      total -= sumTokens(hist.slice(0, cut))
      hist = hist.slice(cut)
      droppedHistoryTurns++
    }
  }

  // ── 渲染 ──
  // ①②③ 各自一条 system，保持块边界（换一家 provider 时块级缓存不吃亏）
  const messages = []
  if (personaText) messages.push({ role: 'system', content: personaText })
  if (manualText) messages.push({ role: 'system', content: manualText })
  if (indexText) messages.push({ role: 'system', content: indexText })
  for (const m of hist) messages.push({ role: m.role, content: m.content })

  // ⑤⑥ 合成最后一条 user：素材写在问题前面。
  // 不单独发一条 user —— 多数协议要求 user/assistant 交替，连发两条 user 会 400。
  const finalUser = renderFinal(mat, String(userInput))
  messages.push({ role: 'user', content: finalUser })

  return {
    messages,
    report: {
      slots: SLOTS,
      tokens: {
        persona: estimateTokens(personaText),
        manual: estimateTokens(manualText),
        index: estimateTokens(indexText),
        history: sumTokens(hist),
        material: sumTokensMaterial(mat),
        input: estimateTokens(String(userInput)),
        total: messages.reduce((n, m) => n + estimateTokens(m.content), 0),
      },
      historyTurns: countTurns(hist),
      materialIds: mat.map((m) => m.id).filter(Boolean),
      dropped: { material: droppedMaterial, historyTurns: droppedHistoryTurns },
    },
  }
}

/** 索引渲染：一行一条线。只放状态，不放事实列表（AI-SF-13 的实测结论）。 */
export function renderIndex(index) {
  const rows = (Array.isArray(index) ? index : [])
    .filter((x) => x && x.id)
    .map((x) => `- ${x.id}｜${x.title ?? ''}｜${x.state ?? ''}`)
  if (rows.length === 0) return ''
  return `---\n板块索引（全量常驻；需要哪条就用 material 取，不要凭标题猜内容）：\n${rows.join('\n')}`
}

function renderFinal(mat, userInput) {
  if (mat.length === 0) return userInput
  const body = mat.map(renderMaterial).join('\n\n')
  return `【背景资料】\n${body}\n【背景资料结束】\n\n${userInput}`
}

function sumTokens(list) {
  return list.reduce((n, m) => n + estimateTokens(typeof m === 'string' ? m : m.content), 0)
}
function sumTokensMaterial(mat) {
  return mat.reduce((n, m) => n + estimateTokens(renderMaterial(m)), 0)
}

/** 按 user 消息计轮数（一轮 = 一条 user 起头） */
export function countTurns(history) {
  let n = 0
  for (const m of history) if (m.role === 'user') n++
  return n
}

/** 最老一轮的下标切片终点：从 0 到第二条 user 之前 */
export function oldestTurnSlice(history) {
  for (let i = 1; i < history.length; i++) if (history[i].role === 'user') return i
  return 0 // 只剩一轮，无法再砍
}