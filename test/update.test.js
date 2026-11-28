import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { UpdateService, isNewer } from '../src/update.js'

function rmTree(dir) {
  if (!fs.existsSync(dir)) return
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    if (fs.statSync(p).isDirectory()) rmTree(p)
    else fs.unlinkSync(p)
  }
  fs.rmdirSync(dir)
}

test('更新：版本比较与未配置状态', async () => {
  assert.equal(isNewer('0.2.0', '0.1.0'), true)
  assert.equal(isNewer('0.1.1', '0.1.0'), true)
  assert.equal(isNewer('0.1.0', '0.1.0'), false)
  assert.equal(isNewer('0.0.9', '0.1.0'), false)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-update-'))
  try {
    const svc = new UpdateService({ root: dir, repo: '', currentVersion: '0.1.0' })
    const st = await svc.check({ force: true })
    assert.equal(st.enabled, false)
    assert.equal(st.available, false)
    svc.stop()
  } finally {
    fs.rmdirSync(dir)
  }
})

test('更新：覆盖前备份，rollback 恢复旧代码并保留 data/projects', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-rollback-'))
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'projects'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '0.1.0' }), 'utf8')
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'old code', 'utf8')
    fs.writeFileSync(path.join(dir, 'data', 'keep.txt'), 'data stays', 'utf8')
    fs.writeFileSync(path.join(dir, 'projects', 'keep.txt'), 'projects stay', 'utf8')

    const svc = new UpdateService({ root: dir, currentVersion: '0.1.0' })
    const backup = svc.backupCurrent()
    assert.ok(fs.existsSync(backup.dir))
    assert.equal(svc.state().canRollback, true)
    assert.equal(svc.state().backupVersion, '0.1.0')

    // 模拟更新后的新代码
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '0.2.0' }), 'utf8')
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'new code', 'utf8')

    const r = await svc.rollback()
    assert.equal(r.ok, true)
    assert.equal(r.version, '0.1.0')
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version, '0.1.0')
    assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.js'), 'utf8'), 'old code')
    assert.equal(fs.readFileSync(path.join(dir, 'data', 'keep.txt'), 'utf8'), 'data stays')
    assert.equal(fs.readFileSync(path.join(dir, 'projects', 'keep.txt'), 'utf8'), 'projects stay')
    assert.equal(svc.state().canRollback, false)

    // 状态落盘：新实例仍知道没有可回滚备份
    const again = new UpdateService({ root: dir, currentVersion: '0.1.0' })
    assert.equal(again.state().canRollback, false)
  } finally {
    rmTree(dir)
  }
})