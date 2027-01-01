"""Exercise only the fixed synthetic lab, from inside its CDS container or hosted CI."""
import json
import os
from pathlib import Path
import sys
import traceback
from urllib.parse import urlsplit

os.environ.clear()
os.environ.update(PATH='/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME='/tmp',
                  LANG='C.UTF-8', PLAYWRIGHT_BROWSERS_PATH='/ms-playwright')
from playwright.sync_api import sync_playwright

public = len(sys.argv) == 2 and sys.argv[1] == 'ingress'
base = ('https://map-recovery-custody-codex-prd-agent.miduo.org'
        if public else 'http://127.0.0.1:8091') + '/account-drill/'
out = Path('/tmp/ingress-proof' if public else '/tmp/practice-proof')
out.mkdir(exist_ok=True)
pull = Path('/drill/pull').read_text().strip()
revision = Path('/drill/commit').read_text().strip()


def verify():
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page(viewport={'width': 1440, 'height': 1024}, service_workers='block',
                                locale='zh-CN', color_scheme='light')
        page.set_default_timeout(90000)
        page.route('**/*', lambda r: r.continue_() if r.request.url in (base, base+'step') else r.abort())
        page.goto(base, wait_until='domcontentloaded')
        for step in range(8):
            # The automatic trace check includes stopping and starting the API.
            restart = not public and step == 6 and pull in ('2882', '2884')
            page.locator('body[data-step="'+str(step)+'"]').wait_for(timeout=310000 if restart else 90000)
            assert revision[:10] in page.locator('#revision').inner_text()
            print('PRACTICE', pull, revision, step, flush=True)
            if step:
                page.locator('#screen').evaluate('(image) => image.decode()')
                assert page.locator('#screen').evaluate('(image) => image.naturalWidth') == 1400
            if step in (0, 2, 4, 6, 7):
                page.screenshot(path=out/f'step-{step}.png', full_page=True)
            if step in (0, 6):
                page.set_viewport_size({'width': 390, 'height': 844})
                page.emulate_media(color_scheme='dark')
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
                page.screenshot(path=out/f'mobile-{step}.png', full_page=True)
                page.emulate_media(color_scheme='light')
                page.set_viewport_size({'width': 1440, 'height': 1024})
            if step == 2:
                page.locator('#preview').click()
                page.locator('#close').click()
                page.reload(wait_until='domcontentloaded')
                page.locator('body[data-step="2"]').wait_for()
            if step == 7:
                assert '已找回原账号' in page.locator('#title').inner_text()
                facts = page.locator('#facts').inner_text()
                for field in ('拒绝事件', '移除事件', '恢复操作', '移除后更新的项目', '请求 ID', '登录设置事件'):
                    assert field in facts
                (out/'result.json').write_text(json.dumps(dict(pull=pull, revision=revision,
                    origin=urlsplit(base).hostname, facts=facts), ensure_ascii=False, indent=2))
                break
            if step in (1, 4, 6):
                assert page.locator('#next').is_disabled()
                phrase = {1: '切换查看', 4: '移除 1 个账号', 6: '恢复账号'}[step]
                page.locator('#confirm').fill(phrase)
            page.locator('#next').click()
        browser.close()


try:
    verify()
except Exception as exc:
    print('PRACTICE FAILED', type(exc).__name__,
          [x.lineno for x in traceback.extract_tb(exc.__traceback__) if x.filename == __file__])
    sys.exit(1)
