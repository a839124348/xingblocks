// agent/browser-tools.js — 本地页面截图（Windows Edge/Chrome headless）
//
// 只允许 localhost，避免变成任意网络抓取器。
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

const EDGE_PATHS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
]

export const SCREENSHOT_TOOL = {
  type: 'function',
  function: {
    name: 'screenshot',
    description: '用本机无头浏览器打开 localhost 页面并截图，保存到项目里。用于 UI 验收。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http://127.0.0.1:... 或 http://localhost:...' },
        width: { type: 'integer', description: '视口宽度，默认 1280' },
        height: { type: 'integer', description: '视口高度，默认 800' },
        fullPage: { type: 'boolean', description: '截整页，默认 false' },
      },
      required: ['url'],
    },
  },
}

export const SCREENSHOT_META = { risk: 'network', parallelSafe: false, timeoutMs: 60000, resultBudget: 2000 }

function findBrowser() {
  for (const p of EDGE_PATHS) if (fs.existsSync(p)) return p
  throw new Error('没找到 Edge/Chrome，无法截图')
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

async function waitForPort(profile, timeoutMs = 15000) {
  const file = path.join(profile, 'DevToolsActivePort')
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    try {
      const text = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/)
      if (text[0]) return Number(text[0])
    } catch { /* 还没生成 */ }
    await sleep(150)
  }
  throw new Error('浏览器调试端口没起来')
}

function cdpSend(ws, id, method, params = {}) {
  return new Promise((resolve, reject) => {
    const onMessage = (ev) => {
      let msg
      try { msg = JSON.parse(ev.data) } catch { return }
      if (msg.id !== id) return
      ws.removeEventListener('message', onMessage)
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)))
      else resolve(msg.result)
    }
    ws.addEventListener('message', onMessage)
    ws.send(JSON.stringify({ id, method, params }))
  })
}

export async function screenshotPage({ projectDir, url, width = 1280, height = 800, fullPage = false } = {}) {
  const u = String(url || '')
  if (!/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(u)) {
    throw new Error('截图只允许 localhost / 127.0.0.1 地址')
  }
  const browser = findBrowser()
  const profile = path.join(projectDir, '.session', 'browser-profile')
  fs.mkdirSync(profile, { recursive: true })
  const outDir = path.join(projectDir, '.artifacts', 'screenshots')
  fs.mkdirSync(outDir, { recursive: true })
  const file = path.join(outDir, 'shot-' + Date.now().toString(36) + '.png')

  let child
  try {
    child = spawn(browser, [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      '--user-data-dir=' + profile,
      'about:blank',
    ], { windowsHide: true, stdio: 'ignore' })
    const port = await waitForPort(profile)
    const res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(u)}`, { method: 'PUT' })
    const target = await res.json().catch(() => null)
    if (!target?.webSocketDebuggerUrl) throw new Error('浏览器没有返回调试目标')
    if (typeof WebSocket !== 'function') throw new Error('当前 Node 没有 WebSocket，无法驱动浏览器')
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let id = 0
    const send = (method, params) => cdpSend(ws, ++id, method, params)
    await send('Page.enable')
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await send('Page.navigate', { url: u })
    await sleep(1600)
    let params = { format: 'png' }
    if (fullPage) {
      const m = await send('Page.getLayoutMetrics')
      const size = m.cssContentSize || m.contentSize
      params = {
        format: 'png',
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: Math.max(1, size.width), height: Math.max(1, size.height), scale: 1 },
      }
    }
    const shot = await send('Page.captureScreenshot', params)
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'))
    try { await send('Browser.close') } catch { /* ignore */ }
    ws.close()
    return {
      text: '已截图：' + path.relative(projectDir, file).split(path.sep).join('/'),
      data: { path: file, width, height, fullPage },
    }
  } finally {
    try { child?.kill() } catch { /* ignore */ }
  }
}