import { WorktreeService } from './worktree.js';
import { containerImageReferences, MissingInventoryContainer } from './container-image-references.js';
import { releaseBatchProtectsInputs } from '../domain/release-batch.js';
import { SourceInspectionHeldError, sourceHoldReason } from './deployment-source-inspection.js';
import { reclaimDeploymentSources, DeploymentSourceFailureTracker, summarizeDeploymentSourceHolds, type DeploymentSourceHoldReason, type DeploymentSourceRetentionReport } from './deployment-source-retention.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import type { BranchEntry, IShellExecutor } from '../types.js';
import { shellQuoteArg } from './secure-database-cli.js';
import type { StateService } from './state.js';
import { computeImageRetentionPlan, type ImageRetentionPlan } from './image-retention.js';
import {
  computeOrphanWorktreePlan, normalizeWorktreePath, DEFAULT_ORPHAN_WORKTREE_MAX_REMOVALS,
  type DiskWorktreeDir, type OrphanWorktreePlan, type WorktreeEnumeration,
} from './orphan-worktree.js';
import { diskGuard, imageKeepGenerationsFor, imageMaxRemovalsFor, describeDiskTier, type DiskTier } from './disk-guard.js';
import { configuredImageCacheGovernance } from './image-cache-governance.js';
import { reclaimLock, isReclaimSkip } from './reclaim-lock.js';
import { cdsEventsBus } from './cds-events-bus.js';
import { worktreePathActivity, readWorktreeDirectoryIdentity, sameWorktreeDirectoryIdentity,
  WorktreeClaimHeldError, type WorktreeDirectoryIdentity } from './worktree-path-activity.js';
import {
  resolveBranchProtection,
  describeBranchProtectionReason,
  type BranchProtectionReason,
} from './branch-protection.js';

/** 部署准备期尚无容器挂载，分支在册即认领其源码桶，专用回收另走容量治理。 */
function claimedWorktreePaths(branches: BranchEntry[]): string[] {
  return branches.flatMap((branch) => branch.worktreePath
    ? [branch.worktreePath, WorktreeService.deploymentSourceRootFor(branch.worktreePath),
        ...Object.values(branch.services || {}).map((service) => service.sourceCheckoutPath).filter((p): p is string => !!p)]
    : []);
}

/**
 * JanitorService — Phase 2 of the CDS resilience plan.
 *
 * Long-lived CDS installations accumulate two kinds of junk:
 *   1. Abandoned git worktrees (branch deleted upstream, never cleaned locally)
 *   2. Stale docker layers (unused images eat disk)
 *
 * The janitor runs a periodic sweep that:
 *   - Identifies branches whose latest lifecycle timestamp is older than
 *     `worktreeTTLDays`
 *   - Skips any protected branch — 判定统一走 `branch-protection.ts` 的 SSOT
 *     (pinnedByUser / isColorMarked / per-project defaultBranch / 主干分支)，
 *     与 scheduler 共用同一份，杜绝「一处保护、另一处照删」的漂移
 *   - Returns a report for the caller to act on (list → stop → delete)
 *   - Checks disk usage and emits a warning when > `diskWarnPercent`
 *
 * The actual worktree/container removal is delegated to callbacks, keeping
 * the janitor pure and testable. This mirrors the SchedulerService design
 * (cool/wake callbacks).
 *
 * See `doc/design.cds.resilience.md` Phase 2.
 */

export interface JanitorConfig {
  enabled: boolean;
  /** Delete worktrees/state for branches not accessed in this many days. */
  worktreeTTLDays: number;
  /** Emit disk warning when used% exceeds this threshold. 0-100. */
  diskWarnPercent: number;
  /** How often (in seconds) to run the sweep. */
  sweepIntervalSeconds: number;
  /**
   * 固定名单（分支 id），与 `SchedulerConfig.pinnedBranches` 同语义。
   *
   * 2026-07-27 P0 收尾：此前 janitor 压根不认这份名单——运维在调度器里钉住的分支，
   * 降温不会碰它，janitor 却照删。留空即旧行为；由启动装配把调度器那份名单透进来即可。
   */
  pinnedBranches?: string[];
  /**
   * Prune unused Docker build junk each sweep. Default on (undefined === true).
   * 只清理"绝对安全"的垃圾——悬空(untagged)镜像 + 构建缓存，**绝不**碰容器
   * (停止的分支容器用户可能要重启) 也不碰 volume(数据)。这是 CDS 跑过几百次
   * 构建后"构建越来越慢"的主因(悬空层 + 构建缓存无限堆积，吃满磁盘/IO)。
   */
  dockerPrune?: boolean;
  /**
   * 按 CDS 版本台账回收 per-SHA 部署镜像。默认开（undefined === true）。
   *
   * 2026-07-27 宕机复盘 P0：`dockerPrune` 只清悬空镜像，而 CDS 自产的部署镜像
   * 带 `sha-<40hex>` tag、永不悬空，于是每小时的清理对它们完全无效——宿主实测
   * 攒到 5099 个镜像 / 159GB。本开关启用的是「按台账保留最近 N 代 + 回收其余」的
   * 定向回收（安全边界见 image-retention.ts）。
   */
  imageRetention?: boolean;
  /** 每个 (分支, 服务) 保留几代部署镜像。磁盘越紧张实际值越低（见 disk-guard）。 */
  imageKeepGenerations?: number;
  /** 单轮最多删几个镜像，避免一次 sweep 长时间占住 docker 与磁盘 IO。 */
  imageMaxRemovalsPerSweep?: number;
  /**
   * 孤儿 worktree 对账（2026-07-27 宕机复盘 P2）。默认开（undefined === true）。
   *
   * TTL 清理只看得见台账里还有记录的分支；磁盘上「目录还在、台账里没有」的
   * worktree（删除半途失败 / 项目已删 / 创建时崩溃的残留）从来没人管——事故当天
   * 宿主 .cds-worktrees 已 45.5GB，而按 TTL 够格删的分支只有 3 个。
   */
  orphanWorktrees?: boolean;
  /** 单轮最多删几个孤儿 worktree 目录。 */
  orphanWorktreeMaxRemovalsPerSweep?: number;
}

const BUILDER_KEEP_STORAGE = '10GB';

interface BuilderCacheResult {
  status: 'completed' | 'unconfirmed' | 'failed';
  /** Docker's rounded estimate, independent of concurrent filesystem writes. */
  reportedBytes: number | null;
  keepStorage: string;
}

function builderCacheResult(output: string): BuilderCacheResult {
  const unknown = { reportedBytes: null, keepStorage: BUILDER_KEEP_STORAGE };
  if (output.startsWith('__ERR__')) return { ...unknown, status: 'failed' };
  const total = /^Total(?: reclaimed space)?:[ \t]*(\d+(?:\.\d+)?)\s*([kmgtp]?)(i?)B[ \t]*$/im.exec(output);
  if (total && (total[2] || !total[3])) {
    const exponent = ' kmgtp'.indexOf(total[2].toLowerCase());
    const bytes = Math.round(Number(total[1]) * (total[3] ? 1024 : 1000) ** exponent);
    if (Number.isSafeInteger(bytes)) return { ...unknown, status: 'completed', reportedBytes: bytes };
  }
  return { ...unknown, status: 'unconfirmed' };
}

/** 一次 Docker 垃圾清理的结果。 */
export interface DockerPruneResult {
  ran: boolean;
  /** docker 报告回收的空间(原文，如 "Total reclaimed space: 3.2GB")。 */
  reclaimed: string[];
  builderCache?: BuilderCacheResult;
  errors: string[];
}

/** Callback: 执行安全的 Docker 垃圾清理。可注入以便测试。 */
export type DockerPruneFn = () => Promise<DockerPruneResult>;

/**
 * 「按住不删」的哨兵前缀：removeImage 返回值带此前缀时，表示该镜像是被**正当理由**
 * 保留（当前唯一一种：仍有容器引用它），不是回收失败。调用方据此归类到 held 而非
 * failed——否则一个长期存在的停止容器就能让 failed 永远 ≥1，把这个指标变成常亮红灯。
 */
export const IMAGE_HELD_PREFIX = 'HELD:';

/** 镜像回收所需的 docker 读写（注入点：测试里换成假实现，不碰宿主）。 */
export interface ImageDockerFns {
  /** 宿主上全部镜像的 `repo:tag`。 */
  listImages: () => Promise<string[]>;
  /** 被任何容器（含已停止）引用的镜像。 */
  listInUseImages: () => Promise<string[]>;
  /** 删除一个镜像；成功返回 null，失败返回错误文本（不抛，单个失败不该中断整轮）。 */
  removeImage: (image: string, isProtected?: () => boolean) => Promise<string | null>;
}

type DockerCommandResult = { ok: boolean; stdout: string; error: string };
type DockerRunner = (args: string[], timeoutMs: number, beforeStart?: () => void) => Promise<DockerCommandResult>;

function createImageDocker(run: DockerRunner): ImageDockerFns {
  return {
    listImages: async () => {
      const out = await execDocker(['images', '--format', '{{.Repository}}:{{.Tag}}'], 60_000, run);
      if (out.startsWith('__ERR__')) throw new Error('镜像列表查询失败，本轮跳过镜像回收。');
      return out.split('\n').filter(Boolean);
    },
    listInUseImages: async () => {
      return containerImageReferences(async (args, timeoutMs) => {
        const stage = args[0] === 'ps' ? '容器清单' : args[0] === 'container' ? '容器身份' : '镜像别名';
        const failure = new Error(stage + '查询失败，本轮跳过镜像回收。');
        const result = await run(args, timeoutMs).catch(() => { throw failure; });
        if (result.ok) return result.stdout.trim();
        // Do not forward raw daemon errors or accept partial inspect output.
        const gone = args[0] === 'container' &&
          /^(?:Error(?: response from daemon)?: )?No such (?:container|object): ([a-f0-9]{64})$/i.exec(result.error.trim());
        if (gone && args.slice(4).includes(gone[1])) throw new MissingInventoryContainer(gone[1]);
        throw failure;
      });
    },
    removeImage: async (image, isProtected) => {
      let held = false;
      const beforeStart = () => {
        if (isProtected?.()) { held = true; throw new Error(`${IMAGE_HELD_PREFIX}在途部署仍需要此产物`); }
      };
      try {
      beforeStart();
      // ps.Image 可能是 digest、ID 或另一个 tag。删除前直接按 daemon 的
      // image identity 查全部容器（含停止），不能等 rmi 已经取消 tag 后再检查。
      const currentRefs = await execDocker(['ps', '-a', '--filter', `ancestor=${image}`, '-q'], 30_000, run).catch(() => '__ERR__ 容器引用查询未确认');
      if (currentRefs.startsWith('__ERR__') || currentRefs.trim() !== '') {
        return `${IMAGE_HELD_PREFIX}有容器引用或引用检查失败，未执行普通删除、未强制删除`;
      }
      beforeStart();
      const out = await execDocker(['rmi', image], 60_000, run, beforeStart);
      if (!out.startsWith('__ERR__')) return null;
      const err = out.replace('__ERR__ ', '');
      // Multiple aliases need an ID-wide ownership/reference proof. A failed ordinary
      // removal is never authority to force-remove aliases belonging to another version.
      return /must be forced/i.test(err)
        ? `${IMAGE_HELD_PREFIX}${err}（别名归属需要镜像ID对账，未强制删除）` : err;
      } catch (error) {
        if (held) return `${IMAGE_HELD_PREFIX}在途部署仍需要此产物`;
        throw error;
      }
    },
  };
}

export const defaultImageDocker: ImageDockerFns = createImageDocker(execDockerDetailed);

async function execDocker(args: string[], timeoutMs = 120_000, run: DockerRunner = execDockerDetailed, beforeStart?: () => void): Promise<string> {
  const result = await run(args, timeoutMs, beforeStart);
  return result.ok ? result.stdout.trim() : `__ERR__ ${result.error.trim()}`;
}

/**
 * 同 execDocker，但**同时**返回退出状态与已产出的 stdout。
 *
 * `docker inspect a b c` 里只要有一个 id 已经消失就整体非零退出，可它照样把找得到的
 * 那些打了出来。丢掉这份 stdout 会让调用方误以为「什么都没查到」——生产实测正是
 * 如此：容器在 ps 与 inspect 之间不断增删，挂载枚举恒定失败，孤儿回收永远停在
 * 「找到 66 个、一个不删」。
 */
function execDockerDetailed(
  args: string[], timeoutMs = 120_000, beforeStart?: () => void,
): Promise<{ ok: boolean; stdout: string; error: string }> {
  return new Promise((resolve) => {
    beforeStart?.();
    execFile('docker', args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: (stdout || '').trim(), error: (stderr || (err as Error | null)?.message || '').trim() });
    });
  });
}

/**
 * 默认 Docker 清理实现：只回收"无主"垃圾。
 *  - `docker image prune -f`：悬空(untagged，多为旧 build 的中间层)镜像。
 *  - `docker builder prune -f --keep-storage 10GB`：BuildKit 构建缓存，保留近 10GB 加速下次构建。
 * 刻意**不**带 `-a`(会删有 tag 的基础镜像→下次构建重新 pull 反而更慢)、
 * **不** `container prune`(会删停止的分支容器)、**不** `--volumes`(数据)。
 */
function createDockerPrune(run: DockerRunner): DockerPruneFn {
  return async () => {
    const result: DockerPruneResult = { ran: true, reclaimed: [], errors: [] };
    for (const [label, args] of [
      ['悬空镜像', ['image', 'prune', '-f']],
      ['构建缓存', ['builder', 'prune', '-f', '--keep-storage', BUILDER_KEEP_STORAGE]],
    ] as Array<[string, string[]]>) {
      if (args[0] === 'image' && configuredImageCacheGovernance()) {
        result.reclaimed.push('悬空镜像由镜像ID引用策略接管；构建缓存仍保留10GB预算');continue;
      }
      // A failure in image pruning must not skip the independent builder cache.
      const out = await execDocker(args, 120_000, run).catch(() => '__ERR__ 命令执行未确认');
      if (args[0] === 'builder') {
        result.builderCache = builderCacheResult(out);
        if (result.builderCache.status !== 'completed') {
          result.errors.push(result.builderCache.status === 'failed'
            ? '构建缓存清理失败，释放量未知' : '未收到构建缓存清理总量，释放量未知');
          continue;
        }
      }
      if (out.startsWith('__ERR__')) {
        result.errors.push(`${label}: ${out.replace('__ERR__ ', '')}`);
      } else {
        const reclaimedLine = out.split('\n').find((l) => /reclaimed/i.test(l)) || out.split('\n').pop() || '';
        result.reclaimed.push(`${label}: ${reclaimedLine.trim() || '无可回收'}`);
      }
    }
    return result;
  };
}

export const defaultDockerPrune: DockerPruneFn = createDockerPrune(execDockerDetailed);

/** Report returned by a single sweep pass. */
export interface JanitorSweepReport {
  deploymentSources?: DeploymentSourceRetentionReport;
  /** A competing keeper owns the shared mutex; no reclaim phase was confirmed. */
  reclaimDeferred?: { heldBy: string; heldForMs: number };
  /** A phase not confirmed by a source-only retry failed (including a thrown operation). */
  fullRecheckRequired?: boolean;
  timestamp: string;
  /** Branches removed by this pass. */
  removedBranches: string[];
  /** Branches that would have been removed but were pinned. */
  skippedPinned: string[];
  /**
   * 已过期但因受保护而**没有被删**的分支（含原因）。2026-07-27 P0（main 被回收）
   * 之后新增：保护必须可见 —— 只有「删了什么」的记录、没有「保住了什么、凭什么保住」
   * 的记录，运维就无法确认主干保护到底有没有在生效。
   */
  skippedProtected: Array<{
    branchId: string;
    /** git 分支名（判定主干靠的就是它，报表里必须能看到）。 */
    branchName: string;
    reason: BranchProtectionReason;
    /** 中文说明，直接可读，不必回查枚举。 */
    reasonText: string;
  }>;
  /** Branches owned by remote executors. Coordinator cleanup must proxy these. */
  skippedRemote: string[];
  /** Disk usage at sweep time. null = stat failed. */
  disk: { totalBytes: number; freeBytes: number; usedPercent: number } | null;
  /** true when disk usage exceeded diskWarnPercent. */
  diskWarning: boolean;
  /** 磁盘档位（2026-07-27 复盘 P0）：ok/notice/reclaim/freeze。freeze 档会拒绝新的构建部署派发。 */
  diskTier: DiskTier;
  /** Docker 垃圾清理结果(悬空镜像 + 构建缓存)。null = 本次未执行。 */
  dockerPrune: DockerPruneResult | null;
  /** per-SHA 部署镜像定向回收结果。null = 本次未执行。 */
  imageRetention: {
    scanStatus?: 'complete' | 'partial'; unknown?: number;
    filesystem?: { netAvailableBytesDelta: number | null };
    removed: string[];
    failed: Array<{ image: string; error: string }>;
    /** 有正当理由未删（仍被容器引用）。与 failed 分开，避免常亮红灯淹没真故障。 */
    held: Array<{ image: string; reason: string }>;
    /** 满足条件但被单轮上限截断的数量——如实报出，避免「跑过了」被误读成「清干净了」。 */
    deferred: number;
    keepGenerations: number;
  } | null;
  /** 孤儿 worktree 对账结果（磁盘有目录、台账无分支）。null = 本次未执行。 */
  orphanWorktrees: {
    removed: string[];
    failed: Array<{ path: string; error: string }>;
    keptReasons: Record<string, string>;
    deferred: number;
  } | null;
  /** 孤儿 infra 容器对账(在 Docker 里但不在 CDS 台账上,2026-07-09)。
   *  只报不删——infra 容器是项目级共享,误删代价高;删除决策留给运维。
   *  null = 本次未执行(未注入扫描函数)。 */
  orphanInfraContainers: string[] | null;
  /** Any errors encountered (non-fatal). */
  errors: string[];
}

/** 孤儿 worktree 对账所需的磁盘读写（注入点：测试里换成假实现，不碰磁盘）。 */
export interface DirectoryRemovalOptions {
  beforeStart: () => void; identity?: WorktreeDirectoryIdentity; entryOnly: boolean; allowedBase: string;
  sourceOnly?: boolean;
}
export interface OrphanWorktreeFs {
  /**
   * 枚举 `<base>/<projectId>/<slug>` 两层下的全部目录。
   *
   * `knownProjectIds` 是**白名单**，不是提示：只有名字在其中的顶层目录才是项目桶，
   * 其余一律整个跳过（既不当桶往下枚举，也不当候选）。见实现里的注释。
   */
  listWorktreeDirs: (base: string, knownProjectIds: readonly string[]) => Promise<WorktreeEnumeration & { sourceBuckets?: string[] }>;
  /** 当前被任何容器（含已停止）bind-mount 的宿主路径。查不到时返回 null。 */
  listMountedHostPaths: () => Promise<string[] | null>;
  /** 递归删除一个目录；成功返回 null，失败返回错误文本（不抛，单个失败不中断整轮）。 */
  removeDir: (dir: string, options?: DirectoryRemovalOptions) => Promise<string | null>;
  /**
   * 单个目录的 mtime（毫秒）；不存在或读不出来返回 null。
   *
   * 删除前的**临删复核**用（Codex PR #1275 七轮 P1）：判定与删除之间隔着整轮
   * sweep 的时间，同 slug 的分支完全可能在这中间被重建 —— `WorktreeService.create()`
   * 会先删掉残留目录再 `git worktree add`，而 `addBranch()` 落台账在其后。用一份
   * 陈旧的计划去删，删掉的就是刚 checkout 出来的新工作树。
   */
  statDirMtimeMs: (dir: string) => Promise<number | null>;
  readDirectoryIdentity?: (dir: string, followTarget?: boolean) => Promise<WorktreeDirectoryIdentity | null>;
}

export const defaultOrphanWorktreeFs: OrphanWorktreeFs = {
  listWorktreeDirs: async (base, knownProjectIds) => {
    const out: DiskWorktreeDir[] = [];
    const unreadable: string[] = [];
    const sourceBuckets = new Set<string>();
    // 项目桶白名单（Codex PR #1275 二轮 P1）。此前是「顶层每个目录都当项目桶」，
    // 在**从扁平布局迁移过来的存量部署**上会酿成删活代码：
    // FU-04 的 migrateFlatLayoutIfNeeded 采用符号链接而非移动——原来的
    // `<base>/<slug>` 真实 worktree **原地保留**，只在 `<base>/default/<slug>`
    // 建一条指向它的符号链接，台账 worktreePath 改指嵌套路径。于是顶层同时存在
    // 「default 这种真项目桶」和「一堆遗留的真 worktree 目录」。把后者当桶枚举，
    // 吐出来的候选就是 `cds/` `prd-api/` `doc/` 这些**活代码树的源码子目录**：
    // 它们不等于任何台账路径（台账指向嵌套的符号链接路径），挂载检查又是「后代」
    // 语义（容器挂的是 worktree 根，不是这些子目录），两小时年龄线更是随便就过——
    // 三道护栏一道都拦不住，直接递归删掉在跑的工作树。
    // 白名单让这条路根本走不到：遗留 worktree 名字不在项目 id 里，整个跳过。
    const allowed = new Set(knownProjectIds.map((s) => (s || '').trim()).filter(Boolean));
    if (allowed.size === 0) return { dirs: out, unreadable }; // 拿不到项目清单就不对账
    let projects: fs.Dirent[];
    try {
      projects = await fs.promises.readdir(base, { withFileTypes: true });
    } catch (err) {
      // base 读不出来：可能真不存在（没什么可对账），也可能是 EACCES / IO / 挂载抖动。
      // 后者必须如实上报——把它当成「都空了」会让调用方摘掉墓碑（Codex 六轮 P2）。
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') unreadable.push(base);
      return { dirs: out, unreadable };
    }
    let resolvedBase: string;
    try {
      // macOS 的 os.tmpdir() 可能返回 /var/...，realpath() 却返回
      // /private/var/...。安全边界必须在两边都规范化后比较，否则合法的桶内
      // 迁移别名会被误判成指向 base 之外，永远无法进入回收候选。
      resolvedBase = await fs.promises.realpath(base);
    } catch {
      unreadable.push(base);
      return { dirs: out, unreadable };
    }
    for (const proj of projects) {
      // isDirectory() 走 lstat 语义：顶层若是符号链接一律不认（只认真实项目桶）
      if (!proj.isDirectory()) continue;
      if (!allowed.has(proj.name)) continue;
      const projDir = path.posix.join(base, proj.name);
      let slugs: fs.Dirent[];
      try {
        slugs = await fs.promises.readdir(projDir, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') unreadable.push(projDir);
        continue;
      }
      for (const slug of slugs) {
        if (slug.name === '.deployment-sources') {
          // Never offer the whole source bucket for deletion, but keep its project discoverable.
          const sourceRoot = path.join(projDir, slug.name);
          if (!slug.isDirectory()) { sourceBuckets.add(proj.name); continue; }
          try {
            const buckets = await fs.promises.readdir(sourceRoot, { withFileTypes: true });
            for (const bucket of buckets) {
              if (!bucket.isDirectory() || (await fs.promises.readdir(path.join(sourceRoot, bucket.name))).length) {
                sourceBuckets.add(proj.name); break;
              }
            }
          } catch { unreadable.push(sourceRoot); }
          continue;
        }
        // 桶内条目认两种形态：真实目录，以及**指向真实 worktree 的符号链接**——
        // 扁平布局迁移留下的 `<base>/default/<slug>` 正是后者（Codex 六轮 P2）。
        // 此前 isDirectory() 一票否决把别名整个漏掉，而它的真身在顶层又被项目桶
        // 白名单挡住，于是迁移过的分支一旦丢了台账记录，两边都回收不到。
        const full = path.posix.join(projDir, slug.name);
        let realPath: string | undefined;
        if (slug.isSymbolicLink()) {
          try {
            const resolved = await fs.promises.realpath(full);
            // 只认解析后仍落在 base 之内的链接：指到 base 之外的一律不碰（不删别人的东西）
            if (resolved === resolvedBase || resolved.startsWith(`${resolvedBase}/`)) realPath = resolved;
            else continue;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
              // 解析失败但不是断链（EACCES / IO 抖动）→ 不做判断，但**必须记进
              // unreadable**：否则「读不出来」会被上层当成「桶里已经空了」而摘掉
              // 已删项目的墓碑，文件系统恢复后这些目录永远回收不了（六轮 P2 同族）。
              unreadable.push(full);
              continue;
            }
            // 断链（ENOENT）：真身已经删掉、别名没删成功 —— 正是成对回收失败留下的
            // 残骸（Codex 十一轮 P2）。此前一律 continue，于是它既进不了候选（永远
            // 不会被重试回收），又不计入桶内容（墓碑被误摘）；而 WorktreeService.create()
            // 的 `test -d` 对断链为假也不会清它，同 slug 重建会撞上「目标已存在」。
            // 留 realPath 为空，按普通候选走完整三道护栏后回收。
          }
        } else if (!slug.isDirectory()) {
          continue;
        }
        try {
          // lstat兜底：断链按链接自身年龄；逐条异步读，避免整轮占住控制面。
          let mtimeMs: number;
          try { mtimeMs = (await fs.promises.stat(full)).mtimeMs; } catch { mtimeMs = (await fs.promises.lstat(full)).mtimeMs; }
          const identity = await readWorktreeDirectoryIdentity(full);
          if (!identity) { unreadable.push(full); mtimeMs = Number.NaN; }
          out.push({ path: full, mtimeMs, ...(realPath ? { realPath } : {}), ...(identity ? { identity } : {}) });
        } catch {
          // 连 lstat 都失败 → 给 NaN，纯函数据此判为过新并跳过
          out.push({ path: full, mtimeMs: Number.NaN, ...(realPath ? { realPath } : {}) });
        }
      }
    }
    return { dirs: out, unreadable, ...(sourceBuckets.size ? { sourceBuckets: [...sourceBuckets] } : {}) };
  },
  listMountedHostPaths: () => listMountedHostPaths(execDockerDetailed),
  readDirectoryIdentity: readWorktreeDirectoryIdentity,
  removeDir: async (dir, options) => {
    options?.beforeStart();
    if (options?.sourceOnly && options.identity) {
      const { removeOwnedDirectory } = await import('./worktree-directory-removal-process.js');
      let reason: unknown;
      let status: 'removed' | 'held';
      try { status = await removeOwnedDirectory({ ...options, dir, identity: options.identity }, value => { reason = value; }); }
      catch { return 'Git 源码回收执行失败，未确认释放结果。'; }
      if (status !== 'removed') {
        const code = sourceHoldReason(reason);
        throw code ? new SourceInspectionHeldError(code) : new WorktreeClaimHeldError();
      }
      return null;
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  },
  statDirMtimeMs: async (dir) => {
    try {
      return (await fs.promises.stat(dir)).mtimeMs;
    } catch {
      // 断链的符号链接：stat会抛，但它**确实还在**，只是指向已删的真身。
      // 不用 lstat 兜底的话，临删复核会把它判成「目录已消失」而跳过 —— 于是
      // 成对回收失败留下的残骸永远删不掉（Codex 十一轮 P2）。
      try { return (await fs.promises.lstat(dir)).mtimeMs; } catch { return null; }
    }
  },
};

async function listMountedHostPaths(run: DockerRunner): Promise<string[] | null> {
  try {
    // 必须走 docker inspect，不能走 docker ps（2026-07-28 生产实测定位）：
    // `docker ps --format` 里的 .Mounts 是**逗号分隔的字符串**，对它 `{{range}}`
    // 会让 Go 模板报错 → 整条命令非零退出 → 这里返回 null → 对账降级成只报不删。
    // 生产第一轮就是这样：找到 66 个孤儿目录、一个都没敢删（护栏起作用了，
    // 但功能等于没生效）。inspect 的 .Mounts 才是真正的数组。
    const ids = await execDocker(['ps', '-aq'], 60_000, run);
    if (ids.startsWith('__ERR__')) return null;
    const idList = ids.split('\n').map((l) => l.trim()).filter(Boolean);
    if (idList.length === 0) return [];
    const paths: string[] = [];
    // 分批，避免容器多时超出单条命令的参数长度上限
    for (let i = 0; i < idList.length; i += 100) {
      const batch = idList.slice(i, i + 100);
      const r = await run(
        // 用 {{println}} 而不是 {{"\\n"}}：后者在 TS 单引号串里 \\n 会被转义成**真正的
        // 换行**塞进 Go 模板的引号内，模板解析直接失败（unterminated quoted string），
        // docker 非零退出且**无任何输出** —— 生产上挂载枚举一直返回 null 的真凶。
        // println 不需要引号，从根上避开这一类转义坑。
        ['inspect', '--format', '{{range .Mounts}}{{println .Source}}{{end}}', ...batch], 60_000,
      );
      // 部分输出不能证明遗漏的容器已经消失：权限、daemon 或传输失败也会漏项。
      // 未完整确认挂载占用时整轮只报不删，下轮成功重采后再允许回收。
      if (!r.ok) return null;
      for (const line of r.stdout.split('\n')) {
        const t = line.trim();
        if (t) paths.push(t);
      }
    }
    return paths;
  } catch { return null; }
}

/** 生产装配复用同一执行器：读取隔离，回收操作保持原有执行顺序。 */
export function createJanitorDockerAdapters(shell: IShellExecutor): {
  dockerPrune: DockerPruneFn; imageDocker: ImageDockerFns; orphanWorktreeFs: OrphanWorktreeFs;
} {
  const run: DockerRunner = async (args, timeout, beforeStart) => {
    const readOnly = ['images', 'ps', 'inspect'].includes(args[0])
      || (['container', 'image'].includes(args[0]) && args[1] === 'inspect');
    const result = await shell.exec(['docker', ...args].map(shellQuoteArg).join(' '), {
      timeout, executionLane: readOnly ? 'observation' : 'operation', beforeStart,
    });
    return { ok: result.exitCode === 0, stdout: result.stdout.trim(),
      error: result.stderr.trim() || (result.exitCode !== 0 ? 'Docker 命令未成功，未确认操作结果。' : '') };
  };
  return { dockerPrune: createDockerPrune(run), imageDocker: createImageDocker(run),
    orphanWorktreeFs: { ...defaultOrphanWorktreeFs, listMountedHostPaths: () => listMountedHostPaths(run),
      removeDir: async (dir, options) => {
        if (!options?.identity || !shell.execOwnedOperation) throw new WorktreeClaimHeldError();
        const sourceRuntime = import.meta.url.endsWith('.ts');
        const worker = fileURLToPath(new URL(sourceRuntime
          ? './worktree-directory-removal-process.ts' : './worktree-directory-removal-process.js', import.meta.url));
        const result = await shell.execOwnedOperation(`${shellQuoteArg(process.execPath)} --max-old-space-size=128 ${sourceRuntime ? '--import tsx ' : ''}${shellQuoteArg(worker)}`, {
          cwd: fileURLToPath(new URL('../../', import.meta.url)),
          executionLane: 'operation', timeout: 60_000, beforeStart: options.beforeStart,
          stdin: JSON.stringify({ dir, allowedBase: options.allowedBase, identity: options.identity, entryOnly: options.entryOnly, sourceOnly: options.sourceOnly }),
        });
        if (result.exitCode !== 0) return '目录回收执行失败，已保留本轮回收记录。';
        let status: unknown, reason: unknown;
        try { const receipt = JSON.parse(result.stdout); status = receipt.status; reason = receipt.reason; } catch { return '目录回收回执未确认，请核对实际状态。'; }
        if (status === 'held') {
          const code = sourceHoldReason(reason);
          throw code ? new SourceInspectionHeldError(code) : new WorktreeClaimHeldError();
        }
        return status === 'removed' ? null : '目录回收回执未确认，请核对实际状态。';
      } } };
}

/** Callback: 返回孤儿 infra 容器名列表(在 Docker 但不在 state 台账)。 */
export type OrphanInfraScanFn = () => Promise<string[]>;

export interface JanitorSnapshot {
  enabled: boolean;
  reclaimLock?: { holder: string | null; since: number | null };
  config: JanitorConfig;
  dryRun: { wouldRemove: string[]; wouldSkip: string[] };
  disk: { totalBytes: number; freeBytes: number; usedPercent: number } | null;
  /** Cache-only follow-ups must not erase the last full Docker/orphan failure receipt. */
  lastFullSweep?: JanitorSnapshot['lastSweep'];
  /**
   * 最近一次 sweep 的结果摘要（2026-07-27 复盘）。此前回收结果只打进 console，
   * 外部无从确认「镜像回收到底有没有在跑、回收了多少、还欠多少」——这正是
   * 交付时需要拿出来的证据。null = 本进程尚未跑过 sweep。
   */
  lastSweep: {
    at: string;
    reclaimDeferred?: { heldBy: string; heldForMs: number };
    diskTier: DiskTier;
    removedBranches: number;
    /** 本轮因受保护而免于删除的过期分支数（2026-07-27 P0 后新增，保护要可见）。 */
    skippedProtected: number;
    /** 其中按「主干分支」保住的分支 id —— 主干保护是否生效，看这一项。 */
    protectedTrunkBranches: string[];
    imageRetention: {
      scanStatus?: 'complete' | 'partial'; unknown?: number;
      filesystem?: { netAvailableBytesDelta: number | null };
      removed: number;
      failed: number;
      /** 有正当理由未删的数量（仍被容器引用）——正常值，不是故障。 */
      held: number;
      /** 失败原因样本（最多 3 条）：只报数字等于「知道有问题但不知道是什么问题」。 */
      failureSamples?: string[];
      /** 按住不删的原因样本（最多 3 条）。 */
      heldSamples?: string[];
      deferred: number;
      keepGenerations: number;
    } | null;
    /** 孤儿 worktree 对账摘要。null = 本次未执行。 */
    orphanWorktrees: { removed: number; failed: number; deferred: number } | null;
    deploymentSources?: { scanned: number; attempted: number; removed: number; failed: number; held: number; deferred: number;
      heldReasons?: Partial<Record<DeploymentSourceHoldReason, number>>; filesystem?: DeploymentSourceRetentionReport['filesystem'] };
    dockerPrune: string[] | null;
    builderCache: BuilderCacheResult | null;
    errors: number;
    capacity?: { reasons: string[]; sourceDeferred: number; followUpScheduled: boolean; followUpsRemaining: number;
      fullRecheckScheduled?: boolean; fullRechecksRemaining?: number };
  } | null;
}

/** Callback: remove a branch's worktree + docker state. */
export type RemoveBranchFn = (slug: string) => Promise<void>;

/** Callback: return disk usage info for `path`. Null = unavailable. */
export type DiskUsageFn = (targetPath: string) => { totalBytes: number; freeBytes: number } | null;

/** Isolate process.now() so tests can inject a deterministic clock. */
export interface JanitorClock {
  now(): number;
}

export const systemJanitorClock: JanitorClock = { now: () => Date.now() };

const SOURCE_FOLLOW_UP_DELAY_MS = 60_000;
const SOURCE_FOLLOW_UPS_PER_CYCLE = 5;
// Offset from minute-based keepers, with a finite allowance. Never wait on or steal their lock.
const RECLAIM_RECHECK_DELAY_MS = 45_000;
const RECLAIM_RECHECKS_PER_CYCLE = 5;

/**
 * Default disk usage implementation using `fs.statfsSync` (Node 18.15+).
 * Returns null on older Node or filesystem errors so the sweep still runs.
 */
export function defaultDiskUsage(targetPath: string): { totalBytes: number; freeBytes: number } | null {
  try {
    // statfsSync is available in Node 18.15+ / 20+.
    // We check for its presence at runtime since the types may vary.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const statfs = (fs as any).statfsSync;
    if (typeof statfs !== 'function') return null;
    const stat = statfs(targetPath);
    const totalBytes = Number(stat.blocks) * Number(stat.bsize);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
    return { totalBytes, freeBytes };
  } catch {
    return null;
  }
}

function branchExpiryAnchorMs(branch: BranchEntry): number {
  const candidates = [
    branch.lastAccessedAt,
    branch.lastPushAt,
    branch.restoredFromArchiveAt,
    branch.lastStoppedAt,
    branch.lastReadyAt,
    branch.lastDeployAt,
    branch.createdAt,
  ];
  let latest = 0;
  for (const value of candidates) {
    if (!value) continue;
    const ts = Date.parse(value);
    if (Number.isFinite(ts) && ts > latest) latest = ts;
  }
  return latest;
}

export class JanitorService {
  private sweepHandle: NodeJS.Timeout | null = null;
  /** 启动后的首轮 sweep（延后 30s 避开开机高峰），与周期调度分开管理。 */
  private firstSweepHandle: NodeJS.Timeout | null = null;
  private sourceFollowUpHandle: NodeJS.Timeout | null = null;
  private sourceFollowUpsRemaining = 0;
  private reclaimRecheckHandle: NodeJS.Timeout | null = null;
  private reclaimRechecksRemaining = 0;
  private schedulingGeneration = 0;
  private inFlightSourceOnly = false;
  private lastCapacityRisk = '';
  private lastCapacityAlertAt = 0;
  private nonSourceReclaimFailed = false;
  private sourceCleanupUnconfirmed = false;
  private lastSweepSummary: JanitorSnapshot['lastSweep'] = null;
  private lastFullSweepSummary: JanitorSnapshot['lastSweep'] = null;
  private deploymentSourceCursor: string | undefined;
  private readonly deploymentSourceFailures = new DeploymentSourceFailureTracker();
  private sourcePreviewActive = false;
  private imageCacheGovernance?: import('./image-cache-governance.js').ImageCacheGovernance;
  setImageCacheGovernance(service: import('./image-cache-governance.js').ImageCacheGovernance) { this.imageCacheGovernance = service; }
  /** 进行中的 sweep：并发调用合并到同一次，不叠加。 */
  private sweepInFlight: Promise<JanitorSweepReport> | null = null;
  private removeFn: RemoveBranchFn | null = null;
  private orphanInfraScan: OrphanInfraScanFn | null = null;
  /**
   * 上一轮「保护跳过」的 `分支id::原因` 集合，用于只在**状态变化**时打日志。
   *
   * 主干天然长期不被访问且永久受保护，逐轮复读同一条中文日志会永久累积
   * （多项目实例是 项目数 × 每轮），把真正需要注意的一次性事件淹没在稳态噪声里。
   * 「保护是否生效」这件事已由报表字段 `skippedProtected` 与快照
   * `protectedTrunkBranches` 承担，日志只负责报「变化」。
   */
  private loggedProtectedKeys = new Set<string>();

  constructor(
    private readonly stateService: StateService,
    private readonly config: JanitorConfig,
    private readonly worktreeBase: string,
    private readonly clock: JanitorClock = systemJanitorClock,
    private readonly diskUsage: DiskUsageFn = defaultDiskUsage,
    private readonly dockerPrune: DockerPruneFn = defaultDockerPrune,
    /** 镜像回收所需的 docker 读写（可注入以便测试，不真的碰宿主）。 */
    private readonly imageDocker: ImageDockerFns = defaultImageDocker,
    /** 孤儿 worktree 对账所需的磁盘读写（可注入以便测试，不真的碰磁盘）。 */
    private readonly orphanWorktreeFs: OrphanWorktreeFs = defaultOrphanWorktreeFs,
    /** 仅受理且未结束的原部署输入；不新增期限或持久化豁免。 */
    private readonly protectedImages?: () => readonly string[],
  ) {}

  /**
   * 孤儿 worktree 对账：磁盘上的 `<base>/<项目>/<分支>` 目录 vs 台账里分支声明的
   * worktreePath，差集即孤儿（判定与护栏见 orphan-worktree.ts）。
   */
  private async runOrphanWorktreeReconcile(): Promise<NonNullable<JanitorSweepReport['orphanWorktrees']>> {
    // 只在**已知项目桶**下枚举：顶层的遗留扁平 worktree 不是桶，不许往里走（见
    // defaultOrphanWorktreeFs.listWorktreeDirs 注释里的迁移布局说明）。
    //
    // 「已知」= 在册项目 + 已删项目的墓碑（Codex PR #1275 三轮 P2）。删项目会 cascade
    // 掉项目与分支记录却**不删磁盘目录**，若只认在册项目，被删项目那个桶从此再也进不去，
    // 里面已经无人认领的 worktree 永久占盘 —— 而它们恰恰是最该回收的。
    const liveProjectIds = this.stateService.getProjects().map((p) => p.id).filter(Boolean);
    const tombstones = this.stateService.getDeletedProjectWorktreeBuckets();
    const knownProjectIds = [...new Set([...liveProjectIds, ...tombstones.map((t) => t.projectId)])];
    const enumeration = await this.orphanWorktreeFs.listWorktreeDirs(this.worktreeBase, knownProjectIds);
    const diskDirs = enumeration.dirs;
    const claimedPaths = claimedWorktreePaths(this.stateService.getAllBranches());
    const mountedPaths = await this.orphanWorktreeFs.listMountedHostPaths();
    // 查不到挂载占用 = 本轮不删（只报不删）：删一个还被容器挂着的目录，那个容器
    // 当场瞎掉，代价远大于晚一轮回收。
    const maxRemovals = mountedPaths === null
      ? 0
      : (this.config.orphanWorktreeMaxRemovalsPerSweep ?? DEFAULT_ORPHAN_WORKTREE_MAX_REMOVALS);
    const plan: OrphanWorktreePlan = computeOrphanWorktreePlan({
      diskDirs,
      claimedPaths,
      mountedPaths: mountedPaths ?? [],
      nowMs: this.clock.now(),
      maxRemovals,
    });
    const removed: string[] = [];
    const failed: Array<{ path: string; error: string }> = [];
    // 别名 → 真身：删掉迁移遗留的符号链接后，必须把它指向的真实 worktree 一并收掉，
    // 否则真身留在顶层、不在项目桶白名单里，从此再没人枚举得到（Codex 六轮 P2）。
    const realPathOf = new Map(
      diskDirs.filter((d) => d.realPath).map((d) => [normalizeWorktreePath(d.path), d.realPath as string]),
    );
    // 临删复核（Codex PR #1275 七轮 P1）：判定发生在整轮 sweep 的开头，删除发生在
    // 这里 —— 中间这段时间足够一个同 slug 的分支被重建。`WorktreeService.create()`
    // 先删残留目录再 `git worktree add`，`addBranch()` 落台账更在其后，于是存在一个
    // 「目录已是新 checkout、台账还没记上」的窗口；拿陈旧计划直接删，删掉的就是
    // 别人刚拉出来的工作树。删之前把台账与 mtime 都重新读一遍，任一变化即放弃本条。
    // 逐项读取，且在异步磁盘复核后再读取一次；前一项回收期间的新认领不能用旧快照覆盖。
    const isClaimedNow = (dir: string, real?: string): boolean => {
      const paths = [dir, ...(real ? [normalizeWorktreePath(real)] : [])];
      return claimedWorktreePaths(this.stateService.getAllBranches()).map(normalizeWorktreePath)
        .some(claimed => paths.some(candidate => claimed === candidate
          || claimed.startsWith(`${candidate}/`) || candidate.startsWith(`${claimed}/`)));
    };
    const plannedMtime = new Map(diskDirs.map((d) => [normalizeWorktreePath(d.path), d.mtimeMs]));
    const plannedIdentity = new Map(diskDirs.map(d => [normalizeWorktreePath(d.path), d.identity]));
    const skippedByRecheck: string[] = [];
    for (const dir of plan.remove) {
      const real = realPathOf.get(dir);
      const activity = worktreePathActivity.tryAcquire([dir, ...(real ? [real] : [])]);
      if (!activity) {
        plan.keptReasons[dir] = '临删复核：目录或关联路径正在创建、准备或回收';
        skippedByRecheck.push(dir); continue;
      }
      let cleanupUnknown = false;
      try {
        const identity = plannedIdentity.get(dir);
        if (identity && !activity.extend([identity.entryPath, ...(identity.target ? [identity.target.path] : [])])) {
          plan.keptReasons[dir] = '临删复核：规范目录或关联真身正在创建、准备或回收';
          skippedByRecheck.push(dir); continue;
        }
        if (isClaimedNow(dir, real)) {
          // 台账在本轮期间认领了它 —— 分支重建已完成
          plan.keptReasons[dir] = '临删复核：台账已重新认领该目录（分支疑似重建）';
          skippedByRecheck.push(dir);
          continue;
        }
        const nowMtime = await this.orphanWorktreeFs.statDirMtimeMs(dir);
        if (isClaimedNow(dir, real)) {
          plan.keptReasons[dir] = '临删复核：磁盘检查期间台账已认领该目录或真身';
          skippedByRecheck.push(dir);
          continue;
        }
        if (nowMtime === null) {
          plan.keptReasons[dir] = '临删复核：目录已消失（无需回收）';
          skippedByRecheck.push(dir);
          continue;
        }
        const planned = plannedMtime.get(dir);
        if (planned === undefined || !Number.isFinite(planned) || nowMtime !== planned) {
          // mtime 变了 = 判定之后有人动过它（重建的 checkout 会刷新 mtime），
          // 而台账可能还没跟上。宁可漏删一轮，也不删别人正在建的东西。
          plan.keptReasons[dir] = '临删复核：目录在本轮期间被改动过（可能正在重建），留到下轮';
          skippedByRecheck.push(dir);
          continue;
        }
        if (identity) {
          const current = await this.orphanWorktreeFs.readDirectoryIdentity?.(dir);
          if (!current || !sameWorktreeDirectoryIdentity(identity, current) || isClaimedNow(dir, real)) {
            plan.keptReasons[dir] = '临删复核：目录对象、链接目标或归属已变化，留到下轮';
            skippedByRecheck.push(dir); continue;
          }
        }
        // 顺序要紧：**先真身、后别名**（Codex PR #1275 八轮 P2）。
        // 别名是真身唯一的可发现入口 —— 真身住在顶层，而顶层被项目桶白名单刻意排除在
        // 枚举之外。若先删别名、再删真身时遇到 EBUSY 之类的暂时性失败，那棵（往往很大的）
        // 工作树就永远没人再发现得到，也没有下一轮重试的机会，等于永久泄漏。
        // 反过来先删真身：真身失败就整条放弃、别名原样留着，下一轮照常重来。
        const beforeStart = () => {
          if (isClaimedNow(dir, real) || !activity.markDestructive()) throw new WorktreeClaimHeldError();
        };
        if (real) {
          // 走到这里说明别名与真身都已通过认领/挂载/年龄三道护栏（判定时是成对做的）
          const realIdentity = identity?.target ? { entryPath: identity.target.path,
            entry: { dev: identity.target.dev, ino: identity.target.ino,
              ctimeNs: identity.target.ctimeNs, mtimeNs: identity.target.mtimeNs } } : undefined;
          const realErr = await this.orphanWorktreeFs.removeDir(real, {
            beforeStart, identity: realIdentity, entryOnly: false, allowedBase: this.worktreeBase,
          });
          if (realErr) {
            failed.push({ path: real, error: realErr });
            plan.keptReasons[dir] = `真身回收失败，保留别名以便下轮重试（${real}）`;
            continue; // 别名必须留着，否则真身再也找不回来
          }
          removed.push(real);
        }
        // 真身移除期间，别名可能改指向；此时只比较别名自身，不要求已删真身仍存在。
        const aliasCurrent = real && identity ? await this.orphanWorktreeFs.readDirectoryIdentity?.(dir, false) : undefined;
        if ((real && identity && (!aliasCurrent || !sameWorktreeDirectoryIdentity(identity, aliasCurrent, true)))
          || isClaimedNow(dir, real)) {
          plan.keptReasons[dir] = '临删复核：真身回收期间台账已认领，保留别名';
          skippedByRecheck.push(dir);
          continue;
        }
        const err = await this.orphanWorktreeFs.removeDir(dir, {
          beforeStart, identity, entryOnly: !!real, allowedBase: this.worktreeBase,
        });
        if (err) { failed.push({ path: dir, error: err }); continue; }
        removed.push(dir);
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        if (code === 'worktree-held') {
          plan.keptReasons[dir] = '删除派发复核：目录已认领、身份变化或归属未知，保留本轮';
          skippedByRecheck.push(dir);
        } else {
          cleanupUnknown = code === 'cleanup';
          if (cleanupUnknown) activity.markUncertain();
          failed.push({ path: dir, error: cleanupUnknown ? '回收进程清理尚未确认，保留路径围栏' : '目录回收未完成，保留本轮记录' });
        }
      } finally { if (!cleanupUnknown) activity.release(); }
    }
    if (skippedByRecheck.length) {
      console.warn(`[janitor] 孤儿 worktree 临删复核拦下 ${skippedByRecheck.length} 个目录（疑似并发重建）`);
    }
    // 已删项目的桶清空了就摘墓碑：桶里一个 worktree 都不剩，就没必要再让对账进去。
    // 判据用「本轮枚举到的目录」而不是另跑一次 readdir —— 少一次磁盘往返，也避免
    // 两次读之间的竞态。删失败的目录仍算「还在」，墓碑留到下一轮继续。
    // 枚举失败 = 状态未知，绝不能据此摘墓碑（Codex 六轮 P2）：EACCES / IO 抖动会让
    // 桶「看起来是空的」，摘掉墓碑后该桶永远落在项目 id 白名单之外，文件系统恢复也回不来。
    const enumerationBroken = enumeration.unreadable.length > 0;
    if (enumerationBroken) {
      console.warn(
        `[janitor] 孤儿 worktree 枚举有 ${enumeration.unreadable.length} 处读失败，`
        + `本轮保留全部已删项目墓碑：${enumeration.unreadable.slice(0, 3).join(', ')}`,
      );
    }
    if (tombstones.length && !enumerationBroken) {
      const stillThere = new Set(enumeration.sourceBuckets || []);
      const removedSet = new Set(removed);
      for (const d of diskDirs) {
        if (removedSet.has(normalizeWorktreePath(d.path))) continue;
        const rel = normalizeWorktreePath(d.path).slice(normalizeWorktreePath(this.worktreeBase).length + 1);
        const bucket = rel.split('/')[0];
        if (bucket) stillThere.add(bucket);
      }
      for (const t of tombstones) {
        if (!stillThere.has(t.projectId)) {
          this.stateService.removeDeletedProjectWorktreeBucket(t.projectId);
        }
      }
    }
    return { removed, failed, keptReasons: plan.keptReasons, deferred: plan.deferred };
  }

  /**
   * per-SHA 部署镜像定向回收：台账（保留最近 N 代）+ 宿主镜像 + 在用镜像
   * → 纯函数算出可删集合 → 逐个 rmi。保留代数随磁盘档位收紧。
   */
  private async runImageRetention(tier: DiskTier): Promise<NonNullable<JanitorSweepReport['imageRetention']>> {
    if (this.imageCacheGovernance) {
      const result = await this.imageCacheGovernance.inspect(false, true);
      if (result.skipped) return { removed: [], held: [{ image: '宿主镜像缓存', reason: '其他回收任务正在执行' }], failed: [], deferred: 1, keepGenerations: this.config.imageKeepGenerations ?? 5 };
      return { scanStatus: result.scanStatus, unknown: result.counts.unknown, filesystem: result.filesystem,
        removed: result.removed, held: result.held.map((row: any) => ({ image: row.identity, reason: row.reason })),
        failed: result.failed.map((row: any) => ({ image: row.identity, error: row.reason })), deferred: result.pending.length,
        keepGenerations: this.config.imageKeepGenerations ?? 5 };
    }
    const keepGenerations = imageKeepGenerationsFor(tier, this.config.imageKeepGenerations ?? 5);
    const [hostImages, inUseImages] = await Promise.all([
      this.imageDocker.listImages(),
      this.imageDocker.listInUseImages(),
    ]);
    const ledger = this.stateService.getDeploymentVersions()
      .flatMap((v) => Object.values(v.profiles || {})
        .filter((p) => !!p.artifactImage)
        .map((p) => ({
          image: p.artifactImage,
          branchId: v.branchId,
          profileId: p.profileId,
          createdAt: v.createdAt,
        })));
    const plan: ImageRetentionPlan = computeImageRetentionPlan({
      ledger, hostImages, inUseImages: [...inUseImages, ...(this.protectedImages?.() || [])], keepGenerations,
      maxRemovals: imageMaxRemovalsFor(tier, this.config.imageMaxRemovalsPerSweep ?? 40),
      afterImage: this.stateService.getImageRetentionCursor?.(),
    });
    // Persist before dispatch: a held/failing prefix (or restart mid-batch) must not starve the tail.
    if (plan.remove.length && this.stateService.setImageRetentionCursor) {
      this.stateService.setImageRetentionCursor(plan.remove.at(-1)!);
      this.stateService.save([{ kind: 'global' }]);
    }
    const removed: string[] = [];
    const failed: Array<{ image: string; error: string }> = [];
    const held: Array<{ image: string; reason: string }> = [];
    for (const image of plan.remove) {
      // 串行：一次 sweep 不许把 docker 与磁盘 IO 打满（并发 prune 撞车正是
      // 2026-07-27 人工恢复时踩到的坑：a prune operation is already running）。
      const isProtected = () => computeImageRetentionPlan({ ledger, hostImages: [image],
        inUseImages: [...(this.protectedImages?.() || [])], keepGenerations, maxRemovals: 1 }).remove.length === 0;
      const err = await (this.protectedImages
        ? this.imageDocker.removeImage(image, isProtected) : this.imageDocker.removeImage(image));
      if (!err) { removed.push(image); continue; }
      // held = 有正当理由没删（当前唯一一种：仍有容器引用），不计入失败
      if (err.startsWith(IMAGE_HELD_PREFIX)) {
        held.push({ image, reason: err.slice(IMAGE_HELD_PREFIX.length) });
      } else {
        failed.push({ image, error: err });
      }
    }
    return { removed, failed, held, deferred: plan.deferred, keepGenerations };
  }

  setRemoveFn(fn: RemoveBranchFn): void {
    this.removeFn = fn;
  }

  /** 注入孤儿 infra 对账扫描（index.ts 组装 containerService + state 台账 + 告警落点）。 */
  setOrphanInfraScan(fn: OrphanInfraScanFn): void {
    this.orphanInfraScan = fn;
  }

  isEnabled(): boolean {
    return this.config.enabled === true;
  }

  setEnabled(enabled: boolean): void {
    if (this.config.enabled === enabled) return;
    this.config.enabled = enabled;
    // 只切换「是否允许删过期分支」，不停调度——磁盘检查/镜像回收等非破坏性
    // 动作与该开关解耦（同 start() 的说明）。
    if (enabled) {
      this.start();
      console.log('[janitor] enabled at runtime（破坏性分支清理已开启）');
    } else {
      console.log('[janitor] disabled at runtime（仅停用破坏性分支清理，回收类动作继续）');
    }
  }

  setWorktreeTTLDays(days: number): void {
    if (this.config.worktreeTTLDays === days) return;
    this.config.worktreeTTLDays = days;
    console.log(`[janitor] worktreeTTLDays set to ${days} at runtime`);
  }

  /** Start periodic sweeps. Safe to call multiple times. No-op when disabled. */
  start(): void {
    if (this.sweepHandle) return;
    this.schedulingGeneration++;
    this.sourceFollowUpsRemaining = SOURCE_FOLLOW_UPS_PER_CYCLE;
    this.reclaimRechecksRemaining = RECLAIM_RECHECKS_PER_CYCLE;
    // 调度不再受 `enabled` 门禁（2026-07-27 宕机复盘）：`enabled` 的语义一直是
    // 「是否允许**破坏性**地删过期分支」，sweep() 内部已按它单独 gate。但此前
    // start() 在 disabled 时直接 return，连带把磁盘检查、悬空镜像清理、per-SHA
    // 镜像回收、孤儿对账这些非破坏性动作一起停掉——dockerPrune 注释里写的
    //「与 enabled 解耦，默认就清」根本没有兑现过。
    const intervalMs = this.getSweepIntervalMs();
    this.sweepHandle = setInterval(() => {
      this.sourceFollowUpsRemaining = SOURCE_FOLLOW_UPS_PER_CYCLE;
      this.reclaimRechecksRemaining = RECLAIM_RECHECKS_PER_CYCLE;
      this.sweep().catch((err) => {
        console.error('[janitor] sweep error:', (err as Error).message);
      });
    }, intervalMs);
    if (typeof this.sweepHandle.unref === 'function') {
      this.sweepHandle.unref();
    }
    // 启动后先跑一次（延后 30s 避开开机高峰）：此前要整整等一个 interval，
    // 而 CDS 每次自更新都会重启——「刚因为磁盘满被打死、正在恢复」的那一小时
    // 恰恰一次回收都不做。首轮失败只记录，不影响周期调度。
    this.firstSweepHandle = setTimeout(() => {
      this.firstSweepHandle = null;
      this.sweep().catch((err) => {
        console.error('[janitor] initial sweep error:', (err as Error).message);
      });
    }, 30_000);
    if (typeof this.firstSweepHandle.unref === 'function') {
      this.firstSweepHandle.unref();
    }
    console.log(`[janitor] started (enabled=${this.isEnabled()}, TTL=${this.config.worktreeTTLDays}d, diskWarn=${this.config.diskWarnPercent}%, interval=${this.config.sweepIntervalSeconds}s)`);
  }

  stop(): void {
    this.schedulingGeneration++;
    this.clearSourceFollowUp();
    this.clearReclaimRecheck();
    if (this.firstSweepHandle) {
      clearTimeout(this.firstSweepHandle);
      this.firstSweepHandle = null;
    }
    if (this.sweepHandle) {
      clearInterval(this.sweepHandle);
      this.sweepHandle = null;
    }
  }

  /**
   * Run one sweep pass. Returns a full report, even when disabled
   * (enables manual / on-demand invocation via admin API).
   */
  /**
   * 对外的 sweep 入口：**去重 + 摘要记录**的外壳。
   *
   * - 去重（Codex 第三十轮 P2）：周期定时器、启动首轮、手工触发端点三条路都会
   *   调这里，而一轮在磁盘压力下可能做多达 400 次串行 rmi（每次 60s 超时），
   *   完全可能长过一个 interval。并发跑会算出同一份删除清单、互相抢 docker
   *   daemon，恰好在最需要它稳的恢复期制造失败。在跑就**合并**到同一次，
   *   不叠加（与 concurrency-gate-discipline「重试要合并不要叠加」同纪律）。
   * - 摘要记录（Codex 第三十轮 P2）：此前写在 runSweep 末尾，而 runSweep 在
   *   「TTL 清理被关掉」时会提前 return——回收明明跑了，/api/janitor/state 却
   *   永远是 lastSweep:null，正好废掉这份用来举证「回收是否在工作」的证据。
   *   放到外壳里，两条 return 路径都记得到。
   */
  async sweep(): Promise<JanitorSweepReport> {
    // A manual/regular full sweep must not silently become a cache-only pass.
    if (this.sweepInFlight && this.inFlightSourceOnly) {
      await this.sweepInFlight;
      return this.sweep();
    }
    return this.executeSweep(false);
  }

  private clearSourceFollowUp(): void {
    if (this.sourceFollowUpHandle) clearTimeout(this.sourceFollowUpHandle);
    this.sourceFollowUpHandle = null;
    if (this.lastSweepSummary?.capacity) this.lastSweepSummary.capacity.followUpScheduled = false;
  }

  private clearReclaimRecheck(): void {
    if (this.reclaimRecheckHandle) clearTimeout(this.reclaimRecheckHandle);
    this.reclaimRecheckHandle = null;
    for (const summary of [this.lastSweepSummary, this.lastFullSweepSummary]) {
      if (summary?.capacity) summary.capacity.fullRecheckScheduled = false;
    }
  }

  private updateReclaimRecheck(report: JanitorSweepReport, sourceOnly: boolean): void {
    if (!report.reclaimDeferred) {
      if (!sourceOnly) this.clearReclaimRecheck();
      return;
    }
    if (!this.sweepHandle || this.reclaimRecheckHandle || this.reclaimRechecksRemaining <= 0) return;
    const generation = this.schedulingGeneration;
    this.reclaimRecheckHandle = setTimeout(() => {
      this.reclaimRecheckHandle = null;
      if (!this.sweepHandle || generation !== this.schedulingGeneration) return;
      this.reclaimRechecksRemaining--;
      this.sweep().catch(error => console.error('[janitor] contention recheck failed:', (error as Error).message));
    }, RECLAIM_RECHECK_DELAY_MS);
    this.reclaimRecheckHandle.unref?.();
  }

  private recordCapacityRisk(reasons: string[], message: string): void {
    const key = reasons.join(',');
    if (key && (key !== this.lastCapacityRisk || this.clock.now() - this.lastCapacityAlertAt >= 3600_000)) {
      cdsEventsBus.publish('capacity.risk', { targetId: 'janitor', message, reasons });
      this.lastCapacityAlertAt = this.clock.now();
    } else if (!key && this.lastCapacityRisk) {
      cdsEventsBus.publish('capacity.recovered', { targetId: 'janitor', message: '本轮回收与水位检查已确认，回收失败与待回收积压已解除；增长预测须另行核对',
        autoRestoredAt: new Date(this.clock.now()).toISOString() });
    }
    this.lastCapacityRisk = key;
  }

  private updateCapacity(report: JanitorSweepReport, sourceOnly: boolean): NonNullable<NonNullable<JanitorSnapshot['lastSweep']>['capacity']> {
    this.updateReclaimRecheck(report, sourceOnly);
    const sources = report.deploymentSources;
    // The collector intentionally keeps this worker's claim for this process
    // lifetime. Another successful path cannot prove its terminal state.
    this.sourceCleanupUnconfirmed ||= Boolean(sources?.cleanupUnconfirmed);
    const deferred = sources?.deferred ?? 0;
    const progressing = Boolean(sources?.removed.length && deferred > 0);
    if (!progressing) this.clearSourceFollowUp();
    if (progressing && this.sweepHandle && !this.sourceFollowUpHandle && this.sourceFollowUpsRemaining > 0) {
      const generation = this.schedulingGeneration;
      this.sourceFollowUpHandle = setTimeout(() => {
        this.sourceFollowUpHandle = null;
        if (!this.sweepHandle || generation !== this.schedulingGeneration) return;
        this.sourceFollowUpsRemaining--;
        this.executeSweep(true).catch(error => console.error('[janitor] source follow-up failed:', (error as Error).message));
      }, SOURCE_FOLLOW_UP_DELAY_MS);
      this.sourceFollowUpHandle.unref?.();
    }
    // Cache-only confirmation cannot clear a failed Docker/orphan observation.
    if (report.fullRecheckRequired) this.nonSourceReclaimFailed = true;
    else if (!sourceOnly) this.nonSourceReclaimFailed = Boolean(report.dockerPrune?.errors.length
      || report.imageRetention?.failed.length || report.orphanWorktrees?.failed.length);
    const reasons: string[] = [];
    const messages: string[] = [];
    if (report.reclaimDeferred) {
      reasons.push('reclaim-busy');
      messages.push(`回收等待${report.reclaimDeferred.heldBy}释放互斥锁，${this.reclaimRecheckHandle
        ? '已安排有界复查' : '本周期复查额度已用尽或调度未运行，下一常规周期重试'}`);
    }
    if (!report.disk) { reasons.push('disk-unconfirmed'); messages.push('磁盘余量未确认'); }
    else if (report.diskWarning || report.diskTier !== 'ok') {
      reasons.push('disk-pressure'); messages.push(`工作区磁盘已用${report.disk.usedPercent}%，宿主保护档位${report.diskTier}`);
    }
    if (sources?.failed.length || this.nonSourceReclaimFailed) {
      reasons.push('reclaim-failed'); messages.push('回收存在失败，原记录已保留');
    }
    if (sources?.failureRecheckUnconfirmed) {
      reasons.push('source-failure-recheck-unconfirmed'); messages.push('源码回收失败尚未完成复核，请核对回收记录');
    }
    if (this.sourceCleanupUnconfirmed) {
      reasons.push('source-cleanup-unconfirmed'); messages.push('源码回收进程收尾未确认，保持占用与保护，请核对受管进程及恢复记录');
    }
    const held = sources ? summarizeDeploymentSourceHolds(sources.held) : {};
    if ((this.config.orphanWorktrees !== false && !sources) || held['filesystem-unknown']
      || held['identity-unknown'] || held['identity-or-mount-unconfirmed']) {
      reasons.push('source-unconfirmed'); messages.push('源码回收检查未确认，保护项未删除');
    }
    if (deferred > 0 && (!this.sourceFollowUpHandle || this.lastCapacityRisk)) {
      reasons.push('source-backlog');
      messages.push(`仍有${deferred}份源码待回收，${this.sourceFollowUpHandle
        ? '已安排续扫，积压未清空前不宣布恢复' : '本周期未继续派发，下一常规周期重试'}`);
    }
    this.recordCapacityRisk(reasons, messages.join('；'));
    return { reasons, sourceDeferred: deferred, followUpScheduled: Boolean(this.sourceFollowUpHandle),
      followUpsRemaining: this.sourceFollowUpsRemaining, fullRecheckScheduled: Boolean(this.reclaimRecheckHandle),
      fullRechecksRemaining: this.reclaimRechecksRemaining };
  }

  private async executeSweep(sourceOnly: boolean): Promise<JanitorSweepReport> {
    if (this.sweepInFlight) return this.sweepInFlight;
    const generation = this.schedulingGeneration;
    this.inFlightSourceOnly = sourceOnly;
    const run = (async () => {
      try {
        const report = await this.runSweep(sourceOnly);
        this.lastSweepSummary = {
          at: report.timestamp,
          ...(report.reclaimDeferred ? { reclaimDeferred: report.reclaimDeferred } : {}),
          diskTier: report.diskTier,
          removedBranches: report.removedBranches.length,
          skippedProtected: report.skippedProtected.length,
          protectedTrunkBranches: report.skippedProtected
            .filter((s) => s.reason === 'trunk-branch')
            .map((s) => s.branchId),
          imageRetention: report.imageRetention
            ? {
              ...(report.imageRetention.scanStatus ? { scanStatus: report.imageRetention.scanStatus, unknown: report.imageRetention.unknown, filesystem: report.imageRetention.filesystem } : {}),
              removed: report.imageRetention.removed.length,
              failed: report.imageRetention.failed.length,
              held: report.imageRetention.held.length,
              ...(report.imageRetention.failed.length > 0
                ? { failureSamples: report.imageRetention.failed.slice(0, 3).map((f) => `${f.image}: ${f.error.slice(0, 160)}`) }
                : {}),
              ...(report.imageRetention.held.length > 0
                ? { heldSamples: report.imageRetention.held.slice(0, 3).map((h) => `${h.image}: ${h.reason.slice(0, 160)}`) }
                : {}),
              deferred: report.imageRetention.deferred,
              keepGenerations: report.imageRetention.keepGenerations,
            }
            : null,
          orphanWorktrees: report.orphanWorktrees
            ? {
              removed: report.orphanWorktrees.removed.length,
              failed: report.orphanWorktrees.failed.length,
              deferred: report.orphanWorktrees.deferred,
            }
            : null,
          ...(report.deploymentSources ? { deploymentSources: {
            scanned: report.deploymentSources.scanned, attempted: report.deploymentSources.attempted,
            removed: report.deploymentSources.removed.length, failed: report.deploymentSources.failed.length,
            held: Object.keys(report.deploymentSources.held).length,
            ...(Object.keys(report.deploymentSources.held).length ? { heldReasons: summarizeDeploymentSourceHolds(report.deploymentSources.held) } : {}),
            deferred: report.deploymentSources.deferred,
            filesystem: report.deploymentSources.filesystem,
          } } : {}),
          dockerPrune: report.dockerPrune?.reclaimed ?? null,
          builderCache: report.dockerPrune?.builderCache ?? null,
          errors: report.errors.length,
          ...(generation === this.schedulingGeneration ? { capacity: this.updateCapacity(report, sourceOnly) } : {}),
        };
        if (!sourceOnly) this.lastFullSweepSummary = structuredClone(this.lastSweepSummary);
        return report;
      } catch (error) {
        if (generation === this.schedulingGeneration) {
          this.clearSourceFollowUp();
          this.clearReclaimRecheck();
          this.nonSourceReclaimFailed = true;
          this.recordCapacityRisk(['sweep-failed'], '容量与回收任务执行失败，本轮未确认完成，下一常规周期重试');
        }
        throw error;
      } finally {
        this.sweepInFlight = null;
        this.inFlightSourceOnly = false;
      }
    })();
    this.sweepInFlight = run;
    return run;
  }

  private async runSweep(sourceOnly = false): Promise<JanitorSweepReport> {
    const report: JanitorSweepReport = {
      timestamp: new Date(this.clock.now()).toISOString(),
      removedBranches: [],
      skippedPinned: [],
      skippedProtected: [],
      skippedRemote: [],
      disk: null,
      diskWarning: false,
      diskTier: 'ok',
      dockerPrune: null,
      imageRetention: null,
      orphanWorktrees: null,
      orphanInfraContainers: null,
      errors: [],
    };

    // 1. Disk usage check (always, even when TTL cleanup disabled — cheap)
    let usedPercentForTier: number | null = null;
    try {
      const usage = this.diskUsage(this.worktreeBase);
      if (usage) {
        const usedBytes = usage.totalBytes - usage.freeBytes;
        const usedPercent = Math.round((usedBytes / usage.totalBytes) * 100);
        usedPercentForTier = usedPercent;
        report.disk = { ...usage, usedPercent };
        if (usedPercent >= this.config.diskWarnPercent) {
          report.diskWarning = true;
          console.warn(`[janitor] DISK ${usedPercent}% used at ${this.worktreeBase} (threshold ${this.config.diskWarnPercent}%)`);
        }
      }
    } catch (err) {
      report.errors.push(`disk check: ${(err as Error).message}`);
    }
    // 1.1 磁盘分档刹车（2026-07-27 宕机复盘 P0）：此前只有一句 console.warn，
    //     磁盘从 80% 涨到 100% 全程没有任何一处会因此少做点什么。现在把档位写进
    //     进程内 diskGuard——freeze 档（默认 90%）部署派发会被直接拒绝，回收强度
    //     也随档位上调（镜像保留代数收紧）。
    // 有注册探测器时按它刷新（worst-of worktree + docker 数据目录），没有才用
    // 上面的 worktree 读数兜底——直接 update(worktree%) 会覆盖掉多文件系统结果
    //（Codex 第三十轮 P1）。
    report.diskTier = diskGuard.refreshOrUpdate(usedPercentForTier);
    if (report.diskTier !== 'ok') {
      console.warn(`[janitor] ${describeDiskTier(report.diskTier, usedPercentForTier)}`);
    }

    // 1.4 回收互斥（2026-07-27 复盘 P2）：下面三步（悬空清理 / per-SHA 镜像回收 /
    //     孤儿 worktree）都是真实的磁盘与 docker daemon 动作。CDS 侧任何路径同一时刻
    //     只允许一个在跑；拿不到锁就**跳过本轮**，不排队堆积——回收是周期性的，
    //     等下一轮就行，排队只会把几轮压在一起，在磁盘最紧张时制造更大的 IO 尖峰。
    //     注意这把锁管不到宿主上的人：人工 docker prune 仍会撞车，那要靠运维手册的
    //     安全命令 + cds.protected 标记来兜。
    const reclaimed = await reclaimLock.run('janitor.sweep', async () => {
      await this.runReclaimSteps(report, sourceOnly);
      return true;
    });
    if (isReclaimSkip(reclaimed)) {
      report.reclaimDeferred = { heldBy: reclaimed.heldBy, heldForMs: reclaimed.heldForMs };
      report.fullRecheckRequired = true;
      report.errors.push(
        `回收被跳过：${reclaimed.heldBy} 正在回收（已持有 ${Math.round(reclaimed.heldForMs / 1000)}s），本轮跳过不排队`,
      );
      console.warn(`[janitor] 回收被跳过：${reclaimed.heldBy} 正在回收，本轮跳过`);
    }

    // 2. Worktree TTL cleanup (only when enabled — destructive)
    if (sourceOnly || !this.isEnabled()) return report;

    const now = this.clock.now();
    const ttlMs = this.config.worktreeTTLDays * 24 * 60 * 60 * 1000;
    const branches = this.stateService.getAllBranches();
    /** 本轮的「保护跳过」键集合；与上一轮比对，只有新增/原因变化才落日志。 */
    const protectedLogKeys = new Set<string>();

    for (const branch of branches) {
      // 归档保留与到期清理由统一生命周期服务负责，旧TTL不能提前删除。
      if (branch.archive) continue;
      // 保护判定走 branch-protection.ts 的 SSOT（与 scheduler 同一份）。
      // 2026-07-27 P0：此前 janitor 自己写了一份，只比对 defaultBranchId===branch.id，
      // 漏了「主干分支按 git 分支名判定」那一条 —— 项目 defaultBranch 未配置/不匹配时，
      // main 就被当成过期分支，连 state 条目带 worktree 一起删掉。
      const protection = resolveBranchProtection(branch, this.stateService, this.config.pinnedBranches ?? []);
      if (protection.protected) {
        // We still track pinned stale branches so the operator can see them.
        if (branch.lastAccessedAt && (now - Date.parse(branch.lastAccessedAt)) > ttlMs) {
          report.skippedPinned.push(branch.id);
        }
        // 「本可以删、因为受保护而没删」才是真正需要被看见的事实：按与删除同一套
        // 口径（生命周期锚点）判过期，避免只看 lastAccessedAt 漏报从未访问过的分支。
        const protectedAnchorMs = branchExpiryAnchorMs(branch);
        if (protectedAnchorMs > 0 && (now - protectedAnchorMs) > ttlMs) {
          const reason = protection.reason as BranchProtectionReason;
          const reasonText = describeBranchProtectionReason(reason);
          report.skippedProtected.push({
            branchId: branch.id,
            branchName: branch.branch,
            reason,
            reasonText,
          });
          // 只在状态变化时打日志（新出现的受保护分支，或保护原因变了），
          // 避免主干这种「永久受保护」的分支每轮 sweep 复读同一行，把有效信号淹掉。
          const logKey = `${branch.id}::${reason}`;
          protectedLogKeys.add(logKey);
          if (!this.loggedProtectedKeys.has(logKey)) {
            console.log(`[janitor] 保护跳过分支 "${branch.id}"（git 分支 ${branch.branch}）：${reasonText}`);
          }
        }
        continue;
      }

      const anchorMs = branchExpiryAnchorMs(branch);
      if (anchorMs <= 0) continue;

      const idleMs = now - anchorMs;
      if (idleMs <= ttlMs) continue;
      if (branch.executorId) {
        report.skippedRemote.push(branch.id);
        continue;
      }

      // Found a stale branch. Delegate removal to the caller.
      try {
        if (this.removeFn) {
          await this.removeFn(branch.id);
        }
        if (this.stateService.getBranch(branch.id)?.archive) {
          console.log(`[janitor] archived stale branch "${branch.id}" (retained for 30 days)`);
          continue;
        }
        report.removedBranches.push(branch.id);
        console.log(`[janitor] removed stale branch "${branch.id}" (idle ${Math.round(idleMs / (24*60*60*1000))}d)`);
      } catch (err) {
        report.fullRecheckRequired = true;
        report.errors.push(`remove ${branch.id}: ${(err as Error).message}`);
      }
    }

    // 只有真的跑完了分支循环才滚动基线；提前 return（TTL 清理关闭）时保持原样，
    // 否则重新开启后会把「其实没变」的保护当成新增再打一遍。
    this.loggedProtectedKeys = protectedLogKeys;

    return report;
  }

  /** 回收三件套（悬空清理 / per-SHA 镜像回收 / 孤儿 worktree），由回收锁串起来。 */
  private async runReclaimSteps(report: JanitorSweepReport, sourceOnly = false): Promise<void> {
    // 1.5 Docker 垃圾清理(默认开，非破坏性——只清悬空镜像 + 构建缓存)。
    //     与 enabled(控制破坏性分支删除) 解耦：哪怕用户没开 TTL 清理，悬空层/构建
    //     缓存的堆积也是"构建越来越慢"的主因，故默认就清。config.dockerPrune=false 可关。
    if (!sourceOnly && this.config.dockerPrune !== false) {
      try {
        report.dockerPrune = await this.dockerPrune();
        const summary = report.dockerPrune.reclaimed.join(' · ');
        if (summary) console.log(`[janitor] docker prune: ${summary}`);
        for (const e of report.dockerPrune.errors) report.errors.push(`docker prune ${e}`);
      } catch (err) {
        report.fullRecheckRequired = true;
        report.errors.push(`docker prune: ${(err as Error).message}`);
      }
    }

    // 1.6 per-SHA 部署镜像定向回收（2026-07-27 宕机复盘 P0）。
    //     1.5 的 image prune 只清悬空镜像，而 CDS 自产的部署镜像永远带 tag——
    //     每小时跑一次也一个都清不掉，宿主实测攒到 5099 个 / 159GB。这里按
    //     「台账最近 N 代 + 在用镜像」双保险回收其余（安全边界见 image-retention.ts）。
    if (!sourceOnly && this.config.imageRetention !== false) {
      try {
        report.imageRetention = await this.runImageRetention(report.diskTier);
        const r = report.imageRetention;
        if (r.removed.length || r.deferred) {
          console.log(
            `[janitor] 部署镜像回收：删除 ${r.removed.length} 个（保留 ${r.keepGenerations} 代）`
            + (r.deferred ? `，本轮上限截断 ${r.deferred} 个待下轮` : '')
            + (r.held.length ? `，${r.held.length} 个被容器引用暂不删` : '')
            + (r.failed.length ? `，失败 ${r.failed.length} 个` : ''),
          );
        }
        // held 不进 errors：它是正常保留，进了 errors 就等于 errors 恒 >=1
        for (const f of r.failed) report.errors.push(`image rmi ${f.image}: ${f.error}`);
      } catch (err) {
        report.fullRecheckRequired = true;
        report.errors.push(`image retention: ${(err as Error).message}`);
      }
    }

    // 1.65 孤儿 worktree 对账（2026-07-27 宕机复盘 P2）。
    //      与 TTL 清理互补：TTL 只看得见台账里还有记录的分支，磁盘上「目录还在、
    //      台账里没有」的 worktree 从来没人管——事故当天 45.5GB 就攒在这里。
    //      与 enabled 解耦（同 dockerPrune）：那个开关管的是「删台账里的过期分支」，
    //      而孤儿目录已经不属于任何分支，删它不涉及用户的分支资产。
    if (this.config.orphanWorktrees !== false) {
      try {
        report.deploymentSources = await reclaimDeploymentSources({ base: this.worktreeBase,
          projectIds: [...this.stateService.getProjects().map(p => p.id),
            ...this.stateService.getDeletedProjectWorktreeBuckets().map(p => p.projectId)],
          branches: () => this.stateService.getAllBranches(), files: this.orphanWorktreeFs,
          protectedPaths: () => this.releaseBatchSourcePaths(),
          nowMs: this.clock.now(), afterPath: this.deploymentSourceCursor, failureTracker: this.deploymentSourceFailures });
        const sources = report.deploymentSources;
        if (sources.dataObservations?.length) this.stateService.recordLegacyDataObservations(sources.dataObservations, this.clock.now());
        this.deploymentSourceCursor = sources.lastAttemptedPath ?? sources.lastScannedPath ?? this.deploymentSourceCursor;
        if (sources.scanned || sources.failed.length || Object.keys(sources.held).length) console.log(`[janitor] 部署源码回收：扫描 ${sources.scanned}、删除 ${sources.removed.length}、保留 ${Object.keys(sources.held).length}、待下轮 ${sources.deferred}`);
        for (const f of sources.failed) report.errors.push(`deployment source: ${f.path}: ${f.error}`);
        if (sourceOnly) return;
        report.orphanWorktrees = await this.runOrphanWorktreeReconcile();
        const o = report.orphanWorktrees;
        if (o.removed.length || o.deferred || o.failed.length) {
          console.log(
            `[janitor] 孤儿 worktree 对账：删除 ${o.removed.length} 个`
            + (o.deferred ? `，本轮上限截断 ${o.deferred} 个待下轮` : '')
            + (o.failed.length ? `，失败 ${o.failed.length} 个` : ''),
          );
        }
        for (const f of o.failed) report.errors.push(`orphan worktree rm ${f.path}: ${f.error}`);
      } catch (err) {
        report.fullRecheckRequired = true;
        report.errors.push(`orphan worktree reconcile: ${(err as Error).message}`);
      }
    }

    if (sourceOnly) return;

    // 1.7 孤儿 infra 容器对账(2026-07-09,debt.cds.performance 根因 #2 降级实施):
    //     不在 CDS 台账上的 infra 容器(历史遗留/手工启动)会长期吃 CPU/内存且无人知晓。
    //     只报不删——把启动时的一次性 warn 周期化,让运维每次 sweep 都能看到。
    if (this.orphanInfraScan) {
      try {
        report.orphanInfraContainers = await this.orphanInfraScan();
        if (report.orphanInfraContainers.length > 0) {
          console.warn(`[janitor] orphan infra containers (not in CDS state): ${report.orphanInfraContainers.join(', ')}`);
        }
      } catch (err) {
        report.fullRecheckRequired = true;
        report.errors.push(`orphan infra scan: ${(err as Error).message}`);
      }
    }

  }

  /**
   * Dry run: returns the set of branches the next sweep would affect,
   * without performing any mutation.
   */
  dryRun(): { wouldRemove: string[]; wouldSkip: string[] } {
    const wouldRemove: string[] = [];
    const wouldSkip: string[] = [];
    const now = this.clock.now();
    const ttlMs = this.config.worktreeTTLDays * 24 * 60 * 60 * 1000;

    for (const branch of this.stateService.getAllBranches()) {
      if (branch.archive) continue;
      const anchorMs = branchExpiryAnchorMs(branch);
      if (anchorMs <= 0) continue;
      const idleMs = now - anchorMs;
      if (idleMs <= ttlMs) continue;

      // 与 runSweep 同一套保护判定（SSOT），否则 dryRun 会预告一次它其实不会做的删除。
      if (branch.executorId || resolveBranchProtection(branch, this.stateService, this.config.pinnedBranches ?? []).protected) {
        wouldSkip.push(branch.id);
      } else {
        wouldRemove.push(branch.id);
      }
    }
    // Reference `path` so the import is kept — it will be used by future
    // extensions (e.g. per-project worktree root globbing).
    void path;
    return { wouldRemove, wouldSkip };
  }

  private releaseBatchSourcePaths(): string[] {
    return (this.stateService.getReleaseBatches?.() || []).filter(releaseBatchProtectsInputs).flatMap(batch => {
      const artifact = batch.source.artifact;
      if (artifact.type !== 'branch-preview' && !artifact.artifactPath) return [];
      if (!artifact.artifactPath) throw new Error('固定批次的源码引用未确认，保持源码保护');
      return [fs.realpathSync(artifact.artifactPath)];
    });
  }

  async previewDeploymentSources(projectId?: string, signal?: AbortSignal) {
    if (this.sourcePreviewActive) throw new Error('源码预览正在执行，请稍后重试。');
    this.sourcePreviewActive = true;
    try {
    const known = [...this.stateService.getProjects().map(p => p.id),
      ...this.stateService.getDeletedProjectWorktreeBuckets().map(p => p.projectId)];
    const report = await reclaimDeploymentSources({ base: this.worktreeBase,
      projectIds: projectId ? known.filter(id => id === projectId) : known,
      branches: () => this.stateService.getAllBranches(), files: this.orphanWorktreeFs,
      protectedPaths: () => this.releaseBatchSourcePaths(),
      nowMs: this.clock.now(), dryRun: true, signal });
    // Only owned relative identities reach the page; never disclose host paths or raw Git errors.
    const relative = (p: string) => path.relative(this.worktreeBase, p) || '.';
    const confirmedHolds = new Set(['persistent-data', '目录过新、正在部署、台账引用或容器挂载',
      '运行或停止的容器仍挂载该目录', '源码正在准备、使用或回收']);
    const partial = report.cancelled || report.deferred > 0 || report.failed.length > 0
      || Object.values(report.held).some(reason => !confirmedHolds.has(reason));
    return { generatedAt: new Date(this.clock.now()).toISOString(), dryRun: true,
      scanStatus: partial ? 'partial' as const : 'complete' as const,
      scanned: report.scanned, deferred: report.deferred, cancelled: report.cancelled ?? false,
      candidates: (report.preview || []).map(item => ({ identity: relative(item.path), allocatedBytesEstimate: item.allocatedBytes })),
      held: Object.entries(report.held).map(([p, reason]) => ({ identity: relative(p), reason })),
      dataObservations: report.dataObservations || [],
      failures: report.failed.length,
      estimateNotice: '候选大小是分配块估计，不能相加作为实际收益；硬链接、共享层、打开的文件及并发写入会影响实际释放。执行仍由现有 Janitor 独立复核。' };
    } finally { this.sourcePreviewActive = false; }
  }

  getSweepIntervalMs(): number {
    return Math.max(60_000, (this.config.sweepIntervalSeconds || 3600) * 1000);
  }

  /** 只读最近一次结果，不像 getSnapshot 那样现场扫盘。 */
  getLastSweep(): JanitorSnapshot['lastSweep'] {
    return this.lastSweepSummary;
  }

  getSnapshot(): JanitorSnapshot {
    let disk: JanitorSnapshot['disk'] = null;
    const usage = this.diskUsage(this.worktreeBase);
    if (usage) {
      const usedBytes = usage.totalBytes - usage.freeBytes;
      disk = {
        ...usage,
        usedPercent: Math.round((usedBytes / usage.totalBytes) * 100),
      };
    }
    return {
      enabled: this.isEnabled(),
      reclaimLock: reclaimLock.getState(),
      config: this.config,
      dryRun: this.dryRun(),
      disk,
      lastSweep: this.lastSweepSummary,
      lastFullSweep: this.lastFullSweepSummary,
    };
  }
}
