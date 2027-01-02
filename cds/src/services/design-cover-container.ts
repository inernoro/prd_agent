import { randomUUID } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { promisify } from 'node:util';
import { gunzipSync, gzip } from 'node:zlib';
import type { IShellExecutor } from '../types.js';
import { renderBoardReviewDocumentHtml, type DesignBoardEntry } from '../shared/design-board.js';
import { designHandoffBatchSize, settleDesignHandoff, type DesignHandoffCaseResult } from '../shared/design-handoff.js';
import type { DesignCoverCapture, DesignReferenceCapture } from './design-framework-browser.js';
import type { DesignHandoffExecutor } from './design-handoff-browser.js';
import { fingerprintInstalledDesignBuild, type DesignAcceptanceCapture, type DesignCaptureOutcome, type EncodedCapture,
  type InstalledDesignCaptureBatch, type InstalledDesignCaptureJob, type InstalledDesignCaptureReply, type InstalledDesignCaptureRequest,
  type ProgramCapture, type ProgramCaptureInput } from './design-acceptance-browser.js';
import { captureCodeDigest, type DesignCaptureCache } from './design-capture-cache.js';
import { designDigest } from './design-package.js';
import { rejectPlanning } from './engineering-planning-input.js';
import { shellQuoteArg } from './secure-database-cli.js';

type Shell = Pick<IShellExecutor, 'exec'>;
type Image = () => Promise<string | undefined>;

/* Chromium spreads one page over several processes. On 2026-12-05 the main site, with one core per container, measured
 * seven to ten seconds for pages that open in under one second on a laptop. Timed checks get the cores of an ordinary laptop and run alone.
 * Untimed groups run side by side, so they take fewer and give way to deployments when the host is busy. */
const timedCpu = { cores: 4, shares: 1024 };
const groupCpu = { cores: 2, shares: 512 };

async function findCachedDesignBrowserImage(shell: Shell, exactImage: string): Promise<string | undefined> {
  const repo = exactImage.split(':')[0];
  if (!repo || !/^[A-Za-z0-9._/-]+$/.test(repo)) return undefined;
  const listed = await shell.exec(
    `docker images --format '{{.Repository}}:{{.Tag}}' ${shellQuoteArg(repo)}`,
    { timeout: 5000 },
  ).catch(() => undefined);
  if (!listed || listed.exitCode !== 0) return undefined;
  const refs = listed.stdout
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(ref => ref && ref.startsWith(repo + ':') && !ref.endsWith(':<none>'));
  // Exact image is already cached locally — do not downgrade on transient non-image create errors.
  if (refs.includes(exactImage)) return undefined;
  return refs.find(ref => /:sha-[0-9a-f]{40}$/.test(ref))
    ?? refs.find(ref => /:layers-[0-9a-f]{40}$/.test(ref));
}

async function runDesignBrowserContainer(
  shell: Shell,
  resolveImage: Image,
  input: object,
  timeout: number,
  cpu = { cores: 1, shares: 1024 },
  options: { fallbackCachedImage?: boolean } = {},
): Promise<{
  output?: string;
  unavailable?: boolean;
}> {
  const name = 'cds-design-cover-' + randomUUID();
  const startedAt = Date.now();
  let stage: 'image' | 'create' | 'run' = 'image';
  const incomplete = (reason: string, exitCode?: number) => {
    // Shell output may include untrusted prototype content. Report the stage and fixed codes only.
    console.warn('[design-browser] request failed', { stage, reason, exitCode, elapsedMs: Date.now() - startedAt });
    return { unavailable: stage !== 'run' || reason === 'capacity' || reason === 'unavailable' };
  };
  let createdId: string | undefined;
  try {
    const image = await resolveImage();
    if (!image) return incomplete('unavailable');
    stage = 'create';
    const buildCreateCommand = (targetImage: string, pullPolicy: 'missing' | 'never') => [
      `docker create --rm --interactive --init --pull=${pullPolicy}`,
      '--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges:true',
      // PID quotas count Chromium threads, including the raster and font workers.
      '--user=1000:1000 --pids-limit=256 --memory=768m --memory-swap=768m',
      // Docker refuses a limit above the number of cores on the host.
      `--cpus=${Math.min(cpu.cores, availableParallelism())} --cpu-shares=${cpu.shares}`,
      '--tmpfs /tmp:rw,noexec,nosuid,nodev,size=160m,mode=1777 --log-driver=none',
      '--name', name, shellQuoteArg(targetImage),
    ].join(' ');
    let created: { stdout: string; stderr: string; exitCode: number } | undefined;
    let createError: unknown;
    try {
      created = await shell.exec(buildCreateCommand(image, 'missing'), { timeout: 120_000 });
    } catch (error) {
      createError = error;
    }
    let id = created?.stdout.trim() ?? '';
    const exactCreateFailed = createError !== undefined || !created || created.exitCode !== 0 || !/^[0-9a-f]{64}$/.test(id);
    if (exactCreateFailed && options.fallbackCachedImage) {
      const cached = await findCachedDesignBrowserImage(shell, image);
      if (cached) {
        console.warn('[design-browser] exact image unavailable, falling back to cached image', {
          exactTag: image.split(':').at(-1),
          cachedTag: cached.split(':').at(-1),
        });
        created = await shell.exec(buildCreateCommand(cached, 'never'), { timeout: 30_000 });
        createError = undefined;
        id = created.stdout.trim();
      }
    }
    if (createError !== undefined) throw createError;
    if (!created || created.exitCode !== 0 || !/^[0-9a-f]{64}$/.test(id)) return incomplete('container-create', created?.exitCode);
    createdId = id;
    stage = 'run';
    const result = await shell.exec('docker start --attach --interactive ' + id, { timeout, stdin: JSON.stringify(input) + '\n' });
    const output = result.stdout.trim();
    return result.exitCode === 0 && output ? { output } : incomplete('container-result', result.exitCode);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return incomplete(code === 'deadline' || code === 'capacity' || code === 'unavailable' ? code : 'execution');
  } finally {
    if (stage !== 'image') {
      await shell.exec('docker rm -f ' + (createdId ?? name), { timeout: 5000,
        ...(createdId ? { executionPurpose: 'temporary-cleanup' } : {}) }).catch(() => {});
    }
  }
}

export function createDesignCoverContainer(shell: Shell, resolveImage: Image): DesignCoverCapture {
  return async (prototype, target) => {
    const { output } = await runDesignBrowserContainer(
      shell, resolveImage, { prototype: prototype.toString('base64'), target }, 40_000, undefined, { fallbackCachedImage: true },
    );
    if (!output || output.length > 6 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(output)) return undefined;
    return Buffer.from(output, 'base64');
  };
}

const MAX_BOARD_SNAPSHOT_HTML_BYTES = 64 * 1024 * 1024;
const MAX_BOARD_SNAPSHOT_STDOUT_CHARS = 10 * 1024 * 1024 - 64 * 1024;
const MAX_BOARD_SNAPSHOT_BINARY_BYTES = 32 * 1024 * 1024;

export function createDesignBoardSnapshotContainer(shell: Shell, resolveImage: Image) {
  return async (
    board: DesignBoardEntry,
    options: { format: 'png' | 'pdf'; background: 'dots' | 'solid'; frameSelector?: string; coverMode?: boolean },
  ): Promise<Buffer | null> => {
    const rendered = renderBoardReviewDocumentHtml(board, options);
    const htmlBuf = Buffer.from(rendered.html, 'utf8');
    if (htmlBuf.length > MAX_BOARD_SNAPSHOT_HTML_BYTES) return null;
    const htmlGzip = (await compress(htmlBuf)).toString('base64');
    if (htmlGzip.length > 6 * 1024 * 1024) return null;
    const { output } = await runDesignBrowserContainer(
      shell,
      resolveImage,
      {
        kind: 'board-snapshot',
        htmlGzip,
        width: rendered.width,
        height: rendered.height,
        format: options.format,
      },
      50_000,
      groupCpu,
      { fallbackCachedImage: true },
    );
    if (!output || output.length > MAX_BOARD_SNAPSHOT_STDOUT_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(output)) {
      return null;
    }
    const rawBuf = Buffer.from(output, 'base64');
    if (rawBuf.length >= 2 && rawBuf[0] === 0x1f && rawBuf[1] === 0x8b) {
      try {
        return gunzipSync(rawBuf, { maxOutputLength: MAX_BOARD_SNAPSHOT_BINARY_BYTES });
      } catch {
        return null;
      }
    }
    return rawBuf.length <= MAX_BOARD_SNAPSHOT_BINARY_BYTES ? rawBuf : null;
  };
}

export function createDesignHandoffContainer(shell: Shell, resolveImage: Image): DesignHandoffExecutor {
  return async ({ prototype, screens, cases }) => {
    const source = prototype.toString('base64');
    // Each sandbox has its own deadline. A slow batch must not exhaust the time for the remaining scenes.
    const run = async (list: typeof cases, batchSize: number) => {
      const results: DesignHandoffCaseResult[] = [];
      for (let offset = 0; offset < list.length; offset += batchSize) {
        const batch = list.slice(offset, offset + batchSize);
        const involved = new Set(batch.map(test => test.screenId));
        const { output, unavailable } = await runDesignBrowserContainer(shell, resolveImage, {
          prototype: source, cases: batch, screens: screens.filter(screen => involved.has(screen.id)),
        }, 75_000, timedCpu, { fallbackCachedImage: true });
        if (unavailable) break;
        if (!output || output.length > 32_000) continue;
        try {
          const rows: unknown = JSON.parse(output);
          const ids = new Set(batch.map(test => test.id));
          if (Array.isArray(rows)) results.push(...rows.filter(row => ids.has(row?.caseId)));
        } catch { /* Invalid output leaves this batch unverified without discarding the other batches. */ }
      }
      return results;
    };
    const results = await run(cases, designHandoffBatchSize);
    const failed = results.filter(row => row.status === 'failed');
    const again = failed.length ? await run(cases.filter(test => failed.some(row => row.caseId === test.id)), 2) : [];
    const settled = settleDesignHandoff(results, again);
    return settled.length ? settled : undefined;
  };
}

export function createDesignReferenceContainer(shell: Shell, resolveImage: Image): DesignReferenceCapture {
  return async function* (prototype, targets, retry = false) {
    const source = prototype.toString('base64');
    const readBatch = async (references: typeof targets): Promise<{ images?: unknown[]; unavailable?: boolean }> => {
      const singleTimeout = retry ? 60_000 : 40_000;
      const { output, unavailable } = await runDesignBrowserContainer(shell, resolveImage, { prototype: source, references, retry },
        references.length === 1 ? singleTimeout : 70_000, undefined, { fallbackCachedImage: true });
      if (!output || output.length > 8 * 1024 * 1024) return { unavailable };
      try {
        const images: unknown = JSON.parse(output);
        return Array.isArray(images) && images.length === references.length ? { images } : {};
      } catch { return {}; }
    };
    // Small partial batches get a fresh browser for each missing screenshot on retry.
    const standardBatchSize = 4;
    let batchSize = retry && targets.length <= standardBatchSize ? 1 : standardBatchSize;
    let consecutiveFailures = 0;
    for (let offset = 0; offset < targets.length;) {
      const references = targets.slice(offset, offset + batchSize);
      const { images, unavailable } = await readBatch(references);
      if (unavailable) return;
      if (!images) {
        if (++consecutiveFailures === 3) return;
        if (references.length === 1) offset++;
        else batchSize = 1;
        continue;
      }
      consecutiveFailures = 0;
      for (const [index, target] of references.entries()) {
        const image: unknown = images[index];
        if (typeof image === 'string' && image.length <= 2 * 1024 * 1024 && /^[A-Za-z0-9+/]+={0,2}$/.test(image)) {
          yield { ...target, bytes: Buffer.from(image, 'base64') };
        }
      }
      offset += references.length;
    }
  };
}

const captureFailureStatus = {
  design_capture_build_mismatch: 409, design_capture_commit_changed: 409,
  design_capture_missing_fixture: 422, design_capture_invalid_scene: 422, design_capture_binding_mismatch: 422,
  design_capture_reference_unavailable: 422, design_capture_reference_timeout: 422, design_capture_implementation_unavailable: 422,
  design_capture_incomplete: 422, design_capture_smoke_content: 422, design_capture_smoke_script: 422,
} as const;

const compress = promisify(gzip);
const inputLimit = 8 * 1024 * 1024;
// All operations share one command pool with a 16 MiB input budget. Three batches must leave room for deployments.
const batchInputLimit = 3 * 1024 * 1024;
const batchSize = 6;
const batchLanes = 3;
const captureBudgetMs = 30_000;
// The last screen of a group may start just before the budget ends and still needs its full time.
const lastCaptureMs = 90_000;
const captureUnavailable = () => rejectPlanning(503, 'design_capture_unavailable', '隔离取证浏览器暂不可用，请确认同提交渲染产物并重试。');

function readEncodedCapture(value: EncodedCapture | undefined): ProgramCapture {
  if (!value || !/^[0-9a-f]{64}$/.test(value.fixtureDigest)) return captureUnavailable();
  const { reference, implementation, checks, rules, fixtureDigest, readyMs, pixelDifference, layoutIssues, comparisons, played, smokeFailure } = value;
  const validImage = (image: unknown): image is string => typeof image === 'string' && image.length <= 2 * 1024 * 1024
    && /^[A-Za-z0-9+/]+={0,2}$/.test(image);
  if (!validImage(reference) || !validImage(implementation) || !checks || !rules) return captureUnavailable();
  const validDifferences = Object.fromEntries((['last', 'production'] as const).flatMap(source => {
    const percent = comparisons?.[source];
    return typeof percent === 'number' && percent >= 0 && percent <= 100 ? [[source, percent]] : [];
  }));
  return { reference: Buffer.from(reference, 'base64'), implementation: Buffer.from(implementation, 'base64'), checks, rules, fixtureDigest,
    ...(typeof readyMs === 'number' && Number.isFinite(readyMs) && readyMs >= 0 ? { readyMs } : {}),
    ...(smokeFailure === 'script' || smokeFailure === 'content' ? { smokeFailure } : {}),
    ...(typeof pixelDifference === 'number' && pixelDifference >= 0 && pixelDifference <= 100 ? { pixelDifference } : {}),
    ...(Array.isArray(layoutIssues) && layoutIssues.every(issue => typeof issue === 'string') ? { layoutIssues } : {}),
    comparisons: validDifferences, ...(played && validImage(played.image) ? { played } : {}) };
}

function readCaptureReply(reply: InstalledDesignCaptureReply | undefined): EncodedCapture {
  if (reply?.ok === false && Object.hasOwn(captureFailureStatus, reply.code)
    && typeof reply.message === 'string' && reply.message.length <= 250) {
    return rejectPlanning(captureFailureStatus[reply.code as keyof typeof captureFailureStatus], reply.code, reply.message);
  }
  return reply?.ok === true && reply.result ? reply.result : captureUnavailable();
}

export function createDesignAcceptanceContainer(shell: Shell, resolveImage: Image, webDist: string, cache?: DesignCaptureCache): DesignAcceptanceCapture {
  const fingerprint = async (commit: string) => await fingerprintInstalledDesignBuild(webDist, commit).catch(() => undefined)
    ?? rejectPlanning(409, 'design_capture_commit_changed', '无法核对当前已部署前端产物，请确认正式构建后重试。');
  const requireInstalled = ({ preview }: ProgramCaptureInput) => {
    if (preview) rejectPlanning(409, 'design_capture_preview_build_unavailable', '当前隔离浏览器支持对主用 CDS 已部署构建取证。');
  };
  const pickVersion = ({ createdAt, delivery }: ProgramCaptureInput['version']) =>
    ({ createdAt, delivery: delivery && { files: delivery.files.map(({ path }) => ({ path })) } });
  const pickJob = ({ screen, theme, rules, comparisonImages, programCase, measureSmoke }: ProgramCaptureInput): InstalledDesignCaptureJob => ({
    screen, theme, rules, ...(comparisonImages ? { comparisonImages } : {}), ...(programCase ? { programCase } : {}), ...(measureSmoke ? { measureSmoke } : {}),
  });

  /* The same prototype, page files and scene always render the same evidence. The commit is not part of the key:
   * an update that leaves the frontend untouched keeps these images. Timed smoke checks and rechecks always render again. */
  const cacheKey = async (input: ProgramCaptureInput, buildDigest: string) => {
    if (!cache || input.fresh || input.measureSmoke) return undefined;
    const code = await captureCodeDigest();
    return code && designDigest(JSON.stringify([code, buildDigest, designDigest(input.prototype), input.projectId, pickVersion(input.version),
      { ...pickJob(input), comparisonImages: input.comparisonImages?.map(({ source, png, fixtureDigest }) => [source, designDigest(png), fixtureDigest]) }]));
  };
  const recall = async (key: string | undefined): Promise<ProgramCapture | undefined> => {
    const saved = key && await cache!.read(key);
    if (!saved) return undefined;
    try { return { ...readEncodedCapture(saved.result as EncodedCapture), takenAt: saved.takenAt }; } catch { return undefined; }
  };
  const keep = async (key: string | undefined, result: EncodedCapture) => {
    // A failed page load can be a busy host. Only complete results describe the page itself.
    if (key && !result.smokeFailure && (!result.played || result.played.result.status === 'passed')) await cache!.write(key, result);
  };

  const single = async (input: ProgramCaptureInput, buildDigest: string): Promise<ProgramCapture> => {
    const key = await cacheKey(input, buildDigest);
    const saved = await recall(key);
    if (saved) return saved;
    const request: InstalledDesignCaptureRequest = { ...pickJob(input), kind: 'installed-acceptance', prototype: input.prototype.toString('base64'), buildDigest,
      commit: input.commit, projectId: input.projectId, version: pickVersion(input.version) };
    const trimmed = JSON.stringify(request).length > inputLimit;
    if (trimmed) delete request.comparisonImages;
    const { output } = await runDesignBrowserContainer(shell, resolveImage, request, lastCaptureMs, input.measureSmoke ? timedCpu : groupCpu);
    if (!output || output.length > inputLimit) return captureUnavailable();
    let reply: InstalledDesignCaptureReply;
    try { reply = JSON.parse(output); } catch { return captureUnavailable(); }
    const result = readCaptureReply(reply);
    const value = readEncodedCapture(result);
    if (!trimmed) await keep(key, result);
    return value;
  };

  let activeBatches = 0;
  const waitingBatches: Array<() => void> = [];
  const inLane = async (work: () => Promise<void>) => {
    while (activeBatches >= batchLanes) await new Promise<void>(resolve => { waitingBatches.push(resolve); });
    activeBatches++;
    try { await work(); } finally { activeBatches--; waitingBatches.shift()?.(); }
  };

  const capture: DesignAcceptanceCapture = async input => {
    requireInstalled(input);
    return single(input, await fingerprint(input.commit));
  };

  const batch = async (inputs: readonly ProgramCaptureInput[]) => {
    const outcomes: Array<DesignCaptureOutcome | undefined> = inputs.map(() => undefined);
    const first = inputs[0];
    if (!first) return outcomes;
    inputs.forEach(requireInstalled);
    // One batch shares one prototype, so a run never sends the same two megabytes for every screen.
    const prototypeDigest = designDigest(first.prototype);
    if (inputs.some(input => input.commit !== first.commit || input.projectId !== first.projectId || designDigest(input.prototype) !== prototypeDigest)) {
      throw new Error('A capture batch must use one prototype and commit');
    }
    const buildDigest = await fingerprint(first.commit);
    const shared = { prototypeGzip: (await compress(first.prototype)).toString('base64'), buildDigest, commit: first.commit, projectId: first.projectId, version: pickVersion(first.version) };
    const keys = await Promise.all(inputs.map(input => cacheKey(input, buildDigest)));
    const waiting: number[] = [];
    for (const index of inputs.keys()) {
      const saved = await recall(keys[index]);
      if (saved) outcomes[index] = { value: saved }; else waiting.push(index);
    }
    const render = async (group: number[]) => {
      const request: InstalledDesignCaptureBatch = { ...shared, kind: 'installed-acceptance-batch',
        jobs: group.map(index => pickJob(inputs[index])), budgetMs: group.length * captureBudgetMs };
      const { output } = await runDesignBrowserContainer(shell, resolveImage, request, request.budgetMs + lastCaptureMs,
        inputs[group[0]].measureSmoke ? timedCpu : groupCpu);
      if (!output || output.length > inputLimit) return;
      let replies: unknown;
      try { replies = JSON.parse(output); } catch { return; }
      if (!Array.isArray(replies) || replies.length !== group.length) return;
      for (const [at, index] of group.entries()) {
        if (!replies[at]) continue;
        try {
          const result = readCaptureReply(replies[at]);
          outcomes[index] = { value: readEncodedCapture(result) };
          await keep(keys[index], result);
        } catch (error) { outcomes[index] = { error }; }
      }
    };
    const room = batchInputLimit - shared.prototypeGzip.length - 64 * 1024;
    const split = (indexes: number[]) => {
      const groups: number[][] = [];
      let size = 0;
      for (const index of indexes) {
        const bytes = JSON.stringify(pickJob(inputs[index])).length;
        if (bytes > room) continue; // The single capture can drop optional comparison images.
        if (!groups.length || groups.at(-1)!.length === batchSize || size + bytes > room) { groups.push([]); size = 0; }
        groups.at(-1)!.push(index);
        size += bytes;
      }
      return groups;
    };
    // Screens left over when a batch ran out of time or its browser stopped get one more batch.
    for (let attempt = 0; attempt < 2; attempt++) {
      const left = waiting.filter(index => !outcomes[index]);
      if (!left.length || attempt && left.length === waiting.length) break;
      // A timed check must not compete with other captures from the same run.
      for (const group of split(left.filter(index => inputs[index].measureSmoke))) await inLane(() => render(group));
      await Promise.all(split(left.filter(index => !inputs[index].measureSmoke)).map(group => inLane(() => render(group))));
    }
    return outcomes;
  };
  return Object.assign(capture, { smokeEnvironment: 'isolated' as const, batch });
}
