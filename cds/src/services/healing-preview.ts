import { localDiagnosticAgent } from './healing-agent.js';
import { HealingQueue, type HealingLease, type HealingSignal } from './healing-queue.js';
import { HealingService } from './healing.js';
import { LocalHealingStore } from './healing-store.js';
import { PREVIEW_DEMO_PROJECT_ID } from './preview-instance-seed.js';

const examples: [HealingSignal['source'], string, string][] = [
  ['http', 'GET /branches/:id/logs', 'http_502'],
  ['browser', 'branch-detail', 'render'],
  ['deployment', '分支部署', 'build.compile.typescript'],
  ['job', '计划任务', 'timeout'],
  ['http', 'GET /projects/:id/branches', 'http_504'],
  ['platform', 'infra-backup', 'task_failed'],
  ['deployment', '分支部署', 'runtime.readiness.timeout'],
  ['browser', 'design', 'gateway'],
  ['job', '计划任务', 'artifact-invalid'],
  ['deployment', '分支部署', 'runtime.port.conflict'],
  ['http', 'GET /branches/:id/health', 'http_503'],
  ['browser', 'projects', 'promise'],
  ['deployment', '分支部署', 'build.dependencies.missing'],
  ['job', '计划任务', 'interrupted'],
  ['browser', 'deployments', 'network'],
  ['deployment', '分支部署', 'artifact.image.pull'],
];

// Public preview only. The in-memory queue has no credentials, observer, storage URI or host
// connection. A viewer advances this example. No timer, simulated incident or lease runs on a master.
export function createHealingPreview(now = Date.now) {
  const projectId = PREVIEW_DEMO_PROJECT_ID;
  function session() {
    const store = new LocalHealingStore(null);
    const service = new HealingService(store, { now });
    const queue = new HealingQueue(store, now);
    const leases: HealingLease[] = [];
    const startedAt = now();
    let step = 0;

    function generate(index: number, count: number, span: number) {
      const [source, operation, code] = examples[index % examples.length];
      for (let n = 0; n < count; n++) {
        const age = ((index * 13_939 + n * 41_719 + n * index * 193) % span);
        const status = source === 'http' ? Number(code.slice(5)) : undefined;
        service.capture({ source, projectId: source === 'platform' ? null : projectId, operation, code,
          priority: index % 4 === 0 ? 1 : 2, target: 'sample-' + index,
          branchId: 'preview-' + (index + 1), evidence: { at: now() - age, status } });
      }
    }
    const claim = async () => {
      const lease = await queue.claim(localDiagnosticAgent.name);
      if (lease) leases.push(lease);
    };
    async function seed() {
      for (let i = 0; i < 22; i++) generate(i, 21 + i % 9, 290_000);
      service.capture({ source: 'browser', projectId, operation: 'status', code: 'network', priority: 3,
        noisy: true, evidence: { at: now() - 47_000 } });
      await service.flush();
      await service.runAvailable();
      for (let i = 0; i < 100; i++) {
        service.capture({ source: 'http', projectId, branchId: 'demo-backups',
          operation: 'GET /branches/:id/resources/:resourceId/backups',
          code: 'backup_storage_unwritable', priority: 1,
          evidence: { at: now() - i * 1000, requestId: (0xc05dcafe - i).toString(16), status: 500 } });
      }
      await service.flush();
      await service.runAvailable();
      for (let i = 22; i < 45; i++) generate(i, 5 + i % 6, 215_000);
      await service.flush();
      for (let i = 0; i < 9; i++) await claim();
      leases.sort((a, b) => a.task.lastSeenAt - b.task.lastSeenAt);
    }
    async function advance() {
      // Independent agents finish out of order. Include the oldest regularly, even on a busy board.
      const index = step % 4 === 3 ? 0 : Math.max(0, leases.length - 2 - step % 3);
      const [lease] = leases.splice(index, 1);
      if (lease) await queue.complete(lease, await localDiagnosticAgent.diagnose(lease.task, new AbortController().signal));
      await claim();
      generate(45 + step, 4 + step % 4, 1_700);
      generate(step % 22, 3 + step % 3, 1_700);
      step++;
      await service.flush();
    }
    return { service, seed, advance, exhausted: () => step >= 90 || now() - startedAt >= 240_000 };
  }

  let current: ReturnType<typeof session> | undefined;
  let previous = 0;
  let pending: Promise<void> | undefined;
  async function update(live: boolean) {
    if (!current || live && (now() - previous > 90_000 || current.exhausted())) {
      await current?.service.close();
      const next = session();
      await next.seed();
      current = next;
      previous = now();
    } else if (live && now() - previous >= 1_500) {
      await current.advance();
      previous = now();
    }
  }
  return {
    async read(live = false) {
      pending ??= update(live).finally(() => { pending = undefined; });
      await pending;
      return current!.service;
    },
    async close() { await pending; await current?.service.close(); },
  };
}
