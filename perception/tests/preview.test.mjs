import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import path from 'node:path';
import { previewPlan, supervise } from '../self-preview.mjs';

const root = path.resolve('/preview');
const env = {
  CDS_PREVIEW_INSTANCE: '1',
  CDS_STORAGE_MODE: 'json',
  CDS_PREVIEW_PASSWORD: 'test-only',
  CDS_REPO_ROOT: '/another',
  PERCEPTION_MAP_ORIGIN: 'https://preview.example.com',
  PERCEPTION_MAP_BRANCH: 'prd-agent-feat-reading',
  PERCEPTION_MAP_SHA: 'c'.repeat(40),
  PERCEPTION_STATE: '/another/state',
  NODE_OPTIONS: 'do-not-inherit',
};

test('Self source preview is opt-in and the independent reader receives only its four settings', () => {
  const [reader, controller] = previewPlan(env, root);
  assert.equal(reader.cwd, root);
  assert.deepEqual(Object.keys(reader.env).sort(), [
    'PERCEPTION_MAP_BRANCH',
    'PERCEPTION_MAP_ORIGIN',
    'PERCEPTION_MAP_SHA',
    'PERCEPTION_STATE',
  ]);
  assert.equal(reader.env.PERCEPTION_STATE, path.join(root, '.cds', 'perception'));
  assert.equal(controller.env.CDS_REPO_ROOT, root);
  assert.equal(controller.env.PERCEPTION_MAP_SHA, undefined);
  assert.equal(controller.env.CDS_PERCEPTION_TARGET, env.PERCEPTION_MAP_BRANCH + '@' + env.PERCEPTION_MAP_SHA);
  assert.equal(controller.env.CDS_PREVIEW_PASSWORD, env.CDS_PREVIEW_PASSWORD);
  const bound = previewPlan({ ...env, PERCEPTION_MAP_READ_TOKEN: '1'.repeat(64) }, root);
  assert.equal(bound[0].env.PERCEPTION_MAP_READ_TOKEN, '1'.repeat(64));
  assert.equal(bound[1].env.PERCEPTION_MAP_READ_TOKEN, undefined);
  const managed = { ...env, NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://gateway.example.org:3128' };
  assert.equal(previewPlan(managed, root)[0].env.HTTPS_PROXY, managed.HTTPS_PROXY);
  assert.throws(() => previewPlan({ ...managed, HTTPS_PROXY: 'http://user:pass@gateway.example.org:3128' }, root));
  for (const change of [
    { CDS_PREVIEW_INSTANCE: '0' },
    { CDS_STORAGE_MODE: 'mongo' },
    { PERCEPTION_MAP_BRANCH: 'prd-agent-main' },
    { PERCEPTION_MAP_SHA: '' },
  ])
    assert.throws(() => previewPlan({ ...env, ...change }, root));
});

test(
  'a controller exit restarts only the controller, shutdown stops both and does not restart',
  { timeout: 7000 },
  async (t) => {
    const started = new EventEmitter(),
      calls = [];
    const stop = supervise(previewPlan(env, root), (command, args, options) => {
      assert.equal(command, process.execPath);
      assert.equal(options.shell, false);
      const child = Object.assign(new EventEmitter(), {
        args,
        stopped: false,
        kill(signal) {
          assert.equal(signal, 'SIGTERM');
          this.stopped = true;
          this.emit('close');
        },
      });
      calls.push(child);
      started.emit('child');
      return child;
    });
    t.after(stop);
    assert.deepEqual(
      calls.map((c) => c.args),
      [['perception/live.mjs'], ['dist/index.js']],
    );
    const restarted = once(started, 'child');
    calls[1].emit('close', 1);
    await restarted;
    assert.deepEqual(
      calls.map((c) => c.args),
      [['perception/live.mjs'], ['dist/index.js'], ['dist/index.js']],
    );
    assert.equal(calls[0].stopped, false);
    stop();
    stop();
    assert.ok(calls[0].stopped && calls[2].stopped);
  },
);
