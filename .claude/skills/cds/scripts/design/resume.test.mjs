import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLink, summary, readFailure } from './resume.mjs';
import { pickup, pass } from './watch.mjs';

const url = 'https://cds.example.test/design?project=app&design=DSN-12BC&version=4';
const link = parseLink(url);
const actor = { id: 'implementer', kind: 'impl-agent' };
const options = { design: link.design, feedback: 'FDB-1234', side: 'impl', expect: '15m' };
function fixture() {
  const ctl = { id: 'CTL-1', holder: actor, feedbackId: options.feedback };
  const row = { designId: link.design, version: 5, control: ctl, state: 'waiting', mine: true };
  const continuation = { actor, designId: link.design, action: 'receive', feedbackId: ctl.feedbackId, controlId: ctl.id,
    targetVersion: 4, threads: [{ id: ctl.feedbackId }] };
  const page = { items: [row], projectId: link.project, actorId: actor.id, continuation };
  const api = args => {
    if (args[0] === 'control') return structuredClone(page);
    assert.deepEqual(args, ['control-accept', link.design, '--control-id', 'CTL-1', '--feedback-id', 'FDB-1234', '--expect', '15m']);
    row.state = 'working';
    ctl.accepted = { doing: '核对实施目标' };
    return { result: { id: ctl.id } };
  };
  return { api, page, continuation, row };
}
test('链接仅能选择单一站点、项目、稿件和正整数版本', () => {
  for (const value of [url.replace('https:', 'http:'),url.replace('//','//other@'),url+'&project=other',url+'&version=6',
    url.replace('DSN-12BC','../bad'),url.replace('=4','=0'), url.replace('/design','/login')])
    assert.throws(() => parseLink(value));
});
test('单链接只读。链接版本、最新和目标独立，读到换版就停止', () => {
  const { page, continuation } = fixture();
  const draft = { designId: link.design, latestVersion: 5, implementationTargetVersion: 4, versionHistory: [{ version: 4 }] };
  const get = name => ({ control: page, intake: { designs: [draft] } })[name];
  const data = summary(link, get);
  assert.deepEqual([data.linkVersion,data.latestVersion,data.targetVersion,data.readOnly],[4,5,4,true]);
  continuation.targetVersion = 5;
  assert.throws(() => summary(link, get));
});
test('档案按链接版读取，迟到的目标和串稿回执不能用作接手依据', () => {
  const { page, continuation } = fixture();
  continuation.archiveAvailable = true;
  const draft = { designId: link.design, latestVersion: 5, implementationTargetVersion: 4, versionHistory: [{ version: 3 }] };
  const archive = { projectId: link.project, designId: link.design, latestVersion: 5, version: 3,
    targetVersion: 4, screens: [], actorId: page.actorId, controlId: continuation.controlId, readOnly: true };
  const get = (name, ...args) => {
    if (name === 'archive') assert.deepEqual(args, [link.design, '--version', '3']);
    return ({ control: page, intake: { designs: [draft] }, archive })[name];
  };
  const old = { ...link, version: 3 };
  assert.equal(summary(old, get).archive.version, 3);
  for (const change of [{ actorId: 'changed' }, { controlId: 'changed' }, { targetVersion: 3 }, { version: 4 }, { designId: 'other' }, { latestVersion: 6 }]) {
    assert.throws(() => summary(old, (key, ...args) => key === 'archive' ? { ...archive, ...change } : get(key, ...args)));
  }
  delete continuation.archiveAvailable;
  assert.match(summary(old, get).archiveUnavailable, /缺少延续档案/);
});
test('仅按同一角色和指定控制权领取一次，重复到达不抢占', () => {
  const { api } = fixture();
  assert.equal(pickup(options, api).action, 'accepted');
  assert.equal(pickup(options, api).action, 'busy');
});
test('不能靠作者、管理身份、旧会话、过期版本或留言触发接收', () => {
  for (const change of [f => f.row.mine = false, f => f.row.state = 'stalled',
    f => f.continuation.actor = { ...actor,kind: 'design-agent' }, f => f.continuation.targetVersion = null,
    f => f.continuation.controlId = 'other',f => f.continuation.threads = [],
    f => f.row.control.feedbackId = 'other', f => f.page.actorId = 'admin', f => delete f.page.continuation]) {
    const f = fixture();
    change(f);
    const action = pickup(options, args => { assert.equal(args[0], 'control'); return f.api(args); }).action;
    assert.ok(['hold','wait'].includes(action));
  }
});
test('交接过程中换手，回读失败不报告成功', () => {
  const f = fixture();
  const result = pickup(options, args => {
    const data = f.api(args);
    if (args[0] === 'control-accept') f.row.control.id = 'changed';
    return data;
  });
  assert.equal(result.action,'hold');
});

test('交出必须有当轮本人结果、相反角色和相同反馈编号，接手与交出独立确认', () => {
  const { page, row } = fixture();
  const peer = { id: 'designer', kind: 'design-agent' };
  const reply = { author: actor, at: '2026-12-01T13:15:00Z', body: '已更新运行\n下一手：设计方' };
  row.state = 'working';
  row.control.accepted = { at: '2026-12-01T12:15:00Z' };
  row.control.from = peer;
  const args = { ...options, controlId: row.control.id, note: '复验本轮' };
  let writes = 0;
  const api = ([command]) => {
    if (command === 'control') return structuredClone(page);
    if (command === 'feedback-assignees') return { projectId: link.project, items: [peer, actor] };
    if (command === 'feedback') return { projectId: link.project, designId: link.design,
      items: [{ id: options.feedback, replies: [reply] }] };
    assert.equal(command, 'control-give');
    writes++;
    row.control = { id: 'CTL-2', feedbackId: options.feedback, holder: peer };
    row.mine = false;
    return { result: { id: 'CTL-2' } };
  };
  assert.equal(pass({ ...args, to: actor.id }, api).action, 'hold');
  assert.equal(pass({ ...args, controlId: 'stale' }, api).action, 'hold');
  assert.equal(writes, 0);
  assert.equal(pass(args, api).action, 'given');
  assert.equal(pass(args, api).action, 'hold');
  assert.equal(writes, 1);
});

test('接收后用最新部署给出下一步，保留原验收编号，不复述过期指派', () => {
  const { api, continuation } = fixture();
  const change = { status: 'changed', commit: 'b'.repeat(40), runId: 'RUN-old' };
  const received = pickup(options, args => {
    const result = api(args);
    if (args[0] === 'control-accept') Object.assign(continuation, {
      next: '本轮只供追溯，请核实新提交', deployment: change, run: { id: 'RUN-old' },
    });
    return result;
  });
  assert.equal(received.action, 'accepted');
  assert.equal(received.next, continuation.next);
  assert.deepEqual(received.deployment, change);
  assert.equal(received.runId, 'RUN-old');
});

test('接收回读若已换了任务线程则不执行旧任务', () => {
  const { api, continuation } = fixture();
  const received = pickup(options, args => {
    const result = api(args);
    if (args[0] === 'control-accept') continuation.feedbackId = 'FDB-changed';
    return result;
  });
  assert.equal(received.action, 'hold');
});

test('回读失败区分网关、授权和缺失，不转述响应正文或可疑请求号', () => {
  const empty = readFailure({ readFailure: 'empty_response', trace: 'ab345678', error: 'secret' });
  assert.match(empty, /空白 HTTP 400.*原授权.*ab345678/);
  assert.doesNotMatch(empty, /权限|secret/);
  assert.match(readFailure({ readFailure: 'access_denied' }), /拒绝读取/);
  const missing = { readFailure: 'access_denied', httpStatus: 403, reason: 'design_project_credential_required',
    trace: 'ab345678', error: 'secret' };
  assert.match(readFailure(missing), /同项目授权.*实施能力.*ab345678/);
  assert.doesNotMatch(readFailure(missing), /secret/);
  assert.doesNotMatch(readFailure({ ...missing, httpStatus: 401 }), /实施能力/);
  assert.match(readFailure({ readFailure: 'missing' }), /稿件编号/);
  assert.doesNotMatch(readFailure({ trace: 'secret', error: 'secret' }), /权限|secret/);
});

test('单链接接续可找到主稿，不继承对方的实施版或接收人', () => {
  const { page, continuation } = fixture();
  const parent = { designId: 'DSN-main', latestVersion: 41, implementationTargetVersion: 41 };
  const draft = { designId: link.design, latestVersion: 5, implementationTargetVersion: 4, versionHistory: [{ version: 4 }],
    parentLink: { parentId: parent.designId, revision: 1 } };
  continuation.relations = { parent: { designId: parent.designId, latestVersion: 41, targetVersion: 41 }, children: [] };
  const get = name => ({ control: page, intake: { designs: [draft, parent] } })[name];
  const result = summary(link, get);
  const next = parseLink(result.relations.parent.url);
  assert.equal(next.design, parent.designId);
  assert.equal(next.project, link.project);
  assert.equal(next.host, link.host);
  assert.equal(result.targetVersion, 4);
  assert.equal(result.actor.id, actor.id);
  assert.ok(result.readOnly);
  parent.latestVersion++;
  assert.throws(() => summary(link, get), /关联稿件/);
  draft.parentLink.parentId = null;
  assert.throws(() => summary(link, get), /关联稿件/);
});
