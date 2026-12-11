// @vitest-environment jsdom
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import { Blob as NodeBlob, File as NodeFile } from 'node:buffer';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveZipPath } from '@/lib/resolveZipPath';
import { buildZipPagePreview } from './zipPagePreview';
import { decideHomepage, readZipFiles, type ZipFileEntry } from './zipPages';

// jsdom 的 Blob 没有 arrayBuffer，压缩包读写都要它
beforeAll(() => { vi.stubGlobal('Blob', NodeBlob); vi.stubGlobal('File', NodeFile); });
afterAll(() => { vi.unstubAllGlobals(); });

const files = (...paths: string[]) => paths.map((path, index) => ({ index, path, size: 10 }) as ZipFileEntry);

async function zip(entries: Record<string, string>) {
  const writer = new ZipWriter(new BlobWriter('application/zip'), { useWebWorkers: false });
  for (const [name, body] of Object.entries(entries)) await writer.add(name, new TextReader(body));
  return new File([await writer.close()], 'hero-fx.zip');
}

describe('首页由谁定', () => {
  it('只有一个网页、没有网页、根目录有 index，都不问', () => {
    expect(decideHomepage(files('hero-fx.html', 'app.js'), 'a.zip')).toEqual({ kind: 'auto', selection: {} });
    expect(decideHomepage(files('a.png', 'b.md'), 'a.zip')).toEqual({ kind: 'auto', selection: {} });
    expect(decideHomepage(files('about.html', 'Index.HTML'), 'a.zip')).toEqual({ kind: 'auto', selection: {} });
  });

  it('更深的目录里只有一个最浅的 index 就用它', () => {
    expect(decideHomepage(files('notes.html', 'dist/index.html', 'dist/docs/index.html'), 'a.zip'))
      .toEqual({ kind: 'auto', selection: { entryIndex: 1 } });
  });

  it('好几个网页又没有 index 就问，和压缩包同名的排第一', () => {
    const decision = decideHomepage(files('compare.html', 'hero-fx.html', 'notes.html'), 'hero-fx.zip');
    expect(decision.kind === 'ask' && decision.pages.map((page) => page.path)).toEqual(['hero-fx.html', 'compare.html', 'notes.html']);
  });

  it('两个同样深的 index 也要问；依赖目录里的网页不算', () => {
    expect(decideHomepage(files('a/index.html', 'b/index.html'), 'x.zip').kind).toBe('ask');
    expect(decideHomepage(files('only.html', 'node_modules/pkg/demo.html'), 'x.zip').kind).toBe('auto');
  });
});

describe('压缩包里的文件', () => {
  it('去掉外层目录和不发布的文件，序号仍是包里的原始序号', async () => {
    const list = await readZipFiles(await zip({
      'bundle/run.sh': 'x', 'bundle/b.html': '<p>b</p>', 'bundle/.env': 'secret', 'bundle/assets/a.css': 'p{}',
    }));
    expect(list.map(({ index, path }) => [index, path])).toEqual([[1, 'b.html'], [3, 'assets/a.css']]);
  });
});

describe('选首页时的预览', () => {
  it('相对地址换成包里的路径，外站和锚点不管', () => {
    expect(resolveZipPath('pages/a.html', '../img/封面.png?v=2')).toBe('img/封面.png');
    expect(resolveZipPath('a.html', '/app.js')).toBe('app.js');
    for (const value of ['https://x.com/a.js', '//x.com/a.js', '#top', 'data:image/png;base64,AA']) expect(resolveZipPath('a.html', value)).toBeNull();
  });

  it('样式和脚本内联，会跳走的、会出声的去掉，标题取页面自己的', async () => {
    const list = await readZipFiles(await zip({
      'a.html': '<title>涌现探索</title><meta http-equiv="refresh" content="0;url=x"><link rel="stylesheet" href="css/a.css"><audio autoplay></audio><script src="app.js"></script><script src="https://cdn.example/x.js"></script>',
      'css/a.css': 'body{background:url(../bg.svg)}', 'bg.svg': '<svg/>', 'app.js': 'document.title="</script>"',
    }));
    const { title, html } = await buildZipPagePreview(list[0], list);
    expect(title).toBe('涌现探索');
    expect(html).toContain('url("data:image/svg+xml;base64,');
    expect(html).toContain('document.title="<\\/script>"');
    expect(html).toContain('https://cdn.example/x.js');
    expect(html).not.toMatch(/http-equiv|<audio|css\/a\.css/);
  });
});
