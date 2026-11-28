// refine/library.js — 图书管理员（确定性写库）
//
// 只处理 accepted 候选；不调用模型。
//   - chainNodes → 开源核星链网（只写默认根或已有链，不造新根）
//   - rules / rulesDelta.add → 项目规则卡（需 projectDir；默认 pending 待审）
//   - archivePatch → 项目档案追加（需 projectDir）
//   - projects / replace / retire → 暂不自动写，留在结果里提示
import { openProject } from '../work/project.js'
import { addRulesToProject, appendArchivePatchToDir } from '../work/alignment.js'
import { createChainStore, writeAcceptedChainNodes } from '../work/memory-port.js'

export { createChainStore }

/**
 * 把一条 accepted 候选写进库。
 * @param {object} item RefineStore 里的候选项
 * @param {object} opts { projectDir, chainStore }；chainStore 可注入（测试用）
 */
export function applyCandidate(item, { projectDir = '', chainStore = null } = {}) {
  if (!item) throw new Error('没有候选')
  if (item.status !== 'accepted') throw new Error('只有 accepted 候选能写库，当前：' + item.status)
  const p = item.payload || {}
  const out = {
    writtenNodes: 0,
    mergedNodes: 0,
    skippedNodes: 0,
    writtenRules: 0,
    skippedRules: 0,
    archiveUpdated: false,
    headerChains: [],
    warnings: [],
    errors: [],
  }

  // 1) 链节点
  const nodes = Array.isArray(p.chainNodes) ? p.chainNodes : []
  if (nodes.length) {
    let store = chainStore
    if (!store) {
      try { store = createChainStore() } catch (e) {
        out.errors.push('核星链网不可用：' + e.message)
      }
    }
    if (store) {
      const r = writeAcceptedChainNodes({
        store,
        nodes,
        itemId: item.id,
        projectDir,
      })
      out.writtenNodes += r.writtenNodes
      out.mergedNodes += r.mergedNodes
      out.skippedNodes += r.skippedNodes
      out.headerChains = r.headerChains
      out.warnings.push(...r.warnings)
      out.errors.push(...r.errors)
    }
  }

  // 2) 规则：聊天口是 payload.rules；结算口是 payload.rulesDelta.add
  const rules = [
    ...(Array.isArray(p.rules) ? p.rules : []),
    ...(Array.isArray(p.rulesDelta?.add) ? p.rulesDelta.add : []),
  ]
  if (rules.length) {
    if (!projectDir) {
      out.skippedRules += rules.length
      out.warnings.push('规则候选需要项目规则卡；未指定 projectDir，已跳过')
    } else {
      try {
        const r = addRulesToProject(projectDir, rules, { source: 'refine:' + item.id, status: 'pending' })
        out.writtenRules += r.written
        out.skippedRules += r.skipped
        for (const w of r.warnings) out.warnings.push('规则跳过：' + w)
      } catch (e) {
        out.errors.push('写项目规则卡失败：' + e.message)
      }
    }
  }
  if (p.rulesDelta?.replace?.length || p.rulesDelta?.retire?.length) {
    out.warnings.push('rulesDelta.replace/retire 暂不自动写，留给人工')
  }

  // 3) 档案补丁
  if (p.archivePatch) {
    if (!projectDir) {
      out.warnings.push('档案补丁需要 projectDir，已跳过')
    } else {
      try {
        openProject(projectDir)
        out.archiveUpdated = appendArchivePatchToDir(projectDir, p.archivePatch, { runId: 'refine-' + item.id }).changed
      } catch (e) {
        out.errors.push('写项目档案失败：' + e.message)
      }
    }
  }

  if (Array.isArray(p.projects) && p.projects.length) {
    out.warnings.push('projects 候选暂不自动建项目，留给人工')
  }

  return {
    ok: out.errors.length === 0,
    applied: out.writtenNodes + out.mergedNodes + out.writtenRules + (out.archiveUpdated ? 1 : 0),
    ...out,
  }
}