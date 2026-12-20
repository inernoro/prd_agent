import { HealingService } from './healing.js';
import { LocalHealingStore } from './healing-store.js';
import { PREVIEW_DEMO_PROJECT_ID } from './preview-instance-seed.js';

// A preview can be public. This dataset has no state, URI, filesystem or observer
// connections to the host. Exercise the same grouping and worker as the live page.
export function createHealingPreview() {
  const service = new HealingService(new LocalHealingStore(null));
  const now = Date.now();
  const projectId = PREVIEW_DEMO_PROJECT_ID;
  for (let i = 0; i < 100; i++) {
    service.capture({ source: 'http', projectId, branchId: 'demo-backups',
      operation: 'GET /branches/:id/resources/:resourceId/backups',
      code: 'http_500', priority: 2,
      evidence: { at: now - i * 1000, requestId: (0xc05dcafe - i).toString(16), status: 500 } });
  }
  service.capture({ source: 'browser', projectId, operation: 'branches', code: 'render', priority: 2,
    evidence: { at: now - 90_000 } });
  service.capture({ source: 'deployment', projectId, branchId: 'demo-build', operation: '分支部署',
    code: 'build.compile.typescript', priority: 2, evidence: { at: now - 180_000 } });
  service.capture({ source: 'job', projectId, operation: '计划任务', code: 'timeout', priority: 2,
    evidence: { at: now - 240_000 } });
  service.capture({ source: 'platform', projectId: null, operation: 'infra-backup', code: 'task_failed',
    priority: 1, evidence: { at: now - 320_000 } });
  service.capture({ source: 'browser', projectId, operation: 'status', code: 'network', priority: 3, noisy: true,
    evidence: { at: now - 400_000 } });
  const ready = service.flush().then(() => service.runAvailable()).then(() => true, () => false);
  return {
    async read() {
      if (!await ready) throw new Error('preview_unavailable');
      return service;
    },
    async close() { await ready; await service.close(); },
  };
}
