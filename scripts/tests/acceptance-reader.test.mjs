// 使用归档器本身生成一个长图注样本。在带导航的外层窗口内验证初始视角、翻页和放大。
// 在仓库根目录运行 node scripts/tests/acceptance-reader.test.mjs，需要 Python、FFmpeg 和验收所用的 Chromium。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadPlaywright } from '../../.claude/skills/create-visual-test-to-kb/scripts/playwright-runtime.mjs';
import { auditReader } from '../../.claude/skills/create-visual-test-to-kb/scripts/reader-check.mjs';

const cwd = fileURLToPath(new URL('../../.claude/skills/create-visual-test-to-kb/scripts/', import.meta.url));
function sample(device) {
  return execFileSync('python3', ['-B', '-c', String.raw`
import base64, subprocess, sys, archive_report as ar

video = subprocess.check_output([
    "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=s=1440x1080:r=5:d=3",
    "-c:v", "libx264", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "-"
])
shots, sources, evidence = [], {}, []
sizes = [(1220,900 if sys.argv[1] == 'tall-desktop' else 768), (375,812)]
if sys.argv[1] == "mobile":
    sizes.reverse()
for n, (w,h) in enumerate(sizes, 1):
    name = f"0{n}-open"
    cap = "查看这条证据，核对修改前后的两处文字。" * 16
    src = f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}"><rect width="100%" height="100%" fill="green"/></svg>'
    url = 'data:image/svg+xml;base64,' + base64.b64encode(src.encode()).decode()
    sources['fig-' + name] = url
    shots.append(dict(name=name, caption=cap, warnings=[], marks=[dict(x=.61,y=.7,w=.27,h=.2)]))
    evidence.append(ar._with_figure_anchor(name, f"![{cap}]({url})"))
desktop = sys.argv[1] != 'mobile'
cues = [dict(text='找到两个库的三份资料，能看出同名文件所属库', phase='intent', shotName='01-open', startSec=.5, endSec=3, burnedIn=True,
             coverage='full', sourceStartSec=0, device='desktop' if desktop else 'mobile', sourceSize=list(sizes[0]))]
if sys.argv[1] == "tall-desktop":
    # 第一步仅保留原片点击，第二步有截图。首帧仍须显示真实点击处的同步放大区。
    cues.insert(0, dict(cues[0], shotName="", endSec=1.5, actionRegions=[[.21, .9, .005, .73, .05, .07]]))
    cues[1]["startSec"] = 1.5
if sys.argv[1] == "mixed":
    cues[0]["endSec"] = 1.5
    cues.append(dict(cues[0], startSec=1.5, endSec=3, device="mobile", sourceSize=[375,812], shotName="02-open"))
    evidence.append("""## 缺陷清单

| 编号 | 严重级 | 现象 | 证据 |
| --- | --- | --- | --- |
| D1 | P3 | 提示不清楚 | [图02](#fig-02-open) |

## 覆盖缺口

| 编号 | 未覆盖项 |
| --- | --- |
| G1 | 实体键盘 |
| GAP-02 | 其他浏览器 |""")
print(ar.build_interactive_html(
    '阅读器测试', 'conditional', "\n\n".join(evidence), shots, figure_srcs=sources,
    video_src="data:video/mp4;base64," + base64.b64encode(video).decode(), video_subtitles=cues))
`, device], { cwd, encoding: 'utf-8' });
}

const { chromium } = loadPlaywright();
const browser = await chromium.launch({ executablePath: process.env.ACC_BROWSER_EXECUTABLE, args: ['--no-sandbox'] });
try {
  for (const device of ['tall-desktop', 'desktop', 'mobile', 'mixed']) {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    if (device === 'desktop') {
      // 模拟只能逐帧读取、不能裁切原生视频的浏览器。下方特写不需要裁切。
      await page.addInitScript(() => {
        const supports = CSS.supports.bind(CSS);
        CSS.supports = (...args) => !args[0].includes('object-view-box') && supports(...args);
      });
    }
    await page.setContent(`<style>
      body {margin:0} iframe {width:calc(100vw - 426px);height:calc(100vh - 123px);border:none}
      @media (max-width:700px){iframe {width:calc(100vw - 12px);height:calc(100vh - 214px)}}
      @media (max-width:320px){iframe {width:100vw}}
    </style><iframe sandbox="allow-scripts" allowfullscreen></iframe>`);
    let source = sample(device);
    if (device === 'tall-desktop') {
      // 本地样例的第一张临时不可读。四次窄屏实测都要等这一张恢复、解码并记下图号。
      const url = source.match(/data:image\/svg\+xml;base64,[a-zA-Z0-9/+=]+/)[0];
      const bytes = Buffer.from(url.split(',')[1], 'base64');
      const asset = 'https://assets.example.test/api/reports/assets/' + createHash('sha256').update(bytes).digest('hex') + '.png';
      source = source.replaceAll(url, asset);
      await page.route(asset + '*', route => route.request().url() === asset + '?retry=1'
        ? route.fulfill({ status: 200, contentType: 'image/svg+xml', body: bytes }) : route.fulfill({ status: 400 }));
    }
    await page.locator('iframe').evaluate((frame, html) => { frame.srcdoc = html; }, source);
    const reader = page.frameLocator('iframe');
    await reader.locator('video').waitFor();
    if (device === 'desktop') assert.equal(await reader.locator('video')
      .evaluate(() => CSS.supports('object-view-box:inset(0 0 -12%)')), false);
    const rows = await auditReader(page, 12000);
    assert.deepEqual(rows.map(r => r.width), [1366, 1440, 375, 390, 360, 320]);
    for (const row of rows) {
      if (row.width < 500) {
        assert.equal(row.slides.checked, 2);
        if (device === 'tall-desktop') {
          assert.ok(row.slides.recovered.includes(1));
          assert.ok(row.footage.detail?.width > 260, '只有点击轨迹的开场也必须放大');
        }
        assert.equal(row.slides.portrait, device === 'mobile' ? 1 : 2);
        assert.ok(row.slides.minSide > (row.width === 320 ? 110 : 150));
        assert.ok(row.footage.subtitleBottom > row.footage.bottom && row.footage.subtitleBottom <= row.footage.viewport[1] + 1);
      }
      if (device !== 'mobile') {
        // 1220×900 的电脑录像会额外受控件留白与首屏高度约束。
        const minWidth = device === 'tall-desktop'
          ? { 320: 243, 360: 300, 375: 315, 390: 350, 1366: 620 }
          : { 320: 230, 360: 325, 375: 340, 390: 340 };
        assert.ok(row.footage.paintedWidth >= (minWidth[row.width] ?? 700), JSON.stringify(row));
      }
      if (device === 'mobile' || device === 'mixed') {
        const shot = device === 'mixed' ? row.afterSwitch : row.footage;
        const minHeight = { 320: 220, 360: 360 };
        assert.ok(shot.paintedHeight > (minHeight[row.width] ?? 380), JSON.stringify(row));
      }
    }
    const video = reader.locator('video');
    if (device === 'mixed') {
      assert.equal(await reader.locator('.reader-verdict').textContent(), '原则性通过 · P3 1 · 缺口 2');
      const dossier = reader.locator('[data-raw-dossier]');
      if (!await dossier.evaluate(el => el.open)) await dossier.locator('summary').first().click();
      for (const [filter, cards, photos] of [['note', 1, 1], ['gap', 2, 0], ['all', 3, 2]]) {
        await reader.locator('button[data-filter="' + filter + '"]').click({ timeout: 5000 });
        assert.equal(await reader.locator('.problem-card:not(.is-hidden)').count(), cards);
        assert.equal(await reader.locator('.evidence-card:not(.is-hidden)').count(), photos);
      }
    }
    if (device === 'mobile') {
      // 同步字幕已经可见，主动播放不应把整个播放器推到导航下面。
      await page.setViewportSize({ width: 375, height: 812 });
      await video.evaluate(v => { v.pause(); v.currentTime = 1; });
      await reader.locator('video[data-full-page]').waitFor();
      const top = await video.evaluate(v => v.getBoundingClientRect().top);
      await video.click();
      const frame = await (await page.locator('iframe').elementHandle()).contentFrame();
      await frame.waitForFunction(() => {
        const v = document.querySelector('video');
        return !v.paused && v.currentTime > 1.3;
      }, null, { timeout: 4000 });
      await video.evaluate(v => v.pause());
      assert.equal(await video.evaluate(v => v.getBoundingClientRect().top), top);
      await page.setViewportSize({ width: 1366, height: 768 });
    }
    await video.evaluate(v => { v.pause(); v.currentTime = 1; v.playbackRate = 1.5; });
    await reader.locator('[data-vw-expand]').click();
    if (device === 'mobile' || device === 'desktop') {
      // 暂停查看底部的操作，原尺寸应留在这一处，之后由人自由滚动。
      await page.setViewportSize({ width: 375, height: 812 });
      await reader.locator('video[data-full-page]').waitFor();
      await reader.locator('[data-vw-natural]').click();
      const deck = reader.locator('.vw-stage-deck');
      const pos = await deck.evaluate((el, phone) => {
        const x = phone ? 720 : 720 + (.61 + .27 / 2 - .5) * 1220;
        const y = 630 + (.7 + .2 / 2 - .5) * (phone ? 812 : 768);
        return [x - el.scrollLeft, y - el.scrollTop, el.clientWidth, el.clientHeight];
      }, device === 'mobile');
      assert.ok(pos[0] > 0 && pos[0] < pos[2] && pos[1] > 0 && pos[1] < pos[3], JSON.stringify(pos));
      await deck.evaluate(el => { el.scrollTop = 67; el.scrollLeft = 80; });
      await video.evaluate(async v => {
        await new Promise(resolve => { v.addEventListener('seeked', resolve, { once: true }); v.currentTime = 1.2; });
      });
      assert.deepEqual(await deck.evaluate(el => [el.scrollLeft, el.scrollTop]), [80, 67]);
      await video.evaluate(v => { v.currentTime = 1; });
      await reader.locator('[data-vw-natural]').click();
      assert.deepEqual(await deck.evaluate(el => [el.scrollLeft, el.scrollTop]), [0, 0]);
      await page.setViewportSize({ width: 1366, height: 768 });
    }
    if (device === 'desktop') {
      // 竖屏按放大不能丢失下半屏的特写。和全景、字幕、原尺寸共用同一段视频。
      for (const [width, height] of [[375, 812], [320, 640]]) {
        await page.setViewportSize({ width, height });
        await reader.locator('.is-expanded > [data-vw-detail] canvas').waitFor({ timeout: 5000 });
        const view = await video.evaluate(el => {
          const shell = el.closest('[data-vw-video-shell]');
          const detail = shell.querySelector('canvas').getBoundingClientRect();
          const sub = shell.querySelector('[data-vw-pinned-sub]').getBoundingClientRect();
          const whole = el.getBoundingClientRect();
          return { detail, sub, whole, height: innerHeight, width: innerWidth };
        });
        assert.ok(view.detail.width >= width - 16 && view.detail.height >= height * .31
          && view.detail.bottom <= height + 1 && view.detail.top >= view.sub.bottom
          && view.whole.bottom <= view.sub.top + 1 && view.whole.height >= width * .68, JSON.stringify(view));
        await reader.locator('[data-vw-natural]').click();
        assert.equal(await reader.locator('[data-vw-detail]').isVisible(), false);
        await reader.locator('[data-vw-natural]').click();
      }
      // 320px 手机横过来，字幕不能继续占用竖屏的多行高度。
      await page.setViewportSize({ width: 640, height: 320 });
      await reader.locator('video[data-full-page]').waitFor();
      const size = await video.evaluate(el => {
        const caption = el.closest('[data-vw-video-shell]').querySelector('[data-vw-pinned-sub]');
        return [window.innerWidth, el.clientHeight, caption.clientHeight, caption.scrollHeight];
      });
      assert.ok(size[0] === 640 && size[1] >= 219 && size[2] >= 34 && size[2] >= size[3], JSON.stringify(size));
    }
    await reader.locator('[data-vw-natural]').click();
    assert.equal(await video.evaluate(v => v.offsetWidth), 1440);
    if (device === 'desktop') {
      const area = reader.locator('.vw-stage-deck');
      assert.ok(await area.evaluate(el => el.clientHeight >= 219 && el.scrollHeight >= 1080));
      await page.setViewportSize({ width: 1366, height: 768 });
    }
    await reader.locator('[data-vw-expand]').click();
    assert.ok(await video.evaluate(v => v.paused && v.playbackRate === 1.5 && Math.abs(v.currentTime - 1) < .1));
    if (device === 'desktop') {
      // 仅对本地测试样本制造一次失败。点重试后仍是同一张，不重载外层页面。
      const url = 'https://assets.example.test/evidence.png';
      let requests = 0;
      await page.route(url, route => ++requests === 1 ? route.fulfill({ status: 503 }) : route.fulfill({
        status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="400"/>',
      }));
      await reader.locator('[data-vw-mode="image"]').click();
      await reader.locator('[data-vw-image]').click();
      const image = reader.locator('[data-lb-image]');
      const count = reader.locator('[data-lb-count]');
      await page.setViewportSize({ width: 320, height: 640 });
      const cue = () => count.evaluate(el => getComputedStyle(el, '::after').content);
      await image.evaluate(el => el.decode());
      const initial = await count.textContent();
      await count.evaluate(el => { el.textContent = '168 / 168'; });
      assert.equal(await cue(), '"点图放大"');
      assert.ok(await count.evaluate(el => el.scrollWidth <= el.clientWidth));
      await image.click();
      assert.equal(await cue(), '"点图还原"');
      await image.click();
      await count.evaluate((el, text) => { el.textContent = text; }, initial);
      const index = await count.innerText();
      await image.evaluate((el, src) => { el.src = src; }, url);
      await reader.locator('.lb-stage .image-retry').waitFor({ timeout: 5000 });
      assert.equal(await cue(), 'none');
      await reader.locator('.lb-stage .image-retry').click({ timeout: 5000 });
      await image.evaluate(el => el.decode());
      assert.equal(await image.evaluate(el => el.naturalWidth), 300);
      assert.equal(await count.innerText(), index);
      assert.equal(await reader.locator('.image-retry').count(), 0);
      // 归档图短时故障时只补取当前图一次。翻页、永久故障和手动恢复均在原位。
      const base = 'https://assets.example.test/api/reports/assets/';
      let asset = base + 'e'.repeat(64) + '.png';
      const calls = [];
      const times = [];
      let permanent = false;
      await page.route(base + '*', route => {
        const src = route.request().url();
        calls.push(src);
        times.push(Date.now());
        return permanent || src === asset ? route.fulfill({ status: 400 }) : route.fulfill({
          status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="1220" height="768"/>',
        });
      });
      await image.evaluate((el, src) => { el.src = src; }, asset);
      const ready = async () => {
        await reader.locator('[data-lb-image][srcset]').waitFor({ timeout: 5000 });
        await image.evaluate(el => el.decode());
        assert.deepEqual(await image.evaluate(el => [el.src, el.currentSrc, el.naturalWidth]), [asset, asset + '?retry=1', 1220]);
        assert.equal(await count.innerText(), index);
      };
      await ready();
      assert.equal(await reader.locator('.lb-stage .image-pending').count(), 0);
      assert.deepEqual(calls, [asset, asset + '?retry=1']);
      assert.ok(times[1] - times[0] >= 3150, '不能在第一次 400 时立即重复同一请求');
      await reader.locator('.lb-bar [data-lb-next]').click();
      await image.evaluate(el => el.decode());
      assert.equal(await image.getAttribute('srcset'), null);
      assert.equal(await image.evaluate(el => el.naturalWidth), index.trim().startsWith('2') ? 1220 : 375);
      assert.ok(await image.evaluate(el => el.currentSrc === el.src && el.src.startsWith('data:image/svg+xml')));
      await reader.locator('.lb-bar [data-lb-prev]').click();
      await image.evaluate(el => el.decode());
      // 另一张此前没有成功解码过的图，避免直接复用浏览器中的已解码位图。
      asset = base + 'd'.repeat(64) + '.png';
      permanent = true;
      await image.evaluate((el, src) => { el.src = src; }, asset);
      await reader.locator('.lb-stage .image-retry').waitFor({ timeout: 5000 });
      assert.equal(calls.length, 4);
      permanent = false;
      await reader.locator('.lb-stage .image-retry').click();
      await ready();
      assert.equal(calls.length, 6);
      // 在退避期翻页，旧图的计时器不能换掉读者正在看的图。
      asset = base + 'c'.repeat(64) + '.png';
      await image.evaluate((el, src) => { el.removeAttribute('srcset'); el.src = src; }, asset);
      await reader.locator('.lb-stage .image-pending[role=status]').waitFor({ timeout: 5000 });
      assert.equal(await image.getAttribute('data-report-retry'), 'waiting');
      assert.equal(await image.isVisible(), false);
      await reader.locator('.lb-bar [data-lb-next]').click();
      await image.evaluate(el => el.decode());
      await page.waitForTimeout(4010);
      assert.equal(await image.getAttribute('srcset'), null);
      assert.equal(await image.getAttribute('data-report-retry'), null);
      assert.equal(await reader.locator('.lb-stage .image-pending').count(), 0);
      assert.equal(calls.length, 7);
      assert.ok(await image.evaluate(el => el.currentSrc === el.src && el.src.startsWith('data:image/svg+xml')));
    }
    await page.close();
  }
} finally {
  await browser.close();
}
