/* 封闭请求边界：原型在沙箱内运行，不发起任何真实网络请求；所有分支、拓扑、复制集计划、分流探测与隔离审计均在内存态实时闭环。 */
import {
  DEMO_BRANCHES,
  DEMO_CANDIDATES,
  DEMO_DB_ISOLATABLE,
  DEMO_INFRA,
  DEMO_NOW,
  DEMO_PROFILES,
  DEMO_PROJECT,
  DEMO_SERVICE_GRAPH,
  DEMO_WEB_ENTRIES,
  TARGET_BRANCH_ID,
} from './data-design';
import { installSandboxStorage } from './sandbox';

interface SimMember {
  id: string;
  versionId: string;
  label?: string;
  weight: number;
  image: string;
  commitSha?: string;
  containerName?: string;
  hostPort?: number;
  status: 'provisioning' | 'running' | 'stopped' | 'error';
  dbMode: 'shared' | 'isolated';
  isolatedDbName?: string;
  projectGroupId?: string;
  createdAt: string;
  reachable?: boolean;
}

interface SimReplicaSet {
  profileId: string;
  enabled: boolean;
  primaryWeight: number;
  members: SimMember[];
  isolated?: { dbName: string; snapshotId: string; isolatedAt: string };
  primaryReachable?: boolean;
  updatedAt: string;
}

interface SimSnapshot {
  id: string;
  profileId: string;
  memberId: string;
  engine: 'mongo' | 'mysql' | 'postgres';
  sourceDb: string;
  dbName: string;
  dedicatedContainer?: string;
  clonedAt: string;
}

interface SimPlanStep {
  id: string;
  kind: 'add-replica' | 'remove-member' | 'set-weight' | 'isolate-db' | 'revert-db' | 'dissolve';
  profileId: string;
  params?: { memberId?: string; versionId?: string; weight?: number; dbMode?: 'shared' | 'isolated'; projectGroupId?: string };
  status: 'pending' | 'running' | 'done' | 'error' | 'skipped' | 'cancelled' | 'rolled-back';
  startedAt?: string;
  endedAt?: string;
}

interface SimPlan {
  id: string;
  status: 'running' | 'done' | 'error' | 'cancelled' | 'rolled-back';
  onFailure: 'stop' | 'rollback';
  steps: SimPlanStep[];
  createdAt: string;
  endedAt?: string;
}

const shift = Date.now() - Date.parse(DEMO_NOW);
const at = (iso?: string) => (iso ? new Date(Date.parse(iso) + shift).toISOString() : undefined);

const owner = {
  id: 'owner-demo',
  username: 'architect',
  name: '系统架构师',
  authProvider: 'local',
  isSystemOwner: true,
};

const state: {
  replicaSets: Record<string, SimReplicaSet>;
  snapshots: SimSnapshot[];
  plans: SimPlan[];
  replicaMode: 'container' | 'project' | null;
  seq: number;
} = {
  replicaSets: {},
  snapshots: [],
  plans: [],
  replicaMode: null,
  seq: 1,
};

function ensureRs(profileId: string): SimReplicaSet {
  if (!state.replicaSets[profileId]) {
    state.replicaSets[profileId] = {
      profileId,
      enabled: true,
      primaryWeight: 100,
      members: [],
      primaryReachable: true,
      updatedAt: new Date().toISOString(),
    };
  }
  state.replicaSets[profileId].enabled = true;
  state.replicaSets[profileId].updatedAt = new Date().toISOString();
  return state.replicaSets[profileId];
}

function applyPlanSteps(mode: 'container' | 'project', rawSteps: Array<{ kind: SimPlanStep['kind']; profileId: string; params?: SimPlanStep['params'] }>, onFailure: 'stop' | 'rollback'): SimPlan {
  const now = new Date().toISOString();
  const steps: SimPlanStep[] = rawSteps.map((s, idx) => ({
    id: `step-${state.seq}-${idx + 1}`,
    kind: s.kind,
    profileId: s.profileId,
    params: s.params,
    status: 'done',
    startedAt: now,
    endedAt: now,
  }));

  for (const s of steps) {
    const pid = s.profileId;
    if (s.kind === 'add-replica') {
      const rs = ensureRs(pid);
      const cands = DEMO_CANDIDATES[pid] ?? [];
      const picked = (s.params?.versionId ? cands.find((c) => c.versionId === s.params?.versionId) : cands[0]) ?? cands[0];
      const num = rs.members.length + 1;
      const memberId = `rs${num}`;
      const share = Math.round(100 / (rs.members.length + 2));
      rs.primaryWeight = share;
      for (const m of rs.members) m.weight = share;
      rs.members.push({
        id: memberId,
        versionId: picked?.versionId ?? `ver-${pid}-cur`,
        label: picked?.isCurrent ? `副本 ${num}` : `历史 ${picked?.commitSha.slice(0, 7) ?? memberId}`,
        weight: share,
        image: picked?.image ?? `registry.example.test/acme/${pid}:sha-ac63878`,
        commitSha: picked?.commitSha ?? 'ac6387842f190e3c7b8812d45a90e1c3f7721094',
        containerName: `cds-pw-${pid}-${memberId}`,
        hostPort: 52000 + state.seq * 10 + num,
        status: 'running',
        dbMode: rs.isolated ? 'isolated' : 'shared',
        isolatedDbName: rs.isolated?.dbName,
        projectGroupId: s.params?.projectGroupId,
        createdAt: now,
        reachable: true,
      });
      state.replicaMode = mode;
    } else if (s.kind === 'remove-member') {
      const rs = state.replicaSets[pid];
      if (rs && s.params?.memberId) {
        rs.members = rs.members.filter((m) => m.id !== s.params?.memberId);
        if (rs.members.length === 0) rs.primaryWeight = 100;
      }
    } else if (s.kind === 'set-weight') {
      const rs = ensureRs(pid);
      const w = typeof s.params?.weight === 'number' ? s.params.weight : 50;
      if (s.params?.memberId === 'primary') {
        rs.primaryWeight = w;
      } else {
        const target = rs.members.find((m) => m.id === s.params?.memberId);
        if (target) target.weight = w;
      }
    } else if (s.kind === 'isolate-db') {
      if (DEMO_DB_ISOLATABLE[pid]?.ok) {
        const rs = ensureRs(pid);
        const snapId = `snap-${state.seq++}`;
        const dbName = 'acme_collab_iso_pw';
        rs.isolated = { dbName, snapshotId: snapId, isolatedAt: now };
        for (const m of rs.members) {
          m.dbMode = 'isolated';
          m.isolatedDbName = dbName;
        }
      }
    } else if (s.kind === 'revert-db') {
      const rs = state.replicaSets[pid];
      if (rs?.isolated) {
        if (!state.snapshots.some((x) => x.dbName === rs.isolated!.dbName)) {
          state.snapshots.unshift({
            id: rs.isolated.snapshotId,
            profileId: pid,
            memberId: 'branch',
            engine: 'mongo',
            sourceDb: 'acme_collab',
            dbName: rs.isolated.dbName,
            dedicatedContainer: 'cds-iso-mongo-pw',
            clonedAt: rs.isolated.isolatedAt,
          });
        }
        delete rs.isolated;
        for (const m of rs.members) {
          m.dbMode = 'shared';
          delete m.isolatedDbName;
        }
      }
    } else if (s.kind === 'dissolve') {
      const rs = state.replicaSets[pid];
      if (rs) {
        rs.members = [];
        rs.enabled = false;
        rs.primaryWeight = 100;
      }
    }
  }

  const totalMembers = Object.values(state.replicaSets).reduce((acc, rs) => acc + (rs.enabled ? rs.members.length : 0), 0);
  if (totalMembers === 0) state.replicaMode = null;

  const plan: SimPlan = {
    id: `plan-${state.seq++}`,
    status: 'done',
    onFailure,
    steps,
    createdAt: now,
    endedAt: now,
  };
  state.plans.unshift(plan);
  return plan;
}

function buildBranchesPayload() {
  return DEMO_BRANCHES.map((b) => ({
    ...b,
    lastPushAt: at(b.lastPushAt),
    lastDeployAt: at((b as { lastDeployAt?: string }).lastDeployAt),
    lastAccessedAt: at((b as { lastAccessedAt?: string }).lastAccessedAt),
    lastStoppedAt: at((b as { lastStoppedAt?: string }).lastStoppedAt),
    replicaSets: b.id === TARGET_BRANCH_ID ? state.replicaSets : {},
  }));
}

function route(method: string, path: string, _query: URLSearchParams, body: Record<string, unknown>): unknown {
  if (method === 'GET') {
    const fixed: Record<string, unknown> = {
      '/api/auth/status': { enabled: true, authenticated: true, mode: 'basic', user: owner },
      '/api/auth/public-status': { mode: 'basic', enabled: true, loginMethods: { github: false, local: true, sso: false }, capabilities: { userManagement: true, userActivity: true } },
      '/api/instance-mode': { previewInstance: false },
      '/api/cluster/identity/status': { enabled: false },
      '/api/self-status': { ok: true, version: '2026.12.13' },
      '/api/projects': { projects: [DEMO_PROJECT] },
      [`/api/projects/${DEMO_PROJECT.id}`]: DEMO_PROJECT,
      [`/api/projects/${DEMO_PROJECT.id}/preview-mode`]: { mode: 'open' },
      [`/api/projects/${DEMO_PROJECT.id}/branch-groups`]: { ok: true, groups: [], assignments: {} },
      '/api/config': { rootDomains: ['preview.example.test'], previewDomain: 'preview.example.test', githubConfigured: true },
      '/api/build-profiles': { profiles: DEMO_PROFILES },
      '/api/infra': { services: DEMO_INFRA },
      '/api/branches': { branches: buildBranchesPayload() },
      '/api/scheduler/state': { config: { enabled: true, idleTTLSeconds: 43200 } },
      '/api/cds-system/perf-health': { ok: true, level: 'healthy' },
      '/api/perf/overview': { ok: true, top: [] },
      '/api/releases/targets': { targets: [] },
      '/api/preview-access/notices': { notices: [] },
      '/api/design-review-notices': { notices: [] },
      '/api/deployment-runs': {
        runs: [
          {
            id: 'run-ac63878',
            projectId: DEMO_PROJECT.id,
            branchId: TARGET_BRANCH_ID,
            trigger: 'webhook',
            status: 'running',
            phase: 'running',
            seq: 12,
            eventCount: 12,
            commitSha: 'ac6387842f190e3c7b8812d45a90e1c3f7721094',
            versionId: 'ver-ac63878',
            startedAt: at('2026-12-13T03:13:10.000Z'),
            updatedAt: at('2026-12-13T03:14:10.000Z'),
            finishedAt: at('2026-12-13T03:14:10.000Z'),
          },
        ],
      },
      '/api/deployment-versions': {
        versions: [
          {
            id: 'ver-ac63878',
            projectId: DEMO_PROJECT.id,
            branchId: TARGET_BRANCH_ID,
            commitSha: 'ac6387842f190e3c7b8812d45a90e1c3f7721094',
            configHash: 'cfg-991a2c',
            profiles: DEMO_PROFILES.map((p) => ({
              profileId: p.id,
              name: p.name,
              artifactImage: p.dockerImage,
              reusable: true,
            })),
            createdByRunId: 'run-ac63878',
            createdAt: at('2026-12-13T03:14:00.000Z'),
          },
        ],
      },
      '/cds-instances.json': { version: 1, instances: [] },
    };
    if (path in fixed) return fixed[path];

    const branchSub = path.match(/^\/api\/branches\/([^/]+)\/(.+)$/);
    if (branchSub) {
      const bid = decodeURIComponent(branchSub[1]);
      const sub = branchSub[2];
      if (sub === 'logs') return { logs: [] };
      if (sub === 'activity-logs') return { logs: [] };
      if (sub === 'resources') return { resources: [] };
      if (sub === 'subdomain-aliases') return bid === TARGET_BRANCH_ID ? DEMO_WEB_ENTRIES : { webEntries: [] };
      if (sub === 'profile-overrides') {
        return {
          profiles: DEMO_PROFILES.map((p) => ({
            profileId: p.id,
            profileName: p.name,
            baseline: { id: p.id, name: p.name, activeDeployMode: p.activeDeployMode, deployModes: p.deployModes },
            effective: p,
            hasOverride: false,
          })),
        };
      }
      if (sub === 'replica-sets') {
        return {
          replicaSets: bid === TARGET_BRANCH_ID ? state.replicaSets : {},
          candidates: DEMO_CANDIDATES,
          snapshots: state.snapshots,
          memberLimit: 3,
          planMaxSteps: 24,
          dbIsolatable: DEMO_DB_ISOLATABLE,
          graph: DEMO_SERVICE_GRAPH,
          replicaMode: state.replicaMode,
        };
      }
      if (sub === 'replica-plans') {
        return { plans: bid === TARGET_BRANCH_ID ? state.plans : [] };
      }
      if (sub === 'service-graph') {
        return {
          branchId: bid,
          projectId: DEMO_PROJECT.id,
          branch: DEMO_BRANCHES.find((x) => x.id === bid)?.branch ?? bid,
          status: 'running',
          graph: DEMO_SERVICE_GRAPH,
          lint: { findings: [], summary: { errors: 0, warnings: 0, infos: 0 } },
          references: [],
        };
      }
      if (sub === 'metrics') {
        return { services: DEMO_PROFILES.map((p, i) => ({ profileId: p.id, status: 'running', cpuPct: 2.4 + i * 1.3, memMB: 118 + i * 46, memLimitMB: 1024, netRxKB: 420, netTxKB: 310 })) };
      }
      if (sub === 'db-guard') return { run: null };
    }
  }

  const planPost = path.match(/^\/api\/branches\/([^/]+)\/replica-plans$/);
  if (method === 'POST' && planPost) {
    const mode = body.mode === 'project' ? 'project' : 'container';
    const onFailure = body.onFailure === 'rollback' ? 'rollback' : 'stop';
    const steps = Array.isArray(body.steps) ? (body.steps as Array<{ kind: SimPlanStep['kind']; profileId: string; params?: SimPlanStep['params'] }>) : [];
    const plan = applyPlanSteps(mode, steps, onFailure);
    return { ok: true, plan };
  }

  const snapDel = path.match(/^\/api\/branches\/([^/]+)\/replica-db-snapshots\/([^/]+)$/);
  if (method === 'DELETE' && snapDel) {
    const sid = decodeURIComponent(snapDel[2]);
    state.snapshots = state.snapshots.filter((x) => x.id !== sid);
    return { ok: true };
  }

  const probePost = path.match(/^\/api\/branches\/([^/]+)\/replica-sets\/([^/]+)\/probe$/);
  if (method === 'POST' && probePost) {
    const pid = decodeURIComponent(probePost[2]);
    const rs = state.replicaSets[pid];
    const members = rs?.enabled ? rs.members.filter((m) => m.status === 'running') : [];
    const count = 12;
    const hits: Array<{ seq: number; servedBy: string; status: number }> = [];
    const tally: Record<string, number> = {};
    const pool = ['primary', ...members.map((m) => m.id)];
    for (let i = 0; i < count; i += 1) {
      const who = pool[i % pool.length];
      tally[who] = (tally[who] ?? 0) + 1;
      hits.push({ seq: i + 1, servedBy: who, status: 200 });
    }
    return { tally, hits, count, path: pid === 'api' ? '/api/health' : '/' };
  }

  const auditPost = path.match(/^\/api\/branches\/([^/]+)\/replica-sets\/([^/]+)\/isolation-audit$/);
  if (method === 'POST' && auditPost) {
    const bid = decodeURIComponent(auditPost[1]);
    const pid = decodeURIComponent(auditPost[2]);
    const isolated = Boolean(state.replicaSets[pid]?.isolated);
    return {
      report: {
        branchId: bid,
        profileId: pid,
        overall: isolated ? 'effective' : 'not-isolated',
        ranAt: new Date().toISOString(),
        checks: [
          {
            id: 'CFG-ENV',
            group: '配置面（容器生效环境变量）',
            title: isolated ? '连接串已切向专用隔离库实例' : '当前连接项目共享主库实例',
            verdict: isolated ? 'pass' : 'info',
            evidence: isolated ? 'MONGODB_CONNECTION_STRING -> cds-iso-mongo-pw:27017/acme_collab_iso_pw' : 'MONGODB_CONNECTION_STRING -> cds-infra-acme-mongodb:27017/acme_collab',
          },
          {
            id: 'DATA-CANARY',
            group: '数据面（双向金丝雀验证）',
            title: isolated ? '隔离库写入未污染共享主库' : '共享模式（写入对同项目分支可见）',
            verdict: isolated ? 'pass' : 'info',
            evidence: isolated ? 'canary_write=ok · main_db_untouched=true' : '未启用复制隔离，点击画布「复制隔离到此」可切换',
          },
        ],
      },
    };
  }

  return { ok: true };
}

export function installPreviewFixtures() {
  installSandboxStorage();
  window.fetch = async (input, options) => {
    const requested = input instanceof Request ? input.url : String(input);
    const url = new URL(requested, 'https://runtime-arch-preview.example.test/');
    const method = (options?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const pathname = url.pathname.replace(/^\/_cds(?=\/)/, '');
    let body: Record<string, unknown> = {};
    try {
      body = typeof options?.body === 'string' ? JSON.parse(options.body) : {};
    } catch {
      /* 非 JSON 请求体 */
    }
    const result = route(method, pathname, url.searchParams, body);
    return new Response(JSON.stringify(result), {
      status: method === 'POST' ? 200 : 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  class PreviewEventSource extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readonly readyState = PreviewEventSource.CLOSED;
    close() {}
  }
  window.EventSource = PreviewEventSource as unknown as typeof EventSource;
}
