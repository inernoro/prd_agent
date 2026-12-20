// 使用归档器本身生成一个长图注样本。在带导航的外层窗口内验证初始视角、翻页和放大。
// 在仓库根目录运行 node scripts/tests/acceptance-reader.test.mjs，需要 Python、FFmpeg 和验收所用的 Chromium。
import { execFileSync } from 'node:child_process';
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
sizes = [(1220,768), (375,812)]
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
             coverage='full', sourceStartSec=0, device='desktop' if desktop else 'mobile', sourceSize=[1220,768] if desktop else [375,812])]
if sys.argv[1] == "mixed":
    cues[0]["endSec"] = 1.5
    cues.append(dict(cues[0], startSec=1.5, endSec=3, device="mobile", sourceSize=[375,812], shotName="02-open"))
print(ar.build_interactive_html(
    '阅读器测试', 'conditional', "\n\n".join(evidence), shots, figure_srcs=sources,
    video_src="data:video/mp4;base64," + base64.b64encode(video).decode(), video_subtitles=cues))
`, device], { cwd, encoding: 'utf-8' });
}

const { chromium } = loadPlaywright();
const browser = await chromium.launch({ executablePath: process.env.ACC_BROWSER_EXECUTABLE, args: ['--no-sandbox'] });
try {
  for (const device of ['desktop', 'mobile', 'mixed']) {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    await page.setContent(`<style>
      body {margin:0} iframe {width:calc(100vw - 426px);height:calc(100vh - 123px);border:none}
      @media (max-width:700px){iframe {width:calc(100vw - 12px);height:calc(100vh - 214px)}}
      @media (max-width:320px){iframe {width:100vw}}
    </style><iframe sandbox="allow-scripts" allowfullscreen></iframe>`);
    await page.locator('iframe').evaluate((frame, source) => { frame.srcdoc = source; }, sample(device));
    const reader = page.frameLocator('iframe');
    await reader.locator('video').waitFor();
    const rows = await auditReader(page, 12000);
    assert.deepEqual(rows.map(r => r.width), [1366, 1440, 375, 390, 360, 320]);
    for (const row of rows) {
      if (row.width < 500) {
        assert.equal(row.slides.checked, 2);
        assert.equal(row.slides.portrait, device === 'mobile' ? 1 : 2);
        assert.ok(row.slides.minSide > (row.width === 320 ? 110 : 150));
        assert.ok(row.footage.subtitleBottom > row.footage.bottom && row.footage.subtitleBottom <= row.footage.viewport[1] + 1);
      }
      if (device !== 'mobile') {
        const minWidth = { 320: 230, 360: 325, 375: 340, 390: 340 };
        assert.ok(row.footage.paintedWidth >= (minWidth[row.width] ?? 700), JSON.stringify(row));
      }
      if (device !== 'desktop') {
        const shot = device === 'mixed' ? row.afterSwitch : row.footage;
        const minHeight = { 320: 220, 360: 360 };
        assert.ok(shot.paintedHeight > (minHeight[row.width] ?? 380), JSON.stringify(row));
      }
    }
    const video = reader.locator('video');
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
    await reader.locator('[data-vw-natural]').click();
    assert.equal(await video.evaluate(v => v.offsetWidth), 1440);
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
      const index = await count.innerText();
      await image.evaluate((el, src) => { el.src = src; }, url);
      await reader.locator('.lb-stage .image-retry').click({ timeout: 5000 });
      await image.evaluate(el => el.decode());
      assert.equal(await image.evaluate(el => el.naturalWidth), 300);
      assert.equal(await count.innerText(), index);
      assert.equal(await reader.locator('.image-retry').count(), 0);
    }
    await page.close();
  }
} finally {
  await browser.close();
}
