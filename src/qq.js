// qq.js — 星枢 QQ 干跑/实发入口
//
//   node src/qq.js                 # 读 data/qq.json，默认 dryRun
//   node src/qq.js --live          # 真发（配合 replyText 或后面的 runtime）
//
// 现在只做“收 → 归一化 → 打印/固定回复”，还没接画布运行时。
// 接运行时后，onMessage 换成 runChannel(channel, text)。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { OneBot } from './qq/onebot.js'
import { QqBridge } from './qq/bridge.js'
import { loadLibrary } from './qq/stickers.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CONFIG = process.env.QQ_CONFIG || path.join(ROOT, 'data', 'qq.json')
const QQ_DATA = path.join(ROOT, 'data', 'qq')
const STICKERS_DIR = path.join(QQ_DATA, 'stickers')
const STICKERS_FILE = path.join(QQ_DATA, 'stickers.json')
const LIVE = process.argv.includes('--live')

function loadConfig() {
  let cfg = {}
  try { cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8')) } catch { /* 没有配置就用默认干跑 */ }
  return {
    url: String(cfg.onebot?.url || 'ws://127.0.0.1:3001'),
    token: String(cfg.onebot?.token || ''),
    ownerId: String(cfg.ownerId || ''),
    groups: Array.isArray(cfg.groups) ? cfg.groups.map(String) : [],
    dryRun: LIVE ? false : (cfg.dryRun !== false),
    replyText: String(cfg.replyText || ''),
  }
}

const cfg = loadConfig()
const log = (s) => console.log('[qq] ' + s)
const stickers = loadLibrary(STICKERS_FILE)

const onebot = new OneBot({
  url: cfg.url,
  token: cfg.token,
  log,
  onStatus: (s) => log('状态：' + s.state + (s.selfId ? ' self=' + s.selfId : '') + (s.inMs ? ' ' + s.inMs + 'ms 后重连' : '')),
})

const bridge = new QqBridge({
  onebot,
  ownerId: cfg.ownerId,
  groups: cfg.groups,
  dryRun: cfg.dryRun,
  log,
  stickers,
  stickerDir: STICKERS_DIR,
  onMessage: async ({ channel, text }) => {
    log('收到 ' + channel.channelKey + '：' + text.slice(0, 160))
    if (!cfg.replyText) return ''
    return cfg.replyText
  },
})

log('配置：' + CONFIG + '（' + (cfg.dryRun ? 'dry-run' : 'live') + '）')
log('图片表情：' + (stickers.items?.length || 0) + ' 个')
if (!cfg.ownerId) log('提示：ownerId 为空，私聊会被忽略；群聊仍需白名单 + @')
bridge.start()

const stop = () => {
  log('退出')
  bridge.stop()
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)