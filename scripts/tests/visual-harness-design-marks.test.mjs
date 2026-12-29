import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  normalizeMarkBox,
  normalizeMarks,
  commitsMatch,
  isProgramManagedCase,
  classifyDesignCases,
  prepareDesignTask,
  verifiedReportId,
} from '../../.claude/skills/create-visual-test-to-kb/scripts/design-acceptance.mjs';

const harnessPath = new URL(
  '../../.claude/skills/create-visual-test-to-kb/scripts/harness.mjs',
  import.meta.url,
);

function assertValidUnitMark(mark) {
  assert.ok(mark && typeof mark === 'object');
  for (const k of ['x', 'y', 'w', 'h']) {
    assert.equal(typeof mark[k], 'number');
    assert.ok(Number.isFinite(mark[k]), `${k} must be finite`);
  }
  assert.ok(mark.x >= 0 && mark.x <= 1, `x=${mark.x} out of [0,1]`);
  assert.ok(mark.y >= 0 && mark.y <= 1, `y=${mark.y} out of [0,1]`);
  assert.ok(mark.w > 0, `w=${mark.w} must be > 0`);
  assert.ok(mark.h > 0, `h=${mark.h} must be > 0`);
  assert.ok(mark.x + mark.w <= 1, `x+w=${mark.x + mark.w} exceeds 1`);
  assert.ok(mark.y + mark.h <= 1, `y+h=${mark.y + mark.h} exceeds 1`);
}

test('normalizeMarkBox normalizes standard viewport boxes and clips boundary overflow cleanly', () => {
  const vp = { width: 1440, height: 900 };
  const exact = normalizeMarkBox({ x: 144, y: 90, w: 288, h: 180 }, vp);
  assertValidUnitMark(exact);
  assert.deepEqual(exact, { x: 0.1, y: 0.1, w: 0.2, h: 0.2 });

  const clippedTopLeft = normalizeMarkBox({ left: -20, top: -15, width: 164, height: 105 }, vp);
  assertValidUnitMark(clippedTopLeft);
  assert.equal(clippedTopLeft.x, 0);
  assert.equal(clippedTopLeft.y, 0);

  const clippedBottomRight = normalizeMarkBox({ px: 1300, py: 800, pw: 300, ph: 200 }, vp);
  assertValidUnitMark(clippedBottomRight);
  assert.ok(clippedBottomRight.x + clippedBottomRight.w <= 1);
  assert.ok(clippedBottomRight.y + clippedBottomRight.h <= 1);

  const full = normalizeMarkBox([0, 0, 1440, 900], vp);
  assertValidUnitMark(full);
  assert.deepEqual(full, { x: 0, y: 0, w: 1, h: 1 });

  // Prime viewport dimensions that often trigger IEEE-754 x+w > 1 rounding overshoot
  const oddEdge = normalizeMarkBox({ x: 400, y: 200, w: 1000, h: 800 }, { width: 1367, height: 769 });
  assertValidUnitMark(oddEdge);
});

test('normalizeMarkBox rejects non-intersecting, zero-area, or invalid viewport inputs', () => {
  const vp = { width: 1440, height: 900 };
  assert.equal(normalizeMarkBox({ x: 1450, y: 100, w: 50, h: 50 }, vp), null);
  assert.equal(normalizeMarkBox({ x: -100, y: 100, w: 80, h: 50 }, vp), null);
  assert.equal(normalizeMarkBox({ x: 100, y: 100, w: 0, h: 50 }, vp), null);
  assert.equal(normalizeMarkBox({ x: 100, y: 100, w: 50, h: -5 }, vp), null);
  assert.equal(normalizeMarkBox({ x: Number.NaN, y: 10, w: 20, h: 20 }, vp), null);
  assert.equal(normalizeMarkBox({ x: 10, y: 10, w: 20, h: 20 }, { width: 0, height: 900 }), null);
});

test('normalizeMarks deduplicates normalized marks and enforces max 32 limit', () => {
  const vp = { width: 1000, height: 1000 };
  const boxes = [
    { x: 100, y: 100, w: 100, h: 100 },
    { left: 100, top: 100, width: 100, height: 100 },
    { x: 2000, y: 100, w: 50, h: 50 },
  ];
  for (let i = 0; i < 40; i += 1) {
    boxes.push({ x: i * 10, y: 20, w: 15, h: 15 });
  }
  const marks = normalizeMarks(boxes, vp);
  assert.equal(marks.length, 32);
  for (const m of marks) assertValidUnitMark(m);
});

test('commitsMatch and classifyDesignCases uphold CDS invariants', () => {
  const fullSha = 'a1696c7b56b2e9b8f38d4c110022334455667788';
  assert.equal(commitsMatch(fullSha, fullSha), true);
  assert.equal(commitsMatch('A1696C7', fullSha), true);
  assert.equal(commitsMatch('a1696c', fullSha), false);
  assert.equal(commitsMatch('b2696c7', fullSha), false);

  const task = {
    id: 'atask_demo',
    cases: [
      { caseId: 'smoke/home', wayId: 'smoke', screenId: 'home', assertions: [{ id: 'render', type: 'equal' }] },
      { caseId: 'visual/home/desktop-light', wayId: 'visual', assertions: [{ id: 'layout', type: 'equal' }] },
      { caseId: 'mece/correctness', wayId: 'mece', assertions: [{ id: 'coverage', type: 'equal' }] },
      { caseId: 'compare/home/desktop-light', wayId: 'compare', assertions: [{ id: 'diff', type: 'image' }] },
      { caseId: 'flow/open-export', wayId: 'flow', assertions: [{ id: 'observed', type: 'equal', expected: 'flow-matched' }] },
      { caseId: 'human/A-02/desktop-light', wayId: 'human', assertions: [{ id: 'review', type: 'review' }] },
      { caseId: 'regress/K-01', wayId: 'regress', assertions: [{ id: 'recheck', type: 'equal', expected: 'fixed' }] },
    ],
  };

  assert.equal(isProgramManagedCase(task.cases[0]), true);
  assert.equal(isProgramManagedCase(task.cases[4]), false);
  const classified = classifyDesignCases(task);
  assert.deepEqual(
    classified.answerable.map((c) => c.caseId),
    ['flow/open-export', 'human/A-02/desktop-light', 'regress/K-01'],
  );
  assert.deepEqual(
    classified.programManaged.map((c) => c.caseId),
    ['smoke/home', 'visual/home/desktop-light', 'mece/correctness', 'compare/home/desktop-light'],
  );
});

test('prepareDesignTask resolves --design/--run, verifies commit consistency, and claims lease', () => {
  const lockedCommit = '0123456789abcdef0123456789abcdef01234567';
  const calls = [];
  const taskObj = {
    id: 'atask_9ec3',
    projectId: 'prd-agent',
    designId: 'DSN-0E5D8912',
    version: 41,
    commit: lockedCommit,
    status: 'pending',
    cases: [
      { caseId: 'flow/open-export', wayId: 'flow', assertions: [{ id: 'observed', type: 'equal' }] },
      { caseId: 'visual/home', wayId: 'visual', assertions: [{ id: 'v', type: 'equal' }] },
    ],
  };

  const runner = (args) => {
    calls.push(args);
    if (args[0] === 'design' && args[1] === 'result') {
      return {
        run: {
          id: 'RUN-001',
          taskId: 'atask_9ec3',
          commit: lockedCommit,
          previewUrl: 'https://preview.example.test',
        },
      };
    }
    if (args[0] === 'acceptance' && args[1] === 'get') {
      return { task: taskObj };
    }
    if (args[0] === 'acceptance' && args[1] === 'claim') {
      return { task: { ...taskObj, status: 'running' }, leaseStored: true };
    }
    throw new Error(`Unexpected cli call: ${args.join(' ')}`);
  };

  const ctx = prepareDesignTask({
    designId: 'DSN-0E5D8912',
    runId: 'RUN-001',
    commit: '0123456',
    agent: 'qa-bot',
    runner,
  });

  assert.equal(ctx.taskId, 'atask_9ec3');
  assert.equal(ctx.commit, lockedCommit);
  assert.equal(ctx.leaseStored, true);
  assert.equal(ctx.answerableCases.length, 1);
  assert.equal(ctx.programCases.length, 1);
  assert.deepEqual(calls, [
    ['design', 'result', 'DSN-0E5D8912', '--run', 'RUN-001'],
    ['acceptance', 'get', 'atask_9ec3'],
    ['acceptance', 'claim', 'atask_9ec3', '--agent', 'qa-bot'],
  ]);

  // Mismatch must fail before claiming
  const preClaimCalls = [];
  assert.throws(() => prepareDesignTask({
    taskId: 'atask_9ec3',
    commit: 'deadbeef0000',
    runner(args) {
      preClaimCalls.push(args);
      if (args[1] === 'get') return { task: taskObj };
      throw new Error('must not reach claim');
    },
  }), /Commit mismatch/);
  assert.deepEqual(preClaimCalls, [['acceptance', 'get', 'atask_9ec3']]);
});

test('harness.mjs exposes design acceptance helpers and records normalized marks in manifest records', () => {
  const source = readFileSync(harnessPath, 'utf8');
  assert.match(source, /from '\.\/design-acceptance\.mjs';/);
  assert.match(source, /const marks = normalizeMarks\(pixelBoxes, boxViewport\);/);
  assert.match(source, /\.\.\.\(marks\.length \? \{ marks \} : \{\}\),/);
});

test('stepHover records both intent and verify cues with shotName and observation window', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const workDir = mkdtempSync(join(tmpdir(), 'harness-stephover-'));
  const prevPw = process.env.PWPATH;
  const fakePwPath = join(workDir, 'fake-pw.cjs');
  const fakePng = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
    'hex',
  );
  writeFileSync(
    fakePwPath,
    `const fs = require('node:fs');
const png = Buffer.from(${JSON.stringify(fakePng.toString('base64'))}, 'base64');
module.exports = {
  chromium: {
    async launch() {
      const page = {
        _ctx: null,
        context() { return this._ctx; },
        on() {},
        off() {},
        mainFrame() { return { url: () => 'https://preview.example.test/models' }; },
        url() { return 'https://preview.example.test/models'; },
        viewportSize() { return { width: 1440, height: 900 }; },
        mouse: { async move() {} },
        async waitForTimeout() {},
        async waitForLoadState() {},
        async waitForFunction() {},
        async evaluate(fn) {
          const s = String(fn);
          if (s.includes('__acc_box')) return true;
          if (s.includes('maxTouchPoints')) return 0;
          if (s.includes('innerText')) return 'gpt-6.3-astra OpenAI '.repeat(10);
          return null;
        },
        locator() {
          return {
            first() { return this; },
            async count() { return 0; },
            async isVisible() { return false; },
          };
        },
        async screenshot({ path }) { fs.writeFileSync(path, Buffer.concat([png, Buffer.alloc(12000)])); },
        async close() {},
      };
      const ctx = {
        async exposeBinding() {},
        async addInitScript() {},
        async newPage() { page._ctx = ctx; return page; },
        async close() {},
      };
      return {
        async newContext() { return ctx; },
        async close() {},
      };
    },
  },
};`,
    'utf8',
  );
  process.env.PWPATH = fakePwPath;
  try {
    const { launch, stepHover, finalizeVideo } = await import(
      `${harnessPath.href}?stephover=${Date.now()}`
    );
    const { browser, ctx, page } = await launch(
      { screenshot: { viewport: { width: 1440, height: 900 } } },
      { recordVideoDir: workDir },
    );
    const boxRect = { x: 200, y: 180, width: 120, height: 32 };
    const locator = {
      first() { return this; },
      async waitFor() {},
      async scrollIntoViewIfNeeded() {},
      async boundingBox() { return boxRect; },
      async elementHandle() { return { async boundingBox() { return boxRect; } }; },
      async hover() {},
    };
    const res = await stepHover(
      page,
      workDir,
      3,
      locator,
      '03-hover-card',
      '悬停模型标签查看供应商悬浮卡',
      { skipReady: true, allowBlockingOverlay: true, settleMs: 10, verifyHoldMs: 120 },
    );
    assert.equal(res.ok, true, res.error || 'stepHover should succeed');
    assert.equal(res.rec.name, '03-hover-card');
    await finalizeVideo(page, ctx, workDir);
    await browser.close();
    const timeline = JSON.parse(readFileSync(join(workDir, 'video-timeline.json'), 'utf8'));
    const intents = timeline.subtitles.filter((c) => c.phase === 'intent');
    const verifies = timeline.subtitles.filter((c) => c.phase === 'verify');
    assert.equal(intents.length, 1);
    assert.equal(verifies.length, 1);
    assert.equal(verifies[0].shotName, '03-hover-card');
    assert.equal(verifies[0].stepNo, 3);
    assert.ok(verifies[0].rawStartSec >= intents[0].rawActionSec);
    assert.ok(verifies[0].rawEndSec > verifies[0].rawStartSec);
    assert.ok(timeline.preserveRanges.some((r) => String(r.reason).includes('03-hover-card')));
  } finally {
    if (prevPw === undefined) delete process.env.PWPATH;
    else process.env.PWPATH = prevPw;
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('standalone checks need no design, mixed task references fail before claim', () => {
  const task = { id: 'task', projectId: 'p', version: 4, commit: '1'.repeat(40), cases: [] };
  const run = { id: 'run', taskId: 'task', version: 4, commit: task.commit };
  const runner = ([group, verb]) => {
    assert.ok(['result', 'get'].includes(verb), 'must not claim an unrelated task');
    return group === 'design' ? { run } : { task };
  };
  const base = { taskId: 'task', projectId: 'p', runner };
  assert.equal(prepareDesignTask({ ...base, claim: false }).designId, '');
  assert.throws(() => prepareDesignTask({ ...base, runId: 'run' }), /Standalone/);
  task.designId = 'DSN-1';
  assert.throws(() => prepareDesignTask({ ...base, projectId: 'q' }), /Project/);
  assert.throws(() => prepareDesignTask({ ...base, designId: 'DSN-2' }), /Design/);
  assert.throws(() => prepareDesignTask({ ...base, runId: 'bad' }), /run/);
  assert.throws(() => prepareDesignTask({ ...base, designId: 'DSN-1', taskId: 'bad' }), /Task/);
  run.version = 3;
  assert.throws(() => prepareDesignTask({ ...base, designId: 'DSN-1' }), /version/);
});

test('only bind the opened report, including after redirection to its raw content', () => {
  const link = 'https://cds.example.test/reports?project=p&report=first';
  const raw = 'https://cds.example.test/api/reports/first/raw';
  assert.equal(verifiedReportId(link, raw, 'first'), 'first');
  assert.equal(verifiedReportId(link, link), 'first');
  assert.equal(verifiedReportId(raw, raw), 'first');
  const share = 'https://cds.example.test/r/share';
  assert.equal(verifiedReportId(share, share, 'first'), 'first');
  assert.throws(() => verifiedReportId(share, share));
  assert.throws(() => verifiedReportId(link, link, 'other'));
  assert.throws(() => verifiedReportId(link, 'https://cds.example.test/reports/other'));
  assert.throws(() => verifiedReportId(link, link.replace('cds.', 'other.')));
  assert.throws(() => verifiedReportId(link, link + '&report=other'));
  assert.throws(() => verifiedReportId(link, raw.replace('first', 'other')));
  assert.throws(() => verifiedReportId('file:///test.html', 'file:///test.html', 'first'));
});
