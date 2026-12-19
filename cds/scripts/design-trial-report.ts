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

function trialHeadings(report: TrialReport) {
  const { scope, total, available, failed, pending, seconds, rows } = report;
  const label = { all: '完整试查', only: '指定范围', retry: '复查上轮未通过项' }[scope];
  const groups = designVisualStandard.flatMap(([id, name]) => {
    const count = new Set(rows.filter(row => row.issues.includes(id)).map(row => row.screenId)).size;
    return count > 1 ? [`${id} ${name}涉及 ${count} 个画面`] : [];
  });
  return [`${label} ${total}/${available} 项，本轮未查 ${available - total} 项，程序未通过 ${failed} 项，含待核对规则的画面 ${pending} 组，用时 ${seconds.toFixed(1)} 秒`,
    ...(groups.length ? ['跨屏同项，先检查共用布局和组件', ...groups] : [])];
}

export function trialSummary(report: TrialReport) {
  return trialHeadings(report).join('。');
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
// Only link files selected locally by the caller. Do not use paths from the previous report.
function relativeLink(file?: string) {
  return file && !path.isAbsolute(file) ? './' + file.split(path.sep).map(encodeURIComponent).join('/') : '';
}

export function trialHtml(report: TrialReport, previousPath?: string, previousHtml?: string) {
  const { inputs, rows } = report;
  const data = relativeLink(previousPath), earlier = relativeLink(previousHtml);
  const [scope, ...tips] = trialHeadings(report);
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>本机试查</title>
<style>
*{box-sizing:border-box}body{font:14px/1.6 system-ui;margin:24px auto;padding:0 24px;max-width:1440px;color:#312b26;background:#f8f6f3;overflow-wrap:anywhere}
h1{font-size:20px;margin:0}header,.line{display:flex;align-items:center;gap:6px 16px;flex-wrap:wrap}header{justify-content:space-between}
a{color:#a3370a;text-underline-offset:3px}summary{cursor:pointer}details{margin:8px 0;color:#62574e}p{margin:8px 0}
section{margin:16px 0;border:1px solid #ded7d0;border-radius:10px;background:#fff;overflow:hidden}section>details{margin:0;padding:12px 16px}section>details+details{border-top:1px solid #ede8e3}
.line{color:#312b26}.line b{font-size:16px}.line::before{content:"›";font-size:20px}details[open]>.line::before{transform:rotate(90deg)}
.bad{color:#a2311b}.images{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
figure{margin:0;text-align:center}figcaption{margin-bottom:6px}img{display:block;width:auto;max-width:100%;height:auto;margin:auto;outline:1px solid #ded7d0}
@media(max-width:640px){body{padding:0 12px;margin:12px auto}.images{grid-template-columns:minmax(0,1fr)}section>details{padding:10px}.line{gap:4px 8px}}
</style>
<header><h1>${text(report.title)}</h1>${earlier ? `<a href="${earlier}">查看上轮图文报告</a>` : ''}</header>
<p><strong>${text(scope)}</strong></p>
${tips.length ? '<p>' + text(tips.join('。')) + '。</p>' : ''}
<details><summary>试查依据 · 正式验收以部署后取证为准</summary>项目 ${text(inputs.project)} · ${text(report.startedAt)}<br>
${inputs.revision ? '工作区提交 ' + text(inputs.revision) + (report.dirty ? '（含本地修改）' : '') : '复用本机构建或无法核对提交'}<br>
构建摘要 ${inputs.build}<br>清单摘要 ${inputs.manifest}<br>原型摘要 ${inputs.prototype}
${report.previous ? '<br>上轮 result.json 摘要 ' + text(report.previous) : ''}
${data ? `<br><a href="${data}">上轮原始数据</a>` : ''}</details>
<section>${rows.map((row, index) => {
    const status = row.issues.includes('incomplete') || row.issues.includes('capture') ? '未跑完'
      : !row.ok ? '未通过' : row.pending?.length ? '待核对' : '程序通过';
    return `<details ${index === 0 ? 'open' : ''}>
<summary class="line"><b>${text(row.name)}</b><span class="${row.ok ? '' : 'bad'}">${status}</span>
<span>${text(row.kind)} ${text(row.id)}</span>${row.difference === undefined ? '' : `<span>像素差 ${row.difference.toFixed(1)}%</span>`}
${row.comparison ? '<strong>' + text(row.comparison) + '</strong>' : ''}</summary>
${row.images ? `<details><summary>测量详情${row.pending?.length ? ' · ' + row.pending.length + ' 项待核对' : ''}</summary>${text(row.note)}</details>
<div class="images">${row.images.map((image, i) => {
      const name = i ? '当前代码' : '设计原型';
      return `<figure><figcaption>${name}</figcaption><a href="${encodeURIComponent(image)}"><img loading="lazy" alt="查看${name}原图" src="${encodeURIComponent(image)}"></a></figure>`;
    }).join('')}</div>` : `<p>${text(row.note)}</p>`}</details>`;
  }).join('\n')}</section></html>`;
}
