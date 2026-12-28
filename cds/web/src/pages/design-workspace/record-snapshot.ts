import type { DesignEntry, DesignRun } from '../../../../src/shared/design-workspace'

type Snapshot = {
  projectId: string
  designId: string
  version: number
  upgradeId: string
  runId: string
  taskId: string
  commit: string
  pairs: string[]
  imageId: string
  referenceImageId: string
}

// 这个标记只随离线样例提供。普通接口读不到任务时保留原来的重试入口。
export function recordSnapshot(entry: DesignEntry, version: number, run?: DesignRun) {
  const saved = (entry as DesignEntry & { recordSnapshot?: Snapshot }).recordSnapshot
  if (!saved || !run?.id || !run.taskId || !run.upgradeId || !run.commit || run.version !== version || saved.version !== version ||
    saved.projectId !== entry.projectId || saved.designId !== entry.id ||
    saved.upgradeId !== run.upgradeId || saved.runId !== run.id ||
    saved.taskId !== run.taskId || saved.commit !== run.commit ||
    !Array.isArray(saved.pairs) || new Set(saved.pairs).size !== saved.pairs.length) return
  const slots = Object.entries(run.visual ?? {})
  if (saved.pairs.every(key => slots.some(([slot, cell]) =>
    slot === key && cell?.referenceImageId && cell.imageId &&
    cell.referenceImageId === saved.referenceImageId && cell.imageId === saved.imageId))) return saved
}
