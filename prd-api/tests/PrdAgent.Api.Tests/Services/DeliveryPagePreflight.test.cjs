'use strict';

// node --test prd-api/tests/PrdAgent.Api.Tests/Services/DeliveryPagePreflight.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const script = path.resolve(__dirname, '../../../src/PrdAgent.Api/Resources/InformationDelivery/check-delivery.cjs');
const policy = '少于 200 条可单包提交。超过 200 条需分包。';
const answer = '恰好 200 条也要分包，每包必须少于 200 条。少于 200 条可以单包，也允许分包。';
const merged = '提交数量恰好 200 条或超过 200 条时，必须分包。';
const split = '恰好 200 条也要分包。超过 200 条需分包。';

function check(t, html, { source = policy, correction = answer, previous, ids, link } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'map-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, data) => fs.writeFileSync(path.join(root, file), data);
  for (const dir of ['brief', 'knowledge', 'current', 'assets']) fs.mkdirSync(path.join(root, dir));
  fs.copyFileSync(script, path.join(root, 'brief/check-delivery.cjs'));
  const expected = correction ? ['saved'] : [];
  write('brief/task.json', JSON.stringify({
    input: { deliveryCourse: { expectedCorrectionIds: expected } },
    instruction: '补充收到 777 条私信。',
  }));
  write('assets/delivery.json', JSON.stringify({
    openQuestions: [], appliedCorrections: ids ?? expected,
    chapters: [{ title: '条件', narration: '核对原文', steps: ['确认提交条件'], basis: ['操作说明'],
      practice: { question: '先看什么？', answer: '提交条件' } }],
  }));
  write('knowledge/policy.md', source);
  if (correction) write('knowledge/author-corrections.md', correction);
  if (previous) write('current/index.html', previous);
  if (html != null) write('index.html', '<html><body>' + html + '</body></html>');
  if (link) fs.symlinkSync('knowledge/policy.md', path.join(root, 'index.html'));
  const result = spawnSync(process.execPath, [path.join(root, 'brief/check-delivery.cjs')], {
    cwd: os.tmpdir(), timeout: 5000, encoding: 'utf8',
  });
  assert.ifError(result.error);
  return result;
}

test('检查相同数量的每一处，指出第十一处跨条件合写，拆回原句允许交付', t => {
  const before = '<p>超过 200 条需分包。</p>'.repeat(10);
  const bad = check(t, before + '<p>' + merged + '</p>');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /第 11 处/);
  assert.doesNotMatch(bad.stderr, /200/);
  assert.doesNotMatch(bad.stderr, /恰好 200 条也要分包/);
  assert.equal(check(t, before + '<p>' + split + '</p>').status, 0);
});

test('正文、题卡、表头分别判断，行内标签保留原句，空上下文不放行', t => {
  for (const extra of ['<th>200 条</th>', '<p>恰好 200 条时，应分包。</p>',
    '<p>每包必须少于<br>200 条。</p>', '<p>15 条不存在的规则。</p>']) {
    assert.match(check(t, '<p>' + split + '</p>' + extra).stderr, /数量/);
  }
  const exact = '恰好 200 条时，应分包。';
  assert.equal(check(t, '<p>' + exact + '</p>', { correction: exact }).status, 0);
  const page = '<p>恰好 <strong>200</strong>&nbsp;条也要分包。</p><p>每包必须少于 200 条。</p>';
  assert.equal(check(t, page).status, 0);
});

test('作者裁定与保存的可见正文可以作依据，制作要求和隐藏文本不能成为依据', t => {
  assert.equal(check(t, '<p>' + split + '</p>').status, 0);
  assert.match(check(t, '<p>' + split + '</p>', { correction: '' }).stderr, /数量/);
  assert.match(check(t, '<p>补充收到 777 条私信。</p>').stderr, /数量/);
  const prior = '<div>收到 33 份申请。</div><style>项目有 4 个成员。</style>';
  assert.equal(check(t, '<p>收到 33 份申请。</p>', { previous: prior }).status, 0);
  assert.match(check(t, '<p>项目有 4 个成员。</p>', { previous: prior }).stderr, /数量/);
  assert.equal(check(t, '<!-- 201 条 --><p>16:00 周六</p><p>第 3 章</p>').status, 0);
});

test('不能在不同对象之间挪用数字，不把网页中的不可信字符串当作代码', t => {
  const source = '项目包含 12 个模块。';
  assert.match(check(t, '<p>客户包含 12 个名额。</p>', { source }).stderr, /数量/);
  assert.equal(check(t, '<p>' + source + '</p><script>process.exit(9)</script>', { source }).status, 0);
});

test('拒绝缺失或链接的网页，原课程回执校验仍生效', t => {
  assert.notEqual(check(t, null).status, 0);
  if (process.platform !== 'win32') assert.notEqual(check(t, null, { link: true }).status, 0);
  assert.match(check(t, '<p>' + split + '</p>', { ids: [{ id: 'saved' }] }).stderr, /appliedCorrections/);
});

test('保留原句的计数单位或同一主体的同义量词，不将客户变成用户', t => {
  const source = '共接待 3 个客户。材料共 3 页。2 篇。';
  assert.equal(check(t, '<p>共接待 3 位客户。</p><p>3 页。</p><p>2 篇。</p>', { source }).status, 0);
  assert.match(check(t, '<p>共接待 3 位用户。</p>', { source }).stderr, /数量/);
});

test('可见表单的计数不能漏查，脚本字符串和隐藏字段不作正文', t => {
  assert.match(check(t, '<input placeholder="200 条">').stderr, /数量/);
  assert.match(check(t, '<input value="777 条">').stderr, /数量/);
  const page = '<input type=hidden value="777 条"><style>div:after {content:"777 条"}</style>'
    + '<script>const note = "</div><p>777 条</p>"</script><p>' + split + '</p>';
  assert.equal(check(t, page).status, 0);
});
