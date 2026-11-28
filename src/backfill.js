// backfill.js — 旧历史补链（复用开源核星的 Backfill）
//
// 只做三件事：读状态、启动/续跑、暂停。真正读写链网的是核星 backfill.js；
// LLM 调用走星枢的提炼模型，避免两套 key/地址。
import { createRequire } from 'node:module'
import path from 'node:path'
import { chat } from './openai.js'
import { REFINE_MODEL } from './refine/service.js'
import { coreDir, dataRoot } from './hexing.js'

const require = createRequire(import.meta.url)

export class BackfillService {
  constructor({ call, log = console } = {}) {
    this.call = typeof call === 'function' ? call : null
    this.log = log
    this._mods = null
  }

  _load() {
    const dir = coreDir({})
    const root = dataRoot({})
    const key = dir + '|' + root
    if (this._mods?.key === key) return this._mods
    const { Store } = require(path.join(dir, 'store.js'))
    const { ChainStore } = require(path.join(dir, 'chain.js'))
    const { Backfill } = require(path.join(dir, 'backfill.js'))
    const store = new Store(root)
    const chain = new ChainStore(root)
    const bf = new Backfill({ store, chain, root, logger: this.log })
    this._mods = { key, bf, store, chain }
    return this._mods
  }

  _call() {
    if (this.call) return this.call
    return async (prompt) => {
      const { message } = await chat(REFINE_MODEL, {
        messages: [{ role: 'user', content: String(prompt || '') }],
      })
      return String(message?.content ?? '')
    }
  }

  status() {
    try {
      const { bf } = this._load()
      return bf.status()
    } catch (e) {
      return { ok: false, error: e.message, status: 'unavailable' }
    }
  }

  async start({ maxBatches = 20 } = {}) {
    const { bf } = this._load()
    return bf.start({ call: this._call(), maxBatches })
  }

  pause() {
    const { bf } = this._load()
    return bf.pause()
  }

  async preview({ batches = 1 } = {}) {
    const { bf } = this._load()
    return bf.preview({ call: this._call(), batches })
  }
}