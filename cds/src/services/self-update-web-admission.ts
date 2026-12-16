import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ExecOptions, IShellExecutor } from '../types.js';
import type { BranchOperationCoordinator } from './branch-operation-coordinator.js';
import type { StateService } from './state.js';
import { isRunInFlight, toDrainableReleaseRuns } from './deploy-drain.js';
import { analyzeChangeImpact, CDS_WEB_CHECKS, isWebOnlyChange } from './change-impact-analyzer.js';
import { evaluateSelfUpdateTransition } from './self-update-checkout.js';

type Writers = {
  state: Pick<StateService, 'getReleaseRuns' | 'getDeploymentRuns' | 'getBranch' | 'getProjectRepoRoot'>;
  coordinator: Pick<BranchOperationCoordinator, 'getRestartBlockingOperations' | 'getActiveOperations'>;
  repoRoot: string;
};

// A release, a pending claim, or a writer without a matching live deploy always uses normal drain.
function deploymentPaths({ state, coordinator, repoRoot }: Writers): string[] | null {
  if (toDrainableReleaseRuns(state.getReleaseRuns()).some(isRunInFlight)) return null;
  const runs = state.getDeploymentRuns().filter(isRunInFlight);
  const ops = coordinator.getActiveOperations();
  const blockers = coordinator.getRestartBlockingOperations();
  if (blockers.length !== ops.length || ops.length !== runs.length) return null;
  const paths = new Set<string>();
  const seen = new Set<string>();
  for (const run of runs) {
    if (!['building', 'starting', 'verifying'].includes(run.status)) return null;
    const op = ops.find(o => o.operationId === run.operationId && o.branchId === run.branchId);
    if (!op || seen.has(op.operationId) || op.cancelled || op.request.kind !== 'deploy' || op.generation !== run.operationGeneration
      || op.request.projectId !== run.projectId || !blockers.some(b => b.operationId === op.operationId)) return null;
    seen.add(op.operationId);
    const branch = state.getBranch(run.branchId);
    if (!branch || branch.projectId !== run.projectId) return null;
    const project = state.getProjectRepoRoot(run.projectId, repoRoot);
    for (const dir of [project, branch.worktreePath]) {
      if (!dir || !path.isAbsolute(dir)) return null;
      paths.add(dir);
    }
  }
  return [...paths].sort();
}

function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep)
    || a === path.parse(a).root || b === path.parse(b).root;
}

/** Re-read the live set after async path resolution. An unknown or shared tree must drain. */
export async function isolatedDeployments(input: Writers, allowIdle = false): Promise<boolean> {
  if (!allowIdle && input.coordinator.getActiveOperations().length === 0) return false;
  const paths = deploymentPaths(input);
  if (!paths || (!paths.length && !allowIdle)) return false;
  try {
    const root = await fs.realpath(input.repoRoot);
    for (const dir of paths) {
      if (overlaps(root, await fs.realpath(dir))) return false;
    }
    const current = deploymentPaths(input);
    return current !== null && current.length === paths.length && current.every((v, i) => v === paths[i]);
  } catch { return false; }
}

interface WebTarget {
  shell: IShellExecutor;
  repoRoot: string;
  base: string;
  target: string;
  env: ExecOptions['env'];
}

export async function checkedWebBase({ shell, repoRoot, base }: WebTarget): Promise<boolean> {
  const opts = { cwd: repoRoot, timeout: 10_000 };
  const branch = await shell.exec('git symbolic-ref --quiet HEAD', opts);
  if (branch.exitCode !== 0 || branch.stdout.trim() !== 'refs/heads/main') return false;
  const head = await shell.exec('git rev-parse HEAD', opts);
  if (head.exitCode !== 0 || head.stdout.trim() !== base) return false;
  const clean = await shell.exec('git --no-optional-locks status --porcelain=v1 --untracked-files=no --ignore-submodules=none', opts);
  if (clean.exitCode !== 0 || clean.stdout.trim()) return false;
  const dist = path.join(repoRoot, 'cds/web/dist');
  try {
    const [stamp, files] = await Promise.all([fs.readFile(path.join(dist, '.build-sha'), 'utf8'), fs.readdir(dist)]);
    return stamp.trim() === base && !files.includes('.build-error') && files.includes('index.html');
  } catch { return false; }
}

/** Fetch objects without changing refs, the index or the working tree. Pin both ends of the diff. */
export async function planConcurrentWebUpdate(input: WebTarget): Promise<number> {
  const { shell, repoRoot, base, target, env } = input;
  if (![base, target].every(s => /^[a-f0-9]{40}$/.test(s)) || base === target || !await checkedWebBase(input)) return 0;
  const opts = { cwd: repoRoot, timeout: 10_000 };
  const fetched = await shell.exec(
    'git fetch --no-write-fetch-head --no-auto-maintenance --no-recurse-submodules --no-tags --no-prune --refmap= origin refs/heads/main',
    { ...opts, env });
  if (fetched.exitCode !== 0) return 0;
  const ancestor = await shell.exec(`git merge-base --is-ancestor ${base} ${target}`, opts);
  const transition = evaluateSelfUpdateTransition({ currentSha: base, targetSha: target, targetContainsCurrent: ancestor.exitCode === 0 });
  if (!transition.allowed || transition.mode !== 'fast-forward') return 0;
  // Do not infer absence of other files from a possibly truncated list. Never hide the source of a rename.
  const diff = `git diff --no-ext-diff --no-renames --ignore-submodules=none ${base} ${target}`;
  // 双重核对使用同一份静态清单。Git 的目录前缀匹配仍须经过下方的精确路径复核。
  const checks = CDS_WEB_CHECKS.map(p => "':(exclude,literal)" + p + "'").join(' ');
  const other = await shell.exec(`${diff} --quiet -- . ':(exclude)cds/web/src/**' ':(exclude)cds/tests/web/**' ':(exclude)changelogs/*.md' ${checks}`, opts);
  if (other.exitCode !== 0) return 0;
  const names = await shell.exec(`${diff} --name-only -z`, opts);
  if (names.exitCode !== 0 || !names.stdout.endsWith('\0')) return 0;
  const changed = names.stdout.slice(0, -1).split('\0');
  if (!changed.every(p => CDS_WEB_CHECKS.includes(p) || /^(cds\/web\/src|cds\/tests\/web)\//.test(p) || /^changelogs\/[^/]+\.md$/.test(p))) return 0;
  return isWebOnlyChange(analyzeChangeImpact(changed), changed) ? changed.length : 0;
}

/** Re-read the branch after the prebuilt download. Do not follow a moving ref into the checkout. */
export async function confirmWebTarget(input: WebTarget): Promise<boolean> {
  const { shell, repoRoot, target, env } = input;
  const opts = { cwd: repoRoot, timeout: 10_000 };
  const refreshed = await shell.exec(
    'git fetch --atomic --no-auto-maintenance --no-recurse-submodules --no-tags --no-prune --refmap= origin +refs/heads/main:refs/remotes/origin/main',
    { ...opts, env });
  if (refreshed.exitCode !== 0) return false;
  const tracking = await shell.exec('git rev-parse --verify refs/remotes/origin/main', opts);
  return tracking.exitCode === 0 && tracking.stdout.trim() === target && await checkedWebBase(input);
}
