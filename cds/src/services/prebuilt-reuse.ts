/**
 * 预构建镜像缺失时的「复用上一版」判定（2026-07-27 宕机复盘 P1）。
 *
 * 事故的临门一脚：某次 push 只改了 `cds/**`，CI 因组件代码未变而**正确地**跳过了
 * prd-admin / prd-api / llmgw-web 的镜像构建。但 CDS 按 `sha-<40hex>` 去拉这些组件
 * 镜像扑空后，一律当成「需要在宿主全量重编」，于是三个组件同时在宿主源码构建，
 * 把本已 100% 的根盘彻底压垮。
 *
 * 关键洞察：**拉不到 per-SHA 镜像 = CI 没为这个 sha 构建过该组件**，只有两种可能——
 *   (a) 该组件本次没有代码变更（path filter 跳过）→ 上一版镜像与本次代码**逐字节等价**，
 *       复用它既正确又免掉一次宿主重编；
 *   (b) CI 还没跑完 / CI 失败 → 上一版镜像与本次代码**不等价**，复用会静默部署旧代码。
 *
 * 两者必须区分开，否则要么白白重编（现状），要么静默发旧代码（比重编更糟）。
 * 区分方法不靠猜：镜像 tag 里带着构建它的那个 commit sha，直接在 worktree 里
 * `git diff <旧sha> <当前sha> -- <该组件的 workDir>`——没有差异就是情形 (a)，
 * 有差异或查不出来就走原来的源码编译路径。
 *
 * 本模块提供纯判定与只读Git比较适配；执行能力由调用方注入，Docker事实由准入器核验。
 */

import type { IShellExecutor } from '../types.js';
import { createReleaseGitRunner, READ_TIMEOUT_MS, ReleaseGitExitError } from './release-git-reader.js';

/** CDS/CI 给部署镜像打的 tag 形状：`sha-<40 位十六进制>`。 */
const SHA_TAG_PATTERN = /:sha-([0-9a-f]{40})$/;

/** 从镜像引用里取出构建它的 commit sha；不是 per-SHA tag 时返回 null。 */
export function shaFromImageTag(image: string): string | null {
  const m = SHA_TAG_PATTERN.exec((image || '').trim());
  return m ? m[1] : null;
}

/**
 * 部署刚 pull 到的最新提交对应的极速版镜像（2026-10-08，方案甲）。
 *
 * 极速版镜像标签锁在 CDS 记下的提交上（CI 就绪的 ciTargetSha，退而 githubCommitSha），
 * 这个值靠 webhook 推进。项目关掉 push 事件后它就停在旧提交，而部署照样 pull 到最新代码：
 * 按旧提交找镜像——多半已被清理或从没建过——拉不到就回退宿主源码编译。mdimp 10-08
 * 实测存的是 09-30 的提交，CI 其实每次推送约 4 分钟就产出全部镜像。
 *
 * `sha-<40 位提交>` 标签只有 CI 用那个提交构建完才会被推上去，所以「拉得到」本身就是
 * 「CI 已就绪」的证明，不需要另做 provenance 校验。返回 null 表示不需要额外尝试：
 * 目标镜像不是 per-SHA 标签、最新提交不是完整 40 位、或与已锁定的提交相同。
 */
export function latestCommitImage(intendedImage: string, latestCommitSha: string | null | undefined): string | null {
  const locked = shaFromImageTag(intendedImage);
  const latest = (latestCommitSha || '').trim().toLowerCase();
  if (!locked || !/^[0-9a-f]{40}$/.test(latest) || latest === locked) return null;
  return `${imageRepositoryOf(intendedImage)}:sha-${latest}`;
}

/** 取镜像引用的仓库部分（去掉 `:tag`；仓库名里的 `/` 与端口号不受影响）。 */
export function imageRepositoryOf(image: string): string {
  const s = (image || '').trim().split('@')[0];
  const idx = s.lastIndexOf(':');
  return idx > s.lastIndexOf('/') ? s.slice(0, idx) : s;
}

/** 配置候选的唯一规整入口，不从目标提交猜测其他镜像。 */
export function normalizeFallbackImages(fallback: string | string[] | undefined): string[] {
  if (!fallback) return [];
  return [...new Set((Array.isArray(fallback) ? fallback : [fallback]).map(value => value.trim()).filter(Boolean))];
}

/** 只读可信项目仓库，不创建worktree、不fetch；缺提交或读取能力时不能证明等价。 */
export function componentInputComparator(shell: IShellExecutor, repoRoot: string, assertCurrent: () => void = () => {}, remainingMs?: () => number,
  reportUnavailable = false) {
  const read = createReleaseGitRunner(shell, assertCurrent);
  return async (fromSha: string, toSha: string, scope: readonly string[]): Promise<boolean> => {
    const paths = normalizeBuildScope(scope);
    if (!repoRoot || !paths || !normalizeImageRevision(fromSha) || !normalizeImageRevision(toSha)) {
      if (reportUnavailable) throw new Error('构建输入核验条件不完整');
      return false;
    }
    assertCurrent();
    const unchanged = await Promise.resolve().then(() => {
      if (remainingMs && remainingMs() < READ_TIMEOUT_MS) throw new Error('构建输入核验剩余时间不足');
      return read(['-C', repoRoot, 'diff', '--no-ext-diff', '--quiet', fromSha, toSha, '--', ...paths]);
    })
      .then(() => true, error => {
        if (reportUnavailable && !(error instanceof ReleaseGitExitError && error.exitCode === 1)) throw error;
        return false;
      });
    assertCurrent(); remainingMs?.(); return unchanged;
  };
}

export interface ReuseCandidate {
  image: string;
  /** 构建该镜像的 commit sha。 */
  sha: string;
  /** 候选来源，仅用于日志/事件，让用户看得懂复用的是哪一版。 */
  origin: 'running' | 'ledger';
}

export interface CollectReuseCandidatesInput {
  /** 本次**想拉但拉不到**的镜像（决定了仓库归属与目标 sha）。 */
  intendedImage: string;
  /** 该分支该服务当前正在跑的镜像（ServiceState.deployedImage）。 */
  runningImage?: string | null;
  /** 版本台账里该分支该服务的历史构建镜像，**按时间由新到旧**。 */
  ledgerImages?: readonly string[];
}

/**
 * 收集「可以考虑复用」的候选，按优先级排序：当前在跑的那一版优先（它此刻就是活的、
 * 一定拉得到），其次是台账里由新到旧的历史版本。
 *
 * 三条硬过滤，任一不满足即不是候选：
 *  1. 必须与目标镜像**同仓库**——跨仓库复用等于把别的组件的镜像当成本组件跑；
 *  2. 必须是 per-SHA tag——`:latest` / `:main` 这类浮动 tag 指向什么内容不确定，
 *     无法据此断言「与本次代码等价」；
 *  3. 不能等于目标 sha 本身——那正是拉不到的那一个。
 */
export function collectReuseCandidates(input: CollectReuseCandidatesInput): ReuseCandidate[] {
  const targetSha = shaFromImageTag(input.intendedImage);
  const repo = imageRepositoryOf(input.intendedImage);
  if (!repo) return [];
  const out: ReuseCandidate[] = [];
  const seen = new Set<string>();
  const consider = (image: string | null | undefined, origin: ReuseCandidate['origin']): void => {
    const s = (image || '').trim();
    if (!s || seen.has(s)) return;
    if (imageRepositoryOf(s) !== repo) return;
    const sha = shaFromImageTag(s);
    if (!sha) return;
    if (targetSha && sha === targetSha) return;
    seen.add(s);
    out.push({ image: s, sha, origin });
  };
  consider(input.runningImage, 'running');
  for (const im of input.ledgerImages || []) consider(im, 'ledger');
  return out;
}

export interface PickReusableInput {
  candidates: readonly ReuseCandidate[];
  /**
   * 该组件在这两个 commit 之间是否**没有**任何改动。查不出来（git 失败、sha 不在
   * 本地历史里）必须返回 false —— 判不出来就当作有变更，宁可多编一次也不发旧代码。
   */
  isComponentUnchanged: (fromSha: string) => boolean;
}

/**
 * 本次要部署的目标 commit —— 复用等价性必须对着**它**比，不是对着 worktree HEAD
 *（Codex PR #1275 P1）。
 *
 * 部署不总是「部署 HEAD」：锁定不可变版本、极速版锁 CI 就绪 SHA 时，目标 commit
 * 与当下 HEAD 不同。对着 HEAD 比会得出错误结论——比如目标版本改了该组件、而更晚的
 * HEAD 又把这个改动 revert 了，那么「候选 → HEAD」的 diff 是干净的，于是 CDS
 * 会安静地拿旧镜像顶替用户点名要的版本。
 *
 * 目标 sha 就写在 intendedImage 的 tag 里（CI 按 commit 打的 `sha-<40hex>`），
 * 直接取即可；取不到就没有可信的比较基准，一律不复用。
 */
export function targetShaOf(intendedImage: string): string | null {
  return shaFromImageTag(intendedImage);
}

/**
 * 「该组件变没变」要比的路径集合 —— 必须是 **CI 构建这个镜像时的输入范围**，
 * 不是容器运行时挂载的目录（Codex PR #1275 三轮 P1）。
 *
 * 两者常常不是一回事，而且默认就不是：本仓库 `cds-compose.yml` 里 api / admin /
 * llmgw 等服务都写 `volumes: - .:/repo`（整仓挂进容器，编译脚本自己 cd 到子目录），
 * 于是 compose-parser 给出的 `workDir` 是 `.`。拿它去 `git diff -- .` 等于比**整个
 * 仓库**：那次只改了 `cds/**` 的提交照样"有差异" → 判定为组件变了 → 不复用 →
 * 回落宿主源码编译。也就是说，本 PR 的止损点在真实配置下**一次都不会触发**，
 * 而 CI 的 path-filter 明明正确地跳过了这些组件的构建。
 *
 * 所以范围必须由 **CI 的 path-filter 口径**显式声明（`x-cds-deploy-modes.<svc>.
 * <mode>.buildScope`，与 `.github/workflows/*.yml` 的 filters 对齐），拿不到就
 * **不复用**——沿用原来的宿主编译路径。这是刻意的 fail-closed：范围声明得太窄会
 * 让 CDS 把旧镜像当新代码发出去，比多编译一次危险得多，所以宁可不省。
 */
export function normalizeBuildScope(scope: readonly string[] | undefined | null): string[] | null {
  if (!Array.isArray(scope)) return null;
  const out: string[] = [];
  for (const raw of scope) {
    if (typeof raw !== 'string') continue;
    const s = raw.trim();
    if (!s) continue;
    // 仓库根等价物（'.' / './' / '/' / '*' / '**'）不构成「组件范围」：它比的是整个
    // 仓库，任何无关改动都会让判定失效，等于没有声明。拒绝掉，避免给出「声明了
    // 范围」的错觉。
    if (/^\.?\/?$/.test(s) || /^\*{1,2}\/?$/.test(s)) return null;
    // 绝对路径与 `..` 会跳出 worktree，一律不接受（也堵住路径穿越）。
    if (s.startsWith('/') || s.split('/').includes('..')) return null;
    out.push(s.replace(/^\.\//, ''));
  }
  return out.length > 0 ? [...new Set(out)] : null;
}

/** OCI 镜像的源码 revision 标签只接受完整 commit SHA。 */
export function normalizeImageRevision(value: string | undefined | null): string | null {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[0-9a-f]{40}$/.test(normalized) ? normalized : null;
}

export type FallbackImageProofReason =
  | 'exact-target'
  | 'component-unchanged'
  | 'missing-revision'
  | 'missing-target'
  | 'missing-build-scope'
  | 'missing-comparator'
  | 'comparison-unavailable'
  | 'component-changed-or-unverifiable';

export interface ProveFallbackImageInput {
  /** 镜像 OCI label `org.opencontainers.image.revision` 的原始值。 */
  revision?: string | null;
  /** 本次部署点名的 commit SHA。 */
  targetSha?: string | null;
  /** 与 CI path-filter 一致的组件构建输入范围。 */
  buildScope?: readonly string[] | null;
  /** 比较镜像 revision 与目标 revision 之间该组件是否无变化。 */
  isComponentUnchangedSince?: (
    fromSha: string,
    toSha: string,
    scopePaths: readonly string[],
  ) => Promise<boolean>;
}

export interface FallbackImageProof {
  accepted: boolean;
  reason: FallbackImageProofReason;
  revision: string | null;
  targetSha: string | null;
}

/**
 * 证明浮动回退镜像与目标提交等价。
 *
 * `branch-*` / `latest` 只说明发布通道，不说明里面是哪份源码。只有两种情况能运行：
 *  1. 镜像标签里的 revision 就是目标提交；
 *  2. revision 较旧，但 Git 能证明该组件的全部构建输入到目标提交之间没有变化。
 *
 * 任何信息缺失、比较失败或组件有变化都拒绝。调用方应继续尝试其他候选，最终回退
 * 源码构建，而不是把“镜像拉到了”误当成“镜像内容正确”。
 */
export async function proveFallbackImage(input: ProveFallbackImageInput): Promise<FallbackImageProof> {
  const revision = normalizeImageRevision(input.revision);
  const targetSha = normalizeImageRevision(input.targetSha);
  if (!revision) return { accepted: false, reason: 'missing-revision', revision, targetSha };
  if (!targetSha) return { accepted: false, reason: 'missing-target', revision, targetSha };
  if (revision === targetSha) return { accepted: true, reason: 'exact-target', revision, targetSha };
  if (!input.buildScope || input.buildScope.length === 0) {
    return { accepted: false, reason: 'missing-build-scope', revision, targetSha };
  }
  if (!input.isComponentUnchangedSince) {
    return { accepted: false, reason: 'missing-comparator', revision, targetSha };
  }
  let unchanged: boolean;
  try { unchanged = await input.isComponentUnchangedSince(revision, targetSha, input.buildScope); }
  catch { return { accepted: false, reason: 'comparison-unavailable', revision, targetSha }; }
  return unchanged
    ? { accepted: true, reason: 'component-unchanged', revision, targetSha }
    : { accepted: false, reason: 'component-changed-or-unverifiable', revision, targetSha };
}

/**
 * 选出第一个「与本次代码等价」的候选。全部不等价（或没有候选）返回 null，
 * 调用方照旧走源码编译——本模块只做减法，绝不改变「实在不行就重编」的兜底。
 */
export function pickReusableImage(input: PickReusableInput): ReuseCandidate | null {
  for (const cand of input.candidates) {
    if (input.isComponentUnchanged(cand.sha)) return cand;
  }
  return null;
}
