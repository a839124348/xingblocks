// bridge.js — QQ 消息桥（干跑/实发）
//
// 只负责：收事件 → 归一化 → 按频道排队 → 交给 onMessage → 发回原频道。
// 不碰记忆、不碰会话；接星枢运行时由外面注入 onMessage。
import { normalizeEvent, formatGroupText } from './normalize.js'
import { buildOutgoing } from './stickers.js'

export class QqBridge {
  constructor({
    onebot,
    transport,
    normalize,
    onMessage = async () => '',
    ownerId = '',
    groups = [],
    dryRun = true,
    log = () => {},
    stickers = null,
    stickerDir = '',
  } = {}) {
    this.onebot = transport || onebot
    this.normalize = typeof normalize === 'function' ? normalize : normalizeEvent
    this.onMessage = onMessage
    this.ownerId = String(ownerId || '')
    this.groups = Array.isArray(groups) ? groups.map(String) : []
    this.dryRun = !!dryRun
    this.log = log
    this.stickers = stickers
    this.stickerDir = String(stickerDir || '')
    this.queues = new Map()
  }

  start() {
    if (!this.onebot) throw new Error('缺 onebot')
    this.onebot.onEvent = (ev) => this.handleEvent(ev)
    this.onebot.connect()
  }

  stop() {
    try { this.onebot?.close() } catch { /* ignore */ }
  }

  /**
   * 同步返回归一化结果，回复异步排队。
   * @returns {null | { channel, text }}
   */
  handleEvent(ev) {
    const channel = this.normalize(ev, {
      ownerId: this.ownerId,
      groups: this.groups,
      selfId: this.onebot?.selfId || '',
    })
    if (!channel) return null

    const text = channel.channelType === 'group' ? formatGroupText(channel) : channel.text
    const key = channel.channelKey
    const prev = this.queues.get(key) || Promise.resolve()
    const next = prev
      .then(() => this._reply(channel, text))
      .catch((e) => this.log('[qq] 处理失败：' + (e && e.message ? e.message : e)))
    this.queues.set(key, next)
    next.finally(() => { if (this.queues.get(key) === next) this.queues.delete(key) })
    return { channel, text }
  }

  async _reply(channel, text) {
    const reply = String((await this.onMessage({ channel, text })) ?? '').trim()
    if (!reply) return

    let content = reply
    const lib = typeof this.stickers === 'function' ? this.stickers() : this.stickers
    if (lib) {
      const built = buildOutgoing(reply, { lib, dir: this.stickerDir })
      if (built.warnings.length) this.log('[qq] 表情：' + built.warnings.join('；'))
      content = built.segments
    }

    if (this.dryRun) {
      this.log('[qq][dry-run] → ' + channel.channelKey + '：' + reply.slice(0, 120))
      return
    }
    if (channel.channelType === 'group') await this.onebot.sendGroup(channel.groupId, content, { channel })
    else await this.onebot.sendPrivate(channel.userId, content, { channel })
  }

  /** 测试/退出前等所有频道处理完。 */
  async flush() {
    await Promise.all([...this.queues.values()])
  }
}