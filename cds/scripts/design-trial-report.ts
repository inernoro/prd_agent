import { mkdir, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ProgramCapture } from '../src/services/design-acceptance-browser.js';
import { designVisualStandard } from '../src/shared/design-visual.js';
import { designSmokeFailures, designSmokeLimits } from '../src/shared/design-workspace.js';

// Only the process which created the directory may use it for this run.
export async function reserveTrialDirectory(requested?: string) {
  if (!requested) return mkdtemp(path.join(os.tmpdir(), 'cds-design-trial-'));
  const dir = path.resolve(requested);
  await mkdir(path.dirname(dir), { recursive: true });
  try {
    await mkdir(dir, { mode: 0o700 });
    return dir;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return mkdtemp(path.join(dir, 'run-'));
  }
}

export function trialScreenResult(capture: Pick<ProgramCapture, 'checks' | 'layoutIssues' | 'smokeFailure' | 'readyMs'>) {
  const { checks, layoutIssues, smokeFailure, readyMs } = capture;
  const failures = [...(layoutIssues ?? [])];
  if (smokeFailure) failures.push(designSmokeFailures[smokeFailure]);
  const pending: string[] = [];
  for (const [id, name] of designVisualStandard) {
    const check = checks[id];
    if (check?.status === 'failed') failures.push(`${id} ${name} · ${check.evidence}`);
    else if (check?.status !== 'passed') pending.push(id);
  }
  const notes = [...failures];
  if (pending.length) notes.push('待核对 ' + pending.join('、'));
  if (readyMs && readyMs > designSmokeLimits.browser) notes.push(`打开用了 ${(readyMs / 1000).toFixed(1)} 秒，本机仅供参考`);
  return { ok: !failures.length, pending, note: notes.join('。') || '程序检查通过' };
}
