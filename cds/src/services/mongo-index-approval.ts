import type { IndexCatalogDeps } from './mongo-index-catalog.js';

// Only one server-resolved, published declaration. The requester supplies neither
// executable code, index options, DB coordinates nor the snapshot shown to the owner.
export const PUBLISHED_INDEX = 'maintenance.build-index';
export const indexRequestKeys = ['projectId', 'branchId', 'indexId'] as const;

export async function prepareIndexRequest(deps: IndexCatalogDeps, args?: Record<string, unknown>) {
  if (!args || Object.keys(args).length !== indexRequestKeys.length ||
      !indexRequestKeys.every(k => Object.hasOwn(args, k))) throw new Error('索引申请参数不完整。');
  const { projectId, branchId, indexId } = args;
  if (typeof projectId !== 'string' || typeof branchId !== 'string' || typeof indexId !== 'string' ||
      !/^[\w-]{1,100}$/.test(projectId) || !/^[\w-]{1,180}$/.test(branchId) ||
      !/^[\w-]{1,120}\.[\w.-]{1,180}$/.test(indexId)) throw new Error('索引目标无效。');
  const { approvedCatalogItem, planBranchIndexes } = await import('./mongo-index-catalog.js');
  const plan = await planBranchIndexes({ ...deps, publishedApproval: { projectId, indexId } }, branchId);
  const item = approvedCatalogItem(plan, indexId);
  return { projectId, branchId, indexId, dbName: plan.dbName, profileId: plan.profileId,
    catalogSha: plan.catalogSha, revision: plan.revision, docCount: item.docCount,
    definition: JSON.stringify({ key: item.keys, ...item.options }), impact: item.impactText };
}

export async function runIndexRequest(deps: IndexCatalogDeps, owner: string, args?: Record<string, unknown>) {
  const { projectId, branchId, indexId, revision } = args ?? {};
  if (!owner || typeof projectId !== 'string' || typeof branchId !== 'string' ||
      typeof indexId !== 'string' || typeof revision !== 'string') throw new Error('缺少已确认的单项申请。');
  const { startIndexApply } = await import('./mongo-index-catalog.js');
  const job = await startIndexApply({ ...deps, publishedApproval: { projectId, indexId } },
    branchId, [indexId], owner, revision).catch(() => {
    throw new Error('未能按审批时的目标执行，请核对最新清单和建索引记录。');
  });
  if (job.status !== 'done' || job.items.length !== 1 || job.items[0]?.status !== 'done' ||
      !job.finishedAt) {
    throw new Error('索引结果未核实，请查看建索引记录 ' + job.id + '，勿重复提交。');
  }
  return { summary: '已建成并回读核实 1 条索引', details: { jobId: job.id, verified: true } };
}
