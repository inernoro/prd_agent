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

function check(t, html, { source = policy, sources, correction = answer, previous, ids, link, step = '确认提交条件', questions = [], timeZoneContext, singleTotal, sourceNames, sourceTitles, replyOnlyDuties, sectionEvidence, actionChecks, spokenPractice, lesson, lessonVersion, requirePracticeFocus, pendingBoundaries } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'map-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, data) => fs.writeFileSync(path.join(root, file), data);
  for (const dir of ['brief', 'knowledge', 'current', 'assets']) fs.mkdirSync(path.join(root, dir));
  fs.copyFileSync(script, path.join(root, 'brief/check-delivery.cjs'));
  const expected = correction ? ['saved'] : [];
  write('brief/task.json', JSON.stringify({
    input: { deliveryCourse: { lessonVersion, requirePracticeFocus, expectedCorrectionIds: expected, timeZoneContext, singleTotal, sourceNames, sourceTitles, replyOnlyDuties, sectionEvidence, actionChecks, spokenPractice }, pendingBoundaries },
    instruction: '补充收到 777 条私信。',
  }));
  write('assets/delivery.json', JSON.stringify({
    lessonVersion, sources, openQuestions: questions, appliedCorrections: ids ?? expected,
    chapters: [{ title: '条件', narration: '核对原文', steps: [step], basis: ['操作说明'],
      practice: { question: '先看什么？', answer: '提交条件' }, ...lesson }],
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

test('练习章讲稿依次读出题目、思考提示与完整答案，不能播放出题要求', t => {
  const spokenPractice = { titles: ['练习和依据'], bridge: '请先想一想。参考答案是，' };
  const practice = { question: '恰好 200 条且到 16:00 整未关闭怎么办？', answer: '分包，审核人逐包明确确认，另须批准超时并记因。' };
  const valid = practice.question + spokenPractice.bridge + practice.answer;
  const trial = (narration, options = {}) => check(t, '<p>按条件提交</p>', {
    spokenPractice, lesson: { title: '练习和依据', practice, narration }, ...options });
  for (const text of ['练习按原始条件和作者裁定判断，不补造数量。', practice.question, practice.answer + practice.question, '不要补造。' + valid]) {
    const result = trial(text);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /第 1 章.*practice.question/);
    assert.doesNotMatch(result.stderr, /逐包明确确认/);
  }
  assert.equal(trial(valid).status, 0);
  assert.equal(trial('等待裁定。', { pendingBoundaries: [{ label: '200 条' }] }).status, 0);
  assert.equal(trial('漏题', { lesson: { title: '练习 和　依据', narration: '漏题' } }).status, 1);
  assert.equal(trial('等候补答。', { questions: ['等于时如何做？'] }).status, 0);
  assert.equal(trial('原稿保留。', { spokenPractice: undefined }).status, 0);
});

test('同一原件不能把文档名和首标题当成两份证据，单独的文件定位保留', t => {
  const sourceNames = [{ position: 1, fileName: '值班版.md', title: '轮班规则' }];
  const duplicate = '《值班版.md》和《轮班规则》';
  const names = ['《轮班规则》｜分工', '《值班版.md》｜分工'];
  const trial = (options, body = '核对交接') => check(t, body, { sourceNames, ...options });
  for (const output of [
    trial({ sources: names }), trial({ questions: [duplicate + '怎样交接？'] }),
    trial({ lesson: { narration: '按' + duplicate + '交接。' } }),
    trial({ lesson: { basis: ['《轮班规则》、 《值班版.md》'] } }),
    trial({}, '<p>《值班版.md》与<b>《轮班规则》</b></p>'),
    trial({}, '<article>《值班版.md》｜分工</article><article>《轮班规则》｜分工</article>'),
  ]) {
    assert.equal(output.status, 1);
    assert.match(output.stderr, /同一份资料/);
    assert.doesNotMatch(output.stderr, /轮班规则|值班版/);
  }
  assert.equal(trial({ sources: ['《轮班规则》（文件名《值班版.md》）'] }).status, 0);
  assert.equal(trial({ sources: ['《轮班规则》｜时限', '《轮班规则》｜分工'] }).status, 0);
  assert.equal(trial({}, duplicate + '是同一份资料。').status, 0);
  assert.equal(trial({}, duplicate + '是同一份资料。' + duplicate + '均要求交接。').status, 1);
  assert.equal(trial({}, '<article><p><strong>《轮班规则》</strong><br>分工</p></article>'
    + '<article><p><strong>《值班版.md》</strong><br>分工</p></article>').status, 1);
  assert.equal(trial({ sources: names, sourceNames: [] }, duplicate).status, 0);
  assert.equal(trial({ sources: names, sourceNames: undefined }).status, 0);
  assert.equal(trial({}, '<p>《轮班规则》与《其他规则》</p>').status, 0);
});

const totalQuestion = '《归档交接说明》“何时分包”未说明“总条数”的统计口径。执行人应按什么口径统计总条数，以判断是否必须分包？';
const completeTotal = '执行人先统计总条数。少于 200 条可以单包提交，也可以分包。恰好 200 条或超过 200 条必须分包。每包必须少于 200 条。';

test('单一总数不凭空要求作者提供统计口径，已有待答事项原样保留', t => {
  const other = '手册和合同的关闭时限不同，应以哪一条为准？';
  for (const q of [totalQuestion, '总条数如何统计？', '应按哪种口径计算总量？']) {
    const result = check(t, '<p>判断提交方式</p>', { source: completeTotal, correction: '', singleTotal: true, questions: [other, q] });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /待答第 2 项.*统计口径.*保留/);
  }
  for (const q of [other, '总条数恰好 200 条如何提交？', '何时统计总条数，谁负责核对？', '是否按总条数确定服务费？']) {
    assert.equal(check(t, '<p>待作者确认</p>', { singleTotal: true, questions: [q] }).status, 0);
  }
  for (const singleTotal of [false, undefined]) {
    assert.equal(check(t, '<p>统计口径尚未覆盖</p>', { singleTotal, questions: [totalQuestion] }).status, 0);
  }
});

test('列表清空后网页和讲稿也不能保留凭空引入的待答口径', t => {
  const opts = { singleTotal: true, source: completeTotal, correction: '' };
  for (const page of ['<p>统计口径尚未覆盖</p>', '<p>未覆盖：“总条数”的统计口径。</p>', '<p>没有说明“总条数”的统计口径。该口径需要作者确认。</p>']) {
    assert.match(check(t, page, opts).stderr, /网页.*统计口径/);
  }
  assert.match(check(t, '<p>统计总条数</p>', { ...opts, lesson: { narration: '总条数的统计口径仍待确认。' } }).stderr, /第 1 章.*统计口径/);
  for (const page of ['<p>执行人先统计总条数。</p>', '<p>无需另设统计口径。</p>', '<p hidden>统计口径尚未覆盖</p><p>查看原文</p>', '<p>执行人统计总条数。</p><p>时限未说明</p>']) {
    assert.equal(check(t, page, opts).status, 0);
  }
});

test('区分教学问答和对作者的追问，检查同一张卡内的未决说明', t => {
  const opts = { singleTotal: true, source: completeTotal, correction: '' };
  const question = '总条数如何统计？';
  assert.equal(check(t, '<h3>总条数如何统计</h3>', { ...opts, lesson: {
    title: question, practice: { question, answer: '执行人先统计总条数。' } } }).status, 0);
  assert.match(check(t, '<p>按总量判断</p>', { ...opts, lesson: {
    practice: { question, answer: '请作者确定。' } } }).stderr, /第 1 章.*统计口径/);
  assert.match(check(t, '<section><h3>统计口径</h3><p>待作者确认</p></section>', opts).stderr, /网页.*统计口径/);
  assert.equal(check(t, '<section><h3>统计口径</h3></section><section><p>待作者确认</p></section>', opts).status, 0);
});

test('只给出关闭时限时，先修正假设的跨时区追问，不能让草稿自行扩展范围', t => {
  const question = '《归档交接说明》“时限与例外”未说明当天 16:00 采用何种时区。跨时区协作时，应按哪一时区判断关闭截止时间？';
  const source = '执行人应在首次提交当天 16:00 前关闭归档任务。';
  for (const item of [question, '16:00 按谁的时区计算？', '若跨时区办理，以谁的当地时间为准？', '如需跨时区，关闭时间如何换算？']) {
    const result = check(t, '<p>关闭时限</p>', { source, correction: '', questions: [item],
      previous: '<p>跨时区办理</p>', timeZoneContext: false });
    assert.equal(result.status, 1, item);
    assert.match(result.stderr, /跨时区/);
    assert.doesNotMatch(result.stderr, /归档交接说明/);
  }
  assert.equal(check(t, '<p>关闭时限</p>', { questions: [question], timeZoneContext: true }).status, 0);
  assert.equal(check(t, '<p>关闭时限</p>', { questions: [question] }).status, 0);
});

test('时区假设与有原文依据的待答事项分别核对，不代作者回答或去掉未决问题', t => {
  const real = ['两份原文分别要求首次提交当天和第二个工作日关闭，应按哪个时限执行？', '恰好 200 条时应如何处理？'];
  assert.equal(check(t, '<p>待裁定</p>', { questions: real, timeZoneContext: false }).status, 0);
  const review = check(t, '<p>待裁定</p>', { questions: [...real, '若跨时区协作，按何处时间？'], timeZoneContext: false });
  assert.equal(review.status, 1);
  assert.match(review.stderr, /第 3 项/);
  assert.match(review.stderr, /保留/);
});

test('时限和记录原因不授权新增记时动作，不能从上版草稿自证', t => {
  const step = '执行人与审核人记录首次提交时间。';
  const source = '归档任务必须在首次提交当天 16:00 前关闭。';
  const correction = '超时仍须逐包确认，还须由审核人明确批准并记录原因。';
  const bad = check(t, '<p>确认截止时间</p>', { step, source, correction, previous: '<p>' + step + '</p>' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /第 1 章.*记录/);
  assert.equal(check(t, '<p>时限</p>', { step, source: source + '双方登记首次提交的时刻。', correction }).status, 0);
  assert.equal(check(t, '<p>时限</p>', { step, source, correction: step }).status, 0);
  for (const valid of ['审核人批准并记录原因。', '查看已记录的首次提交时间。', '无需记录提交时间。', '执行人核对首次提交时间。']) {
    assert.equal(check(t, '<p>时限</p>', { step: valid, source, correction }).status, 0);
  }
});

test('直接宾语和否定范围与 MAP 交回检查一致', t => {
  const errors = [];
  for (const { step, source, allowed } of require('./delivery-time-steps.json')) {
    const trial = check(t, '<p>时限</p>', {
      step, source: policy + '首次提交当天关闭。' + source, correction: '超时须审核人批准并记录原因。',
    });
    if ((trial.status === 0) !== allowed) errors.push([step, source, trial.status]);
  }
  assert.deepEqual(errors, []);
});

test('相同的严格比较可换说法，不能与带等号的条件串用', t => {
  for (const html of ['<p><strong>作者裁定：</strong>超过&nbsp;200&nbsp;条需分包。</p>',
    '<div><p>超过 200 条需分包。</p><span>作者裁定</span></div>']) {
    assert.match(check(t, html, { correction: '不超过 200 条视为一组。' }).stderr, /作者裁定/);
    assert.equal(check(t, html, { correction: '大于 200 条需分包。' }).status, 0);
  }
});

test('清单行内的作者署名也要区分原文和补答，不跨段取出处', t => {
  const line = '作者裁定：恰好 200 条需要分包；超过 200 条需分包。';
  for (const lesson of [{ steps: [line] }, { basis: [line] }]) {
    assert.match(check(t, '<p>检查条件。</p>', { lesson }).stderr, /作者裁定.*原文/);
  }
  for (const html of [
    '<p>《操作说明》：少于 200 条可单包；作者裁定：恰好 200 条也要分包；超过 200 条需分包。</p>',
    '<p>作者<strong>裁定</strong>：超过 200 条需分包。</p>',
    '<li><span class="step-number">02</span><span>作者裁定：恰好 200 条也要分包；超过 200 条需分包。</span></li>',
    '<li>作者裁定：恰好 200 条也要分包；<em>超过</em> 200 条需分包。</li>',
    '<p>作者裁定: 大于 200 条需分包。</p>',
    '<section><p>原文有明确规定。</p><p><strong>作者裁定：超过 200 条需分包。</strong></p></section>',
  ]) {
    assert.match(check(t, html).stderr, /作者裁定.*原文/, html);
    assert.equal(check(t, html, { correction: answer + '超过 200 条时分包。' }).status, 0, html);
  }
  for (const html of [
    '<li>作者裁定：恰好 200 条也要分包；超过 200 条需分包（《操作说明》提交数量）。</li>',
    '<p>作者裁定：恰好 200 条也要分包。原文：超过 200 条需分包。</p>',
    '<p>《操作说明》及作者裁定：恰好 200 条也要分包；超过 200 条需分包。</p>',
    '<p>作者裁定：恰好 200 条也要分包；《操作说明》提交数量：超过 200 条需分包。</p>',
    '<li>作者裁定：恰好 200 条也要分包。<span hidden>超过 200 条需分包。</span></li>',
    '<p>超过 200 条需分包。<strong>作者裁定：</strong>恰好 200 条也要分包。</p>',
    '<p>超过 200 条需分包。作者裁定：恰好 200 条也要分包。</p>',
    '<p>作者裁定：恰好 200 条也要分包。</p><p>超过 200 条需分包。</p>',
  ]) assert.equal(check(t, html).status, 0, html);
});

test('明确署给作者的标题覆盖本卡，限定描述、邻卡与同卡联合署名分开处理', t => {
  const claim = '<p>恰好 200 条必须分包。归档条目总数超过 200 条时必须分包。</p>';
  const original = '<cite>《操作说明》提交数量</cite>';
  for (const heading of ['<strong>作者裁定已明确执行规则</strong>', '<cite>作者补答规定了以下要求</cite>',
    '<h3>作者裁定已确认处理方式</h3>', '<span>作者裁定：</span>']) {
    const html = '<aside>' + heading + claim + '</aside>';
    assert.match(check(t, html + original).stderr, /作者裁定.*原文/);
    assert.match(check(t, html.replace('</', '<span aria-hidden="true">›</span></')).stderr, /作者裁定.*原文/);
    assert.match(check(t, html.replace(claim, claim + '<p style="display:none">《归档要求》</p>')).stderr, /作者裁定.*原文/);
    assert.equal(check(t, html.replace('<aside>', '<aside style="display:none">') + '<span>作者裁定</span>').status, 0);
    assert.equal(check(t, html.replace(claim, '<h3>归档要求 · 提交数量</h3>' + claim), { sourceTitles: ['归档要求'] }).status, 0);
    assert.equal(check(t, html.replace(claim, claim + original)).status, 0);
    assert.equal(check(t, html.replace(claim, '<p>恰好 200 条必须分包。</p>') + claim).status, 0);
    assert.equal(check(t, html, { correction: answer + '超过 200 条必须分包。' }).status, 0);
  }
  for (const note of ['作者裁定仅补充等号边界', '作者裁定未涉及以下规则', '作者裁定明确的每包上限。'])
    assert.equal(check(t, '<aside><strong>' + note + '</strong>' + claim + '</aside>').status, 0);
});

test('作者裁定分区的原件条件须在各自摘要卡内合引', t => {
  const header = '<div><p>作者裁定</p><h2>两项执行缺口均已解决</h2></div>';
  const cite = '<cite>《归档要求》提交数量</cite>';
  const claim = '<p>每包必须少于 200 条。提交总数正好为 200 条或超过 200 条时必须分包。</p>';
  const card = '<article><strong>每包上限与等量边界</strong>' + claim + '</article>';
  const html = '<section><div>' + header + '<div><article>' + cite + '</article>' + card + '</div></div></section>';
  const asDiv = html.replaceAll('article', 'div');
  for (const bad of [html, asDiv, asDiv.replace(cite, '<h3>处理时限</h3>' + cite),
    html.replace(claim, '<div>' + claim + '</div><div>' + cite + '</div>'),
    html.replace(claim, claim + '<div hidden>' + cite + '</div>'),
    html.replace(claim, claim + '<ul><li>逐包提交。</li></ul>'),
    html.replace('每包上限与等量边界', '资料提交'),
    html.replace(claim, claim + '<cite hidden>《归档要求》</cite>'),
    '<section><h2>作者补答</h2>' + card + '</section>'])
    assert.match(check(t, bad).stderr, /作者裁定.*原文/);
  for (const good of [html.replace(claim, claim + cite), html.replace('作者裁定', '执行摘要'),
    html.replace(claim, '<div>' + claim + '</div>' + cite),
    html.replace(claim, claim + '<div>' + cite + '</div>'),
    html.replace('作者裁定', '作者裁定仅补充等号边界'), html.replace('<p>作者', '<p hidden>作者'),
    html.replace(claim, '<blockquote>超过 200 条需分包。</blockquote>' + cite),
    html.replace(card, '<h2>另一个主题</h2>' + card),
    html.replace(claim, '<p>恰好 200 条也要分包。</p>'), '<section>' + header + '</section>' + card,
    '<section>' + card + header + '</section>', '<section>' + header + '<section><h2>资料摘录</h2>' + card + '</section></section>'])
    assert.equal(check(t, good).status, 0, good);
  assert.equal(check(t, html, { correction: answer + '超过 200 条必须分包。' }).status, 0);
});

test('摘要卡和文末的单独作者标签不能覆盖只在原文出现的比较条件', t => {
  const blocks = [
    '<div><b>恰好 200 条必须分包。超过 200 条需分包。每包必须少于 200 条。</b><span>作者裁定</span></div>',
    '<li><cite>作者裁定</cite><br>少于 200 条可以单包，也允许分包。恰好 200 条和超过 200 条都必须分包，每包必须少于 200 条。</li>',
  ];
  for (const html of blocks) {
    const result = check(t, html);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /作者裁定.*原文/);
    assert.equal(check(t, html.replace('作者裁定', '《操作说明》提交数量及作者裁定')).status, 0);
    assert.equal(check(t, html, { correction: answer + '超过 200 条时分包。' }).status, 0);
  }
  assert.equal(check(t, '<p>超过 200 条需分包。</p><p><cite>作者裁定</cite>恰好 200 条也要分包。</p>').status, 0);
  assert.equal(check(t, '<p><cite>归档操作说明·提交数量</cite>超过 200 条需分包。<strong>作者裁定</strong>恰好 200 条也要分包。</p>').status, 0);
});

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

test('允许先判断的讲解顺序，不能擅自规定只有先计数才能开始准备', t => {
  const rule = '数量判断必须发生在准备归档包之前。';
  for (const statement of [rule, '在准备归档包之前，执行人必须先统计数量。', '必须先核对总条数才能准备归档包。']) {
    const result = check(t, '<article><p>' + statement + '</p></article>');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /强制顺序/);
  }
  assert.equal(check(t, '<p>少量归档无需强制分包，但' + rule + '</p>').status, 1);
  assert.equal(check(t, '<p>' + rule + '</p>', { source: '归档包数量不得估计，' + rule }).status, 0);
  assert.equal(check(t, '<p>必须先核对数量，再准备归档包。</p>').status, 1);
  assert.equal(check(t, '<p>是否必须先核对数量，再准备归档包？</p>').status, 0);
  assert.equal(check(t, '<p>先核对数量，再准备归档包。</p>').status, 0);
  assert.equal(check(t, '<p>提交前核对数量，每包必须少于 200 条。</p>').status, 0);
  assert.equal(check(t, '<p>无需在准备归档包之前统计数量。</p>').status, 0);
  assert.equal(check(t, '<p>' + rule + '</p>', { source: '备料要求：准备归档包前，必须先核对总条数。' }).status, 0);
  assert.equal(check(t, '<p>' + rule + '</p>', { correction: '执行人必须先统计数量才能准备归档包。' }).status, 0);
  assert.equal(check(t, '<p>' + rule + '</p>', { source: '不要求在准备归档包之前核对数量。', previous: rule }).status, 1);
  assert.equal(check(t, '<p>提交前核对数量</p>', { lesson: { narration: rule } }).status, 1);
});

test('可独立阅读的出处卡保留原句并就地注明已被替代，别处和隐藏文字不能代替说明', t => {
  const old = '归档任务必须在首次提交后的第二个工作日关闭。';
  const replacement = '作者裁定已替代原时限，改为首次提交当天 16:00 前关闭。';
  const opts = { source: old, correction: '以首次提交当天 16:00 前为准，不采用第二个工作日的说法。' };
  const card = note => '<article><strong>《归档审核规则》</strong><p>使用“分工”和“关闭时限”两节：审核人确认；' + old + '</p>' + note + '</article>';
  const other = '<article>' + replacement + '</article>';
  const result = check(t, other + card('') + other, opts);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /原文出处/);
  assert.equal(check(t, card('<small hidden>' + replacement + '</small>'), opts).status, 1);
  assert.equal(check(t, card('<small>' + replacement + '</small>'), opts).status, 0);
  assert.equal(check(t, card('<small>本条不适用，按作者裁定应于首次提交当天 16:00 前关闭。</small>'), opts).status, 0);
  assert.equal(check(t, card('<small>审批已改为审核人明确确认。</small>'), opts).status, 1);
  assert.equal(check(t, card('').replace('<article>', '<div class="source-item">').replace('</article>', '</div>'), opts).status, 1);
  assert.equal(check(t, card(''), { source: old, correction: '' }).status, 0);
  assert.equal(check(t, card(''), { source: old, correction: '不采用第二个工作日以外的时限。' }).status, 0);
  assert.equal(check(t, card(''), { source: old, correction: '不采用第三个工作日的说法。' }).status, 0);
  assert.equal(check(t, '<article>《其他规则》新员工必须在第二个工作日签到。</article>', opts).status, 0);
});

test('单独读问答也能得到所问时限，其他讲稿提及时刻不能替代答案', t => {
  const actionChecks = { deadlines: [{ clock: '9:30', action: '提交' }] };
  function practice(question, answer) {
    return check(t, '<p>当天 9:30 前提交。</p>', { actionChecks, lesson: { practice: { question, answer } } });
  }
  for (const answer of ['审核后提交。', '10:30 前提交。', '19:30 前提交。']) {
    assert.match(practice('何时由谁提交？', answer).stderr, /练习时限/);
  }
  assert.match(practice('9:30 还是次日，何时提交？', '准备好再提交。').stderr, /练习时限/);
  assert.equal(practice('只考虑确认顺序，何时才能提交？', '确认后。').status, 0);
  assert.equal(practice('几点提交？', '截止时间：09:30 前。').status, 0);
  for (const [question, answer] of [['何时由谁提交？', '执行人于 09：30 前提交。'], ['何时关闭？', '确认后。'],
    ['谁来提交？', '执行人。'], ['超过时限后何时能提交？', '批准后。'], ['什么时候提交？', '上午 9 点 30 分前。']]) {
    assert.equal(practice(question, answer).status, 0);
  }
});

test('超时须批准时，独立讲稿、步骤、答案与网页不能全局否定审批', t => {
  const source = '执行人应在当天 09:30 前完成交接。逾期后主管须批准并记录原因。';
  const actionChecks = { timeoutApproval: true, exceptionCutoff: { action: '完成', clock: '9:30' } };
  const checkOne = (opts, extra = '') => check(t, '<p>' + extra + '</p><p>' + source + '</p>', { source, actionChecks, correction: '', ...opts });
  const error = '资料明确规定了提交顺序与关闭条件，没有要求额外审批。';
  for (const opts of [{ step: '超时仍须逐包确认，但无需批准。' }, { lesson: { narration: error } },
    { step: '正常提交后，超时完成无需审批。' },
    { step: '超时仍须逐包确认，无需批准即可完成。' }, { step: '10:00 前完成无需审批。' },
    { lesson: { practice: { question: '超时怎么办？', answer: '逾期也不必获得批准。' } } }, { page: error }]) {
    assert.match(checkOne(opts, opts.page).stderr, /超时审批/);
  }
  for (const step of ['未超时时，没有要求额外审批。', '按时完成无需批准。', '09:30 前完成不需要批准。', '8:00 前完成无需批准。',
    '提交归档包无需审批。', '未超时完成无需审批。', '已获批准后无需再次审批。', '是否无需批准？', '不能认为无需批准。', '并非无需批准。', '无需批准新设备。',
    '超时仍须批准，无需额外审批材料。', '无需取得原因记录。']) assert.equal(checkOne({ step }).status, 0, step);
  assert.equal(checkOne({ step: error, actionChecks: { reasonWriters: ['主管'] } }).status, 0);
});

test('角色行动汇总的单节依据不能把其他小节的专属条件归到本节', t => {
  const source = '# 交接手册\n\n## 交接顺序\n先填交接单，再通知对方。\n\n## 紧急例外\n接班人无法到场时，值班主管指定代班人。';
  const sectionEvidence = { title: '交接手册', sections: [{ heading: '交接顺序', anchors: [] }, { heading: '紧急例外', anchors: ['接班人无法到场时'] }] };
  const role = '<div><strong>值班主管</strong><p>接班人无法到场时指定代班人。</p></div>';
  const verify = (footer, evidence = sectionEvidence) => check(t, '<section>' + role + '<p>' + footer + '</p></section>', { source, correction: '', sectionEvidence: evidence });
  assert.match(verify('依据：《交接手册》—“交接顺序”').stderr, /紧急例外/);
  for (const f of ['依据：《交接手册》—“紧急例外”', '步骤一依据：《交接手册》—“交接顺序”', '依据：《交接手册》—“交接顺序”、“紧急例外”'])
    assert.equal(verify(f).status, 0, f);
  assert.equal(verify('依据：《交接手册》—“交接顺序”', null).status, 0);
});

test('审批紧接前句或上一步时要连读，明确的已发生情景仍可出题', t => {
  const source = '接班人须在 09:30 之前完成交接。逾期后主管须批准并记录原因。';
  const act = lesson => check(t, '<p>' + source + '</p>', { source, correction: '', actionChecks: { exceptionCutoff: { clock: '9:30', action: '完成' } }, lesson });
  const confirm = '超过 09:30 时，逐项确认仍然适用';
  const approve = '主管还须明确批准并记录超时原因。';
  assert.equal(act({ narration: '例如，任务已超过 9:30。主管仍须逐项确认。' + approve }).status, 0);
  assert.match(act({ steps: [confirm + '。', approve] }).stderr, /时限/);
  assert.match(act({ narration: confirm + '，' + approve }).stderr, /时限/);
});

test('跨小节的责任用合引，避免把末张子卡的依据套给其他角色', t => {
  const sectionEvidence = { title: '交接手册', sections: [
    { heading: '交接顺序', anchors: [] }, { heading: '紧急例外', anchors: ['接班人无法到场时'] },
    { heading: '完成条件', anchors: ['继续负责'] },
  ] };
  const verify = s => check(t, '<section>' + s + '</section>', { sectionEvidence, correction: '' });
  const role = '<div>交班人在交接完成前继续负责。</div><div>接班人无法到场时指定代班人。</div>';
  const footer = '<p>依据：《交接手册》—&ldquo;交接顺序&rdquo;、“紧急例外”';
  assert.match(verify('<div>' + role + footer + '</p></div>').stderr, /完成条件/);
  assert.equal(verify('<div>' + role + footer + '、“完成条件”</p></div>').status, 0);
  const cards = '<article>' + role + '</article><article>先填交接单。' + footer + '</p></article>';
  for (const tail of ['', '<p hidden>空白</p>', '<p aria-hidden="true">依据：《交接手册》—“交接顺序”</p>', '<p> </p>'])
    assert.equal(verify(cards + tail).status, 0, tail);
});

test('同一时限下的分栏标题、编号列表和跨句讲稿共同决定审批条件', t => {
  const actionChecks = { exceptionCutoff: { clock: '9:30', action: '完成' } };
  const source = '接班人须在 09:30 之前完成交接。逾期后主管须批准并记录原因。';
  const run = (html, opts = {}) => check(t, '<p>' + source + '</p>' + html, { source, actionChecks, correction: '', ...opts });
  const panel = h => '<h3>' + h + '</h3><ol><li><span>01</span>主管逐项明确确认。</li><li>02 主管须明确批准超时并记录原因。</li></ol>';
  for (const h of ['超过当天 09:30 后', '晚于 9:30']) assert.match(run(panel(h)).stderr, /时限/);
  const late = '超过当天 9:30 时，逐项明确确认仍然适用。主管还须明确批准并记录超时原因。';
  for (const opt of [{ lesson: { narration: late } }, { step: late }, { lesson: { practice: { question: '逾期怎么办？', answer: late } } }])
    assert.match(run('', opt).stderr, /时限/);
  for (const h of ['逾期后', '达到或超过 9:30 时', '超过 10:30 后', '超过 9:30 提交其他申请后'])
    assert.equal(run(panel(h)).status, 0, h);
  for (const step of ['超过 9:30 后能否完成交接？仍须逐项确认。主管还须批准。', '超过 9:30 时可以浏览。逾期后主管批准。',
    '超过 9:30 时，逐项确认仍然适用。主管随后批准采购申请。', '超过 09:30 时，逐项确认仍然适用。09:30 整也需要主管批准。'])
    assert.equal(run('', { step }).status, 0, step);
});

test('原文规定时刻前完成，超时审批不能偷偷改成超过时刻才需要', t => {
  const actionChecks = { exceptionCutoff: { clock: '9:30', action: '完成' } };
  const source = '接班人须在 09:30 之前完成交接。逾期后主管须批准并记录原因。';
  const checkOne = (html, opts) => check(t, html, { source, actionChecks, correction: '', ...opts });
  const wrong = '超过当天 09:30 时，主管还须批准并记录原因。';
  for (const opts of [{ step: wrong }, { step: '超过 9:30 完成交接时，主管还须批准。' }, { step: '先核对是否超过 9:30。' }, { lesson: { narration: wrong } },
    { lesson: { practice: { question: '例外怎么做？', answer: wrong } } }, { page: wrong },
    { step: '不超过 09:30 时，无需批准。' }]) {
    assert.match(checkOne('<p>' + source + '</p><div>' + (opts.page || '') + '</div>', opts).stderr, /时限/);
  }
  for (const step of [source, '达到或超过 9:30 时，须批准。', '超过9:30后，是否还需要批准？',
    '超过 9:30 提交其他申请时，另请主管批准。', '超过 10:30 时，须批准。', '超过9:30后可以浏览。']) {
    assert.equal(checkOne('<p>' + step + '</p>', { step }).status, 0, step);
  }
});

test('独立讲稿、步骤、练习和网页不能从整点起超时改成超过才超时', t => {
  const actionChecks = { deadlines: [{ clock: '9:30', action: '提交' }] };
  const wrong = '任务超过首次提交当天 09：30 提交时，审核人仍须明确批准。';
  const ok = '09:30 整或之后提交时，审核人仍须明确批准。';
  for (const opts of [{ step: wrong }, { lesson: { narration: wrong } },
    { lesson: { practice: { question: '如何处理？', answer: wrong } } }, { page: wrong }]) {
    const r = check(t, '<p>' + ok + '</p><div>' + (opts.page || '') + '</div>', { actionChecks, ...opts });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /整点/);
  }
  for (const step of [ok, '超过 9:30 关闭时须批准。', '超过 11:30 提交时须批准。', '不超过 9:30 提交的人数。']) {
    assert.equal(check(t, '<p hidden>' + wrong + '</p>', { actionChecks, step }).status, 0);
  }
  assert.equal(check(t, '<p>' + wrong + '</p>').status, 0);
});

test('审核人记录不等于执行人取得记录，允许原文明确授权与否定句', t => {
  const step = '执行人仍须等待审核人逐包明确确认，并取得审核人的明确批准与原因记录。';
  const actionChecks = { reasonWriters: ['审核人'] };
  const result = check(t, '<p>审核人记录原因。</p>', { step, actionChecks });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /取得/);
  assert.equal(check(t, '<p>按原文处理</p>', { step }).status, 0);
  for (const good of ['执行人取得批准，审核人记录原因。', '执行人无需取得原因记录。', '执行人取得批准后关闭。']) {
    assert.equal(check(t, '<p>' + good + '</p>', { actionChecks }).status, 0);
  }
});

test('比较同一动作的有效陈述，保留设问、否定和已作废的原句', t => {
  const actionChecks = { deadlines: [{ clock: '16:00', action: '关闭' }], reasonWriters: ['审核人'] };
  for (const example of ['执行人无需另行取得原因记录。', '执行人不需要取得原因记录。', '执行人无需向审核人取得原因记录。',
    '16:00 整或超过 16:00 关闭时，审核人仍须批准。','已被作者裁定替代的原文：超过 16:00 关闭时需批准。',
    '是否只有超过 16:00 关闭才算超时？请先想一想。参考答案是，不是，16:00 整也算超时。']) {
    assert.equal(check(t, '<p>' + example + '</p>', { actionChecks, lesson: { narration: example } }).status, 0, example);
  }
  for (const step of ['任务超时由执行人记录原因。','超过 16:00 关闭时须批准；16:00 整也算超时。']) {
    assert.equal(check(t, '<p>核对时限</p>', { actionChecks, step }).status, 1, step);
  }
});

test('按总量选择分组时，不能要求先检查尚未形成的各组', t => {
  const bad = '先检查每包都少于 200 条，再按提交总数选择单包或分包。';
  const actionChecks = { groupUnit: '包' };
  for (const [html, lesson] of [[bad, {}], ['查总量', { narration: '先检查每包都少于 200 条。提交数量少于 200 条时，可以单包，也允许分包。' }],
    ['查总量', { steps: ['请先核对每一包的数量，再判断是否要分包。'] }],
    ['查总量', { practice: { question: '如何提交？', answer: bad } }]]) {
    const result = check(t, '<p>' + html + '</p>', { actionChecks, lesson });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /分组/);
  }
  for (const value of ['先核对每包的上限，再按总数决定是否分包。', '不要' + bad,
    '先按总数选择单包或分包，分包后先检查每包都少于 200 条。', '是否先检查每包都少于200条，再按总数决定是否分包？']) {
    assert.equal(check(t, '<p>' + value + '</p>', { actionChecks }).status, 0);
  }
  assert.equal(check(t, '<p>' + bad + '</p>').status, 0);
  assert.equal(check(t, '<p>' + bad + '</p>', { actionChecks: { groupUnit: '批' } }).status, 0);
});

test('数量上限可以先看，拆成相邻步骤的验数仍须核对', t => {
  const actionChecks = { groupUnit: '包' };
  const steps = ['先检查每包都少于 200 条。', '再按提交总数选择单包或分包。'];
  const values = [
    check(t, '<p>先核对每包的数量上限，再按总数决定是否分包。</p>', { actionChecks }),
    check(t, '<p>核对规则</p>', { actionChecks, lesson: { steps } }),
    check(t, '<ol><li>' + steps.join('</li><li>') + '</li></ol>', { actionChecks }),
  ];
  assert.deepEqual(values.map(r => r.status), [0, 1, 1]);
});

test('分组操作先准备再提交，检查第二句，保留上限、职责、否定句和下一批', t => {
  const actionChecks = { groupUnit: '包' };
  const submit = '作者裁定：每包必须少于 200 条。执行人逐包提交归档包。';
  const prepare = '执行人准备归档包。';
  const ordered = (...steps) => check(t, '<p>核对规则</p>', { actionChecks, lesson: { steps } });
  const actual = ordered('少于 200 条可单包提交。', '恰好 200 条必须分包。', '超过 200 条需分包。', submit, prepare);
  assert.match(actual.stderr, /第 1 章.*第 4 步.*提交.*第 5 步.*准备/);
  assert.match(ordered('逐包提交。', '查看审核要求。', '再准备归档包。').stderr, /第 3 步/);
  assert.match(ordered('提交归档包', prepare).stderr, /提交/);
  assert.match(ordered('执行人逐包提交归档包。然后准备归档包。').stderr, /第 1 步.*提交.*准备/);
  assert.match(ordered('提交归档包并记录结果。', prepare).stderr, /提交/);
  assert.equal(ordered('执行人准备归档包。然后逐包提交归档包。').status, 0);
  assert.equal(ordered('不要逐包提交，提交前须核对。', prepare).status, 0);
  assert.equal(ordered('执行人准备归档包。', '执行人逐包提交归档包。', '继续准备下一包。').status, 0);
  const html = '<ol><li>' + submit + '</li><li>' + prepare + '</li></ol>';
  assert.match(check(t, html, { actionChecks }).stderr, /网页.*提交.*准备/);
  assert.equal(check(t, html.replace('</li><li>', '</li></ol><ol><li>'), { actionChecks }).status, 0);
  assert.equal(check(t, html).status, 0);
  assert.equal(ordered('每包必须少于 200 条。', prepare, submit).status, 0);
  for (const first of ['可以单包提交。', '提交前核对总数。', '执行人负责逐包提交归档包。', '不要提交归档包。',
    '是否逐包提交归档包？', '提交第一包。', '提交数据包。'])
    assert.equal(ordered(first, prepare).status, 0, first);
  for (const second of ['已准备好归档包。', '只收集准备归档包的原料。', '准备下一包。', '准备归档包的原始资料。',
    '准备归档包？', '准备数据包。', '准备归档批。', '不要准备归档包。'])
    assert.equal(ordered(submit, second).status, 0, second);
});

test('职责说明和核验已分包的数量，不是重新选择如何分组', t => {
  const actionChecks = { groupUnit: '包' };
  const status = narration => check(t, '<p>看总量</p>', { actionChecks, lesson: { narration } }).status;
  assert.deepEqual(['执行人负责准备归档包。先按总数选择单包或分包，再按所选方式准备各包。',
    '先按总数选择分包。执行人准备归档包。核对并判断每个分包是否少于200条。',
    '执行人准备归档包。审核人不必选择分包方式。',
    '先准备好归档包后，再按总数决定是否分包。'].map(status), [0, 0, 0, 1]);
});

test('同一有序列表按标题和说明逐项读，不跨列表，不把准备原料当作准备各份', t => {
  const a = '<li><span>01</span><div><h3>准备归档包</h3><p>执行人负责准备归档包。资料没有增加其他准备步骤。</p></div></li>';
  const b = '<li><span>02</span><div><h3>按总数确定分包</h3><p>按总量选择适用方式。</p></div></li>';
  const status = (items, groupUnit = '包') => check(t, '<ol>' + items + '</ol>', { actionChecks: { groupUnit } });
  for (const items of [a + b, a + b.replace('按总数确定分包', '判断并分包'), a + '<li hidden>无关项</li>' + b])
    assert.match(status(items).stderr, /分组步骤/);
  for (const items of [b + a, a + '</ol><ol>' + b, a.replaceAll('准备归档包', '准备归档包的原始资料') + b,
    a.replace('执行人负责准备归档包。', '这里只收集原始材料，还不组包。') + b,
    a.replace('<h3>', '<h3 hidden>') + b, a + b.replace('按总数确定分包', '是否需要分包？'),
    a + b.replace('按总数确定分包', '核对分包数量上限'), '<li>查看原文<ol>' + a + '</ol></li>' + b])
    assert.equal(status(items).status, 0, items);
  assert.equal(status(a + b, '批').status, 0);
  assert.match(status(a.replace('01', '步骤一') + b.replace('02', '步骤二')).stderr, /分组步骤/);
  assert.match(status(a.replace('</li>', '') + b).stderr, /分组步骤/);
  assert.equal(status('<li>准备归档包。</li></ol><ol><li>按总数确定分包。</li>').status, 0);
  assert.equal(status('<li>准备归档包。</li><li>按总数判断是否分包？</li>').status, 0);
});

test('章节有序步骤按数量拆分属于选择动作，按原料、职责、否定与已选方式不误拦', t => {
  const a = '执行人准备归档包。', b = '执行人按数量条件分包，每包必须少于 60 份。';
  const run = steps => check(t, '<p>核对正文</p>', { actionChecks: { groupUnit: '包' }, lesson: { steps } });
  assert.match(run([a, b]).stderr, /分组步骤/);
  assert.equal(run([a, '按总数判断是否分包？']).status, 0);
  for (const steps of [[b, a], ['执行人准备归档包所需的资料。', b], ['执行人负责准备归档包。', b],
    ['不要先准备归档包。', b], [a, '执行人按总数核对分包后每包的条数。'], [a, '执行人无需按数量条件分包。'],
    [a, '按总数分批。']]) assert.equal(run(steps).status, 0, steps.join(''));
});

test('相邻步骤先选择分组方式再准备实际各份，说明上限与备料不受影响', t => {
  const actionChecks = { groupUnit: '包' };
  const prepare = '执行人准备归档包，并确保每个归档包少于 200 条。';
  const choose = '执行人按总数条件选择允许的单包或分包方式。';
  const course = (first, second, rules = actionChecks) =>
    check(t, '<p>按总数选择</p>', { actionChecks: rules, lesson: { steps: [first, second] } });
  assert.match(course(prepare, choose).stderr, /分组步骤/);
  assert.match(check(t, '<ol><li>' + prepare + '</li><li>' + choose + '</li></ol>', { actionChecks }).stderr, /分组步骤/);
  assert.match(course('先组好每一批。', '再按总数决定是否分批。', { groupUnit: '批' }).stderr, /分组步骤/);
  for (const first of ['先准备归档包的原始资料。', '每个归档包必须少于 200 条。', '不要先准备归档包。',
    '是否要先准备归档包？', '准备审核批次。', '核对每个包的数量上限。'])
    assert.equal(course(first, choose).status, 0, first);
  assert.equal(course(choose, prepare).status, 0);
  assert.equal(course(prepare, choose, {}).status, 0);
  assert.equal(course(prepare, choose, { groupUnit: '批' }).status, 0);
});

test('独立规则卡按卡内署名核对，标题不算第二条规则，邻卡不能补出处', t => {
  for (const tag of ['article', 'figure', 'blockquote', 'div', 'section']) {
    const card = '<' + tag + '><h3>数量与每包上限</h3><p>恰好 200 条或超过 200 条必须分包。</p><span>作者裁定</span></' + tag + '>';
    const source = '<cite>《归档要求》</cite>';
    assert.match(check(t, card + source).stderr, /作者裁定.*原文/, tag);
    assert.equal(check(t, card.replace('<span>', source + '<span>')).status, 0);
    assert.equal(check(t, card.replace('<span>', '<span hidden>')).status, 0);
    assert.equal(check(t, card.replace('或超过 200 条', '')).status, 0);
  }
  const separate = '<article><h3>两个来源</h3><p>超过200条需分包。</p><p>恰好200条需分包。<span>作者裁定</span></p></article>';
  assert.equal(check(t, separate).status, 0);
});

test('显式联合署名可用原件标题和小节，不允许用隐藏出处或其他标题', t => {
  const config = { source: '# 归档要求\n## 提交数量\n' + policy, sourceNames: [{ fileName: '要求.md', title: '归档要求', position: 1 }] };
  const run = citation => check(t, '<article><h3>数量</h3><p>超过200条需分包。</p>' + citation + '<span>作者裁定</span></article>', config).status;
  assert.deepEqual(['<span>归档要求 · 提交数量</span>', '<span>归档说明 · 提交数量</span>',
    '<cite style="display:none">《归档要求》</cite>', '<cite hidden>《归档要求》</cite>', '<cite>《归档要求》</cite>'].map(run), [0, 1, 1, 1, 0]);
});

test('单署原件的时限卡不能混入补答才有的责任，邻卡和隐藏说明不能补署', t => {
  const config = { sourceTitles: ['归档要求'], source: '在首次提交当天 16:00 前关闭。',
    correction: '必须全部确认后由执行人关闭任务。', replyOnlyDuties: [{ after: '确认', role: '执行人', action: '关闭' }] };
  const text = '全部归档包确认后，执行人必须在首次提交当天 16:00 前关闭归档任务。';
  const card = (body, extra = '') => '<article><div>当天 16:00 前</div><span>《归档要求》</span><p>'
    + body + '</p>' + extra + '</article><article><span>作者裁定</span><p>另一张卡</p></article>';
  for (const extra of ['', '<span hidden>作者裁定</span>', '<span style="display:none">作者裁定</span>']) {
    const result = check(t, card(text, extra), config);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /作者补答/);
  }
  assert.equal(check(t, card(text, '<span>作者裁定</span>'), config).status, 0);
  assert.equal(check(t, card(text, '<p>上述关闭职责依据作者裁定。</p>'), config).status, 0);
  assert.equal(check(t, '<div style="display:none">' + card(text) + '</div><p>核对归档</p>', config).status, 0);
  for (const label of ['《归档要求》·关闭时限', '归档要求 · 关闭时限', '《归档要求》<i hidden>作者裁定</i>'])
    assert.equal(check(t, card(text).replace('《归档要求》', label), config).status, 1);
  assert.equal(check(t, card('全部确认后由执行人关闭任务，未确认则继续等待。'), config).status, 1);
  const specific = { ...config, replyOnlyDuties: [{ after: '复核', role: '值班员', action: '提交', target: '事故报告' }] };
  assert.equal(check(t, card('复核后由值班员提交交接单。'), specific).status, 0);
  assert.equal(check(t, card('复核后由值班员提交事故报告。'), specific).status, 1);
  for (const body of ['首次提交当天 16:00 前关闭。', '全部确认后，执行人提交说明。',
    '全部确认后，管理员关闭任务。', '全部确认后，执行人关闭任务吗？'])
    assert.equal(check(t, card(body), config).status, 0);
  assert.equal(check(t, card(text), { ...config, replyOnlyDuties: [] }).status, 0);
});

test('原件时限的署名覆盖标题与段落，超时审批、记录和后续关闭分别追溯补答', t => {
  const cfg = { sourceTitles: ['归档要求'], source: '归档任务必须在首次提交当天 16:00 前关闭。',
    correction: '必须全部确认后由执行人关闭任务。超时仍须逐包确认，还须由审核人明确批准并记录原因。',
    replyOnlyDuties: [{ after: '确认', role: '执行人', action: '关闭' }, { after: '超时', role: '审核人', action: '批准' },
      { after: '超时', role: '审核人', action: '记录原因' }] };
  const card = (tag, text, extra = '') => '<article><' + tag + '>《归档要求》· 关闭时限</' + tag
    + '><h3>首次提交当天 16:00 前</h3><p>' + text + '</p>' + extra + '</article><aside>作者裁定</aside>';
  const timeout = '发生超时，审核人仍须逐包确认，还须明确批准并记录原因。';
  const close = '全部归档包确认后仍由执行人关闭任务。';
  for (const [tag, text] of [['p', '全部确认后由执行人关闭任务。'], ['span', close],
    ['h4', '全部确认后，仍然由执行人关闭任务。'], ['p', timeout], ['cite', '若逾期，审核人必须记录原因。'],
    ['strong', '超时仍须由审核人批准。'], ['p', '这是当前采用的原文时限。' + timeout + close]]) {
    assert.match(check(t, card(tag, text), cfg).stderr, /作者补答/);
  }
  for (const text of ['16:00 整尚未关闭即算超时，审核人须明确批准并记录原因。', '超时不免除逐包确认，审核人还须明确批准并记录原因。', '发生超时，审核人须明确批准；记录原因。'])
    assert.match(check(t, card('p', text), cfg).stderr, /作者补答/);
  assert.equal(check(t, card('p', '作者裁定：' + timeout + '全部确认后由谁关闭任务？'), cfg).status, 0);
  for (const extra of ['<p hidden>作者裁定</p>', '<p>作者裁定未涉及此项。</p>', '<p>作者裁定未规定此项。</p>', '<div><p>作者补答</p></div>'])
    assert.match(check(t, card('p', timeout, extra), cfg).stderr, /作者补答/);
  for (const credit of ['作者裁定：', '上述分工依据作者补答。', '替代裁定：'])
    assert.equal(check(t, card('p', timeout, '<p>' + credit + '</p>'), cfg).status, 0);
  for (const text of ['超时时主管明确批准并记录原因。', '逾期后审核人仍须逐包确认。', '逾期，审核人是否须批准并记录原因？',
    '超时后审核人无需批准并记录原因。', '审核人对未超时的任务记录原因。', '审核人按时批准并记录原因。', '全部确认后不再由执行人关闭任务。'])
    assert.equal(check(t, card('p', text), cfg).status, 0, text);
  assert.equal(check(t, card('p', timeout).replace('关闭时限</p>', '关闭时限是原来的依据，请对照。</p>'), cfg).status, 0);
  const edition = '<div><p>归档要求 · 操作版</p><h1>先判断，再提交</h1><p>' + close + '</p></div>';
  assert.equal(check(t, edition, cfg).status, 0);
  assert.match(check(t, edition.replace('操作版', '关闭时限'), cfg).stderr, /作者补答/);
});

test('同名原件没有别名时仍能用标题联合署名', t => {
  const card = '<article><h3>数量</h3><p>超过200条需分包。</p><span>归档要求 · 提交数量</span><span>作者裁定</span></article>';
  assert.equal(check(t, card, { sourceNames: [], sourceTitles: ['归档要求'] }).status, 0);
  assert.equal(check(t, card, { sourceNames: [], sourceTitles: ['其他要求'] }).status, 1);
});

test('分镜和错题提示必须保留完整规则，不能跳过否定、跨句拼接或截掉前提', t => {
  const trial = (narration, labels, focus) => check(t, '<p>' + narration + '</p>', {
    lessonVersion: 2, requirePracticeFocus: true, correction: '', source: narration,
    lesson: { narration, scene: { kind: 'decision', labels },
      practice: { question: '开始下雨时讲解员怎么办？', choices: ['讲解员停止观测', '直接返回'], correct: 0,
        answer: '讲解员停止观测。要有安全确认。', focus } },
  });
  const rule = '下雨时，讲解员停止观测。';
  const good = ['下雨时', '讲解员停止观测'];
  const ok = trial(rule, good, rule);
  assert.equal(ok.status, 0, ok.stderr);
  for (const [line, a, b] of [
    ['雨停不代表可以返回。', '雨停', '可以返回'],
    ['雨刚停，先等候。安全已确认，才能返回。', '雨刚停', '才能返回'],
    ['未到场且未确认时，先等候。', '未确认时', '先等候'],
    ['手续齐全，允许离开是错误的。', '手续齐全', '允许离开'],
  ]) assert.notEqual(trial(line, [a, b], line).status, 0, line);
  for (const focus of [undefined, '讲解员停止观测。', '可以返回。'])
    assert.notEqual(trial(rule, good, focus).status, 0, focus);
});

test('教与考一致，禁止代签不能作为正确做法或可选动作', t => {
  const rule = '如有缺席，讲解员标记缺席者，不能替缺席者签到。';
  const narration = '领队把名单交给讲解员。' + rule + '迟到者留在室内。';
  const handoff = { kind: 'handoff', labels: ['领队', '讲解员'] };
  function trial(correct, answer, focus = rule, scene = handoff) {
    return check(t, '<p>' + narration + '</p>', { lessonVersion: 2, requirePracticeFocus: true, correction: '', source: narration,
      lesson: { narration, scene,
        practice: { question: '有人没来如何操作？', choices: ['标记缺席者', '替缺席者签到'], correct, answer, focus } },
    });
  }
  const ok = trial(0, '标记缺席者。按实际情况操作。');
  assert.equal(ok.status, 0, ok.stderr);
  assert.notEqual(trial(1, '替缺席者签到是错误的。').status, 0);
  assert.notEqual(trial(1, '替缺席者签到。').status, 0);
  assert.notEqual(trial(0, '标记缺席者。', '迟到者留在室内。').status, 0);
  assert.notEqual(trial(0, '标记缺席者。', rule, { kind: 'options', labels: ['标记缺席者', '替缺席者签到'] }).status, 0);
  assert.notEqual(trial(0, '标记缺席者。', rule, { ...handoff, labels: [...handoff.labels].reverse() }).status, 0);
});

test('一章多镜头随本句配音切换，不允许借用前句、反转否定或重叠', t => {
  const first = '交班人把记录交给接班人。';
  const focus = '记录不全时，接班人请作者补充。';
  const narration = first + focus;
  const next = { sentence: 2, kind: 'decision', labels: ['记录不全时', '接班人请作者补充'] };
  const trial = shots => check(t, '<p>' + narration + '</p>', { lessonVersion: 2, requirePracticeFocus: true,
    correction: '', source: narration, lesson: { narration, shots, scene: { kind: 'handoff', labels: ['交班人', '接班人'] },
      practice: { question: '遗漏了一条记录怎么办？', choices: ['忽略', '请作者补充'], correct: 1,
        answer: '请作者补充。保留依据。', focus } },
  });
  const ok = trial([next]);
  assert.equal(ok.status, 0, ok.stderr);
  for (const bad of [[next, next], [{ ...next, sentence: 1 }], [{ ...next, sentence: 7 }],
    [{ ...next, labels: ['交班人', '请作者补充'] }], [{ ...next, labels: ['全时', '接班人请作者补充'] }]])
    assert.notEqual(trial(bad).status, 0);
});

test('纠正误读必须同时展示误解与澄清，只能把澄清后的做法判为正确', t => {
  function trial(left, right, correct = 1, kind = 'correction') {
    const narration = left + '，' + right + '。';
    const choices = ['必须填写', '可以留空'];
    return check(t, '<p>' + narration + '</p>', { lessonVersion: 2, requirePracticeFocus: true,
      correction: '', source: narration, lesson: { narration, scene: { kind, labels: [left, right] },
        practice: { question: '只想提交附件怎么办？', choices, correct,
          answer: choices[correct] + '。请对照原文。', focus: narration } },
    });
  }
  const good = trial('有人误以为必须填写', '其实可以留空');
  assert.equal(good.status, 0, good.stderr);
  assert.notEqual(trial('有人误以为必须填写', '其实可以留空', 0).status, 0);
  assert.notEqual(trial('有人误以为必须填写', '也许可以留空').status, 0);
  assert.notEqual(trial('附件已上传', '其实可以留空').status, 0);
  assert.notEqual(trial('省略了例外时', '读者可能误以为必须填写', 0, 'decision').status, 0);
  assert.notEqual(trial('已准备好', '必须填写是错误的', 0, 'decision').status, 0);
});

test('不从误解中截取一个可选动作，后一分句否定的说法也不能作正答', t => {
  function trial(left, right, kind, choices, correct) {
    const narration = left + '，' + right + '。';
    return check(t, '<p>' + narration + '</p>', { lessonVersion: 2, requirePracticeFocus: true, correction: '', source: narration,
      lesson: { narration, scene: { kind, labels: kind === 'options' ? choices : [left, right] },
        practice: { question: '怎样操作？', choices, correct, answer: choices[correct] + '。请按原文行动。', focus: narration } },
    });
  }
  const choices = ['删除原文', '保留原文'];
  assert.notEqual(trial('有人误以为可以删除原文', '其实必须保留原文', 'options', choices, 1).status, 0);
  assert.notEqual(trial('必须填写提示词', '这是误解', 'decision', ['必须填写提示词', '提示词可留空'], 0).status, 0);
});
