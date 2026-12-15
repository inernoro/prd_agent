/**
 * loading-pages SSOT 契约（https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.cds.md「CDS Loading Pages」 D2，2026-07-09）。
 *
 * 迁移纪律：页面从散落文件迁入 SSOT 时**只搬不改**——快照锁住输出，
 * 任何有意的样式调整必须显式更新快照（评审可见），杜绝「迁移顺手改样式」
 * 的静默漂移。另锁死旧 import 路径的 re-export 等价（forwarder 消费方不动）。
 */

import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { cdsHoleImage, cdsHoleImageHash, cdsHoleShaderHash, cdsHoleStyleHash } from '../../src/shared/cds-hole.js';
import { buildHoleSvg, HOLE_CSS, HOLE_ICON } from '../../src/loading-pages/gem.js';
import { describe, expect, it } from 'vitest';
import { buildForwarderWaitingPageHtml, buildNginxWaitingHtml } from '../../src/loading-pages/index.js';
import { buildForwarderWaitingPageHtml as legacyExport } from '../../src/forwarder/waiting-page.js';

// The generated module owns the image fingerprint. Snapshots lock the page markup.
function snapshotHtml(html: string) {
  return html.replaceAll(cdsHoleImage, '[CDS brand PNG]');
}

describe('loading-pages SSOT', () => {
  it('forwarder 等待页：旧 import 路径 re-export 与 SSOT 字节级等价', () => {
    expect(legacyExport()).toBe(buildForwarderWaitingPageHtml());
  });

  it('forwarder 等待页：关键结构锚点不漂移', () => {
    const html = buildForwarderWaitingPageHtml();
    // 结构锚点（非全文快照，避免脆断；改这些等于改产品行为，须显式过评审）
    expect(html).toContain('<title>分支环境正在构建</title>');
    expect(html).toContain('CDS Waiting Room');
    expect(html).toContain('持续检测服务恢复');
    expect(html).toContain("cache:'no-store'");
    expect(html).toContain('scheduleProbe(2000)');
    // 等待页必须在应用资源就绪前展示品牌图标。
    expect(html).toContain('cds-black-hole');
    expect(snapshotHtml(html)).toMatchSnapshot();
  });

  it('forwarder 等待页：上游从 503 恢复到 200 后自动刷新真实页面', async () => {
    const html = buildForwarderWaitingPageHtml();
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeTruthy();

    const scheduled: Array<() => void> = [];
    const statuses = [503, 200];
    let reloadCount = 0;
    let fetchCount = 0;
    const window = {
      location: {
        href: 'https://preview.example.com/video-agent',
        reload: () => { reloadCount += 1; },
      },
      setTimeout: (fn: () => void) => {
        scheduled.push(fn);
        return scheduled.length;
      },
      clearTimeout: () => undefined,
      setInterval: () => 0,
    };
    const context = vm.createContext({
      window,
      URL,
      Date,
      document: { querySelector: () => ({ textContent: '' }) },
      fetch: async (_url: string, init: RequestInit) => {
        fetchCount += 1;
        expect(init.cache).toBe('no-store');
        return { status: statuses.shift() ?? 200 };
      },
    });

    vm.runInContext(script!, context);
    expect(scheduled).toHaveLength(1);

    scheduled.shift()?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchCount).toBe(1);
    expect(reloadCount).toBe(0);
    expect(scheduled).toHaveLength(1);

    scheduled.shift()?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchCount).toBe(2);
    expect(reloadCount).toBe(1);
  });

  it('nginx 等待页：单主题 token 块不再携带伪 light 分支', () => {
    const html = buildNginxWaitingHtml();
    expect(html).toContain('--bg-page:#0d1117');
    // 历史伪双主题：light media query 里是暗色值的完整复制，只会误导维护者
    expect(html).not.toContain('prefers-color-scheme:light');
    // CDS 自升级页 = 「CDS 重启中」核心场景,黑洞替代旧圆圈 spinner
    expect(html).toContain('cds-black-hole');
    expect(html).not.toContain('class="spinner"');
    expect(snapshotHtml(html)).toMatchSnapshot();
  });
});


describe('V13 黑洞标识', () => {
  it('浮窗源文件或导出图变化后必须同步静态标识', () => {
    const digest = (text: string) => createHash('sha256').update(text).digest('hex');
    const source = (name: string) => readFileSync(new URL('../../src/widget-v13/' + name, import.meta.url), 'utf8');
    expect(digest(source('cds-hole.js')), 'pnpm -C cds brand:sync').toBe(cdsHoleShaderHash);
    expect(digest(source('cds-panel.css')), 'pnpm -C cds brand:sync').toBe(cdsHoleStyleHash);
    expect(digest(cdsHoleImage)).toBe(cdsHoleImageHash);
    expect(cdsHoleImage).toMatch(/^data:image\/png;base64,iVBORw0KGgo/);
  });

  it('旧页面与控制台共用构建产物，不允许另外维护 favicon', () => {
    for (const dir of ['web/public', 'web-legacy']) {
      expect(existsSync(new URL(`../../${dir}/favicon.svg`, import.meta.url))).toBe(false);
    }
    for (const page of ['cds-settings', 'index', 'login-gh', 'project-list', 'settings']) {
      const html = readFileSync(new URL(`../../web-legacy/${page}.html`, import.meta.url), 'utf8');
      expect(html).toContain('href="../web/dist/favicon.svg"');
    }
  });

  it('离线等待页和执行器不依赖控制面静态目录', () => {
    const executor = readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');
    expect(executor).toContain('${HOLE_ICON}');
    expect(buildHoleSvg(40)).toContain('width="40" height="40"');
    expect(buildHoleSvg(40)).toContain(cdsHoleImage);
    expect(HOLE_CSS).toContain('@media(prefers-reduced-motion:reduce){.cds-black-hole{animation:none}}');
    for (const html of [buildForwarderWaitingPageHtml(), buildNginxWaitingHtml()]) {
      expect(html.indexOf('<meta charset=')).toBeLessThan(1024);
      expect(html.split(cdsHoleImage)).toHaveLength(3);
      expect(html).toContain(HOLE_ICON);
      expect(html).toContain(HOLE_CSS);
      expect(html).not.toContain('cds-gem-story-facet');
    }
  });
});
