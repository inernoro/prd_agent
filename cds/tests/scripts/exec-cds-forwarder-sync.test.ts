import { mkdtempSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const scriptPath = path.join(repoRoot, 'cds', 'exec_cds.sh');

function makeHarness() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cds-forwarder-sync-'));
  const cdsDir = path.join(root, 'cds');
  const binDir = path.join(root, 'bin');
  const stateDir = path.join(cdsDir, '.cds');
  mkdirSync(path.join(cdsDir, 'dist', 'forwarder'), { recursive: true });
  mkdirSync(path.join(cdsDir, 'src', 'forwarder'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  writeFileSync(path.join(cdsDir, 'src', 'forwarder-main.ts'), 'forwarder-main-source-v1\n');
  writeFileSync(path.join(cdsDir, 'src', 'forwarder', 'proxy-handler.ts'), 'proxy-source-v1\n');
  writeFileSync(path.join(cdsDir, 'src', 'widget-script.ts'), 'widget-source-v1\n');
  writeFileSync(path.join(cdsDir, 'dist', 'forwarder-main.js'), 'forwarder-main-v1\n');
  writeFileSync(path.join(cdsDir, 'dist', 'forwarder', 'proxy-handler.js'), 'proxy-v1\n');
  writeFileSync(path.join(cdsDir, 'dist', 'forwarder', 'proxy-handler.js.map'), 'proxy-map-v1\n');
  writeFileSync(path.join(cdsDir, 'dist', 'forwarder', 'proxy-handler.d.ts'), 'proxy-types-v1\n');
  writeFileSync(path.join(cdsDir, 'dist', 'widget-script.js'), 'widget-v1\n');
  writeFileSync(path.join(cdsDir, 'dist', 'index.js'), 'admin-v1\n');

  const restartLog = path.join(root, 'restart.log');
  writeFileSync(path.join(binDir, 'systemctl'), [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'if [ "${1:-}" = "is-active" ]; then exit 0; fi',
    'if [ "${1:-}" = "restart" ]; then echo "$*" >> "$CDS_TEST_RESTART_LOG"; exit 0; fi',
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 });

  // A developer's checkout or pre-commit index must not leak into the fixture.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    PATH: `${binDir}:${process.env.PATH || ''}`,
    CDS_REPO_ROOT: root,
    CDS_TEST_SCRIPT_DIR: cdsDir,
    CDS_FORWARDER_SELF_SYNC_STATE_DIR: stateDir,
    CDS_TEST_RESTART_LOG: restartLog,
  };

  const run = () => execFileSync('bash', [scriptPath, '__test-forwarder-self-sync'], {
    cwd: cdsDir,
    env,
    encoding: 'utf8',
  });
  const restartCount = () => {
    try {
      return readFileSync(restartLog, 'utf8').trim().split('\n').filter(Boolean).length;
    } catch {
      return 0;
    }
  };

  return { cdsDir, stateDir, env, run, restartCount };
}

describe('exec_cds.sh forwarder self-sync', () => {
  it('does not restart forwarder when only admin/master dist changes', () => {
    const h = makeHarness();
    h.run();
    expect(h.restartCount()).toBe(0);

    writeFileSync(path.join(h.cdsDir, 'dist', 'index.js'), 'admin-v2\n');
    h.run();
    expect(h.restartCount()).toBe(0);
  });

  it('restarts forwarder when forwarder runtime files change', () => {
    const h = makeHarness();
    h.run();
    expect(h.restartCount()).toBe(0);

    writeFileSync(path.join(h.cdsDir, 'src', 'forwarder', 'proxy-handler.ts'), 'proxy-source-v2\n');
    h.run();
    expect(h.restartCount()).toBe(1);

    h.run();
    expect(h.restartCount()).toBe(1);
  });

  it.each(['preview-widget-asset', 'preview-cache-policy'].flatMap(file =>
    ['git', 'src', 'dist'].map(mode => ({ file, mode })),
  ))('只改 $file 时 $mode 安装只同步一次', ({ file, mode }) => {
    const h = makeHarness();
    const root = path.dirname(h.cdsDir);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env: h.env });
    if (mode === 'git') git('init', '--quiet');
    if (mode === 'dist') renameSync(path.join(h.cdsDir, 'src'), path.join(root, 'sources'));
    const dir = path.join(h.cdsDir, mode === 'dist' ? 'dist' : 'src', 'services');
    mkdirSync(dir, { recursive: true });
    const asset = path.join(dir, file + '.' + (mode === 'dist' ? 'js' : 'ts'));
    const publish = (version: string) => {
      writeFileSync(asset, version);
      if (mode === 'git') {
        git('add', 'cds/src');
        git('-c', 'user.name=CDS', '-c', 'user.email=cds@example.test', 'commit', '--no-gpg-sign', '-qm', version);
      }
      h.run();
    };
    publish('初版');
    expect(h.restartCount()).toBe(0);
    publish('提前建连');
    expect(h.restartCount()).toBe(1);
    h.run();
    expect(h.restartCount()).toBe(1);
  });

  it('does not restart forwarder when only sourcemap or declaration output changes', () => {
    const h = makeHarness();
    h.run();
    expect(h.restartCount()).toBe(0);

    writeFileSync(path.join(h.cdsDir, 'dist', 'forwarder', 'proxy-handler.js.map'), 'proxy-map-v2\n');
    writeFileSync(path.join(h.cdsDir, 'dist', 'forwarder', 'proxy-handler.d.ts'), 'proxy-types-v2\n');
    h.run();

    expect(h.restartCount()).toBe(0);
  });

  it('keeps master startup tolerant when forwarder service is inactive', () => {
    const h = makeHarness();
    const inactiveBin = path.join(h.cdsDir, 'inactive-bin');
    mkdirSync(inactiveBin, { recursive: true });
    writeFileSync(path.join(inactiveBin, 'systemctl'), [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'if [ "${1:-}" = "is-active" ]; then exit 3; fi',
      'if [ "${1:-}" = "restart" ]; then echo "$*" >> "$CDS_TEST_RESTART_LOG"; exit 0; fi',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 });

    execFileSync('bash', [scriptPath, '__test-forwarder-self-sync'], {
      cwd: h.cdsDir,
      env: {
        ...process.env,
        PATH: `${inactiveBin}:${process.env.PATH || ''}`,
        CDS_TEST_SCRIPT_DIR: h.cdsDir,
        CDS_FORWARDER_SELF_SYNC_STATE_DIR: h.stateDir,
        CDS_TEST_RESTART_LOG: path.join(h.cdsDir, 'restart.log'),
      },
      encoding: 'utf8',
    });

    expect(h.restartCount()).toBe(0);
  });

  it('migrates legacy bare signature without restarting forwarder', () => {
    const h = makeHarness();
    writeFileSync(path.join(h.stateDir, 'forwarder-runtime.sig'), 'legacy-bare-signature\n');

    h.run();

    expect(h.restartCount()).toBe(0);
    expect(readFileSync(path.join(h.stateDir, 'forwarder-runtime.sig'), 'utf8')).toMatch(/^v3:/);
  });

  it('keeps signature ownership in master-run only, not forwarder-run', () => {
    const script = readFileSync(scriptPath, 'utf8');
    const forwarderRunCase = script.match(/\n  forwarder-run\)([\s\S]*?)\n  install-forwarder\)/)?.[1] || '';

    expect(forwarderRunCase).not.toContain('record_forwarder_runtime_signature');
    expect(script).toContain('sync_forwarder_if_needed');
  });

  it('runs master dependency install in CI mode for non-interactive systemd', () => {
    const script = readFileSync(scriptPath, 'utf8');
    const masterRunCase = script.match(/\n  master-run\)([\s\S]*?)\n  forwarder-run\)/)?.[1] || '';

    expect(masterRunCase).toContain('CI=true pnpm install --frozen-lockfile --prefer-offline');
  });
});
