// app.js — 本地启动器：起画布服务 + 用无边框窗口打开
//
//   node src/app.js
//
// 用 Edge/Chrome 的 --app= 模式，得到一个像桌面应用的单窗口，不装 Electron。
// 什么时候才真的需要 Electron：托盘常驻、全局热键、多窗口、开机自启——那是"星舱"的需求，
// 不是"拼装平台"的需求。现在为它背 100MB 的运行时和一套打包流程不划算。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.PORT || 8770)
const URL = `http://127.0.0.1:${PORT}`

const BROWSERS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const server = spawn(process.execPath, [path.join(ROOT, 'src', 'serve.js')], { stdio: 'inherit' })

function shutdown() {
  try { server.kill() } catch { /* 已经退了 */ }
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

async function waitUp(tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(URL + '/api/status')
      if (r.ok) return true
    } catch { /* 还没起来 */ }
    await sleep(250)
  }
  return false
}

if (!(await waitUp())) {
  console.error('画布服务没起来（端口 ' + PORT + ' 可能被占用）')
  shutdown()
}

const browser = BROWSERS.find((p) => fs.existsSync(p))
if (!browser) {
  console.log('没找到 Edge/Chrome，手动打开：' + URL)
} else {
  spawn(browser, [
    `--app=${URL}`,
    '--window-size=1440,920',
    '--user-data-dir=' + path.join(ROOT, '.app-profile'),
  ], { detached: true, stdio: 'ignore' }).unref()
  console.log('已打开应用窗口。关掉窗口后按 Ctrl+C 结束服务。')
}