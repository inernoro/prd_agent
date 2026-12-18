import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLink, summary } from './resume.mjs';
import { pickup } from './watch.mjs';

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
