// 只读取本次修复预览中已经生成的同一部作品，所有证据加密上传。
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
assert.ok(['inspect','watch','download','timeout','export-timeout','touch'].includes(mode));
assert.ok(process.env.E2E_USER && process.env.E2E_PASSWORD);
const title = '雨后的小纸船';
const origin = 'https://hosted-source-downloads-fix-prd-agent.miduo.org';
const fixed = process.env.FILM_REVISION || 'f3369d314af09898341e2a4ff2ebcdae3e3d586b';
assert.match(fixed,/^[a-f0-9]{40}$/);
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
  assert.equal(session.revision, fixed);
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
  const mine = items.filter(item => item.kind === 'video' && item.title?.includes(title));
  session.match = mine.map(item => [item.runId,item.status]);
  await persist();
  assert.equal(mine.length,1,'需要核对刚提交的任务');
  const chosen=mine[0];
  assert.ok(chosen, 'No existing completed film on this CDS preview');
  session.id = chosen.runId;
  assert.equal(digest(session.id),'333750a779c10c708db8f075f12b550b7ec2e0ef3bc08315a2a474a834b732b2');
  const work = page.locator('button[data-work="' + session.id + '"],button[data-run-id="' + session.id + '"]').first();
  await work.scrollIntoViewIfNeeded();
  await record('works', '从我的作品选择本次生成的影片', work);
  const player = page.locator('[data-qc=browser-player]');
  const frame = player.frameLocator('iframe');
  const runPath = '/api/quick-creation/runs/' + session.id;
  if (mode === 'timeout' || mode === 'export-timeout') {
    assert.ok(process.env.FILM_REVISION);
    session.storage=[];
    // 首次仅附测试标记。慢读发生在修复预览真实 R2 对象流中，浏览器不伪造响应或改变时钟。
    await page.route(u => u.origin===origin && u.pathname===runPath+'/film-bundle', async route => {
      const req=route.request();
      const preview=new URL(req.url()).searchParams.get('player')==='true';
      // R2 部署的导出先取播放器，再取 JSON。只标记点击导出后的第一步及其重试。
      if (!preview || (mode==='export-timeout' && !session.exportAt)) return route.continue();
      const label=session.storage.length?'retry':'slow';
      session.storage.push({at:Date.now(),preview,label});
      return route.continue({headers:{...req.headers(),'x-qc-storage-check':label}});
    });
  }
  const [res] = await action('打开这部成片', () => Promise.all([page.waitForResponse(endpoint(runPath)), press(work)]));
  const run = (await res.json()).data;
  session.state={status:run.status,stage:run.stage,error:run.failure?.message,hasBundle:!!run.bundleUrl};
  await persist();
  if(mode==='watch'){
    assert.ok(run.isOwner);
    const reading=async()=> {
      const body=await page.locator('body').innerText();
      return body.slice(-800);
    };
    session.states=[];
    while(Date.now()-started < 386000) {
      await page.waitForTimeout(6500);
      session.screen=await reading();
      const progress=page.locator('[data-qc=run-stage]:visible,[data-qc=run-progress]:visible,[data-qc=browser-player]:visible').first();
      const visible=await progress.isVisible();
      const stage=session.screen.match(/\d+\s*\/\s*\d+\s*幕已完成/)?.[0];
      if (visible && stage && !session.states.some(s=>s.stage===stage)){
        session.states.push({stage,at:Date.now()});
        await record('making'+session.states.length,'查看已完成的分幕数量',progress);
      }
      await persist();
      if (await player.isVisible() || /生成失败|创作失败|未能完成|没有做完|重试当前|重做这一幕|需要处理|已暂停|重新生成|已完成全部/.test(session.screen))break;
    }
    session.screen=await reading();
    if(await player.isVisible()) await record('complete','制作结束，播放器已显示',player);
    return;
  }
  if(mode==='inspect') {
    assert.ok(run.isOwner);
    await page.waitForTimeout(5200);
    const stage=page.locator('[data-qc=run-stage]:visible,[data-qc=run-progress]:visible,[data-qc=browser-player]:visible').first();
    session.screen=(await page.locator('body').innerText()).slice(-1400);
    if(await stage.isVisible()) await record('state','查看作品当前状态',stage);
    return;
  }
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
  if (mode==='timeout'){
    const again=player.getByRole('button',{name:'重新打开',exact:true});
    const slow=player.getByRole('button',{name:'重新读取预览',exact:true});
    await slow.waitFor({timeout:26000});
    session.slowNoticeMs=Date.now()-session.storage[0].at;
    await record('delay','素材仍在读取，出现主动重新读取入口',player);
    await again.waitFor({timeout:80000});
    session.timeoutMs=Date.now()-session.storage[0].at;
    session.expectedNotice=await player.innerText();
    await persist();
    assert.ok(session.timeoutMs>=64000 && /超时/.test(session.expectedNotice));
    await record('timeout','超过等候时限后可以重新打开，作品仍在',player);
    await action('重新打开同一部影片',()=>again.click());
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
  if(mode==='timeout') assert.equal(session.storage.length,2);
  if(mode==='export-timeout') {
    // 让生产代码中的 120 秒单片缓存自然到期，确保重新取回真实对象。
    await holdStatic(page,126000);
    return exportMovie(page,session,action,record,run);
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
  if (mobile || mode==='timeout') return;
  await exportMovie(page, session, action, record, run);
}

async function exportMovie(page, session, action, record, run) {
  const start = page.locator('[data-qc=export-start]:enabled');
  const section = page.locator('[data-qc=export-card]');
  await start.scrollIntoViewIfNeeded();
  const kind = /MP4/i.test(await start.innerText()) ? 'mp4' : 'webm';
  const link = section.getByRole('link', { name: '下载文件' });
  const err = section.locator(':scope > [role=alert]');
  if (mode==='export-timeout') {
    await action('导出同一部影片，观察慢读提示',()=>{
      session.exportAt = Date.now();
      return start.click();
    });
    await err.waitFor({timeout:85000});
    session.timeoutMs=Date.now()-session.storage[0].at;
    session.expectedNotice=await err.innerText();
    await persist();
    assert.ok(session.timeoutMs>=64000 && /超时/.test(session.expectedNotice));
    await record('timeout','导出读取超时，作品仍可重新导出',section);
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
  if (mode==='export-timeout') assert.equal(session.storage.length,2);
  await link.or(err).first().waitFor({timeout:Math.max(35000,483000-(Date.now()-started))});
  if (await err.isVisible()) {
    session.retryError = await err.innerText();
    await record('retry-error', '重试后仍未得到文件', err, true);
    throw Error('Export failed');
  }
  await link.scrollIntoViewIfNeeded();
  await record('export', '合成完成，出现下载文件入口', status);
  const [download] = await action('下载已导出的文件', () => Promise.all([page.waitForEvent('download'), link.click()]));
  assert.ok(download.suggestedFilename().endsWith('.' + kind));
  const file = join(out, 'export.' + kind);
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
    session.failure = String(err.message).replace(/https?:\/\/\S+/g,'[站点]').slice(0,370);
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
  if (mode !== 'touch') await capture(desktop, false);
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
