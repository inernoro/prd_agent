// 只从 CDS 选择已有成片。不得生成、发布或改写作品，不上传未加密的证据。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  announceVerify, createMobileContext, finalizeVideo, holdStatic, launch, loadConfig,
  stepShot, waitForReady, withActionCue, writeManifest,
} from '../.claude/skills/create-visual-test-to-kb/scripts/harness.mjs';

const mode = process.env.FILM_CASE;
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.ok(['main', 'candidate', 'recovery', 'retry-export', 'mobile'].includes(mode));
assert.ok(process.env.E2E_USER && process.env.E2E_PASSWORD);
const origin = 'https://main-prd-agent.miduo.org';
const candidate = 'https://hosted-source-downloads-fix-prd-agent.miduo.org';
const fixed = 'f3369d314af09898341e2a4ff2ebcdae3e3d586b';
const out = join(process.env.RUNNER_TEMP, 'film');
const cfg = loadConfig('.claude/skills/create-visual-test-to-kb/acceptance.config.json');
const notes = { mode, origin, fixed, sessions: [] };
const persist = () => writeFile(join(out, 'observations.json'), JSON.stringify(notes, null, 2));
const endpoint = path => r => new URL(r.url()).origin === origin && new URL(r.url()).pathname === path;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const started = Date.now();
async function version(page, host) {
  const res = await page.request.get(host + '/api/version', { failOnStatusCode: true });
  const { actualCommit } = await res.json();
  assert.match(actualCommit, /^[0-9a-f]{40}$/);
  return actualCommit;
}
async function open(page, session, mobile) {
  session.revision = await version(page, origin);
  if (mode !== 'main') {
    // 单独对照组。只从已部署的修复分支取静态前端文件，不代理任何业务请求或身份凭据。
    assert.equal(await version(page, candidate), fixed);
    session.staticSource = candidate;
    session.assets = [];
    await page.route(url => url.origin === origin && !url.pathname.startsWith('/api/'), async route => {
      const req = route.request();
      const url = new URL(req.url());
      const document = req.resourceType() === 'document' && req.frame() === page.mainFrame();
      const asset = url.pathname.startsWith('/assets/') && ['script','stylesheet','font','image'].includes(req.resourceType());
      if (req.method() !== 'GET' || !(document || asset)) {
        await route.continue();
        return;
      }
      const response = await fetch(candidate + (document ? '/' : url.pathname), { redirect: 'error' });
      const body = Buffer.from(await response.arrayBuffer());
      const contentType = response.headers.get('content-type');
      session.assets.push([url.pathname, response.status, digest(body), contentType]);
      if (asset && req.resourceType() === 'script' && body.includes(Buffer.from('影片画面和配音没有下载完成'))) {
        session.fixedClient = url.pathname;
      }
      await route.fulfill({ status: response.status, contentType, body });
    });
  }
  const root = await page.goto(origin, { waitUntil: 'domcontentloaded' });
  assert.ok(root.ok());
  const press = locator => mobile ? locator.tap() : locator.click();
  const button = name => page.getByRole('button', { name, exact: true });
  const entry = button('登录 / 注册');
  const user = page.locator('input[autocomplete=username]:visible').first();
  await entry.or(user).first().waitFor();
  if (await entry.isVisible()) await press(entry);
  await user.waitFor();
  await page.waitForLoadState('domcontentloaded');
  assert.equal(new URL(page.url()).origin, origin);
  await page.addStyleTag({ content: 'input[autocomplete=username],input[type=password]{-webkit-text-security:disc!important;color:transparent!important;text-shadow:none!important}' });
  await user.fill(process.env.E2E_USER);
  await page.locator('input[autocomplete=current-password]:visible').first().fill(process.env.E2E_PASSWORD);
  const [auth] = await Promise.all([page.waitForResponse(endpoint('/api/v1/auth/login')), press(button('开始身份确认'))]);
  assert.ok(auth.ok() && (await auth.json()).success);
  session.auth = true;
  if (mobile) await button('打开导航菜单').waitFor();
  else await page.locator('nav button[title^="百宝箱"]:visible').or(button(/^(AI\s*)?百宝箱$/)).first().waitFor();
  await holdStatic(page, 1500);
}
let index = 0;
const mobileStages = {
  appearance: 'state', menu: 'entry', tools: 'entry', entry: 'entry',
  works: 'action', chat: 'action', ready: 'state', playing: 'result', pause: 'result', theme: 'state',
};
async function journey(page, session, mobile) {
  const button = name => page.getByRole('button', { name, exact: true });
  const press = locator => mobile ? locator.tap() : locator.click();
  const action = async (name, fn) => {
    session.stage = name;
    await persist();
    return withActionCue(page, name, fn, { leadInMs: 1450, stepNo: index + 1 });
  };
  async function record(key, caption, target, failure = false) {
    const name = String(index + 1 + (mobile ? 30 : 0)).padStart(2, '0') + (mobile ? '-m-' : '-d-') + key;
    await target.waitFor({state: 'visible'});
    // CDS 长连接存在时，以业务控件的可见与内容为准，仍逐次执行录屏工具的页面就绪与截图校验。
    await target.scrollIntoViewIfNeeded();
    await waitForReady(page, {timeout:1500});
    await target.waitFor({state:'visible'});
    const view = await page.evaluate(() => ({
      width: innerWidth, height: innerHeight, overflow: document.documentElement.scrollWidth - innerWidth,
      theme: document.documentElement.dataset.theme, color: getComputedStyle(document.body).backgroundColor,
    }));
    session.views.push({ name, ...view, box: await target.boundingBox() });
    await stepShot(page, out, ++index, name, caption, target, {
      mobileStage: mobile ? mobileStages[key] : undefined,
      skipReady:true, // 前面已执行同一 waitForReady，避免再次等候长连接。
      verifyHoldMs: failure ? 5400 : 2750,
      ...(failure ? { failureEvidence: true, failureReason:caption, failureSeverity: 'P1', color: '#dc2626' } : {}),
    });
    await persist();
  }
  const menu = button('打开导航菜单');
  const tool = page.locator('nav button[title^="百宝箱"]:visible')
    .or(button(/^(?:AI\s*)?百宝箱$/).filter({ visible: true })).first();
  if (mobile) {
    const light = button('切换到浅色');
    if (await light.isVisible()) {
      await action('选择浅色外观', () => press(light));
      await record('appearance', '手机首页已切换到浅色', button('切换到暗色'));
    }
    await action('点开手机导航', () => press(menu));
    await record('menu', '手机导航中可打开百宝箱', tool);
  }
  await action('打开百宝箱', () => press(tool));
  const search = page.getByPlaceholder(/搜索工具|搜索智能体、工具/).filter({ visible:true }).first();
  await record('tools', '百宝箱提供工具搜索入口', search);
  await action('搜索快速创作', () => search.fill('快速创作'));
  const card = page.getByText('快速创作', { exact:true }).filter({ visible:true }).first();
  await card.scrollIntoViewIfNeeded();
  await record('entry', '百宝箱列出快速创作', card);
  const [works] = await action('进入快速创作', () => Promise.all([
    page.waitForResponse(endpoint('/api/quick-creation/works')), press(card),
  ]));
  assert.equal(new URL(page.url()).pathname, '/quick-creation-agent');
  const items = (await works.json()).data.items;
  session.count = items.length;
  const done = items.filter(item => item.kind === 'video' && item.status === 'done');
  const chosen = done.find(item => item.templateId === 'tilt-shift') ?? done.find(item => item.templateId === 'watercolor') ?? done[0];
  assert.ok(chosen, 'No existing completed film on this CDS preview');
  session.id = chosen.runId;
  const work = page.locator('button[data-work="' + session.id + '"],button[data-run-id="' + session.id + '"]').first();
  await work.scrollIntoViewIfNeeded();
  await record('works', '我的作品中已有完成的视频', work);
  const player = page.locator('[data-qc=browser-player]');
  const frame = player.frameLocator('iframe');
  const runPath = '/api/quick-creation/runs/' + session.id;
  if (mode === 'recovery' && !mobile) {
    // 只延迟这个浏览器的第一次预览读取。重试和后续数据仍由原 CDS 服务提供。
    await page.route(u => u.origin === origin && u.pathname === runPath + '/film-bundle', async route => {
      session.pendingAt = Date.now();
      await new Promise(resolve => setTimeout(resolve, 36500));
      await route.continue().catch(() => {});
    }, { times: 1 });
  }
  const [res] = await action('打开这部成片', () => Promise.all([page.waitForResponse(endpoint(runPath)), press(work)]));
  const run = (await res.json()).data;
  assert.ok(run.isOwner && run.bundleUrl && run.status === 'done');
  session.film = { duration: run.durationSec, title: run.title, template: run.templateId };
  if (mobile) {
    const preview = page.getByRole('tablist', {name:'对话与预览'}).getByRole('tab', {name:/预览/});
    await preview.waitFor();
    await record('chat', '手机对话上方显示预览和成片标记', preview);
    if (await preview.getAttribute('aria-selected') !== 'true') {
      await action('点预览切到成片', () => press(preview));
    }
  }
  if (mode === 'recovery' && !mobile) {
    const again = button('重新读取预览');
    await again.waitFor({ timeout: 27500 });
    session.slowNoticeMs = Date.now() - session.pendingAt;
    await record('delay', '测试延迟时可主动重新读取预览', player);
    await action('重新读取同一部影片', () => press(again));
  }
  const play = frame.locator('#play-film:visible, #playback-toggle:visible').first();
  const audio = frame.locator('audio');
  await play.waitFor({ timeout: 195000 });
  await player.scrollIntoViewIfNeeded();
  await record('ready', '播放器已出现，封面可以点播', player);
  const sample = () => audio.evaluate(a => {
    const c = document.querySelector('canvas');
    const small = document.createElement('canvas');
    small.width = 48;
    small.height = 27;
    small.getContext('2d').drawImage(c, 0, 0, 48, 27);
    return { time: a.currentTime, duration: a.duration, paused: a.paused, size: [c.width, c.height],
      pixels: small.toDataURL(), subtitle: document.querySelector('figcaption')?.innerText?.slice(0,80) };
  });
  const observe = async () => {
    const { pixels, ...data } = await sample();
    return { ...data, frame: digest(pixels) };
  };
  if (mode === 'retry-export') {
    // 单项复查导出重试，从真实封面点播后暂停，预览延迟在 recovery 场次单独覆盖。
    await action('点播放核对时间', () => press(play));
    await audio.evaluate(a => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('未开始播放')), 12000);
      a.addEventListener('timeupdate', () => {
        if (!a.paused && a.currentTime > 0) { clearTimeout(timeout); resolve(); }
      });
    }));
    session.begin = await observe();
    await record('playing','播放时间已前进，画面可以观看',player);
    await action('点击画面暂停', () => press(frame.locator('canvas').first()));
    session.paused = await observe();
    assert.ok(session.paused.paused && session.paused.time > session.begin.time);
    await record('pause', '暂停后保留已播放画面', player);
    return exportMovie(page, session, action, record, run);
  }
  await action('点播放并观察画面', () => press(play));
  await page.waitForTimeout(1400);
  session.begin = await observe();
  await page.waitForTimeout(2800);
  session.end = await observe();
  assert.ok(!session.end.paused && session.end.time > session.begin.time + .7, 'Preview clock did not advance');
  assert.notEqual(session.begin.frame, session.end.frame, 'Static canvas');
  await record('playing', '画面变化，播放时间持续前进', player);
  const figure = frame.locator('figure');
  await action('暂停并查看进度', async () => {
    if (!mobile) await figure.hover();
    const pause = frame.getByRole('button', {name:'暂停', exact:true}).first();
    if (await pause.isVisible()) await press(pause);
    else await press(frame.locator('canvas').first());
  });
  if (!(await observe()).paused) {
    const pause = frame.getByRole('button', {name:'暂停',exact:true}).first();
    await press(pause);
  }
  session.paused = await observe();
  assert.ok(session.paused.paused);
  await record('pause', '暂停后保留已播放画面', player);
  const theme = button(/^切换到(深|暗|浅)色(外观)?$/).filter({ visible: true }).first();
  if (await theme.isVisible()) {
    await action('切换页面外观', () => press(theme));
    await record('theme', '切换外观后影片仍停在原位置', player);
    assert.ok(Math.abs((await observe()).time - session.paused.time) < .2);
  }
  if (mobile) return;
  await exportMovie(page, session, action, record, run);
}

async function exportMovie(page, session, action, record, run) {
  const start = page.locator('[data-qc=export-start]:enabled');
  const section = page.locator('[data-qc=export-card]');
  await start.scrollIntoViewIfNeeded();
  const kind = /MP4/i.test(await start.innerText()) ? 'mp4' : 'webm';
  const link = section.getByRole('link', { name: '下载文件' });
  const err = section.locator(':scope > [role=alert]');
  if (mode === 'recovery' || mode === 'retry-export') {
    // 主动断开一次导出读取，验证原始网络错误与用户重试。不得改变其他请求或伪造成功响应。
    const bundle = '/api/quick-creation/runs/' + run.id + '/film-bundle';
    await page.route(u => u.origin === origin && u.pathname === bundle, async route => {
      session.interrupted = true;
      await route.abort('failed');
    }, { times:1 });
    await action('仅中断一次导出取片', () => start.click());
    await err.waitFor();
    session.expectedNotice = await err.innerText();
    assert.ok(session.interrupted && /重试/.test(session.expectedNotice) && !/Failed to fetch/i.test(session.expectedNotice));
    await section.getByRole('button', { name:/服务器导出|下载云端导出的 MP4/ }).first().waitFor();
    await record('recovery', '主动中断后提示重试，并保留服务器导出', section);
  }
  await action('导出 ' + kind.toUpperCase() + ' 文件', () => start.click());
  const status = section.getByRole('status').first();
  await section.getByRole('progressbar').or(err).or(link).first().waitFor({ timeout: 200000 });
  if (await err.isVisible()) {
    session.error = await err.innerText();
    await record('error', '导出未完成，页面显示失败原因', err, true);
    await action('重试导出同一部作品', () => start.click());
  }
  if (!await link.isVisible()) {
    await status.scrollIntoViewIfNeeded();
    await record('progress', '正在合成，页面显示导出进度', status);
    session.progress = await status.innerText();
    await persist();
  }
  await link.or(err).first().waitFor({ timeout: Math.max(35000, (mode === 'retry-export' ? 487000 : 456000) - (Date.now()-started)) });
  if (await err.isVisible()) {
    session.retryError = await err.innerText();
    await record('retry-error', '重试后仍未得到文件', err, true);
    throw Error('Export failed');
  }
  await link.scrollIntoViewIfNeeded();
  await record('export', '合成完成，出现下载文件入口', status);
  const [download] = await action('下载已导出的文件', () => Promise.all([page.waitForEvent('download'), link.click()]));
  assert.ok(download.suggestedFilename().endsWith('.' + kind));
  const file = join(process.env.RUNNER_TEMP, 'export.' + kind);
  await download.saveAs(file);
  assert.equal(await download.failure(), null);
  const probe = JSON.parse(execFileSync('ffprobe', ['-v','error','-show_entries',
    'format=duration:stream=codec_type,codec_name,width,height,duration', '-of','json',file], { encoding: 'utf8' }));
  session.download = { kind, bytes: (await stat(file)).size, sha256: digest(await readFile(file)), ...probe };
  await persist();
  const film = probe.streams.find(s => s.codec_type === 'video');
  assert.ok(film && probe.streams.some(s => s.codec_type === 'audio'));
  assert.ok(Math.abs(+probe.format.duration - run.durationSec) < 1);
  execFileSync('ffmpeg', ['-nostdin','-v','error','-xerror','-i',file,'-map','0:v','-map','0:a','-f','null','-'], {timeout: 75000});
  session.download.completeDecode = true;
  await record('download', '已收到下载文件，云端解码器已读完音视频', link);
  await action('用云端浏览器打开下载原件', async () => {
    await page.goto(pathToFileURL(file).href, { waitUntil:'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2);
    const video = page.locator('video');
    if (await video.evaluate(v => v.paused)) await page.keyboard.press('Space');
    await page.waitForFunction(() => document.querySelector('video').currentTime > 2);
  });
  const video = page.locator('video');
  session.replay = await video.evaluate(v => ({
    time:v.currentTime, width:v.videoWidth, height:v.videoHeight, frames:v.getVideoPlaybackQuality().totalVideoFrames,
  }));
  assert.ok(session.replay.frames > 1 && session.replay.width === film.width);
  // 浏览器原生播放器没有网页正文，保留原始回放画面与解码数据，另在视频时间轴上核验。
  await page.screenshot({ path: join(out, 'native-player.png') });
  await announceVerify(page, '下载原件可以重新播放，画面正常推进', { stepNo:index+1, holdMs:4000 });
}
const desktop = await launch(cfg, { outDir:out, environment:origin, launchArgs:['--disable-quic'] });
async function capture({page,ctx}, mobile) {
  const device = mobile ? 'mobile' : 'desktop';
  const session = { device, views: [], started: new Date().toISOString(), requests: [] };
  notes.sessions.push(session);
  page.setDefaultTimeout(22500);
  page.on('response', res => {
    const url = new URL(res.url());
    if (url.pathname.endsWith('/film-bundle') || url.hostname.endsWith('.myqcloud.com')) {
      session.requests.push({ resource: url.pathname.endsWith('/film-bundle') ? 'bundle' : 'media', status:res.status(),
        type:res.headers()['content-type'], ms:Date.now()-started });
    }
  });
  try {
    session.stage = '登录';
    await open(page, session, mobile);
    await journey(page, session, mobile);
    session.finished = true;
  } catch (err) {
    session.failure = String(err.message).slice(0,370);
    if (session.auth) {
      await page.screenshot({path:join(out,device+'-diagnostic.png')}).catch(()=>{});
      session.current = await page.locator('body').innerText({timeout:2000}).then(t=>t.slice(-1100)).catch(()=>'');
    }
    process.exitCode=1;
  } finally {
    await persist();
    await finalizeVideo(page, ctx, join(out,device), 'walkthrough', {transcode:false});
    writeManifest(out, {target:'快速创作视频预览与导出',branch:mode,commit:session.revision});
  }
}
try {
  if (mode !== 'mobile') await capture(desktop, false);
  else {
    await desktop.ctx.close();
    const phone = await createMobileContext(desktop.browser,cfg, {
      recordVideoDir:join(out,'.phone-video'), mobilePathId:'quick-film', environment:origin,
    });
    await capture(phone,true);
  }
} finally {
  await desktop.browser.close();
  await persist();
}
