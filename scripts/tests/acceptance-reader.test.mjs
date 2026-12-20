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
    shots.append(dict(name=name, caption=cap, warnings=[]))
    evidence.append(ar._with_figure_anchor(name, f"![{cap}]({url})"))
desktop = sys.argv[1] == 'desktop'
cues = [dict(text='核对窗口内的完整操作', phase='intent', startSec=.5, endSec=3, burnedIn=True,
             coverage='full', sourceStartSec=0, device=sys.argv[1], sourceSize=[1220,768] if desktop else [375,812])]
print(ar.build_interactive_html(
    '阅读器测试', 'conditional', "\n\n".join(evidence), shots, figure_srcs=sources,
    video_src="data:video/mp4;base64," + base64.b64encode(video).decode(), video_subtitles=cues))
`, device], { cwd, encoding: 'utf-8' });
}

const { chromium } = loadPlaywright();
const browser = await chromium.launch({ executablePath: process.env.ACC_BROWSER_EXECUTABLE, args: ['--no-sandbox'] });
try {
  for (const device of ['desktop', 'mobile']) {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    await page.setContent(`<style>
      body {margin:0} iframe {width:calc(100vw - 426px);height:calc(100vh - 123px);border:none}
      @media (max-width:700px){iframe {width:calc(100vw - 12px);height:calc(100vh - 214px)}}
    </style><iframe sandbox="allow-scripts" allowfullscreen></iframe>`);
    await page.locator('iframe').evaluate((frame, source) => { frame.srcdoc = source; }, sample(device));
    const reader = page.frameLocator('iframe');
    await reader.locator('video').waitFor();
    const rows = await auditReader(page, 12000);
    assert.equal(rows.length, 4);
    for (const row of rows) {
      if (row.width < 500) {
        assert.equal(row.slides.checked, 2);
        assert.equal(row.slides.portrait, device === 'mobile' ? 1 : 2);
        assert.ok(row.slides.minSide > 150);
      }
      if (device === 'desktop') assert.ok(row.footage.paintedWidth >= (row.width < 500 ? 340 : 700));
      else assert.ok(row.footage.paintedHeight > 380);
    }
    const video = reader.locator('video');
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
