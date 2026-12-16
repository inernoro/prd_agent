import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ShellExecutor } from '../../src/services/shell-executor.js';
import { isolatedDeployments, planConcurrentWebUpdate } from '../../src/services/self-update-web-admission.js';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-web-window-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('前端发布并行条件', () => {
  it.each(['shared', 'symlink', 'missing', 'unmatched', 'reserved', 'wrong-generation', 'release', 'queued', 'unknown'])(
    '不能确认无关的操作继续排空 (%s)', async mode => {
      const repoRoot = path.join(dir, 'control');
      const preview = path.join(dir, 'preview');
      const project = path.join(dir, 'repo');
      fs.mkdirSync(repoRoot);
      fs.mkdirSync(project);
      if (mode === 'symlink') fs.symlinkSync(repoRoot, preview, 'dir');
      else if (mode !== 'missing') fs.mkdirSync(preview);
      const op = { operationId: 'op', branchId: 'b', generation: 7,
        request: { kind: 'deploy', projectId: 'p' } };
      const run = { projectId: 'p', branchId: 'b', operationId: 'op',
        status: mode === 'queued' || mode === 'unknown' ? mode : 'building', operationGeneration: 7 };
      const input = { repoRoot, state: {
        getProjectRepoRoot: () => mode === 'shared' ? repoRoot : project,
        getBranch: () => ({ worktreePath: preview, projectId: 'p' }),
        getDeploymentRuns: () => [run],
        getReleaseRuns: () => mode === 'release' ? [{ releaseId: 'r', status: 'running' }] : [],
      }, coordinator: {
        getActiveOperations: () => [op],
        getRestartBlockingOperations: () => mode === 'reserved' ? [op, { operationId: 'next' }] : [op],
      } } as unknown as Parameters<typeof isolatedDeployments>[0];
      if (mode === 'wrong-generation') op.generation += 1;
      if (mode === 'unmatched') op.operationId = 'other';
      expect(await isolatedDeployments(input)).toBe(false);
      expect(await isolatedDeployments(input, true)).toBe(false);
    },
  );

  it.each(['web', 'checks', 'check-only', 'check-rename', 'unknown-script', 'mixed', 'dependency', 'rename', 'docs', 'dirty', 'stamp', 'detached'])(
    '只接受干净、同源、仅前端的快进，预检不动工作树或跟踪引用 (%s)', async mode => {
      const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0' };
      const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=test',
        '-c', 'user.email=test@example.test', ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      const write = (file: string, text: string) => {
        const name = path.join(dir, file);
        fs.mkdirSync(path.dirname(name), { recursive: true });
        fs.writeFileSync(name, text);
      };
      git('init', '-q', '-b', 'main');
      write('cds/src/daemon.ts', 'original');
      git('add', 'cds');
      git('commit', '-qm', 'base');
      const base = git('rev-parse', 'HEAD');
      if (mode !== 'docs' && mode !== 'check-only') write('cds/web/src/page.tsx', mode === 'rename' ? 'original' : 'page');
      if (mode === 'checks' || mode === 'check-only') {
        write('cds/scripts/mobile-layout-smoke.mjs', 'ui validation');
        write('cds/scripts/fixtures/mobile-layout-fixtures.mjs', 'fixture');
      }
      if (mode === 'unknown-script') write('cds/scripts/boot-smoke.mjs', 'runtime');
      if (mode === 'check-rename') {
        git('rm', 'cds/src/daemon.ts');
        write('cds/scripts/mobile-layout-smoke.mjs', 'original');
      }
      if (mode === 'rename') git('rm', 'cds/src/daemon.ts');
      if (mode === 'mixed') write('cds/src/daemon.ts', 'server');
      if (mode === 'dependency') write('cds/web/package.json', '{}');
      write('changelogs/update.md', 'release notes');
      git('add', 'cds', 'changelogs');
      git('commit', '-qm', 'target');
      const target = git('rev-parse', 'HEAD');
      git('clone', '--bare', '--quiet', dir, path.join(dir, 'remote.git'));
      git('remote', 'add', 'origin', path.join(dir, 'remote.git'));
      git('reset', '--hard', base);
      git('update-ref', 'refs/remotes/origin/main', base);
      if (mode === 'detached') git('checkout', '--detach', base);
      if (mode === 'dirty') write('cds/src/daemon.ts', 'modified');
      write('cds/web/dist/.build-sha', mode === 'stamp' ? target : base);
      write('cds/web/dist/index.html', 'old');
      const shell = new ShellExecutor();
      const n = await planConcurrentWebUpdate({ shell, repoRoot: dir, base, target, env });
      expect(n).toBe(mode === 'web' ? 2 : mode === 'checks' ? 4 : 0);
      expect(git('rev-parse', 'HEAD')).toBe(base);
      expect(git('rev-parse', 'origin/main')).toBe(base);
      expect(fs.existsSync(path.join(dir, 'cds/web/src/page.tsx'))).toBe(false);
      expect(fs.readFileSync(path.join(dir, 'cds/src/daemon.ts'), 'utf8')).toBe(mode === 'dirty' ? 'modified' : 'original');
    },
  );
});
