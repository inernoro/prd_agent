import { chromium } from 'playwright';
import { expect, it, vi } from 'vitest';
import { createDesignAcceptanceBrowser, type ProgramCaptureInput } from '../../src/services/design-acceptance-browser.js';
import { designBrowserPath } from '../../src/services/design-framework-browser.js';
import { designDemoImplementationPath, type DesignScreen } from '../../src/shared/design-workspace.js';

const demo = 'release-fixture';
const projectId = 'release-project';
const route = '#/release-center?project=' + demo;
const impl = '/release-center?project=' + projectId;
const screen: DesignScreen = { id: 'versions', name: '版本', viewport: 'desktop', themes: ['light'], route, impl };
const build = { current: async () => false, read: vi.fn() };
const browserPath = designBrowserPath(process.env.CDS_CHROMIUM_PATH) ?? chromium.executablePath();
const input: ProgramCaptureInput = {
  prototype: Buffer.from(''), screen, theme: 'light', rules: [], projectId,
  commit: 'f'.repeat(40), preview: { pullRequest: 1, url: 'https://preview.invalid/' },
  version: { createdAt: '2026-12-30T06:00:00Z', delivery: { files: [{ path: 'src/fixtures.ts' }, { path: 'src/data-design.ts' }] } },
};

it('发布中心要求显式实施绑定，不能使用工作台旧版的演示入口回退', () => {
  expect(designDemoImplementationPath({ ...screen, impl: null })).toBeUndefined();
  expect(designDemoImplementationPath({ ...screen, route: '#/design?project=demo', impl: null })).toBe('/design?project=demo');
});

it.each(['', '&view=versions', '&view=environments', '&view=orders'])('发布中心视图 %s 仍需核对同一提交的受管构建', async view => {
  const open = vi.fn(async () => build);
  const capture = createDesignAcceptanceBrowser('', browserPath, open)!;
  await expect(capture({ ...input, screen: { ...screen, route: route + view, impl: impl + view } }))
    .rejects.toMatchObject({ code: 'design_capture_preview_build_unavailable' });
  expect(open).toHaveBeenCalledWith({ projectId, commit: input.commit, preview: input.preview });
  expect(build.read).not.toHaveBeenCalled();
});

it.each([
  ['实际项目作演示', '#' + impl, impl, 'invalid_scene'],
  ['将演示地址当作绑定', route, route.slice(1), 'binding_mismatch'],
  ['另一项目', route, impl + '-other', 'binding_mismatch'],
  ['不同入口', route, '/design?project=' + projectId, 'invalid_scene'],
  ['多次声明视图', route + '&view=orders&view=versions', impl, 'invalid_scene'],
  ['待审批操作', route + '&release=true', impl, 'invalid_scene'],
  ['实际项目夹在演示参数里', route + '&project=' + projectId, impl, 'invalid_scene'],
  ['视图不一致', route + '&view=orders', impl + '&view=environments', 'binding_mismatch'],
  ['绑定附带额外操作', route, impl + '&target=staging', 'binding_mismatch'],
  ['不接受任意内部路径', '#/release-center/approval?project=demo', '/release-center/approval?project=' + projectId, 'invalid_scene'],
])('拒绝取证 %s', async (_, route, impl, error) => {
  const open = vi.fn(async () => build);
  const capture = createDesignAcceptanceBrowser('', browserPath, open)!;
  await expect(capture({ ...input, screen: { ...screen, route, impl } }))
    .rejects.toMatchObject({ code: 'design_capture_' + error });
  expect(open).not.toHaveBeenCalled();
});

function prototype(id = demo, signedIn = true) {
  const fixtures = {
    '/api/auth/status': { enabled: true, user: signedIn ? { id: 'demo-user', username: '演示成员' } : null },
    '/api/projects': { projects: [{ id: demo }] },
    ['/api/releases/hub?project=' + demo]: {
      project: { id }, environments: [], versions: [{ subject: '演示版本' }], orders: [],
    },
  };
  return Buffer.from(`<main>演示版本</main><script>
    const fixtures = ${JSON.stringify(fixtures)};
    window.fetch = async path => Object.hasOwn(fixtures, path)
      ? Response.json(fixtures[path]) : new Response('', { status: 404 });
  </script>`);
}

it.each([
  ['离线只读数据与发布单视图就绪', 'valid', undefined],
  ['稿件返回其他项目的发布数据', 'fixture', 'design_capture_missing_fixture'],
  ['演示身份未登录', 'anonymous', 'design_capture_missing_fixture'],
  ['只显示普通页面未读取演示数据', 'shell', 'design_capture_implementation_unavailable'],
  ['实现请求另一项目的发布数据', 'mismatch', 'design_capture_implementation_unavailable'],
  ['演示中出现发布写入', 'write', 'design_capture_implementation_unavailable'],
  ['指定通用就绪控件但实际视图错误', 'view', 'design_capture_implementation_unavailable'],
  ['取证结束发现构建提交改变', 'stale', 'design_capture_commit_changed'],
])('发布中心离线取证 %s', async (_, mode, error) => {
  const page = Buffer.from(`<main data-hub-root></main><script>
    (async () => {
      const target = document.querySelector('main');
      const mode = ${JSON.stringify(mode)};
      if (mode !== 'shell') {
        const project = mode === 'mismatch' ? 'other-project' : new URL(location.href).searchParams.get('project');
        const url = '/_cds/api/releases/hub?project=' + project;
        const data = await fetch(url).then(r => r.json()).catch(() => null);
        if (data) await fetch(url + '&since=fixture');
        if (mode === 'write') await fetch('/api/releases/orders', { method: 'POST' }).catch(() => {});
        target.textContent = data?.versions?.[0]?.subject || '缺少演示数据';
      } else target.textContent = '演示版本';
      target.dataset.hubReady = mode === 'view' ? 'environments' : 'orders';
    })();
  </script>`);
  const installed = {
    current: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(mode !== 'stale'),
    read: vi.fn(async (file: string) => file === 'index.html' ? page : undefined),
  };
  const capture = createDesignAcceptanceBrowser('', browserPath, async () => installed,
    (executablePath, args) => chromium.launch({ executablePath, args }))!;
  const result = capture({ ...input, prototype: prototype(mode === 'fixture' ? 'other' : demo, mode !== 'anonymous'),
    screen: { ...screen, route: route + '&view=orders', impl: impl + '&view=orders', viewport: 'phone',
      readySelector: 'main', entryTimeoutMs: mode === 'view' ? 4000 : 12000 } });
  if (error) {
    await expect(result).rejects.toMatchObject({ code: error });
    if (error === 'design_capture_missing_fixture') expect(installed.read).not.toHaveBeenCalled();
  } else {
    const pair = await result;
    expect(pair?.fixtureDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(pair?.reference.length).toBeGreaterThan(0);
    expect(pair?.implementation.length).toBeGreaterThan(0);
    expect(pair?.pixelDifference).toBe(0);
    expect(installed.current).toHaveBeenCalledTimes(2);
  }
}, 60000);
