import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { discoverProjectIcon, projectIcon } from '../../src/services/project-icon.js';
import type { Project } from '../../src/types.js';

const background = vi.hoisted(() => ({ direct: 0, threads: [] as import('node:worker_threads').Worker[] }));
vi.mock('node:worker_threads', async load => {
  const threads = await load<typeof import('node:worker_threads')>();
  return { ...threads, Worker: class extends threads.Worker {
    constructor(...args: ConstructorParameters<typeof threads.Worker>) {
      super(...args);
      background.threads.push(this);
    }
  } };
});
vi.mock('node:child_process', async load => {
  const child = await load<typeof import('node:child_process')>();
  // 仅监视当前主控。独立线程仍需从真实 Git 仓库解析出图标。
  return { ...child, execFile: () => { background.direct++; throw new Error('Git ran on the control thread'); } };
});

const svg = (color: string) => `<svg viewBox="0 0 40 40"><path d="M1 1h4v4Z" fill="${color}"/></svg>`;
const decode = (url?: string) => url && Buffer.from(url.split(',')[1], 'base64').toString();
const discover = (files: Record<string, string>) =>
  discoverProjectIcon(Object.keys(files), async path => Buffer.from(files[path]));

describe('从默认分支识别项目头像', () => {
  it('只安装运行时依赖的预览镜像也包含图标解析器', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    expect(manifest.dependencies.parse5).toBeTruthy();
  });

  it('优先管理端页面指定的图标，支持子目录应用和多尺寸声明', async () => {
    expect(decode(await discover({
      'cds/web/index.html': '<link rel="icon" href="/favicon.svg">',
      'cds/web/public/favicon.svg': svg('red'),
      'prd-admin/index.html': '<link rel="icon" href="/favicon.svg?v=1">',
      'prd-admin/public/favicon.svg': svg('green'),
    }))).toContain('green');
    expect(decode(await discover({
      'imp-brand/imp-admin/index.html': '<link rel="icon" sizes="16x16" href="/imp-mark-16.svg"><link rel="icon" sizes="32x32" href="/imp-mark.svg">',
      'imp-brand/imp-admin/public/imp-mark.svg': svg('blue'),
      'imp-brand/imp-admin/public/imp-mark-16.svg': svg('red'),
    }))).toContain('blue');
  });

  it('忽略命名空间声明，仍拒绝有实际跨域引用的属性', async () => {
    const declared = svg('red').replace('<svg ', '<svg xmlns:xlink="http://www.w3.org/1999/xlink" ');
    expect(decode(await discover({ 'favicon.svg': declared }))).toContain('red');
    expect(decode(await discover({ 'favicon.svg': declared }))).not.toContain('xlink');
    expect(await discover({ 'favicon.svg': declared.replace('<path ', '<path xlink:href="other.svg" ') })).toBeUndefined();
  });

  it.each(['index.html', 'mark.svg'])('读取 %s 暂时失败不能成为同一版本的缺图或次选图快照', async target => {
    const files = new Map([['index.html', '<link rel="icon" href="/mark.svg">'], ['mark.svg', svg('red')], ['favicon.svg', svg('blue')]]);
    let fail = true;
    const read = () => discoverProjectIcon([...files.keys()], async path => {
      if (fail && path === target) throw new Error('timeout');
      return Buffer.from(files.get(path)!);
    });
    await expect(read()).rejects.toThrow('timeout');
    fail = false;
    expect(decode(await read())).toContain('red');
  });

  it('没有安全的本地图片时回落到文字，不跟随外链、不传递脚本与跨目录引用', async () => {
    for (const markup of ['<svg onload="a()"><path /></svg>', '<svg><script>bad</script></svg>',
      '<svg><image href="https://outside.invalid"/></svg>', svg('url(https://outside.invalid)'),
      '<svg><foreignObject><p>text</p></foreignObject></svg>', 'x'.repeat(25000)]) {
      expect(await discover({ 'favicon.svg': markup })).toBeUndefined();
    }
    expect(await discover({ 'index.html': '<link rel="icon" href="//example.org/mark.svg"><link rel="icon" href="../secret.svg">',
      'example.org/mark.svg': svg('red'), 'secret.svg': svg('green') })).toBeUndefined();
  });

  it('一屏项目不在主控启动 Git，共享一次读取线程，线程退出后下一次预热可以恢复', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cds-icon-list-'));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
    const projects = Array.from({ length: 6 }, (_, i) => ({ id: root + i, repoPath: root, gitDefaultBranch: 'main', cloneStatus: 'ready' } as Project));
    const commit = (color: string) => {
      writeFileSync(join(root, 'favicon.svg'), svg(color));
      git('add', 'favicon.svg'); git('commit', '-qm', color);
    };
    try {
      git('init', '-q', '-b', 'main');
      commit('blue');
      for (const p of projects) expect(projectIcon(p)).toBeUndefined();
      expect(background.direct).toBe(0);
      await vi.waitFor(() => {
        for (const p of projects) expect(decode(projectIcon(p))).toContain('blue');
      }, { timeout: 4000 });
      expect(background.direct).toBe(0);
      expect(background.threads).toHaveLength(1);
      await background.threads[0].terminate();
      commit('red');
      expect(decode(projectIcon(projects[0], true))).toContain('blue');
      await vi.waitFor(() => expect(decode(projectIcon(projects[0]))).toContain('red'), { timeout: 3000 });
      expect(background.threads).toHaveLength(2);
      expect(decode(projectIcon(projects[1]))).toContain('blue');
      expect(background.direct).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('默认分支按 SHA 拉取而 origin 引用停留在旧版时只采纳已验证的同项目后继', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cds-icon-tip-'));
    const project = { id: root, repoPath: root, gitDefaultBranch: 'trunk', cloneStatus: 'ready' } as Project;
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c',
      'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root }).toString().trim();
    const commit = (color: string) => {
      writeFileSync(join(root, 'favicon.svg'), svg(color));
      git('add', 'favicon.svg'); git('commit', '-qm', color);
      return git('rev-parse', 'HEAD');
    };
    try {
      git('init', '-q', '-b', 'trunk');
      const old = commit('red');
      const base = commit('blue');
      git('update-ref', 'refs/remotes/origin/trunk', base);
      const tip = commit('green');
      const current = { projectId: project.id, branch: 'trunk', githubCommitSha: tip };
      const read = (branches: typeof current[]) => decode(projectIcon(project, false, branches));
      const verify = (b: typeof current[], color: string) =>
        vi.waitFor(() => expect(read(b)).toContain(color), { timeout: 4000 });
      const pinned = { ...current, pinnedCommit: tip };
      await verify([{ ...current, projectId: 'other' }, { ...current, branch: 'dev' }, pinned], 'blue');
      await verify([current], 'green');
      await verify([{ ...current, githubCommitSha: old }], 'blue');
      await verify([current], 'green');
      await verify([{ ...current, githubCommitSha: 'a'.repeat(40) }], 'blue');
      expect(git('rev-parse', 'refs/remotes/origin/trunk')).toBe(base);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('克隆时预热，默认分支变更后更新或移除头像，忽略当前工作区的修改', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cds-project-icon-'));
    const project = { id: root, repoPath: root, gitDefaultBranch: 'main', cloneStatus: 'ready' } as Project;
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
    try {
      git('init', '-q', '-b', 'main');
      for (const color of ['blue', 'green']) {
        writeFileSync(join(root, 'favicon.svg'), svg(color));
        git('add', 'favicon.svg'); git('commit', '-qm', '图标');
        writeFileSync(join(root, 'favicon.svg'), svg('pink'));
        projectIcon(project, true);
        await vi.waitFor(() => expect(decode(projectIcon(project))).toContain(color), { timeout: 3000 });
      }
      git('rm', '-f', 'favicon.svg'); git('commit', '-qm', '移除图标');
      projectIcon(project, true);
      await vi.waitFor(() => expect(projectIcon(project)).toBeUndefined(), { timeout: 3000 });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
