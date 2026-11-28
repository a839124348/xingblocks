// shared/event-replay.js — 真实事件回放
//
// 不模拟打字：按事件发生顺序展示 run.start / text.chunk / tool / approval /
// preflight / checkpoint / run.end，文字块保留当时记录的内容。用于排查长任务。
(function () {
  'use strict'

  const MAX_EVENTS = 1000
  let active = null

  function clip(s, n) {
    const t = String(s == null ? '' : s)
    return t.length > n ? t.slice(0, n) + '…' : t
  }

  function timeOf(at) {
    const m = String(at || '').match(/T(\d{2}:\d{2}:\d{2})/)
    return m ? m[1] : String(at || '').slice(11, 19)
  }

  function groupFrames(events) {
    const frames = []
    for (const e of events) {
      if (!e || !e.type) continue
      if (e.type === 'reasoning.chunk' && e.delta) {
        const last = frames[frames.length - 1]
        if (last && last.kind === 'reasoning') {
          last.text += String(e.delta)
          last.chunks += 1
        } else {
          frames.push({ kind: 'reasoning', at: e.at, text: String(e.delta), chunks: 1 })
        }
        continue
      }
      if (e.type === 'text.chunk' && e.delta) {
        const last = frames[frames.length - 1]
        if (last && last.kind === 'text') {
          last.text += String(e.delta)
          last.chunks += 1
        } else {
          frames.push({ kind: 'text', at: e.at, text: String(e.delta), chunks: 1 })
        }
      } else {
        frames.push({ kind: 'event', at: e.at, event: e })
      }
    }
    return frames.slice(0, MAX_EVENTS)
  }

  function argsText(args) {
    try { return clip(JSON.stringify(args || {}, null, 2), 1600) } catch { return '' }
  }

  function describe(e) {
    const type = String(e.type || '')
    const name = String(e.name || '工具')
    if (type === 'run.start') return { tag: '开始', title: '运行开始', detail: e.text || e.goalId || '' }
    if (type === 'run.done') return { tag: '结束', title: '运行完成', detail: e.text || e.answer || '' }
    if (type === 'run.error') return { tag: '失败', title: '运行失败', detail: e.error || '' }
    if (type === 'turn.end') return { tag: '结束', title: '本轮结束', detail: e.text || '' }
    if (type === 'tool.start') return { tag: '工具', title: name + ' 开始', detail: argsText(e.args) }
    if (type === 'tool.result') return { tag: '工具', title: name + ' 完成', detail: e.preview || '' }
    if (type === 'tool.error') return { tag: '失败', title: name + ' 失败', detail: e.error || '' }
    if (type === 'tool.denied') return { tag: '拒绝', title: name + ' 未执行', detail: '审批未通过' }
    if (type === 'tool.progress') return { tag: '工具', title: name + ' 进行中', detail: e.message || '' }
    if (type === 'tool.preview') return { tag: '预览', title: name + ' 改动预览', detail: e.preview || '' }
    if (type === 'approval.required') {
      const pre = e.preflight?.summary ? '预检：' + e.preflight.summary + '\n\n' : ''
      return { tag: '审批', title: '等待审批 · ' + name, detail: pre + (e.preview || argsText(e.args)) }
    }
    if (type === 'approval.resolved') return { tag: '审批', title: name + ' → ' + (e.decision || ''), detail: '' }
    if (type === 'approval.expired') return { tag: '审批', title: name + ' 审批过期', detail: e.reason || '' }
    if (type === 'preflight') {
      const reasons = Array.isArray(e.reasons) ? e.reasons.join('；') : ''
      return { tag: '预检', title: (e.verdict || '') + ' · ' + name, detail: e.summary || reasons }
    }
    if (type === 'preflight.review') {
      const reasons = Array.isArray(e.reasons) ? e.reasons.join('；') : ''
      return { tag: '复核', title: (e.verdict || '') + ' · ' + name, detail: reasons }
    }
    if (type === 'subagent.start') return { tag: '子代理', title: '子代理开始', detail: e.task || e.text || '' }
    if (type === 'subagent.end') return { tag: '子代理', title: '子代理结束', detail: e.preview || e.text || '' }
    if (type === 'subagent.progress') return { tag: '子代理', title: '子代理进行中', detail: e.message || '' }
    if (type === 'checkpoint') return { tag: '检查点', title: '已写检查点', detail: e.step != null ? '第 ' + e.step + ' 步' : '' }
    if (type === 'checkpoint.error') return { tag: '检查点', title: '检查点写失败', detail: e.error || '' }
    return { tag: '事件', title: type || '事件', detail: '' }
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag)
    if (cls) n.className = cls
    if (text != null) n.textContent = String(text)
    return n
  }

  function close() {
    if (!active) return
    clearInterval(active.timer)
    active.timer = null
    active.mask.remove()
    document.removeEventListener('keydown', active.onKey)
    document.body.style.overflow = active.prevOverflow
    active = null
  }

  function open(events, opts) {
    const list = (Array.isArray(events) ? events : []).filter((e) => e && e.type)
    if (!list.length) {
      if (opts && typeof opts.onEmpty === 'function') opts.onEmpty()
      return
    }
    const frames = groupFrames(list)
    if (!frames.length) return
    close()

    const mask = el('div', 'event-replay-mask')
    const panel = el('div', 'event-replay')
    const head = el('div', 'event-replay-head')
    head.append(el('b', '', opts?.title || '运行回放'))
    const runId = String(opts?.runId || list.find((e) => e.runId)?.runId || '')
    head.append(el('span', 'event-replay-meta', (runId ? runId + ' · ' : '') + frames.length + ' 段'))
    const x = el('button', 'event-replay-close', '×')
    x.type = 'button'
    x.title = '关闭'
    head.append(x)

    const controls = el('div', 'event-replay-controls')
    const play = el('button', 'primary', '播放')
    play.type = 'button'
    const prev = el('button', '', '上一步')
    prev.type = 'button'
    const next = el('button', '', '下一步')
    next.type = 'button'
    const restart = el('button', '', '重来')
    restart.type = 'button'
    const speed = el('select', 'event-replay-speed')
    for (const v of ['1', '2', '4']) speed.append(new Option(v + 'x', v))
    speed.value = '1'
    const progress = el('span', 'event-replay-progress', '0 / ' + frames.length)
    controls.append(play, prev, next, restart, speed, progress)

    const body = el('div', 'event-replay-body')
    panel.append(head, controls, body)
    mask.append(panel)
    document.body.append(mask)

    active = {
      mask, body, play, prev, next, restart, speed, progress,
      frames, cursor: 0, playing: false, timer: null,
      prevOverflow: document.body.style.overflow,
    }
    document.body.style.overflow = 'hidden'

    function renderFrame(f, idx) {
      if (f.kind === 'reasoning') {
        const det = el('details', 'event-replay-reasoning')
        const sum = el('summary', 'event-replay-reasoning-head')
        sum.append(el('span', '', timeOf(f.at)))
        sum.append(el('b', '', '思考'))
        if (f.chunks > 1) sum.append(el('span', 'event-replay-meta', f.chunks + ' 段'))
        det.append(sum, el('div', 'event-replay-reasoning-body', f.text))
        body.append(det)
        return
      }
      if (f.kind === 'text') {
        const box = el('div', 'event-replay-text')
        const h = el('div', 'event-replay-text-head')
        h.append(el('span', '', timeOf(f.at)))
        h.append(el('b', '', '星枢 · 文本'))
        if (f.chunks > 1) h.append(el('span', 'event-replay-meta', f.chunks + ' 段'))
        box.append(h, el('div', 'event-replay-text-body', f.text))
        body.append(box)
        return
      }
      const e = f.event
      const d = describe(e)
      const row = el('div', 'event-replay-row')
      row.append(el('span', 'event-replay-time', timeOf(f.at)))
      const prefix = String(e.type || 'event').split('.')[0]
      const tag = el('span', 'event-replay-tag tag-' + prefix + ' tag-' + String(e.type || 'event').replace(/\./g, '-'), d.tag)
      row.append(tag, el('span', 'event-replay-title', d.title))
      if (d.detail) {
        const det = el('details', 'event-replay-detail')
        det.append(el('summary', '', '详情'))
        det.append(el('pre', '', clip(d.detail, 4000)))
        row.append(det)
      }
      body.append(row)
    }

    function render() {
      body.textContent = ''
      for (let i = 0; i < active.cursor; i++) renderFrame(active.frames[i], i)
      active.progress.textContent = active.cursor + ' / ' + active.frames.length
      active.play.textContent = active.playing ? '暂停' : (active.cursor >= active.frames.length ? '重播' : '播放')
      body.scrollTop = body.scrollHeight
    }

    function stop() {
      if (active.timer) clearInterval(active.timer)
      active.timer = null
      active.playing = false
      render()
    }

    function tick() {
      if (!active) return
      if (active.cursor >= active.frames.length) {
        stop()
        return
      }
      active.cursor += 1
      render()
    }

    function start() {
      if (active.cursor >= active.frames.length) active.cursor = 0
      active.playing = true
      if (active.timer) clearInterval(active.timer)
      const ms = Math.max(120, Math.round(450 / Number(active.speed.value || 1)))
      active.timer = setInterval(tick, ms)
      render()
    }

    play.onclick = () => { if (active.playing) stop(); else start() }
    prev.onclick = () => { stop(); if (active.cursor > 0) active.cursor -= 1; render() }
    next.onclick = () => { stop(); if (active.cursor < active.frames.length) active.cursor += 1; render() }
    restart.onclick = () => { stop(); active.cursor = 0; render(); start() }
    speed.onchange = () => { if (active.playing) start() }
    x.onclick = close
    mask.onclick = (ev) => { if (ev.target === mask) close() }

    active.onKey = (ev) => {
      if (ev.key === 'Escape') close()
      else if (ev.key === ' ' && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || '')) {
        ev.preventDefault()
        play.click()
      }
    }
    document.addEventListener('keydown', active.onKey)
    render()
  }

  window.EventReplay = { open, close }
})();