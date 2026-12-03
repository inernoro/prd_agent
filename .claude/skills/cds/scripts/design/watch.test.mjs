// node --test .claude/skills/cds/scripts/design/watch.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { claimAlive, decide, nextOf, span } from './watch.mjs';

const t0 = Date.parse('2026-12-01T10:00:00Z');
const design = { id: 'p:design', label: '设计智能体', kind: 'design-agent' };
const impl = { id: 'p:impl', label: '实现智能体', kind: 'impl-agent' };
const admin = { id: 'basic:admin', label: 'admin', kind: 'person' };
const thread = (...replies) => ({ id: 'FDB-1', status: 'responded', author: impl, createdAt: '2026-11-30T00:00:00Z', body: '## 诉求\n\n请复核', replies });
const say = (author, at, body) => ({ author, at, body });

test('读最后几行的「下一手」', () => {
  assert.deepEqual(nextOf('正文\n\n下一手：设计方'), { who: '设计方', why: '' });
  assert.deepEqual(nextOf('正文\n下一手：人（签收）'), { who: '人', why: '签收' });
  assert.deepEqual(nextOf('## 下一手\n\n实现方：改完发运行编号'), undefined);
  assert.equal(span('2h30m'), 150 * 60000);
  assert.equal(span('90m'), 90 * 60000);
  assert.equal(span('abc'), undefined);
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
  assert.equal(decide({ feedback, side: 'design', state: { day: '2026-12-01', rounds: 3 }, now: t0 }).action, 'human');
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
  assert.equal(check({ state: 'waiting', mine: false, needsAttention: true, text: '等太久' }), 'human');
  assert.equal(check({ state: 'stalled', mine: false, needsAttention: true, text: '可能停了' }), 'human');
});
