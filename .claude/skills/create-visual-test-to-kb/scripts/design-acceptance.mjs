// Design acceptance ledger bridge helpers for create-visual-test-to-kb.
// Provides:
//   - Pixel box -> [0, 1] normalized marks clamping for CDS AcceptanceEvidence
//   - Commit consistency checks and CDS question classification
//   - Task resolution (--task-id or --design + --run), task fetch, and lease claim via cdscli.py

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCALE = 1_000_000;
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_PYTHON_CANDIDATES = process.platform === 'win32'
  ? ['python', 'python3']
  : ['python3', 'python'];

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function readNumber(obj, keys) {
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && Number.isFinite(Number(obj[key]))) {
      return Number(obj[key]);
    }
  }
  return NaN;
}

/**
 * Normalize a single pixel bounding box relative to viewport dimensions into [0, 1].
 * Guarantees 0 <= x, y <= 1, w > 0, h > 0, x + w <= 1, y + h <= 1 (CDS parseDesignAnswer invariant).
 * Returns null if viewport is invalid or the box has zero intersection with viewport.
 */
export function normalizeMarkBox(box, viewport) {
  if (!box || !viewport) return null;
  const vw = readNumber(viewport, ['width', 'vw', 'w']);
  const vh = readNumber(viewport, ['height', 'vh', 'h']);
  if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) return null;

  let px;
  let py;
  let pw;
  let ph;
  if (Array.isArray(box) && box.length >= 4) {
    [px, py, pw, ph] = box.map(Number);
  } else {
    px = readNumber(box, ['x', 'left', 'px']);
    py = readNumber(box, ['y', 'top', 'py']);
    pw = readNumber(box, ['w', 'width', 'pw']);
    ph = readNumber(box, ['h', 'height', 'ph']);
  }
  if (![px, py, pw, ph].every(Number.isFinite) || pw <= 0 || ph <= 0) return null;

  const cx1 = clamp(px, 0, vw);
  const cy1 = clamp(py, 0, vh);
  const cx2 = clamp(px + pw, 0, vw);
  const cy2 = clamp(py + ph, 0, vh);
  if (cx2 <= cx1 || cy2 <= cy1) return null;

  const ix1 = clamp(Math.floor((cx1 / vw) * SCALE), 0, SCALE);
  const iy1 = clamp(Math.floor((cy1 / vh) * SCALE), 0, SCALE);
  const ix2 = clamp(Math.ceil((cx2 / vw) * SCALE), 0, SCALE);
  const iy2 = clamp(Math.ceil((cy2 / vh) * SCALE), 0, SCALE);
  let iw = ix2 - ix1;
  let ih = iy2 - iy1;
  if (iw <= 0 || ih <= 0) return null;

  const x = ix1 / SCALE;
  const y = iy1 / SCALE;
  let w = iw / SCALE;
  let h = ih / SCALE;
  while (iw > 0 && x + w > 1) {
    iw -= 1;
    w = iw / SCALE;
  }
  while (ih > 0 && y + h > 1) {
    ih -= 1;
    h = ih / SCALE;
  }
  if (!(w > 0 && h > 0 && x >= 0 && y >= 0 && x + w <= 1 && y + h <= 1)) return null;
  return { x, y, w, h };
}

/**
 * Convert a list of pixel bounding boxes into deduplicated [0, 1] marks.
 */
export function normalizeMarks(boxes, viewport, maxMarks = 32) {
  if (!Array.isArray(boxes) || !viewport) return [];
  const out = [];
  const seen = new Set();
  for (const box of boxes) {
    const norm = normalizeMarkBox(box, viewport);
    if (!norm) continue;
    const key = `${norm.x},${norm.y},${norm.w},${norm.h}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
    if (out.length >= maxMarks) break;
  }
  return out;
}

/**
 * Compare locked task commit with observed deployment commit (exact or >=7-char hex prefix).
 */
export function commitsMatch(expected, actual) {
  const a = String(expected || '').trim().toLowerCase();
  const b = String(actual || '').trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  if (!/^[0-9a-f]{7,64}$/.test(a) || !/^[0-9a-f]{7,64}$/.test(b)) return false;
  return a.startsWith(b) || b.startsWith(a);
}

/**
 * Mirror CDS parseDesignAnswer rules to identify cases managed by CDS program capture.
 */
export function isProgramManagedCase(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.wayId === 'visual' || item.wayId === 'mece') return true;
  if (item.wayId === 'smoke' && item.screenId) return true;
  if (Array.isArray(item.assertions)) {
    return item.assertions.some((a) => (a?.scoring ?? a?.type) === 'image');
  }
  return false;
}

/**
 * Partition locked task cases into skill-answerable vs program-managed buckets.
 */
export function classifyDesignCases(task) {
  const cases = Array.isArray(task?.cases) ? task.cases : [];
  const answerable = [];
  const programManaged = [];
  const byId = {};
  for (const item of cases) {
    if (!item?.caseId) continue;
    byId[item.caseId] = item;
    if (isProgramManagedCase(item)) programManaged.push(item);
    else answerable.push(item);
  }
  return { answerable, programManaged, byId };
}

// Check both the requested link and the page Playwright actually verified (including the raw HTML fallback).
export function verifiedReportId(requestedUrl, openedUrl, explicitId = '') {
  const ids = new Set(explicitId ? [explicitId] : []);
  const start = new URL(requestedUrl);
  for (const href of [requestedUrl, openedUrl]) {
    const url = new URL(href);
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new Error('本地文件仅供预览，请打开 CDS 在线报告后再关联任务。');
    }
    const query = url.searchParams.getAll('report');
    if (query.length > 1 || (query.length && !query[0].trim())) {
      throw new Error('报告链接需要唯一的报告编号，请使用归档回执中的直达链接。');
    }
    if (query.length) ids.add(query[0]);
    const raw = url.pathname.match(/^\/api\/reports\/([^/]+)\/raw\/?$/);
    if (raw) ids.add(decodeURIComponent(raw[1]));
    if (url.origin !== start.origin || (!query.length && !raw && url.pathname !== start.pathname)) {
      throw new Error('跳转后无法核对原报告，请用 CDS 归档回执中的直达链接。');
    }
  }
  if (!ids.size) throw new Error('无法识别报告编号，请用直达链接或补充 --report-id。');
  if (ids.size !== 1) throw new Error('打开的报告与指定的编号不一致，请核对本轮归档回执。');
  return [...ids][0];
}

/**
 * Locate cdscli.py relative to the skill directory without hardcoding checkout paths.
 */
export function resolveCdsCliPath(explicitPath = '') {
  const candidates = [
    explicitPath,
    process.env.CDS_CLI_PATH,
    path.resolve(THIS_DIR, '../../cds/cli/cdscli.py'),
    path.resolve(THIS_DIR, '../../../../.agents/skills/cds/cli/cdscli.py'),
    path.resolve(process.cwd(), '.claude/skills/cds/cli/cdscli.py'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('Cannot find cdscli.py; pass --cds-cli <path> or set CDS_CLI_PATH.');
}

function defaultCdsCliRunner(cliArgs, opts = {}) {
  const cliPath = resolveCdsCliPath(opts.cdsCli);
  const pyBins = [opts.pythonBin, process.env.CDS_PYTHON, process.env.PYTHON, ...REPO_PYTHON_CANDIDATES].filter(Boolean);
  let lastError;
  for (const py of pyBins) {
    try {
      const stdout = execFileSync(py, [cliPath, ...cliArgs], {
        cwd: opts.cwd || process.cwd(),
        env: opts.env || process.env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return parseCdsCliJson(stdout, cliArgs);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        lastError = error;
        continue;
      }
      const stderr = String(error?.stderr || '').trim();
      const stdout = String(error?.stdout || '').trim();
      const detail = parseCdsCliError(stdout) || stderr || stdout || error.message;
      throw new Error(`cdscli ${cliArgs.join(' ')} failed: ${detail}`);
    }
  }
  throw new Error(`Python interpreter not found for cdscli.py: ${lastError?.message || 'no python3/python'}`);
}

function parseCdsCliError(raw) {
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const err = parsed.error || parsed.message;
      if (err) return typeof err === 'string' ? err : JSON.stringify(err);
    }
  } catch {
    return '';
  }
  return '';
}

function parseCdsCliJson(stdout, cliArgs) {
  const text = String(stdout || '').trim();
  if (!text) throw new Error(`cdscli ${cliArgs.join(' ')} returned empty output`);
  let payload;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    throw new Error(`cdscli ${cliArgs.join(' ')} returned invalid JSON: ${error.message}`);
  }
  if (payload && payload.ok === false) {
    throw new Error(`cdscli ${cliArgs.join(' ')} returned error: ${payload.error || JSON.stringify(payload)}`);
  }
  return payload?.data !== undefined ? payload.data : payload;
}

/**
 * Resolve --task-id or --design (+ optional --run), verify commit consistency, and claim lease.
 */
export function prepareDesignTask(opts = {}) {
  const runner = typeof opts.runner === 'function' ? opts.runner : defaultCdsCliRunner;
  let taskId = String(opts.taskId || '').trim();
  const designId = String(opts.designId || '').trim();
  const runId = String(opts.runId || '').trim();
  let resolvedRun = null;

  if (!taskId && !designId) throw new Error('Either taskId or designId is required to bind a design acceptance task.');
  function loadRun(design) {
    const args = ['design', 'result', design];
    if (runId) args.push('--run', runId);
    const run = runner(args, opts)?.run;
    if (!run?.taskId || (runId && run.id !== runId)) throw new Error('Design run has no matching locked task.');
    return run;
  }
  if (designId) {
    resolvedRun = loadRun(designId);
    if (taskId && taskId !== resolvedRun.taskId) throw new Error('Task mismatch for this design run.');
    taskId = resolvedRun.taskId;
  }
  const getData = runner(['acceptance', 'get', taskId], opts);
  let task = getData?.task || getData;
  if (task?.id !== taskId) throw new Error('Failed to verify requested AcceptanceTask.');
  if (opts.projectId && task.projectId !== opts.projectId) throw new Error('Project mismatch for this task.');
  if (designId && task.designId !== designId) throw new Error('Design mismatch for this task.');
  if (runId && !designId) {
    if (!task.designId) throw new Error('Standalone task cannot be linked to a design run.');
    resolvedRun = loadRun(task.designId);
  }
  if (resolvedRun && (resolvedRun.taskId !== taskId || (resolvedRun.version != null && resolvedRun.version !== task.version)))
    throw new Error('Task or version mismatch for this design run.');

  const expectedCommit = String(opts.commit || '').trim();
  if (expectedCommit && !commitsMatch(expectedCommit, task.commit)) {
    throw new Error(
      `Commit mismatch for ${taskId}: observed ${expectedCommit} does not match locked task commit ${task.commit}.`,
    );
  }
  if (resolvedRun && !commitsMatch(resolvedRun.commit, task.commit)) {
    throw new Error(
      `Run commit mismatch for ${taskId}: run commit ${resolvedRun.commit} does not match task commit ${task.commit}.`,
    );
  }

  const shouldClaim = opts.claim !== false && task.status !== 'completed' && task.status !== 'cancelled';
  let leaseStored = false;
  if (shouldClaim) {
    const agent = String(opts.agent || 'create-visual-test-to-kb').trim() || 'create-visual-test-to-kb';
    const claimData = runner(['acceptance', 'claim', taskId, '--agent', agent], opts);
    if (claimData?.task) task = claimData.task;
    leaseStored = Boolean(claimData?.leaseStored);
  }

  const classified = classifyDesignCases(task);
  return {
    taskId: task.id,
    projectId: task.projectId || '',
    designId: task.designId || designId || '',
    runId: resolvedRun?.id || runId || '',
    version: task.version ?? null,
    commit: task.commit || '',
    previewUrl: resolvedRun?.previewUrl || '',
    status: task.status || '',
    leaseStored,
    task,
    answerableCases: classified.answerable,
    programCases: classified.programManaged,
  };
}

function parseCliFlag(argv, name, fallback = '') {
  const idx = argv.indexOf(`--${name}`);
  if (idx < 0) return fallback;
  const val = argv[idx + 1];
  return val && !val.startsWith('--') ? val : true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  if (sub === 'prepare') {
    const out = prepareDesignTask({
      taskId: parseCliFlag(argv, 'task-id', ''),
      projectId: parseCliFlag(argv, 'project', process.env.CDS_PROJECT_ID ?? ''),
      designId: parseCliFlag(argv, 'design', ''),
      runId: parseCliFlag(argv, 'run', ''),
      commit: parseCliFlag(argv, 'commit', ''),
      agent: parseCliFlag(argv, 'agent', 'create-visual-test-to-kb'),
      claim: !argv.includes('--no-claim'),
      cdsCli: parseCliFlag(argv, 'cds-cli', ''),
    });
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.error('Usage: node design-acceptance.mjs prepare (--task-id <id> | --design <DSN-*> [--run <RUN-*>]) [--project <id>] [--commit <sha>] [--agent <name>] [--no-claim] [--cds-cli <path>]');
    process.exit(1);
  }
}
