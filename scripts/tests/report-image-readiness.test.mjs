import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { reportAssetFailure, interactiveLoginOrigin, readLoadedEvidenceImage, readReportReceipt, reportDelivery, reportEntryState,
  waitForConsoleLogin } from '../../.claude/skills/create-visual-test-to-kb/scripts/report-view.mjs';

const deeplink = 'https://cds.example.test/reports?folder=f%2d1&project=p&report=r&tab=a%20b';
const archive = { mode: 'cds', projectId: 'p', folderId: 'f-1', cdsReportId: 'r', deeplink };

test('交互核验须用原始回执，同站登录完成后才可打开原报告', async () => {
  const receipt = readReportReceipt(JSON.stringify(archive));
  const origin = 'https://cds.example.test';
  for (const host of ['', 'https://other.test', 'http://cds.example.test', origin + ':8900']) {
    assert.throws(() => interactiveLoginOrigin(receipt, host));
  }
  assert.throws(() => interactiveLoginOrigin(null, origin));
  const calls = [];
  await waitForConsoleLogin({
    async goto(url) { calls.push(url); },
    async waitForURL(matches) {
      assert.equal(matches(new URL('https://other.test/project-list')), false);
      assert.equal(matches(new URL(origin + '/login')), false);
      assert.equal(matches(new URL(origin + '/project-list')), true);
    },
  }, interactiveLoginOrigin(receipt, origin));
  assert.deepEqual(calls, [origin + '/login']);
  assert.equal(reportDelivery(receipt.deeplink, origin + '/project-list'), null);
  assert.equal(reportDelivery(receipt.deeplink, deeplink).url, deeplink);
});

test('归档和历史回执均原样交付核验地址，保留参数顺序与编码', () => {
  const opened = 'https://cds.example.test/reports?project=p&report=r&folder=f-1&tab=a+b#fig-2';
  for (const receipt of [
    '进度\n' + JSON.stringify(archive) + '\n结束',
    JSON.stringify({ ok: true, data: { id: 'r', url: deeplink } }, null, 2),
  ]) {
    const entry = readReportReceipt(receipt);
    assert.deepEqual(reportDelivery(entry.deeplink, opened),
      { url: deeplink, markdown: '[打开验收报告](<' + deeplink + '>)' });
  }
  const root = deeplink.replace('folder=f%2d1&', '');
  assert.equal(readReportReceipt(JSON.stringify({ ...archive, folderId: null, deeplink: root })).deeplink, root);
});

test('回执混入其他报告、文件夹抄错或跳转后位置变化时拒绝交付', () => {
  const row = JSON.stringify(archive);
  for (const wrong of [
    deeplink.replace('f%2d1', 'truncated'), deeplink.replace('project=p', 'project=q'),
    deeplink.replace('report=r', 'report=s'), deeplink + '&folder=f-1', deeplink + '&report=r',
    deeplink.replace('folder=f%2d1&', ''),
  ]) {
    assert.throws(() => readReportReceipt(JSON.stringify({ ...archive, deeplink: wrong })));
    assert.throws(() => reportDelivery(deeplink, wrong));
  }
  for (const bad of ['', deeplink, row + '\n' + row, JSON.stringify({ mode: 'local' })]) {
    assert.throws(() => readReportReceipt(bad));
  }
  assert.throws(() => reportDelivery(deeplink, deeplink.replace('cds.', 'other.')));
  assert.throws(() => reportDelivery(deeplink, deeplink, 's'));
  assert.equal(reportDelivery(deeplink, 'https://cds.example.test/api/reports/r/raw'), null);
  assert.equal(reportDelivery(deeplink, 'https://cds.example.test/login'), null);
  assert.equal(reportDelivery('file:///tmp/a.html', 'file:///tmp/a.html'), null);
});

const src = 'https://reports.example.test/figure.png';
const options = { role: '正文图', timeoutMs: 1000 };

function screenshot(properties = {}) {
  return Object.assign(new EventTarget(), {
    src, currentSrc: src, isConnected: true, complete: true,
    naturalWidth: 1360, naturalHeight: 846, decodes: 0,
    async decode() {
      this.decodes++;
      assert.ok(this.complete, '懒加载结束前不得解码');
    },
  }, properties);
}

function assertClean(image) {
  for (const event of ['load', 'error']) assert.equal(getEventListeners(image, event).length, 0);
}

test('线上打开校验的四处读图均使用同一加载判定，独立改动该判定也会触发回归', () => {
  const base = '.claude/skills/create-visual-test-to-kb/scripts/';
  const verifier = readFileSync(new URL('../../' + base + 'verify-open.mjs', import.meta.url), 'utf8');
  assert.match(verifier, /\.evaluate\(readLoadedEvidenceImage, .*timeoutMs: settleTimeoutMs.*timeout: settleTimeoutMs/);
  assert.match(verifier, /waitForFunction\(reportEntryState,/);
  for (const role of ['导航缩略图', '首屏大图', '证据缩略图', '正文图']) {
    assert.match(verifier, new RegExp(`await readEvidenceImageSource\\([^;]*?['"]${role}['"]\\)`));
  }
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const filter = workflow.split(/^ +release_scripts: *$/m)[1]?.split(/^ +[\w-]+: *$/m)[0] ?? '';
  for (const script of ['report-view.mjs', 'verify-open.mjs']) assert.ok(filter.includes(base + script));
});

test('控制台停留在访问范围页时识别项目正文入口，不会中断加载中的报告', () => {
  const page = (pathname, elements = []) => ({
    location: { pathname },
    document: { querySelector: selector => elements.find(item => selector.includes(item)) },
  });
  const gate = 'section[role="alert"]:has(> h1) a[href="/project-list"]';
  assert.equal(reportEntryState(page('/reports')), false);
  assert.equal(reportEntryState(page('/login')), 'login');
  assert.equal(reportEntryState(page('/reports', [gate])), 'owner-gate');
  assert.equal(reportEntryState(page('/project-list', [gate])), false);
  assert.equal(reportEntryState(page('/reports', [gate, 'iframe[sandbox][srcdoc]'])), 'report');
  assert.equal(reportEntryState(page('/reports', ['#reportBody'])), 'report');
});

test('同址缩略图已显示，正文图即使有尺寸也要等本次 load，且只解码一次', async () => {
  const thumbnail = screenshot();
  const figure = screenshot({ complete: false });
  assert.equal(await readLoadedEvidenceImage(thumbnail, options), src);
  const pending = readLoadedEvidenceImage(figure, options);
  figure.naturalWidth = 0;
  thumbnail.dispatchEvent(new Event('load'));
  await Promise.resolve();
  assert.equal(figure.decodes, 0);
  Object.assign(figure, { complete: true, naturalWidth: 1360 });
  figure.dispatchEvent(new Event('load'));
  assert.equal(await pending, src);
  assert.equal(figure.decodes, 1);
  assert.equal(thumbnail.decodes, 1);
  assertClean(figure);
});

test('真实加载失败及已结束的破图直接报错，不进行解码或重试', async () => {
  const image = screenshot({ complete: false });
  const pending = readLoadedEvidenceImage(image, options);
  image.dispatchEvent(new Event('error'));
  await assert.rejects(pending, /正文图加载失败/);
  assert.equal(image.decodes, 0);
  assertClean(image);
  for (const fields of [{ naturalWidth: 0 }, { naturalHeight: 0 }, { currentSrc: '' }, { src: '' }]) {
    const broken = screenshot(fields);
    await assert.rejects(readLoadedEvidenceImage(broken, options), /正文图(加载失败|缺少图片地址)/);
    assert.equal(broken.decodes, 0);
  }
});

test('坏数据解码失败，不能把原图存在当作通过', async () => {
  const image = screenshot({ async decode() { this.decodes++; throw new Error('invalid data'); } });
  await assert.rejects(readLoadedEvidenceImage(image, options), /正文图解码失败/);
  assert.equal(image.decodes, 1);
});

test('仅认可同一张内容寻址原图的恢复，换域、换摘要或恢复仍失败都拒绝', async () => {
  const asset = 'https://assets.example.test/api/reports/assets/' + 'a'.repeat(64) + '.png';
  const candidate = asset + '?retry=1';
  const picture = screenshot({ src: asset, complete: false });
  const pending = readLoadedEvidenceImage(picture, options);
  picture.srcset = candidate;
  picture.dispatchEvent(new Event('error'));
  assert.equal(picture.decodes, 0);
  Object.assign(picture, { currentSrc: candidate, complete: true });
  picture.dispatchEvent(new Event('load'));
  assert.equal(await pending, asset);
  assert.equal(picture.decodes, 1);
  assertClean(picture);
  for (const currentSrc of [candidate.replace('assets.', 'else.'), candidate.replace('aaa', 'bbb'),
    candidate + '&other=1', src + '?retry=1']) {
    const other = screenshot({ src: asset, srcset: currentSrc, currentSrc });
    await assert.rejects(readLoadedEvidenceImage(other, options), /候选图片/);
  }
  const broken = screenshot({ src: asset, complete: false });
  const failed = readLoadedEvidenceImage(broken, options);
  broken.srcset = candidate;
  broken.dispatchEvent(new Event('error'));
  broken.dispatchEvent(new Event('error'));
  await assert.rejects(failed, /加载失败/);
  assertClean(broken);
});

test('解码途中切换图片或移除节点应失败', async () => {
  for (const change of [{ currentSrc: src + '?other' }, { src: src + '?other' }, { isConnected: false }]) {
    const image = screenshot({ async decode() { Object.assign(this, change); } });
    await assert.rejects(readLoadedEvidenceImage(image, options), /核对期间发生变化/);
  }
});

test('加载与解码均受超时约束，未完成时释放监听器', async () => {
  const short = { ...options, timeoutMs: 20 };
  const loading = screenshot({ complete: false });
  await assert.rejects(readLoadedEvidenceImage(loading, short), /正文图加载超时/);
  assertClean(loading);
  const decoding = screenshot({ decode() { return new Promise(() => {}); } });
  await assert.rejects(readLoadedEvidenceImage(decoding, short), /正文图解码超时/);
  assertClean(decoding);
});

test('第一次 400 后处于退避期也等待同图解码，等待超时照常失败', async () => {
  const asset = 'https://assets.example.test/api/reports/assets/' + 'a'.repeat(64) + '.png';
  const picture = screenshot({ src: asset, complete: true, currentSrc: '', naturalWidth: 0, dataset: { reportRetry: 'waiting' } });
  const pending = readLoadedEvidenceImage(picture, options);
  delete picture.dataset.reportRetry;
  Object.assign(picture, { currentSrc: asset + '?retry=1', srcset: asset + '?retry=1', naturalWidth: 720 });
  picture.dispatchEvent(new Event('load'));
  assert.equal(await pending, asset);
  assertClean(picture);
  const stalled = screenshot({ src: asset, complete: true, currentSrc: '', naturalWidth: 0, dataset: { reportRetry: 'waiting' } });
  await assert.rejects(readLoadedEvidenceImage(stalled, { ...options, timeoutMs: 25 }), /加载超时/);
  assertClean(stalled);
});

test('图片异常只记录摘要前缀和有固定格式的链路回执，拒绝回显鉴权参数、响应正文和 Cookie', () => {
  const url = 'https://assets.example.test/api/reports/assets/' + 'b'.repeat(64) + '.png';
  const headers = { 'cf-ray': 'a6d3239cc8822ed8-LAX', 'cf-cache-status': 'EXPIRED', 'set-cookie': 'private', 'x-cds-request-id': 'bad input' };
  const fault = reportAssetFailure(url + '?signature=private', 'HTTP 400', headers);
  assert.equal(fault, '报告图片 bbbbbbbbbbbb 加载异常 HTTP 400 cds=- ray=a6d3239cc8822ed8-LAX cache=EXPIRED');
  assert.equal(reportAssetFailure(url + '?retry=1', 'HTTP 400', { 'x-cds-request-id': '35b2d38a', 'cf-ray': 'invalid' }),
    '报告图片 bbbbbbbbbbbb 重试异常 HTTP 400 cds=35b2d38a ray=- cache=-');
  assert.equal(reportAssetFailure('https://example.test/img.png', 'HTTP 400', headers), '');
});
