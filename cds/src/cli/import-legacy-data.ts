import { importLegacyData } from '../services/legacy-import.js';

const [action, repo, instanceId, projectId, serviceId, scope, source, target, token, ...rest] = process.argv.slice(2);
try {
  if (rest.length || !target || !(scope === 'shared' || /^branch:.+$/.test(scope))) {
    throw Error('参数应为 plan|apply|verify|rollback REPO INSTANCE PROJECT PROFILE shared|branch:ID SOURCE TARGET [CONFIRMATION]');
  }
  const result = importLegacyData(action, { instanceId, projectId, serviceId,
    ...(scope === 'shared' ? {} : { branchId: scope.slice(7) }) }, repo, source, target, token, process.env.CDS_REPO_ROOT || repo);
  console.log(JSON.stringify(result));
  if ('unchanged' in result && !result.unchanged) process.exitCode = 2;
} catch (err) {
  const message = (err as Error).message;
  console.error(/^[\u4e00-\u9fff]/.test(message) ? message : '迁移未确认，请检查本地 Docker、目录权限、维护锁和已保留的卷。');
  process.exitCode = 1;
}
