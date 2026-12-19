import { mkdir, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ProgramCapture } from '../src/services/design-acceptance-browser.js';
import type { TrialReport, TrialRow } from './design-trial-scope.js';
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
  const issues = failures.map(item => 'layout:' + item);
  if (smokeFailure) {
    failures.push(designSmokeFailures[smokeFailure]);
    issues.push('smoke:' + smokeFailure);
  }
  const pending: string[] = [];
  for (const [id, name] of designVisualStandard) {
    const check = checks[id];
    if (check?.status === 'failed') {
      issues.push(id);
      failures.push(`${id} ${name} · ${check.evidence}`);
    } else if (check?.status !== 'passed') pending.push(id);
  }
  const notes = failures.map(message => message.replace(/。$/, ''));
  if (pending.length) notes.push('待核对 ' + pending.join('、'));
  if (readyMs && readyMs > designSmokeLimits.browser) notes.push(`打开用了 ${(readyMs / 1000).toFixed(1)} 秒，本机仅供参考`);
  return { ok: !failures.length, issues, pending, note: notes.join('。') || '程序检查通过' };
}

export function trialSummary(report: TrialReport) {
  const { scope, total, available, failed, pending, seconds, rows } = report;
  const label = { all: '完整试查', only: '指定范围', retry: '复查上轮未通过项' }[scope];
  const groups = designVisualStandard.flatMap(([id, name]) => {
    const count = new Set(rows.filter(row => row.issues.includes(id)).map(row => row.screenId)).size;
    return count > 1 ? [`${id} ${name}涉及 ${count} 个画面`] : [];
  });
  return [`${label} ${total}/${available} 项，本轮未查 ${available - total} 项，程序未通过 ${failed} 项，含待核对规则的画面 ${pending} 组，用时 ${seconds.toFixed(1)} 秒`,
    ...(groups.length ? ['跨屏同项，先检查共用布局和组件', ...groups] : [])].join('。');
}

export function trialComparison(row: TrialRow, previous?: TrialRow) {
  if (!previous) return '';
  if (row.issues.includes('fixture')) return '演示数据变化，无法比较';
  if (!previous.fixtureDigest || !row.fixtureDigest) return '至少一轮未完成取证，无法确认是否复现';
  if (row.fixtureDigest !== previous.fixtureDigest) return '演示数据变化，无法比较';
  if (row.ok) return '上轮问题本次未复现，保留原记录';
  const repeated = row.issues.filter(issue => previous.issues.includes(issue));
  if (!repeated.length) return '与上轮失败项不同，请分别核对';
  if (repeated.includes('incomplete')) return '两轮均未跑完';
  if (row.kind === '场景') return '两轮均出现在同一步';
  const rules = repeated.filter(issue => issue.startsWith('V-'));
  return rules.length ? '两轮均出现 ' + rules.join('、') : '两轮均出现同一项问题';
}

const text = (value: string) => value.replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]!);
export function trialHtml(report: TrialReport, previousPath?: string) {
  const { inputs, rows } = report;
  const link = previousPath && !path.isAbsolute(previousPath) ? './' + previousPath.split(path.sep).map(encodeURIComponent).join('/') : '';
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>本机试查</title>
<style>body{font:14px/1.6 system-ui;margin:24px;color:#312b26;background:#f8f6f3;overflow-wrap:anywhere}h1{font-size:20px}
section{margin:24px 0;border-top:1px solid #dcd6cf}figure{display:inline-block;width:48%;margin:0 1% 0 0}h2{font-size:16px}img{width:100%;border:1px solid #dcd6cf}
.bad{color:#a2311b}summary{cursor:pointer}summary,figcaption{color:#665d54}@media(max-width:640px){body{margin:12px}figure{width:99%}}</style>
<h1>${text(report.title)}</h1>${link ? `<a href="${link}">查看上轮报告</a>` : ''}<p>${text(trialSummary(report))}。本机试查仅供排查，正式验收以部署后取证为准。</p>
<details><summary>查看试查依据</summary>项目 ${text(inputs.project)} · ${text(report.startedAt)}<br>
${inputs.revision ? '工作区提交 ' + text(inputs.revision) : '复用本机构建或无法核对提交'}<br>
构建摘要 ${inputs.build}<br>清单摘要 ${inputs.manifest}<br>原型摘要 ${inputs.prototype}
${report.previous ? '<br>上轮 result.json 摘要 ' + text(report.previous) : ''}</details>
${rows.map(row => `<section><h2 class="${row.ok ? '' : 'bad'}">${text(row.kind)} ${text(row.id)} ${text(row.name)}${row.difference === undefined ? '' : ` · 差 ${row.difference.toFixed(1)}%`}</h2>
${row.comparison ? '<strong>' + text(row.comparison) + '</strong>' : ''}<p>${text(row.note)}</p>${
  row.images?.map((image, index) => `<figure><figcaption>${index ? '当前代码' : '设计原型'}</figcaption><a href="${encodeURIComponent(image)}"><img loading="lazy" alt="${index ? '当前代码' : '设计原型'}" src="${encodeURIComponent(image)}"></a></figure>`).join('') ?? ''}</section>`).join('\n')}</html>`;
}
