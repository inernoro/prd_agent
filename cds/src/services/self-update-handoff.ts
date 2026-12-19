import type { spawn } from 'node:child_process';
import type { Writable } from 'node:stream';
import type { SelfMaintenanceRuntime, SelfMaintenanceOwner, SelfMaintenanceCheckpoint } from './self-maintenance-runtime.js';

/** 已获许可时，systemd 启动脚本可接管三种计划重启，原 supervisor 仍只接管自更新。 */
export function plannedMasterExitCode(source: string): 0 | 85 {
  const parent = process.ppid;
  if (parent > 1 && process.env.CDS_SYSTEMD_MASTER_PARENT_PID === String(parent)
    && ['api.self-update', 'api.self-restart', 'api.self-force-sync'].includes(source)) return 85;
  return source === 'api.self-update' && parent > 1 && process.env.CDS_MASTER_HANDOFF_PARENT_PID === String(parent) ? 85 : 0;
}

export const CDS_RESTART_PERMIT_COMMAND = 'IFS= read -r permit <&3 && [ "$permit" = restart ] && exec bash ./exec_cds.sh daemon';

/** 子脚本只等待本次pipe许可；关闭pipe即撤销，尚未调用任何daemon/supervisor。 */
export function prepareDetachedCdsRestart(spawnProcess: typeof spawn, cwd: string, env: NodeJS.ProcessEnv,
  stdio: ['ignore', number | 'ignore', number | 'ignore']) {
  const child = spawnProcess('bash', ['-p', '-c', CDS_RESTART_PERMIT_COMMAND], {
    cwd, env: { ...env, CDS_RESTART_FROM_MASTER_PID: String(process.pid) }, detached: true, stdio: [...stdio, 'pipe'],
  });
  const pipe = child.stdio[3] as Writable | null;
  let failure: Error | undefined;
  child.on('error', error => { failure = error; });
  pipe?.on('error', error => { failure = error; });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  child.unref();
  return {
    hasChildPid: Number.isSafeInteger(child.pid) && (child.pid ?? 0) > 0,
    async release() {
      if (!pipe || failure || child.exitCode !== null || child.signalCode !== null) {
        throw failure ?? new Error('CDS 重启脚本已退出，已取消本次重启。');
      }
      await new Promise<void>((resolve, reject) => pipe.write('restart\n', error => error ? reject(error) : resolve()));
      pipe.end();
    },
    async cancel() { pipe?.end(); await closed; },
  };
}

/** 这些文件在两个提交间一字未改，说明两边要装的依赖相同，更新期间不写node_modules就不必再拷一份。 */
export const CDS_DEPENDENCY_INPUTS = ['cds', 'cds/web'].flatMap(dir =>
  ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', '.pnpmfile.cjs'].map(file => `${dir}/${file}`));

/** 独立副本包含产物及依赖；产物去引用，pnpm符号链保留原链接，不使用硬链接或重签SHA。 */
export async function createSelfUpdateCheckpoint(runtime: SelfMaintenanceRuntime, owner: SelfMaintenanceOwner,
  repoRoot: string, captureOptions: { deferArtifacts?: boolean } = {}) {
  const options = { cwd: repoRoot, timeout: 30_000 };
  const sha = (await runtime.exec(owner, 'git rev-parse HEAD', options)).stdout.trim();
  const branchResult = await runtime.exec(owner, 'git symbolic-ref --quiet --short HEAD', options);
  if (!/^[0-9a-f]{40}$/i.test(sha) || branchResult.exitCode > 1) throw new Error('无法保存 CDS 原版本，已停止更新。');
  const branch = branchResult.exitCode === 0 ? branchResult.stdout.trim() : '';
  const sourceRecovery = runtime.prepareSourceRecovery(owner, { sha, branch });
  let checkpoint: SelfMaintenanceCheckpoint | undefined;
  let finished = false, artifactsSaved = false, dependenciesSaved = false, artifactsRestored = false, discarded = false, programPrimed = false;
  const discard = async () => {
    if (!checkpoint || discarded) return;
    try { await runtime.files(owner, 'discard', checkpoint); discarded = true; }
    catch (error) {
      // 清理失败不能反向回滚已保持的新代或二次破坏已恢复的五目录；unknown仍由runtime持票。
      console.warn(`[self-update] 恢复副本清理未确认，未将其记作已删除：${checkpoint.backupPath}`, error);
    }
  };
  const commit = async () => {
    if (finished) return;
    await discard(); finished = true;
  };
  // Git身份必须在checkout/reset前取得；五目录只在实际改产物/依赖前保存。
  // 给出targetSha且依赖清单未变时只存三份产物；核对不了就照旧全存。
  const backupTiming: Record<string, number> = {};
  const captureArtifacts = async (targetSha?: string) => {
    if (finished) throw new Error('CDS 版本恢复保护已经结束，已停止保存产物。');
    if (artifactsSaved) return { dependenciesSaved };
    if (checkpoint && !programPrimed) throw new Error('CDS 产物恢复点未完整保存，已停止重复保存。');
    const inputsAt = performance.now();
    const withoutDependencies = targetSha !== undefined && /^[0-9a-f]{40}$/i.test(targetSha)
      && (await runtime.exec(owner, `git diff --quiet ${sha} ${targetSha} -- ${CDS_DEPENDENCY_INPUTS.join(' ')}`, options)).exitCode === 0;
    const prepareAt = performance.now();
    backupTiming.inputsMs = Math.round(prepareAt - inputsAt);
    if (!checkpoint) {
      await runtime.recoverCheckpointRetention(owner);
      checkpoint = runtime.prepareCheckpoint(owner, { sha, branch });
    }
    backupTiming.prepareMs = Math.round(performance.now() - prepareAt);
    programPrimed = false;
    try {
      await runtime.files(owner, 'snapshot', checkpoint, { withoutDependencies, snapshotTimings: backupTiming });
      artifactsSaved = true; dependenciesSaved = !withoutDependencies;
    } catch (error) {
      runtime.requestStop(owner);
      // discard只处置未完成副本，不结束Git保护；晚期失败仍须恢复早期源码身份。
      await discard(); throw error;
    }
    return { dependenciesSaved };
  };
  let dependencyCapture: Promise<void> | undefined;
  // 第一次写依赖之前必须先等它完成；已存过就立即返回。失败时产物副本留给rollback，不能丢。
  const captureDependencies = async () => {
    if (finished || !artifactsSaved || !checkpoint) throw new Error('CDS 产物恢复点尚未保存，已停止改动依赖。');
    if (dependenciesSaved) return;
    dependencyCapture ??= runtime.files(owner, 'dependencies', checkpoint).then(() => { dependenciesSaved = true; });
    try { await dependencyCapture; }
    catch (error) { runtime.requestStop(owner); throw error; }
  };
  // 源码入口的首次checkout也会移走worker；延迟保存五目录时先保护同一恢复点内的程序。
  if (runtime.requiresSourceRecoveryProgram()) {
    await runtime.recoverCheckpointRetention(owner);
    checkpoint = runtime.prepareCheckpoint(owner, { sha, branch });
    try { await runtime.files(owner, 'program', checkpoint); programPrimed = true; }
    catch (error) { runtime.requestStop(owner); await discard(); throw error; }
  }
  if (!captureOptions.deferArtifacts) await captureArtifacts();
  return {
    commit, captureArtifacts, captureDependencies,
    backupTimings: () => ({ ...backupTiming }),
    retainForRestart(onRetained?: () => void) {
      if (!owner.restartScheduled || !artifactsSaved || !checkpoint) {
        throw new Error('CDS 重启许可或产物恢复点尚未确认，不能结束版本恢复保护。');
      }
      // permit写出后新daemon可立即启动；此处绝不派发深删或借用旧一秒退出窗口。
      finished = true;
      try {
        return runtime.retainCheckpoint(owner, checkpoint).then(onRetained).catch(() => {
          console.warn('[self-update] 重启已交接，恢复副本保留回执未确认，副本保持不动。');
        });
      } catch {
        console.warn('[self-update] 重启已交接，恢复副本终态未确认，副本保持不动。');
      }
    },
    async rollback() {
      if (finished) return;
      runtime.requestStop(owner);
      if (artifactsSaved && !artifactsRestored) {
        const receipt = await runtime.files(owner, 'restore', checkpoint!);
        artifactsRestored = receipt.artifactsRestored;
      }
      await runtime.restoreSourceRecovery(owner, sourceRecovery, artifactsRestored);
      await commit();
    },
  };
}
