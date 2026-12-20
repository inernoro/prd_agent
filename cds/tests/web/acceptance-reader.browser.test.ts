import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { prepareReportHtml } from '../../web/src/components/reports/prepareReportHtml';

const scriptDir = fileURLToPath(new URL('../../../.claude/skills/create-visual-test-to-kb/scripts/', import.meta.url));
const compat = readFileSync(new URL('../../web/src/components/reports/reader.generated.css', import.meta.url), 'utf8');

// 用实际归档器渲染长图注、三位图号、两位分钟数。最宽的标记在横向滚动区外也会撑高整行。
function render(): string[] {
  const fixture = String.raw`
import sys, json
sys.path.insert(0, sys.argv[1])
import archive_report as ar
def render(verdict, severity):
    shots = [dict(name=f"{n:03d}-home", caption="从首页打开风险文档并查看完整的第二轮推荐追问", warnings=([severity] if n == 168 and severity else [])) for n in (1,2,3,4,168)]
    def image(s):
        return f"https://assets.example.test/{s['name']}.png"
    sources = {ar._figure_anchor(ar._figure_key(s["name"])):image(s) for s in shots}
    body = "\n\n".join(ar._with_figure_anchor(s["name"], "![文档](" + image(s) + ")") for s in shots)
    if verdict == "conditional":
        body += ("\n\n## 按时间看实录\n\n| 片段 | 重点 | 记录 |\n| --- | --- | --- |\n"
                 "| 10:05 | 电脑问答 | [当前实录](#reader-video) |\n"
                 "| 10:15 | 手机修改 | [打开验收报告](<https://example.test/reports?project=test&folder=aa&report=bb>) |")
    chapters = [dict(name=r["name"], label=r["caption"], timeSec=120+i*180) for i,r in enumerate(shots)]
    subs = [dict(status="observe", phase="intent", text="进入知识库，打开风险文档，核对推荐追问", device="desktop",
                 sourceSize=[1220,768], coverage="full", sourceStartSec=0, startSec=0, endSec=3, burnedIn=True)]
    return ar.build_interactive_html("按标题查原文", verdict, "## 步骤 1\n\n" + body, shots, figure_srcs=sources,
        video_src="data:video/mp4;base64,AAAAGGZ0eXBtcDQyAAAAAG1wNDI=", video_chapters=chapters, video_subtitles=subs)
print(json.dumps([render("pass",""), render("conditional","P2"), render("fail","P0")]))
`;
  return JSON.parse(execFileSync('python3', ['-B', '-c', fixture, scriptDir], { encoding: 'utf8', maxBuffer: 4_000_000 }));
}

it('报告首次打开时通过、风险和失败标记均不遮住视频，旧阅读器兼容样式同样生效', async () => {
  const versions = render();
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 940, height: 645 } });
    await page.route('**/*', route => route.abort());
    const older = versions[2].replace(/name="map-acceptance-reader" content="\d+"/, 'name="map-acceptance-reader" content="5"')
      .replace(/^ +aside:.*(?:is-risk|white-space:nowrap).*$/gm, '');
    expect(prepareReportHtml(older, compat)).toContain('<style data-reader-compat>');
    for (const [index, pageHtml] of [...versions, prepareReportHtml(older, compat)].entries()) {
      await page.setContent(pageHtml);
      const last = page.locator('.evidence-nav a').last();
      expect((await last.getAttribute('class')) ?? '').toContain(['', 'is-risk', 'is-fail', 'is-fail'][index]);
      expect(await last.locator('.nav-time').textContent()).toBe('14:00');
      for (const selector of ['.evidence-nav img', '#evidence-gallery .evidence-card img']) {
        expect(await page.locator(selector).evaluateAll(imgs => imgs.map(img => img.getAttribute('loading'))))
          .toEqual(['eager', 'eager', 'eager', 'eager', 'lazy']);
      }
      for (const width of [641, 839, 840, 940, 1014, 1199]) {
        await page.setViewportSize({ width, height: 645 });
        const info = await page.evaluate(async () => {
          await document.fonts.ready;
          const deck = document.querySelector('[data-full-recording] .vw-stage-deck')!.getBoundingClientRect();
          const nav = document.querySelector('#report-navigation')!.getBoundingClientRect();
          const links = [...document.querySelectorAll<HTMLElement>('.evidence-nav a')];
          return {
            bottom: deck.bottom, height: deck.height, nav: nav.height,
            inside: links.every(link => link.scrollWidth <= link.clientWidth + 1),
          };
        });
        expect(info.bottom, JSON.stringify({ index, width, info })).toBeLessThanOrEqual(645);
        expect(info.height).toBeGreaterThan(460);
        expect(info.nav).toBeLessThanOrEqual(60);
        expect(info.inside).toBe(true);
      }
      if (index === 1) {
        for (const width of [308, 320, 348, 375, 390, 430, 940, 1366]) {
          await page.setViewportSize({ width, height: 720 });
          const link = page.locator('.reader-index-link');
          const directory = page.locator('#reader-recordings');
          expect((await link.boundingBox())!.y).toBeLessThan(100);
          await link.click();
          await expect.poll(async () => (await directory.boundingBox())!.y).toBeLessThan(600);
          expect(await directory.getByRole('link').count()).toBe(2);
          expect(await directory.locator('a[target]').getAttribute('href'))
            .toBe('https://example.test/reports?project=test&folder=aa&report=bb');
          await directory.locator('a[aria-current]').click();
          await expect.poll(async () => (await page.locator('#reader-video').boundingBox())!.y).toBeGreaterThanOrEqual(0);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        }
      }
    }
  } finally {
    await browser.close();
  }
}, 30_000);
