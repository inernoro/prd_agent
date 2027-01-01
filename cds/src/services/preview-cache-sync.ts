import { createHash } from 'node:crypto';
import type { UptimeAlertEventData, UptimeAlertEventType } from './uptime-monitor.js';
import type { ServiceRuntimeRef } from '../types.js';
import type { StateService } from './state.js';
import { isRemoteExecutorOwned } from './executor-ownership.js';
import { servingRuntime } from './service-runtime.js';
import { previewCacheRules, type ManifestLookup, type ManifestRule } from './preview-cache-policy.js';
import { ManifestError } from './preview-cache-manifest.js';

type State = Pick<StateService, 'getProjects' | 'getBranch' | 'onSave'>;
type Reader = (rule: ManifestRule, runtime: ServiceRuntimeRef) => Promise<{ urls: string[]; containerId: string }>;
type Report = (projectId: string, status: string, rule?: ManifestRule, count?: number, container?: string) => void;
type Entry = {
  runtime?: ServiceRuntimeRef;
  version?: string;
  nextRead: number;
  snapshot?: ReturnType<ManifestLookup>;
  status?: string;
};

function version(runtime: ServiceRuntimeRef) {
  return JSON.stringify([runtime.containerId, runtime.containerName, runtime.hostPort, runtime.sourceCommitSha,
    runtime.deployedImage, runtime.deployedMode]);
}

function matches(entry: Entry, runtime?: ServiceRuntimeRef) {
  return !!runtime && entry.version === version(runtime) && (!!runtime.containerId || runtime === entry.runtime);
}

/** 内存快照由两个入口共用。按实际接流服务对账，不依赖构建完成顺序、分支最新提交或部署模式。 */
export class PreviewCacheSync {
  private entries = new Map<string, Entry>();
  private invalid = new Set<string>();
  private timer?: NodeJS.Timeout;
  private scheduled?: NodeJS.Immediate;
  private pending = 0;
  private alerted = new Set<string>();
  private waiting = new Set<string>();

  constructor(private state: State, private read: Reader, private report: Report) {}

  start() {
    if (this.timer) return;
    const run = () => void this.reconcile();
    // save 在发布临界区内也会触发。等本轮提交结束再读，定期复核覆盖延迟落盘和容器重启。
    this.timer = setInterval(run, 2000);
    this.timer.unref();
    this.state.onSave(() => {
      if (!this.timer || this.scheduled) return;
      this.scheduled = setImmediate(() => { this.scheduled = undefined; run(); });
    });
    run();
  }

  stop() {
    clearInterval(this.timer);
    clearImmediate(this.scheduled);
    this.timer = undefined;
    this.scheduled = undefined;
    this.entries.clear();
  }

  private active(rule: ManifestRule) {
    const branch = this.state.getBranch(rule.branchId);
    if (!branch || branch.id !== rule.branchId || branch.projectId !== rule.projectId
      || isRemoteExecutorOwned(branch.executorId)
      || Object.values(branch.replicaSets ?? {}).some(rs => rs.enabled && rs.profileId === rule.profileId)) return;
    const runtime = servingRuntime(branch.services[rule.profileId]);
    if (runtime && !runtime.runtimeKind && runtime.containerName) return runtime;
  }

  readonly lookup: ManifestLookup = (rule, port) => {
    const entry = this.entries.get(JSON.stringify(rule));
    const runtime = this.active(rule);
    if (entry?.snapshot && entry.snapshot.expiresAt > Date.now() && runtime?.hostPort === port
      && matches(entry, runtime)) return entry.snapshot;
  };

  /** 仅在现有存活监控轮次检查。首次同步给一轮宽限，故障和恢复各发一次。 */
  observeHealth(notify: (type: UptimeAlertEventType, data: UptimeAlertEventData) => Promise<void>) {
    const live = new Set<string>();
    const check = (projectId: string, rule: ManifestRule | undefined, ok: boolean, pending = false) => {
      const identity = JSON.stringify([projectId, rule?.branchId, rule?.profileId, rule?.host]);
      const targetId = 'preview-cache/' + createHash('sha256').update(identity).digest('hex');
      live.add(targetId);
      if (pending && !this.waiting.has(targetId)) {
        this.waiting.add(targetId);
        return;
      }
      if (!pending) this.waiting.delete(targetId);
      if (ok !== this.alerted.has(targetId)) return;
      if (ok) this.alerted.delete(targetId);
      else this.alerted.add(targetId);
      const subject = rule ? '预览静态资源清单' : '预览缓存规则';
      void notify(ok ? 'uptime.target.recovered' : 'uptime.target.down', {
        targetId, projectId, branchId: rule?.branchId ?? '', source: 'branch', probeKind: 'container',
        notificationEnvironment: 'preview', urgency: 'normal', detectedAt: new Date().toISOString(),
        targetName: rule ? subject + ' ' + rule.host + ' / ' + rule.profileId : subject,
        consecutiveFailures: ok ? 0 : 1,
        message: ok ? subject + '已恢复' : subject + '未通过核对，静态资源保持重验。请检查服务器事件 preview-cache。',
      }).catch(() => console.warn('[preview-cache] 监控通知投递未确认', targetId));
    };
    for (const project of this.state.getProjects()) {
      if (!project.customEnv?.CDS_PREVIEW_CACHE_RULES) continue;
      const rules = previewCacheRules(project);
      check(project.id, undefined, !!rules);
      for (const rule of rules ?? []) {
        if (!('manifest' in rule)) continue;
        const entry = this.entries.get(JSON.stringify(rule));
        const active = this.active(rule);
        const ok = !!active && !!this.lookup(rule, active.hostPort);
        check(project.id, rule, ok, !ok && !!active && !entry?.status);
      }
    }
    for (const set of [this.alerted, this.waiting]) for (const id of set) if (!live.has(id)) set.delete(id);
  }

  async reconcile() {
    const keep = new Set<string>();
    const invalid = new Set<string>();
    const reads: Promise<void>[] = [];
    for (const project of this.state.getProjects()) {
      const rules = previewCacheRules(project);
      if (!rules) {
        invalid.add(project.id);
        if (!this.invalid.has(project.id)) this.report(project.id, 'configuration');
        continue;
      }
      for (const rule of rules) {
        if (!('manifest' in rule)) continue;
        const key = JSON.stringify(rule);
        keep.add(key);
        const runtime = this.active(rule);
        const previous = this.entries.get(key);
        if (!runtime) {
          if (previous?.status !== 'unavailable') this.report(rule.projectId, 'unavailable', rule);
          this.entries.set(key, { nextRead: 0, status: 'unavailable' });
          continue;
        }
        const same = previous && matches(previous, runtime) ? previous : undefined;
        if (same && same.nextRead > Date.now()) continue;
        if (!same) this.entries.delete(key);
        if (this.pending >= 4) continue;
        // 即使 A → B → A，第一次 A 的慢响应也不能覆盖新的 A。
        const entry = { ...same, runtime, version: version(runtime), nextRead: Infinity };
        this.entries.set(key, entry);
        reads.push(this.refresh(key, rule, runtime, entry));
      }
    }
    this.invalid = invalid;
    for (const key of this.entries.keys()) if (!keep.has(key)) this.entries.delete(key);
    await Promise.all(reads);
  }

  private async refresh(key: string, rule: ManifestRule, runtime: ServiceRuntimeRef, entry: Entry) {
    this.pending++;
    const current = () => {
      if (this.entries.get(key) !== entry || !matches(entry, this.active(rule))) return false;
      const project = this.state.getProjects().find(p => p.id === rule.projectId);
      return project && previewCacheRules(project)?.some(r => JSON.stringify(r) === key);
    };
    try {
      const { urls, containerId } = await this.read(rule, { ...runtime });
      if (!current()) return;
      const status = JSON.stringify([containerId, urls]);
      entry.snapshot = { urls, expiresAt: Date.now() + 90_000 };
      entry.nextRead = Date.now() + 60_000;
      if (entry.status !== status) this.report(rule.projectId, 'synced', rule, urls.length, containerId.slice(0, 12));
      entry.status = status;
    } catch (error) {
      if (!current()) return;
      const reason = error instanceof ManifestError ? error.message : 'read';
      entry.snapshot = undefined;
      entry.nextRead = Date.now() + 10_000;
      if (entry.status !== reason) this.report(rule.projectId, reason, rule);
      entry.status = reason;
    } finally {
      if (this.entries.get(key) === entry && entry.nextRead === Infinity) this.entries.delete(key);
      this.pending--;
    }
  }
}
