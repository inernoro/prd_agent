import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { failureLines } from '../../web/src/pages/release-center/RunPreview';
import { foldReleaseLogs } from '../../web/src/lib/releaseLogFold';
import { briefError, errorText } from '../../web/src/pages/release-hub/hubModel';
import type { ReleaseLogEntry } from '../../web/src/pages/release-center/types';

/**
 * 发布中心的表面规范（.design/cds-public-v3/rules.md R-05/R-06/R-07/R-15/R-20，.design/mobile-common M-03）。
 * 这些是改着改着就会长回来的东西：一条分隔线、一圈描边、一个 52 像素高的次要按钮，所以用机器守着。
 */
const HUB = path.resolve('web/src/pages/release-hub');
const CENTER = path.resolve('web/src/pages/release-center');
const files = [
  ...fs.readdirSync(HUB).filter((f) => f.endsWith('.tsx')).map((f) => path.join(HUB, f)),
  ...['RunPreview', 'ReleaseHistorySheet', 'ReleaseRawLog', 'ReleaseLogPanel', 'ReleasePreviewCard', 'InlineHostCreator'].map((f) => path.join(CENTER, `${f}.tsx`)),
];
const scan = (re: RegExp): string[] => files.flatMap((f) => fs.readFileSync(f, 'utf8').split('\n')
  .flatMap((line, i) => (re.test(line) ? [`${path.basename(f)}:${i + 1} ${line.match(re)?.[0]}`] : [])));

describe('发布中心的表面', () => {
  it('不用分隔线、描边面板和描边按钮', () => {
    expect(scan(/divide-y/)).toEqual([]);
    expect(scan(/\bborder-[tblrxy]\b(?!-0)/)).toEqual([]);
    expect(scan(/\bcds-hairline\b/)).toEqual([]);
    expect(scan(/variant="outline"|'outline'/)).toEqual([]);
    expect(scan(/rounded-(?:md|lg|xl|\[[^\]]+\]) border\b(?!-0)/)).toEqual([]);
  });

  it('次要按钮不逐处写 44 以上的高度，只有整行主按钮可以', () => {
    const tall = scan(/max-sm:(?:!|min-)?h-\[(?:3\.[1-9]|[4-9])\d*rem\]/).filter((l) => !l.startsWith('dialogKit.tsx'));
    expect(tall).toEqual([]);
  });

  it('切换栏选中时只换底色，不插圆点、不加粗，文字不横跳', () => {
    const nav = fs.readFileSync(path.join(HUB, 'HubNav.tsx'), 'utf8');
    expect(nav).not.toMatch(/font-semibold|rounded-full/);
    expect(scan(/aria-(?:checked|selected):font-/)).toEqual([]);
  });

  it('不写看不清的小字', () => {
    expect(scan(/text-\[0\.(?:5|6|7)\d*rem\]/)).toEqual([]);
  });
});

describe('失败原因只说人话', () => {
  const log = (message: string, level = 'info'): ReleaseLogEntry => ({ seq: 1, at: '2026-01-01T00:00:00Z', level, message } as ReleaseLogEntry);
  const dump = '发布脚本执行失败: ssh exec exit=23 --- stdout(tail) --- {"mode":"full-source"} layer 1: Pull complete';

  it('脚本写明拦住了什么，就只列那几行', () => {
    expect(failureLines([log('layer 1: Pull complete'), log('[拦住] orders 索引不同'), log('[拦住] orders 索引不同'), log('[拦住] payments 索引没有'), log(dump, 'error')]))
      .toEqual(['[拦住] orders 索引不同', '[拦住] payments 索引没有']);
  });

  it('没有写明的，报错行后面拼着的整段输出要切掉', () => {
    expect(failureLines([log(dump, 'error')])).toEqual(['发布脚本执行失败: ssh exec exit=23']);
    expect(briefError(dump)).toBe('发布脚本执行失败: ssh exec exit=23');
    expect(briefError('x'.repeat(400)).length).toBeLessThan(170);
  });

  it('接口报错不把路径、状态码、请求编号甩给用户', () => {
    expect(errorText(new Error('POST /api/releases/projects/x/discover 失败：项目还没有可检测的分支 (HTTP 409) · requestId=261f24c1'))).toBe('项目还没有可检测的分支');
    expect(errorText('网络断了')).toBe('网络断了');
  });

  it('错误日志里拼进来的标准输出按普通行显示，只有拦住和标准错误是红的', () => {
    const message = '发布脚本执行失败: exit=23\n--- stdout(tail) ---\nlayer 1: Pull complete\n[拦住] payments 索引没有\n--- stderr(tail) ---\npermission denied';
    const lines = foldReleaseLogs([{ seq: 1, at: '2026-01-01T00:00:00Z', level: 'error', phase: 'deploy', message }]).steps[0].lines;
    const tone = Object.fromEntries(lines.map((l) => [l.text, l.tone]));
    expect(tone['layer 1: Pull complete']).toBe('plain');
    expect(tone['[拦住] payments 索引没有']).toBe('error');
    expect(tone['permission denied']).toBe('error');
    expect(lines.find((l) => l.text.includes('layer 1'))?.key).toBe(false);
  });
});
