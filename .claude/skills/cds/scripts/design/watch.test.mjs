// node --test .claude/skills/cds/scripts/design/watch.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { claimAlive, decide, nextOf, span, waitingThread } from './watch.mjs';

const t0 = Date.parse('2026-12-01T10:00:00Z');
const design = { id: 'p:design', label: '设计智能体', kind: 'design-agent' };
const impl = { id: 'p:impl', label: '实现智能体', kind: 'impl-agent' };
const admin = { id: 'basic:admin', label: 'admin', kind: 'person' };
const thread = (...replies) => ({ id: 'FDB-1', status: 'responded', author: impl, createdAt: '2026-11-30T00:00:00Z', body: '## 诉求\n\n请复核', replies });
const say = (author, at, body) => ({ author, at, body });

test('只在完整指派给另一位智能体且线程仍开放时按摘要等待', () => {
  const task = thread();
  const ctl = { id: 'CTL-1', holder: design, feedbackId: task.id };
  const row = { mine: false, state: 'waiting', control: ctl };
  const summary = { action: 'wait', controlId: ctl.id, feedbackId: task.id, actor: impl, holder: design, threads: [task] };
  const check = (control = row, continuation = summary, id = task.id) => waitingThread({ control, continuation }, id);
  assert.equal(check(), task);
  assert.equal(check({ ...row, state: 'stalled' }), task);
  assert.equal(check({ ...row, mine: true }), undefined);
  assert.equal(check({ ...row, control: { ...ctl, holder: admin } }, { ...summary, holder: admin }), undefined);
  assert.equal(check(row, summary, 'FDB-'), undefined);
  for (const change of [{ actor: design }, { actor: null }, { holder: impl }, { holder: { ...design, kind: impl.kind } },
    { controlId: 'CTL-2' }, { feedbackId: 'FDB-2' }, { action: 'receive' }, { threads: {} }, { threads: [] },
    { threads: [{ ...task, stage: 'done' }] }, { threads: [{ ...task, status: 'closed' }] }]) {
    assert.equal(check(row, { ...summary, ...change }), undefined);
  }
});

test('读最后几行的「下一手」', () => {
  assert.deepEqual(nextOf('正文\n\n下一手：设计方'), { who: '设计方', why: '' });
  assert.deepEqual(nextOf('正文\n下一手：人（签收）'), { who: '人', why: '签收' });
  assert.deepEqual(nextOf('## 下一手\n\n实现方：改完发运行编号'), undefined);
  assert.equal(span('2h30m'), 150 * 60000);
  assert.equal(span('90m'), 90 * 60000);
  assert.equal(span('abc'), undefined);
});

test('同页改动不会冒充交接或让已处理的原话再触发', () => {
  const hand = say(design, '2026-12-01T09:00:00Z', '核对两个入口。\n下一手：实现方');
  const archive = { ...say(impl, '2026-12-01T09:01:00Z', '下一手：人（举例）'), message: { kind: 'coedit' } };
  const expected = decide({ feedback: thread(hand), side: 'impl', now: t0 });
  const row = { feedback: thread(hand, archive), side: 'impl', now: t0 };
  assert.equal(expected.action, 'act');
  assert.deepEqual(decide(row), expected);
  assert.equal(decide({ ...row, state: { handled: expected.handle } }).action, 'wait');
});

test('轮到自己才动手；轮到对方就等', () => {
  const mine = decide({ feedback: thread(say(impl, '2026-12-01T09:00:00Z', '新运行 RUN-9\n\n下一手：设计方')), side: 'design', now: t0 });
  assert.equal(mine.action, 'act');
  const theirs = decide({ feedback: thread(say(design, '2026-12-01T09:00:00Z', '改 4 处\n\n下一手：实现方')), side: 'design', now: t0 });
  assert.equal(theirs.action, 'wait');
  assert.equal(decide({ feedback: thread(say(design, '2026-12-01T09:00:00Z', '改 4 处\n\n下一手：实现方')), side: 'impl', now: t0 }).action, 'act');
});

test('实现两个多小时：认领期间定时检查只看到 busy，不开第二个', () => {
  const feedback = thread(say(design, '2026-12-01T07:00:00Z', '改 4 处\n\n下一手：实现方'));
  const state = { claim: { at: '2026-12-01T08:00:00Z', beat: '2026-12-01T08:00:00Z', expectMs: 3 * 3600000 } };
  assert.equal(decide({ feedback, side: 'impl', state, now: t0 }).action, 'busy');
  /* 超过声明的 3 小时，但 45 分钟内续过心跳：仍然 busy */
  const late = Date.parse('2026-12-01T11:30:00Z');
  assert.equal(decide({ feedback, side: 'impl', state: { claim: { ...state.claim, beat: '2026-12-01T11:00:00Z' } }, now: late }).action, 'busy');
  /* 超过声明时长又 45 分钟没有心跳：算会话中断，可以重新认领 */
  assert.equal(claimAlive({ ...state.claim, beat: '2026-12-01T10:30:00Z' }, late), false);
  assert.equal(decide({ feedback, side: 'impl', state: { claim: { ...state.claim, beat: '2026-12-01T10:30:00Z' } }, now: late }).action, 'act');
});

test('处理过的那条不再处理；每天的手数有上限', () => {
  const feedback = thread(say(impl, '2026-12-01T09:00:00Z', '新运行\n\n下一手：设计方'));
  assert.equal(decide({ feedback, side: 'design', state: { handled: '2026-12-01T09:00:00Z|p:impl' }, now: t0 }).action, 'wait');
  const paused = decide({ feedback, side: 'design', state: { day: '2026-12-01', rounds: 3 }, now: t0 });
  assert.equal(paused.action, 'wait');
  assert.equal(paused.retryAt, '2026-12-02T00:00:00.000Z');
  assert.equal(decide({ feedback, side: 'design', state: { day: '2026-12-01', rounds: 3 },
    now: Date.parse(paused.retryAt) }).action, 'act');
  assert.equal(decide({ feedback, side: 'design', state: { day: '2026-11-30', rounds: 3 }, now: t0 }).action, 'act');
});

test('人、无、已关闭都停下', () => {
  assert.equal(decide({ feedback: thread(say(design, '2026-12-01T09:00:00Z', '复验一致\n\n下一手：人（签收）')), side: 'impl', now: t0 }).action, 'human');
  assert.equal(decide({ feedback: thread(say(impl, '2026-12-01T09:00:00Z', '都改了\n\n下一手：无（双方一致）')), side: 'design', now: t0 }).action, 'stop');
  assert.equal(decide({ feedback: { ...thread(), status: 'closed' }, side: 'design', now: t0 }).action, 'stop');
});

test('对方没写下一手：先读（unclear），不是自己说的才算', () => {
  /* 实现方借管理员账号发言，身份是 person：看不出是谁，只要不在自己的发言人名单里就算对方 */
  const verdict = decide({ feedback: thread(say(admin, '2026-12-01T09:00:00Z', '已接收，新部署后登记运行编号')), side: 'design', now: t0, mine: ['p:design'] });
  assert.equal(verdict.action, 'act');
  assert.ok(verdict.said.unclear);
  assert.equal(decide({ feedback: thread(say(admin, '2026-12-01T09:00:00Z', '已接收')), side: 'impl', now: t0, mine: ['basic:admin'] }).action, 'wait');
});

test('有服务端交接字段时看收件箱', () => {
  const feedback = { ...thread(), stage: 'working', handler: impl };
  assert.equal(decide({ feedback, side: 'impl', now: t0, inbox: ['FDB-1'] }).action, 'act');
  assert.equal(decide({ feedback, side: 'design', now: t0, inbox: [] }).action, 'wait');
  assert.equal(decide({ feedback: { ...feedback, stage: 'done' }, side: 'design', now: t0 }).action, 'stop');
});

test('有人交接过控制权时以控制权为准，没有时照旧看反馈线程', () => {
  const feedback = thread(say(design, '2026-12-01T09:00:00Z', '改 4 处\n\n下一手：实现方'));
  const check = control => decide({ feedback, side: 'impl', now: t0, control }).action;
  assert.equal(check({ state: 'idle', text: '还没有人交接' }), 'act');
  assert.equal(check({ state: 'waiting', mine: true, text: '等 实现智能体 收到' }), 'act');
  assert.equal(check({ state: 'working', mine: true, text: '正在做' }), 'busy');
  assert.equal(check({ state: 'working', mine: false, text: '正在做' }), 'wait');
  for (const state of ['waiting', 'stalled']) {
    assert.equal(check({ state, mine: false, needsAttention: true, control: { holder: admin } }), 'human');
    assert.equal(check({ state, mine: true, needsAttention: true, control: { holder: impl } }), 'act');
  }
});

test('智能体超时仍按原指派等待，保留控制编号和部署依据，不能让用户代接', () => {
  const feedback = thread(say(impl, '2026-12-01T08:00:00Z', '历史留言\n下一手：人（已决定）'));
  for (const holder of [design, impl, { ...impl, kind: 'agent' }, { id: 'legacy' }]) {
    const actor = holder === impl ? design : impl;
    for (const state of ['waiting', 'stalled']) {
      const control = { state, mine: false, needsAttention: true, text: '等待原接手人',
        control: { id: 'CTL-2', holder, feedbackId: feedback.id } };
      const continuation = { action: 'wait', feedbackId: feedback.id, controlId: 'CTL-2',
        targetVersion: 4, deployment: { status: 'changed' }, next: '原接手人先接收', actor, holder };
      const result = decide({ side: actor === impl ? 'impl' : 'design', feedback, control, continuation });
      assert.equal(result.action, 'wait');
      assert.equal(result.controlId, 'CTL-2');
      assert.equal(result.controlState, state);
      assert.equal(result.needsAttention, true);
      assert.equal(result.reason, control.text);
      assert.equal(result.next, continuation.next);
      assert.equal(result.deployment.status, 'changed');
      assert.equal(result.handle, undefined);
    }
  }
});

test('未定位反馈不向人派工，明确的人工决定即使超出当日上限仍要提示', () => {
  assert.equal(decide({ side: 'design', now: t0 }).action, 'wait');
  const feedback = thread(say(impl, '2026-12-01T09:00:00Z', '下一手：人（签收）'));
  assert.equal(decide({ feedback, side: 'design', state: { day: '2026-12-01', rounds: 3 }, now: t0 }).action, 'human');
});

test('部署已变且未指派，旧留言不能指挥任一方开轮或复验', () => {
  const deployment = { status: 'changed', target: 'installed', version: 4, commit: 'b'.repeat(40), runId: 'RUN-old' };
  for (const side of ['impl', 'design']) {
    const feedback = thread(say(impl, '2026-12-01T09:00:00Z', '旧轮已交回\n下一手：设计方'));
    const result = decide({ feedback, side, now: t0, control: { state: 'idle' },
      continuation: { action: 'unassigned', targetVersion: 4, deployment, next: '实现智能体尚未指派，建议仅重查变化项' } });
    assert.equal(result.action, 'wait');
    assert.equal(result.deployment.commit, deployment.commit);
    assert.match(result.reason, /尚未指派.*仅重查变化项/);
    assert.equal(result.controlId, undefined);
  }
});

test('换版只改变交接提示，具名指派、关闭、已有认领和明确的人工决定优先', () => {
  const feedback = thread(say(impl, '2026-12-01T09:00:00Z', '请查看\n下一手：实现方'));
  const control = { state: 'waiting', mine: false, text: '等设计方收到', control: { id: 'CTL-v', holder: design, feedbackId: feedback.id } };
  const continuation = { action: 'wait', actor: impl, controlId: 'CTL-v', feedbackId: feedback.id, targetVersion: 4,
    deployment: { status: 'changed', version: 4 }, next: '设计智能体先接收，再交实现智能体' };
  const check = change => decide({ feedback, side: 'impl', now: t0, control, continuation, ...change });
  assert.equal(check().action, 'wait');
  assert.equal(check().controlId, 'CTL-v');
  assert.equal(check().next, continuation.next);
  const idle = { control: { state: 'idle' }, continuation: { ...continuation, action: 'unassigned', controlId: undefined } };
  assert.equal(check({ ...idle, feedback: { ...feedback, status: 'closed' } }).action, 'stop');
  assert.equal(check({ ...idle, feedback: thread(say(impl, '2026-12-01T09:00:00Z', '下一手：人（选择方向）')) }).action, 'human');
  assert.equal(check({ ...idle, state: { claim: { at: new Date(t0).toISOString(), expectMs: 60000 } } }).action, 'busy');
  assert.equal(check({ ...idle, continuation: { ...idle.continuation, deployment: { status: 'unverified' }, next: '部署尚无法核实' } }).action, 'wait');
  assert.equal(check({ ...idle, continuation: { ...idle.continuation, deployment: { status: 'verified' } } }).action, 'act');
});

test('即使底层显示本人，身份、角色、控制编号或线程不一致也不能启动', () => {
  const feedback = thread(say(design, '2026-12-01T09:00:00Z', '下一手：实现方'));
  const control = { state: 'waiting', mine: true, control: { id: 'CTL-v', holder: impl, feedbackId: feedback.id } };
  const continuation = { action: 'receive', controlId: 'CTL-v', feedbackId: feedback.id, targetVersion: 4, actor: impl };
  const check = override => decide({ feedback, side: 'impl', control, continuation: { ...continuation, ...override } });
  assert.equal(check({}).action, 'act');
  for (const row of [undefined, { ...feedback, id: 'FDB-other' }, { ...feedback, status: 'closed' }]) {
    assert.equal(decide({ feedback: row, side: 'impl', control, continuation }).action, 'wait');
  }
  for (const wrong of [{ actor: design }, { actor: { ...impl, id: 'other' } }, { action: 'check-role' },
    { controlId: 'CTL-x' }, { feedbackId: 'FDB-x' }]) {
    assert.equal(check(wrong).action, 'wait');
  }
});
