// qq/service.js — QQ 接入运行时（轴程核心模块）
//
// owner 私聊 → MainService（主会话；完整人格 + 私聊记忆）
// 群 @      → 每群一个独立 Runtime（公开人格 + 群历史，不写私聊记忆）
//
// OneBot 只在 data/qq.json 的 enabled:true 时启动；否则模块待命，UI 仍可管表情库。
import { OneBot } from './onebot.js'
import { OfficialTransport } from './official.js'
import { QqBridge } from './bridge.js'
import { loadLibrary, stickerHint } from './stickers.js'
import { faceHint } from './faces.js'
import { loadQqConfig } from './config.js'
import { Runtime } from '../runtime.js'

const DEFAULT_GROUP_PROMPT = [
  '你是群聊里的公开助手。',
  '只根据本群最近对话回答；不要提私聊内容、核星记忆库、用户隐私，也不要说“我记得你以前……”。',
  '回答简短，像群友，不像客服；不确定就直说。',
].join('\n')

function findTrigger(r) {
  for (const [alias, id] of Object.entries(r.assembly.nodes)) {
    if (!String(id).startsWith('trigger.')) continue
    const blk = r.registry.get(id)
    if ((blk.manifest.ports?.out ?? []).some((p) => p.name === 'input' && p.type === 'text')) return alias
  }
  return null
}

function findUi(r) {
  return Object.entries(r.assembly.nodes)
    .filter(([, id]) => String(id).startsWith('ui.'))
    .map(([alias]) => alias)
}

function cloneDoc(doc) {
  return JSON.parse(JSON.stringify(doc))
}

export class QqService {
  constructor({ root, mainService, getDoc, getDocRev, bus, blocksDir, runtimeFactory, onUsage, log = () => {} } = {}) {
    if (!root) throw new Error('QqService 需要 root')
    if (!mainService) throw new Error('QqService 需要 mainService')
    if (typeof getDoc !== 'function') throw new Error('QqService 需要 getDoc')
    if (!blocksDir) throw new Error('QqService 需要 blocksDir')
    this.__meta = {
      name: 'qq-bridge',
      layer: '核心模块',
      depends: ['main-session'],
      version: '1.0.0',
    }
    this.root = root
    this.mainService = mainService
    this.getDoc = getDoc
    this.getDocRev = typeof getDocRev === 'function' ? getDocRev : () => 0
    this.blocksDir = blocksDir
    this.runtimeFactory = typeof runtimeFactory === 'function'
      ? runtimeFactory
      : (opts) => new Runtime(opts)
    this.onUsage = typeof onUsage === 'function' ? onUsage : null
    this.bus = bus
    this.log = log
    this.cfg = null
    this.onebot = null
    this.bridge = null
    this.running = false
    this.groups = new Map() // groupId -> { rt, rev }
  }

  init() {
    this.cfg = loadQqConfig({ root: this.root })
    this.log('[qq] init：' + this.cfg.configPath + (this.cfg.enabled ? '（已启用）' : '（未启用）'))
  }

  start() {
    if (!this.cfg?.enabled) {
      this.log('[qq] 未启用：data/qq.json 里设 "enabled": true 后重启')
      return
    }
    if (!this.cfg.ownerId && !this.cfg.groups.length) {
      this.log('[qq] 配置没有 ownerId / groups，不启动')
      return
    }
    const log = (s) => this.log('[qq] ' + s)
    if (this.cfg.transport === 'official') {
      const o = this.cfg.official || {}
      if (!o.appId || !o.clientSecret) {
        this.log('[qq] 已选官方 transport，但缺 appId / clientSecret（data/qq.json 或 QQ_APP_ID / QQ_CLIENT_SECRET）')
        return
      }
      this.onebot = new OfficialTransport({
        appId: o.appId,
        clientSecret: o.clientSecret,
        sandbox: !!o.sandbox,
        ownerId: this.cfg.ownerId,
        groups: this.cfg.groups,
        log,
      })
    } else {
      this.onebot = new OneBot({
        url: this.cfg.onebot.url,
        token: this.cfg.onebot.token,
        log,
        onStatus: (s) => log('状态：' + s.state + (s.selfId ? ' self=' + s.selfId : '')),
      })
    }
    const official = this.cfg.transport === 'official'
    this.bridge = new QqBridge({
      transport: this.onebot,
      normalize: official ? (ev) => ev : undefined,
      ownerId: this.cfg.ownerId,
      groups: this.cfg.groups,
      dryRun: this.cfg.dryRun,
      log,
      // 每次发消息时读一次表情库：UI 导入/停用后不用重启。
      stickers: () => loadLibrary(this.cfg.stickersFile),
      stickerDir: this.cfg.stickersDir,
      onMessage: ({ channel, text }) => this.onMessage({ channel, text }),
    })
    this.bridge.start()
    this.running = true
    this.bus?.emit?.('qq:started', { transport: this.cfg.transport, dryRun: this.cfg.dryRun, groups: this.cfg.groups.length })
    this.log('[qq] 已启动 · ' + this.cfg.transport + (this.cfg.dryRun ? '（dry-run）' : '（实发）'))
  }

  async stop() {
    this.running = false
    try { this.bridge?.stop() } catch { /* ignore */ }
    this.bridge = null
    this.onebot = null
    for (const [gid, g] of this.groups) {
      try { await g.rt.stop() } catch { /* ignore */ }
      this.groups.delete(gid)
    }
    this.bus?.emit?.('qq:stopped', {})
  }

  async destroy() {
    await this.stop()
    this.bus?.emit?.('qq:destroyed', {})
  }

  state() {
    return {
      enabled: !!this.cfg?.enabled,
      transport: this.cfg?.transport || 'onebot',
      running: this.running,
      dryRun: this.cfg?.dryRun !== false,
      officialConfigured: !!(this.cfg?.official?.appId && this.cfg?.official?.clientSecret),
      ownerId: this.cfg?.ownerId || '',
      groups: this.cfg?.groups || [],
      groupRuntimes: this.groups.size,
      connected: !!this.onebot?.selfId,
      selfId: this.onebot?.selfId || '',
    }
  }

  /** 主动消息：只支持 OneBot 私聊；官方 transport 明确不做主动消息。 */
  async sendOwner(text) {
    if (!this.running || !this.onebot) return { ok: false, reason: 'not-running' }
    if (this.cfg?.transport !== 'onebot') return { ok: false, reason: 'official-no-active' }
    if (this.cfg?.dryRun) return { ok: false, reason: 'dry-run' }
    if (!this.cfg?.ownerId || !this.onebot.selfId) return { ok: false, reason: 'no-owner' }
    await this.onebot.sendPrivate(this.cfg.ownerId, String(text || ''))
    return { ok: true }
  }

  async onMessage({ channel, text }) {
    if (this.cfg?.dryRun) {
      this.log('[qq][dry-run] 不跑模型：' + channel.channelKey + ' ← ' + String(text).slice(0, 80))
      return ''
    }
    if (channel.channelType === 'private') {
      try {
        const r = await this.mainService.chat(text)
        return String(r?.text || '')
      } catch (e) {
        if (e.code === 'MAIN_BUSY') return '我还在回上一轮，稍等一下再发。'
        throw e
      }
    }
    return this.runGroup(channel.groupId, text)
  }

  async ensureGroup(groupId) {
    const id = String(groupId)
    const rev = this.getDocRev()
    const old = this.groups.get(id)
    if (old && old.rev === rev) return old
    if (old) { try { await old.rt.stop() } catch { /* ignore */ } }

    const doc = cloneDoc(this.getDoc())
    if (Object.values(doc.nodes || {}).some((n) => String(n.block || '').startsWith('agent.tool'))) {
      throw new Error('群聊不跑 agent.tool；请给群聊换一份无工具装配')
    }
    const lib = loadLibrary(this.cfg.stickersFile)
    const extra = [faceHint(), stickerHint(lib)].filter(Boolean).join('\n')
    const prompt = (this.cfg.groupSystemPrompt || DEFAULT_GROUP_PROMPT) + (extra ? '\n\n' + extra : '')
    for (const node of Object.values(doc.nodes || {})) {
      if (node.block === 'context.assemble') {
        node.config = { ...(node.config || {}), system_prompt: prompt }
      }
    }

    const rt = this.runtimeFactory({
      blocksDir: this.blocksDir,
      config: {},
      startBuiltins: true,
      builtinFilter: (blockId) => !String(blockId).startsWith('trigger.'),
      log: () => {},
    })
    await rt.start(doc)
    rt.state.shared.set('qq.channelType', 'group')
    rt.state.shared.set('qq.channelKey', 'qq:group:' + id)
    rt.state.shared.set('qq.groupId', id)
    const item = { rt, rev }
    this.groups.set(id, item)
    this.bus?.emit?.('qq:group-runtime', { groupId: id, rev })
    return item
  }

  async runGroup(groupId, text) {
    const g = await this.ensureGroup(groupId)
    const r = g.rt
    const out = []
    for (const alias of findUi(r)) {
      const node = r.started.get(alias)
      if (node) node.ctx.config.write = (s) => out.push(s)
    }
    const trig = findTrigger(r)
    if (!trig) throw new Error('群会话装配没有 trigger 节点')
    r.bus.emit(trig + '.input', String(text))
    await r.flush()
    const usage = r.state.shared.get('last.usage')
    if (usage && this.onUsage) {
      try { this.onUsage('chat', usage) } catch { /* 记账失败不影响回复 */ }
    }
    return out.join('').trim()
  }
}