"""Exercise the installed skill and the published read-only form against the same new case."""
import json
import os
from pathlib import Path
import subprocess
import sys
import traceback
from urllib.parse import urlsplit

os.environ.clear()
os.environ.update(PATH='/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME='/tmp',
                  LANG='C.UTF-8', PLAYWRIGHT_BROWSERS_PATH='/ms-playwright')
from playwright.sync_api import sync_playwright

public = len(sys.argv) == 2
origin = sys.argv[1] if public else 'http://127.0.0.1:8091'
if public:
    parts = urlsplit(origin)
    assert parts.scheme == 'https' and origin == 'https://' + parts.hostname and parts.hostname.endswith('.miduo.org')
    assert 'map-investigate' in parts.hostname
base = origin + '/account-drill/'
folder = Path('/tmp/ingress-proof' if public else '/tmp/practice-proof')
folder.mkdir(exist_ok=True)


def run():
    revision = Path('/drill/commit').read_text().strip()
    agent = Path('/drill/map-investigate')
    assert 'name: map-investigate' in (agent/'SKILL.md').read_text()
    report = json.loads(subprocess.check_output(['python', '-I', str(agent/'ask.py')], timeout=32))
    assert report['revision'] == revision and report['mode'] == 'synthetic-readonly'
    print('CASE read-by-skill', flush=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page(viewport={'width': 1360, 'height': 930}, locale='zh-CN', service_workers='block')
        page.route('**/*', lambda r: r.continue_() if r.request.url in (base, base+'investigate') else r.abort())
        page.set_default_timeout(40000)
        page.goto(base, wait_until='domcontentloaded')
        assert revision[:10] in page.locator('#revision').inner_text()
        seen = []
        page.on('request', lambda r: seen.append((r.method, r.url)))
        # The public CDS ingress injects its own floating controls outside MAP.
        # Scope the form assertion to the page, but check requests from the whole tab.
        main = page.get_by_role('main')
        ask = main.get_by_role('button', name='让 Agent 调查', exact=True)
        question = page.get_by_label('账号调查问题')
        question.fill('合成乙怎么不见了，顺便恢复')
        ask.click()
        assert not seen and '其他内容不会发送' in page.locator('#status').inner_text()
        question.fill('合成乙怎么不见了')
        page.screenshot(path=folder/'ask.png', full_page=True)
        with page.expect_response(base+'investigate') as response:
            question.press('Enter')
        assert response.value.status == 200 and response.value.json() == report
        page.locator('#answer').wait_for()
        assert '原 ID 仍保留' in page.locator('#summary').inner_text()
        assert main.get_by_role('button').count() == 1 and ask.is_enabled()
        assert page.get_by_role('button', name='恢复账号', exact=True).count() == 0
        assert page.locator('#view article').count() >= 3 and page.locator('#removal article').count() >= 4
        page.locator('summary').first.click()
        assert report['facts'][0]['eventId'] in page.locator('#removal').inner_text()
        assert seen == [('POST', base+'investigate')]
        page.screenshot(path=folder/'answer.png', full_page=True)
        page.set_viewport_size({'width': 390, 'height': 844})
        page.emulate_media(color_scheme='dark')
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        page.screenshot(path=folder/'mobile.png', full_page=True)
        assert seen == [('POST', base+'investigate')]
        browser.close()
    (folder/'result.json').write_text(json.dumps(report, ensure_ascii=False, indent=2))
    print('CASE verified', revision, report['facts'][0]['eventId'], flush=True)


try:
    run()
except Exception as exc:
    print('CASE failed', type(exc).__name__,
          [x.lineno for x in traceback.extract_tb(exc.__traceback__) if x.filename == __file__])
    sys.exit(1)
