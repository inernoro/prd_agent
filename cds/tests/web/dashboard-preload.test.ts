import fs from 'node:fs';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiUrl } from '../../web/src/lib/api';

const shell = fs.readFileSync('web/index.html', 'utf8').match(/<script id="cds-shell-preload">([\s\S]*?)<\/script>/)![1];

function hints(pathname: string, hostname: string, flags: Record<string, unknown> = {}, search = '') {
  const location = { pathname, hostname, search };
  const window = { location, ...flags };
  vi.stubGlobal('window', window);
  const links: Record<string, string>[] = [];
  const document = {
    createElement: () => ({}),
    head: { appendChild: (link: Record<string, string>) => links.push(link) },
  };
  vm.runInNewContext(shell, { location, window, document, URLSearchParams });
  return links;
}

afterEach(() => vi.unstubAllGlobals());

describe('首屏并行预取', () => {
  it('设计库只提示本次文档的列表读取，不抢跑深链、越界选择器或省流模式', () => {
    for (const flags of [{}, { __CDS_PREVIEW_INSTANCE__: true }]) {
      const urls = (query: string) => hints('/design', 'cds.example.org', flags, query).slice(2).map(link => link.href);
      const library = urls('?project=app-main');
      const picker = apiUrl('/api/projects?view=workspace-picker');
      expect(library).toEqual([picker, apiUrl('/api/projects/app-main/design?view=summary&projection=library&acceptance=detail')]);
      for (const q of ['', '?project=app%2Fteam', '?project=..', '?project=a&project=b', '?project=__proto__',
        ...['board=abc', 'brief=k', 'framework=id', 'design=x', 'full=1', 'mode=canvas', 'view=frameworks', 'view=ways']
          .map(key => '?project=app-main&' + key)]) expect(urls(q)).toEqual([picker]);
    }
    expect(hints('/design', 'cds.example.org', { navigator: { connection: { saveData: true } } }, '?project=a')).toHaveLength(2);
    expect(hints('/design/other', 'cds.example.org')).toHaveLength(0);
  });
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

  it.each(['123abc456def', 'default', 'legacy-project', 'a-2-team', 'x-' + 'y'.repeat(48)])(
    '为分支入口 %s 同时取回项目和卡片，沿用当前实例与用户凭据', id => {
    for (const flags of [{}, { __CDS_PREVIEW_INSTANCE__: true }, { __CDS_SAME_ORIGIN_API__: true }]) {
      const links = hints('/branches/' + id, 'cds.example.org', flags);
      expect(links.slice(2)).toEqual([
        '/api/projects/' + id + '?view=branch-list&projection=header',
        '/api/branches?project=' + id + '&view=cards&live=false&fresh=0&archives=rows',
      ].map(path => ({ rel: 'preload', as: 'fetch', crossOrigin: 'use-credentials', href: apiUrl(path) })));
    }
    expect(hints('/branches/' + id, 'cds.example.org', { navigator: { connection: { saveData: true } } })).toHaveLength(2);
  });

  it('分支入口不将保留段、编码路径或超长名称用于项目预取', () => {
    for (const name of ['bad%2Fid', '__proto__', 'access-requests', 'a%3Fx', 'bad--id', 'bad-', 'x-' + 'y'.repeat(49),
      'team', 't%2de-am', 'team-%2e%2e', '-bad', 'team.a-b', 'team-B']) {
      expect(hints('/branches/' + name, 'cds.example.org')).toHaveLength(2);
    }
    expect(hints('/branches/a/b-c', 'cds.example.org')).toHaveLength(0);
  });

  it.each(['/', '/login', '/auth/sso', '/s/hello', '/branches/a/extra', '/project-list-other'])(
    '独立页和未知路由不触发控制台探针 %s',
    path => expect(hints(path, 'cds.example.org')).toEqual([]),
  );
});
