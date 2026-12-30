/**
 * 回归守卫：草稿「全部稿件」真实微缩预览、演示底栏放映滚轮真实缩略图、跨全部稿纸连播演示（scope=all）与色彩解析。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { extractBoardFramePreviewMeta } from '../../src/shared/design-board';

const WEB_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/src');
const read = (rel: string): string => readFileSync(path.join(WEB_SRC, rel), 'utf8');

describe('extractBoardFramePreviewMeta 现代 CSS 令牌解析与永不输出空色值', () => {
  it('能解析 CDS 现代空间分隔 HSL 与 hsl(var(--surface-base)) 自定义变量', () => {
    const meta = extractBoardFramePreviewMeta({
      code: '01-settings-before',
      title: '现状 · 设置分区偏顶死白',
      file: '01-settings-before.html',
      width: 440,
      height: 900,
      html: `<!doctype html>
        <html data-theme="light">
        <head><style>
          :root {
            --surface-base: 30 28% 96%;
            --surface-raised: 0 0% 100%;
            --primary: 24 90% 50%;
            --foreground: 24 20% 15%;
          }
          body { background: hsl(var(--surface-base)); color: hsl(var(--foreground)); }
        </style></head>
        <body><h1>系统设置</h1></body></html>`,
    });
    expect(meta.dark).toBe(false);
    expect(meta.bg).toBe('hsl(30 28% 96%)');
    expect(meta.surface).toBe('hsl(0 0% 100%)');
    expect(meta.accent).toBe('hsl(24 90% 50%)');
    expect(meta.ink).toBe('hsl(24 20% 15%)');
  });

  it('深色主题 HSL 背景自动识别 dark=true 并永不返回 undefined 色值', () => {
    const meta = extractBoardFramePreviewMeta({
      code: '02-dark',
      title: '深色工作台',
      file: '02-dark.html',
      width: 1440,
      height: 900,
      html: `<!doctype html><html><head><style>:root { --surface-base: 240 5% 8%; }</style></head><body><h1>控制台</h1></body></html>`,
    });
    expect(meta.dark).toBe(true);
    expect(meta.bg).toBe('hsl(240 5% 8%)');
    expect(meta.surface).toBeTruthy();
    expect(meta.accent).toBeTruthy();
    expect(meta.ink).toBeTruthy();
  });

  it('哪怕 HTML 无任何颜色声明，也保证兜底色值非空（消灭全白空框）', () => {
    const meta = extractBoardFramePreviewMeta({
      code: '03-plain',
      title: '裸结构页',
      file: '03-plain.html',
      width: 440,
      height: 900,
      html: '<!doctype html><html><body><div>hello</div></body></html>',
    });
    expect(meta.bg).toBeTruthy();
    expect(meta.surface).toBeTruthy();
    expect(meta.accent).toBeTruthy();
    expect(meta.ink).toBeTruthy();
  });
});

describe('全部稿件全景与跨纸连续演示契约', () => {
  it('BoardAllArtifactsView 与演示底栏放映滚轮均接入 BoardFrameThumb 真实 HTML 微缩预览', () => {
    const overview = read('pages/design-workspace/BoardAllArtifactsView.tsx');
    expect(overview).toContain('<BoardFrameThumb');
    expect(overview).toContain('variant="card"');
    expect(overview).toContain("onPresentFrame(sheet.id, frame.code, sheets.length > 1 ? 'all' : 'sheet')");

    const canvas = read('pages/design-workspace/DesignBoardCanvas.tsx');
    expect(canvas).toContain('<BoardFrameThumb');
    expect(canvas).toContain('variant="reel"');
    expect(canvas).toContain('data-testid="present-scope-all"');
    expect(canvas).toContain('data-testid="present-scope-sheet"');
    expect(canvas).toContain('handleEnterPresentFromTopbar');
    expect(canvas).toContain('const scopeSuffix = effectivePresentScope === \'all\' ? \'&scope=all\' : \'\';');
    expect(canvas).toContain('const sheetSuffix = presentSheets.length > 1 ? `&sheet=${encodeURIComponent(currentPresentSheet.id)}` : \'\';');
  });

  it('DesignWorkspacePage 透传 overview=1 / scope=all / from=all，退出演示可返回全部稿件', () => {
    const page = read('pages/DesignWorkspacePage.tsx');
    expect(page).toContain("initialAllArtifactsOpen={params.get('overview') === '1'}");
    expect(page).toContain("initialPresentScope={params.get('scope') === 'all' ? 'all' : 'sheet'}");
    expect(page).toContain("presentReturnToOverview={params.get('from') === 'all'}");
    expect(page).toContain("overview: returnOverview ? '1' : ''");
  });
});
