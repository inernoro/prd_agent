import fs from 'node:fs';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiUrl } from '../../web/src/lib/api';

const shell = fs.readFileSync('web/index.html', 'utf8').match(/<script id="cds-shell-preload">([\s\S]*?)<\/script>/)![1];

function hints(pathname: string, hostname: string, flags: Record<string, boolean> = {}) {
  const location = { pathname, hostname };
  const window = { location, ...flags };
  vi.stubGlobal('window', window);
  const links: Record<string, string>[] = [];
  const document = {
    createElement: () => ({}),
    head: { appendChild: (link: Record<string, string>) => links.push(link) },
  };
  vm.runInNewContext(shell, { location, window, document });
  return links;
}

afterEach(() => vi.unstubAllGlobals());

describe('首屏并行预取', () => {
  it.each([
    ['/project-list', 'cds.example.org', {}],
    ['/branches/team', 'cds.example.org', { __CDS_PREVIEW_INSTANCE__: true }],
    ['/branch-list', 'cds.example.org', { __CDS_SAME_ORIGIN_API__: true }],
    ['/branch-panel/demo', 'localhost', {}],
    ['/project-list/', '127.0.0.1', {}],
  ] as const)('与主请求共用同一个实例和凭据 %s %s', (pathname, hostname, flags) => {
    const links = hints(pathname, hostname, flags);
    expect(links).toEqual(['/api/auth/status', '/api/instance-mode'].map(endpoint => ({
      rel: 'preload', as: 'fetch', crossOrigin: 'use-credentials', href: apiUrl(endpoint),
    })));
  });

  it('只为当前文档中的标准项目分支预取两项核心数据，沿用当前实例与用户凭据', () => {
    const id = '123abc456def';
    for (const flags of [{}, { __CDS_PREVIEW_INSTANCE__: true }]) {
      const links = hints('/branches/' + id, 'cds.example.org', flags);
      expect(links.slice(2)).toEqual([
        '/api/projects/' + id + '?view=branch-list',
        '/api/branches?project=' + id + '&view=cards&live=false&fresh=0',
      ].map(path => ({ rel: 'preload', as: 'fetch', crossOrigin: 'use-credentials', href: apiUrl(path) })));
    }
    for (const name of ['bad%2Fid', '__proto__', 'access-requests', 'a%3Fx']) {
      expect(hints('/branches/' + name, 'cds.example.org')).toHaveLength(2);
    }
  });

  it.each(['/', '/login', '/auth/sso', '/s/hello', '/branches/a/extra', '/project-list-other'])(
    '独立页和未知路由不触发控制台探针 %s',
    path => expect(hints(path, 'cds.example.org')).toEqual([]),
  );
});
