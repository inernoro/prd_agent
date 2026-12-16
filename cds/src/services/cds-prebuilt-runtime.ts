import { DOCKER_LOG_LIMIT_FLAGS } from './docker-log-policy.js';
/**
 * cds-prebuilt-runtime — CDS 自更新「极速版」的运行层：把 CI 预构建的 ghcr 产物镜像
 * `docker pull` 下来、`docker cp` 解出 /dist 与 /web-dist 到 staging，并校验 manifest。
 *
 * 安全设计：
 *  - 所有外部 I/O（docker exec / 读 manifest / 文件操作）经 deps 注入，可用 MockShell 单测，
 *    不依赖真实 Docker（CLAUDE §8.1）。
 *  - 任何一步失败 → 返回 { ok:false, reason }，**绝不抛**——调用方（self-update）据此**回退本机现编**，
 *    保证自更新永不因预构建拉取失败而卡死/变砖。
 *  - 只解出到 staging（dist.next / web-dist.next 之类），原子替换 + 重启仍由 self-update 既有
 *    安全流程完成；本模块不碰正在运行的 dist/。
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { CdsPrebuiltManifest } from './cds-prebuilt.js';
import { parseCdsPrebuiltManifest } from './cds-prebuilt.js';

export interface PrebuiltExecResult { stdout: string; stderr: string; exitCode: number }

/** Durations only. A missing stage was not entered, zero means it finished in under a millisecond. */
export type PrebuiltTimings = Partial<Record<
  'resolveMs' | 'stageMs' | 'removePreviousMs' | 'pullMs' | 'createMs' | 'distCopyMs' | 'webCopyMs' |
  'manifestCopyMs' | 'removeMs' | 'manifestCheckMs' | 'webInputMs' | 'swapMs' | 'cleanupMs', number>>;

export async function timePrebuilt<T>(stages: PrebuiltTimings, key: keyof PrebuiltTimings,
  run: () => Promise<T> | T): Promise<T> {
  const started = performance.now();
  try { return await run(); }
  finally { stages[key] = Math.round(performance.now() - started); }
}

/**
 * `docker create` 的占位命令。产物镜像 `FROM scratch` 无 CMD/ENTRYPOINT，
 * 不传命令会创建失败（"No command specified"）。该命令永不执行（只 create+cp+rm），
 * 取镜像内真实存在的 /manifest.json 作无害占位。
 */
export const DOCKER_CREATE_PLACEHOLDER_CMD = '/manifest.json';

export interface PrebuiltFetchDeps {
  /** 执行一条 docker 命令。 */
  exec: (cmd: string, opts?: { timeout?: number }) => Promise<PrebuiltExecResult>;
  /** Instance-owned container identity persisted across interrupted web extractions. */
  webContainerName?: (create: boolean) => Promise<string | undefined>;
  /** 读取 staged manifest.json 文本（不存在返回 null）。 */
  readManifest: (manifestPath: string) => Promise<string | null>;
  /** 递归删除路径；异步清理必须终态后才可重建 staging。 */
  rmrf: (p: string) => void | Promise<void>;
  /** 递归建目录。 */
  mkdirp: (p: string) => void;
}

export interface PrebuiltFetchOutcome {
  ok: boolean;
  reason?: string;
  /** 解出的后端 dist 目录（成功时）。 */
  distDir?: string;
  /** 解出的前端 web/dist 目录（成功时）。 */
  webDistDir?: string;
  manifest?: CdsPrebuiltManifest;
}

/** 纯函数：staging 根目录下的产物布局（可单测，调用方据此原子替换）。 */
export function prebuiltStagingPaths(stagingRoot: string): { distDir: string; webDistDir: string; manifestPath: string } {
  const root = stagingRoot.replace(/\/+$/g, '');
  return { distDir: `${root}/dist`, webDistDir: `${root}/web-dist`, manifestPath: `${root}/manifest.json` };
}

/** 从 `docker create` 的 stdout 取容器 id（最后一行非空 token，12-64 hex）。非法返回 null。 */
export function parseDockerCreateId(stdout: string | null | undefined): string | null {
  const last = (stdout || '').trim().split('\n').map((s) => s.trim()).filter(Boolean).pop() || '';
  return /^[0-9a-f]{12,64}$/i.test(last) ? last.toLowerCase() : null;
}

// Keep the identity outside the staging directory so a restart can clean up even
// when Docker accepted create but the client never received the container ID.
export async function ownedPrebuiltWebContainer(recordPath: string, create: boolean): Promise<string | undefined> {
  let id: string;
  try {
    id = (await fs.readFile(recordPath, 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (!create) return undefined;
    id = randomUUID();
    try {
      await fs.writeFile(recordPath, id, { flag: 'wx', mode: 0o600 });
    } catch (writeError) {
      if ((writeError as NodeJS.ErrnoException).code !== 'EEXIST') throw writeError;
      id = (await fs.readFile(recordPath, 'utf8')).trim();
    }
  }
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new Error('预构建临时容器标识无效');
  return `cds-prebuilt-web-${id}`;
}

/**
 * 拉取并解出预构建产物到 staging。成功返回 distDir/webDistDir 供调用方原子替换；
 * 任何失败返回 ok:false（调用方回退本机现编）。expectedSha 用于校验 manifest 与目标 commit 一致，
 * 杜绝拉到错 SHA 的镜像。
 */
export async function fetchCdsPrebuilt(
  deps: PrebuiltFetchDeps,
  imageRef: string,
  expectedSha: string,
  stagingRoot: string,
  opts?: { pullTimeoutMs?: number; webOnly?: boolean; timings?: PrebuiltTimings },
): Promise<PrebuiltFetchOutcome> {
  const { distDir, webDistDir, manifestPath } = prebuiltStagingPaths(stagingRoot);
  const pullTimeoutMs = opts?.pullTimeoutMs ?? 120_000;
  const stages = opts?.timings ?? {};
  try {
    await timePrebuilt(stages, 'stageMs', () => deps.rmrf(stagingRoot));
    if (!opts?.webOnly) deps.mkdirp(distDir);
    deps.mkdirp(webDistDir);

    // A Docker timeout must yield to Vite before the maintenance owner's own
    // deadline. This also covers create, both copies and cleanup on web-only runs.
    const webOnly = opts?.webOnly === true;
    const webExec = (command: string, seconds: number) =>
      deps.exec(`timeout -k 2s ${seconds}s ${command}`, { timeout: (seconds + 10) * 1000 });
    const name = await deps.webContainerName?.(webOnly);
    if (webOnly && !name) return { ok: false, reason: '未记录前端预构建临时容器身份' };
    const removeOwned = async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await webExec(`docker rm -f ${name}`, 3);
        if (result.exitCode === 0 || /No such container:/i.test(result.stderr)) return;
      }
      throw new Error(`未确认临时容器 ${name} 已移除，已保留标识供下次清理`);
    };
    if (name) await timePrebuilt(stages, 'removePreviousMs', removeOwned);
    const pull = await timePrebuilt(stages, 'pullMs', () => webOnly ? webExec(`docker pull ${imageRef}`, 5)
      : deps.exec(`docker pull ${imageRef}`, { timeout: pullTimeoutMs }));
    if (pull.exitCode !== 0) return { ok: false, reason: `docker pull 失败: ${(pull.stderr || '').slice(0, 200)}` };

    // FROM scratch has no default command. The placeholder is never started.
    const createCmd = `docker create ${DOCKER_LOG_LIMIT_FLAGS.join(' ')}${webOnly ? ` --name ${name}` : ''} ${imageRef} ${DOCKER_CREATE_PLACEHOLDER_CMD}`;
    let cid: string | null = null;
    try {
      const create = await timePrebuilt(stages, 'createMs', () => webOnly
        ? webExec(createCmd, 5) : deps.exec(createCmd, { timeout: 30_000 }));
      if (create.exitCode !== 0) return { ok: false, reason: `docker create 失败: ${(create.stderr || '').slice(0, 200)}` };
      cid = parseDockerCreateId(create.stdout);
      if (!cid) return { ok: false, reason: 'docker create 未返回有效容器 id' };
      const copy = (source: string, dest: string, seconds: number, fullTimeout: number) => {
        const command = `docker cp ${cid}:${source} ${dest}`;
        return webOnly ? webExec(command, seconds) : deps.exec(command, { timeout: fullTimeout });
      };
      const cpDist = webOnly ? undefined : await timePrebuilt(stages, 'distCopyMs', () => copy('/dist/.', distDir, 0, 60_000));
      const cpWeb = await timePrebuilt(stages, 'webCopyMs', () => copy('/web-dist/.', webDistDir, 12, 60_000));
      if ((cpDist && cpDist.exitCode !== 0) || cpWeb.exitCode !== 0) return { ok: false, reason: 'docker cp 解出产物失败' };
      const cpManifest = await timePrebuilt(stages, 'manifestCopyMs', () => copy('/manifest.json', manifestPath, 3, 15_000));
      if (cpManifest.exitCode !== 0) return { ok: false, reason: 'docker cp 解出清单失败' };
    } finally {
      if (webOnly) await timePrebuilt(stages, 'removeMs', removeOwned);
      else if (cid) await timePrebuilt(stages, 'removeMs', () => deps.exec(`docker rm -f ${cid}`, { timeout: 15_000 }).catch(() => undefined));
    }

    const manifest = await timePrebuilt(stages, 'manifestCheckMs', async () =>
      parseCdsPrebuiltManifest(await deps.readManifest(manifestPath), expectedSha));
    if (!manifest) return { ok: false, reason: 'manifest 校验失败（SHA 不符 / schema 非 1 / 缺失）' };

    return { ok: true, distDir: opts?.webOnly ? undefined : distDir, webDistDir, manifest };
  } catch (e) {
    return { ok: false, reason: `预构建拉取异常: ${(e as Error).message}` };
  }
}
