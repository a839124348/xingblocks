// archive.js — 归档模块边界
//
// 检查点/结算包是 Archive 的职责；WorkService 只做编排，不直接理解
// 结算器内部结构。真正实现仍在 settle.js / session.js，这里收一个稳定入口。
export { settle } from './settle.js'
export { writeCheckpoint, listCheckpoints, loadCheckpoint } from './session.js'