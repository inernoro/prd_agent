import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { shouldMaskDirectPreview, DIRECT_FALLBACK_TIMEOUT_MS } from './ShareViewPage';
// 判据本体已抽到 web-hosting/previewHtml.ts，让缩略图、站内大预览、分享页共用同一份
// （原先只长在分享页里，卡片缩略图另走一套，于是同一个「空白」在列表页复发）。
import { canUseSrcDocPreview, hasFetchableHtml, withPreviewBase, withSrcDocFragmentHistory } from '@/components/web-hosting/previewHtml';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHARE_VIEW = path.join(HERE, 'ShareViewPage.tsx');

/**
 * 分享页预览的两条接线守卫 + 一条 srcDoc 适用性判据。
 *
 * 前两条防的是「兜底代码写了却从没生效过」：托管内容在独立域名且不返回
 * Access-Control-Allow-Origin，浏览器侧 fetch 一律被 CORS 拦掉，于是 srcDoc 分支
 * 永远拿不到内容、静默退化成直链 iframe。改回浏览器 fetch 就会让它再次变成死代码。
 */
/**
 * 剥掉注释再判。文件里有大段注释在**描述**这个反模式（"不是浏览器直接 fetch(site.siteUrl)"），
 * 不剥的话守卫会匹配到自己的说明文字而误报——判据要看代码，不看散文。
 */
function stripComments(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n')
    .map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1'))
    .join('\n');
}

describe('分享页预览接线', () => {
  const source = stripComments(fs.readFileSync(SHARE_VIEW, 'utf8'));

  it('取回入口 HTML 走服务端同源代理，不是浏览器直接 fetch 托管域名', () => {
    expect(source).toContain('getShareSiteContent');
    // 断言行为而不是字面量：不允许出现「直接 fetch 站点 URL」这种写法
    expect(source).not.toMatch(/fetch\(\s*site\.siteUrl/);
    expect(source).not.toMatch(/fetch\(\s*`?\$?\{?site\.siteUrl/);
  });

  /**
   * 遮罩让位之后才回来的原文必须丢弃。
   *
   * 由第十六轮 review 抓出：遮罩到点 → 直链 iframe 已经在用户眼前跑起来了；此时代理慢悠悠
   * 回来（最长可到 20s），再把 src 换成 srcDoc，对浏览器就是换一个文档——滚动位置、
   * 表单里敲的字、PPT 翻到第几页全部清零。这条接线删掉之后没有任何单测会红（它藏在 effect
   * 的异步回调里），所以在这里按源码守住：ref 要存在，且必须在写 srcDoc 之前真的拦一道。
   */
  it('迟到的原文要不要丢，判据必须冲着「用户攒了多少状态」去', () => {
    expect(source).toContain('directExposedAtRef');

    // 2026-08-25 这条曾收紧成「遮罩已让位 **且** 直链真的加载过」，用 iframe 的 onLoad 记账。
    // 2026-08-29 第十九轮 review 推翻了后半条：直链白屏时 load 照样触发，两条双双成立，
    // 于是把唯一能救场的原文丢掉——正是这条兜底本来要修的那种页面。
    // 「文档加载完了」证明不了「画出了东西」。这条断言当时钉的就是那个不成立的证据，
    // 改成钉真正的不变量：丢弃要有第二个条件，且那个条件不许再是 load 事件。
    // 2026-08-29 第三十七轮又推翻了半条：按已过时间同样证明不了「直链画出东西没有」，
    // 它只是把一个不成立的证据换成了另一个。真正不可知的是两件事——那一帧跨源读不到，
    // 访客攒了多少状态也看不到。所以判据从「丢不丢」改成「换不换」：时间窗只决定
    // **要不要自动换**，原文一律留着并给出可见出口，由人自己点。
    const guard = source.search(
      /if\s*\(\s*exposedAt\s*>\s*0\s*&&\s*shownFor\s*>\s*LATE_SWAP_GUARD_MS\s*\)/);
    expect(guard, '自动换的门槛要按「直链露出至今多久」判').toBeGreaterThan(-1);

    // 这一支必须是「存起来」而不是丢掉——丢掉会让「直链白屏 + 原文迟到」成为永远的白
    const branch = source.slice(guard, guard + 400);
    expect(branch, '迟到分支把原文丢了').toContain('setLateHtml(ready)');

    // 光记下来不用等于没接线：自动换要排在门槛之后
    const apply = source.indexOf('setEmbeddedHtml(ready)');
    expect(apply).toBeGreaterThan(guard);

    // 不许再拿 iframe 的 load 当「已经画出来了」的证据
    expect(source).not.toContain('directLoadedRef');
  });

  /**
   * 宽限期必须从**直链露出那一刻**起算，不是从开始取正文起算（Codex 第三轮 P2）。
   *
   * 上一版两者都用 `fetchStartedAt`，而 LATE_SWAP_GUARD_MS 与 DIRECT_FALLBACK_TIMEOUT_MS
   * 又同为 6000——fallback 一触发 elapsed 就已经 ≥ 门槛，于是**任何**回来的正文都被判成
   * 「迟到」不自动换，哪怕直链才刚开始加载。宽限期实际是 0，与它的设计意图正好相反，
   * 本该救场的那条路被自己关死。
   *
   * 所以这里钉两件事：起算点是露出时刻，且「还没露出」时一律直接换上（那时没有现场可保）。
   */
  it('迟到的宽限期按「直链露出至今多久」算，不按「取了多久」算', () => {
    expect(source, '起算点必须是直链露出的时刻').toMatch(
      /directExposedAtRef\.current\s*=\s*Date\.now\(\)/);
    // 退回按「开始取正文」起算，就是那个宽限期为 0 的写法
    expect(source, '不许再拿「开始取正文」当起算点').not.toContain('fetchStartedAtRef');
    // 还没露出直链时不该走迟到分支
    expect(source).toMatch(/exposedAt\s*>\s*0\s*\?\s*Date\.now\(\)\s*-\s*exposedAt\s*:\s*0/);
  });

  it('既没有原文也没有入口地址时，页面要说清为什么是空的，而不是摆一个空 iframe', () => {
    // about:blank 的 iframe 在控制台一条错都没有，用户无从判断发生了什么
    expect(source).toContain('!iframeHtml && !site.siteUrl');
    expect(source).toContain('这个站点没有可加载的入口地址');
  });

  it('加载超时不产生「失败」文案——超时只是慢，不是坏', () => {
    // 超时相关的判定不得把状态置成 errored/失败
    expect(source).not.toMatch(/setErrored\(true\)[^\n]*超时/);
    expect(source).not.toMatch(/超时[^\n]*setErrored\(true\)/);
  });

  it('分享页不能修改网页；提问在页头右上角，打开后占右栏而不是浮在右下角', () => {
    // 2026-12-07：通过预览修改网页不稳定，分享页不再挂编辑坞；右下角的助手气泡一并撤掉
    expect(source).not.toContain('ShareSiteEditDock');
    expect(source).not.toContain('ShareAssistantLauncher');
    expect(source).not.toContain('AskWidget');
    expect(source).toContain('<AskHeaderButton');
    expect(source).toContain('embedded />');
    // 讨论和提问共用右栏，同一时间只开一个
    expect(source).toContain('(showComments || (showAsk && !textEdit.editing)) && sideBySide');
    expect(source).toContain('if (showComments || review.historical) setShowAsk(false)');
    expect(source).toContain('onChange={discussion => { setShowAsk(false); setShowComments(discussion); }}');
  });
});

/**
 * srcDoc 适用性判据。
 *
 * 由 PR #1351 的 Codex review 抓出：srcDoc 路径刻意不给 allow-same-origin
 * （否则用户上传的任意 HTML 就拿到 MAP 同源能力），代价是文档处于不透明源。
 * 经典 `<script src>` 跨域不需要 CORS，但 `<script type="module">` 需要——
 * 而托管域名不返回 ACAO。所以打包型 SPA 走 srcDoc 会白屏，必须留在直链 iframe。
 */
describe('canUseSrcDocPreview', () => {
  it('普通单文件页面可以走 srcDoc', () => {
    expect(canUseSrcDocPreview('<html><body><h1>你好</h1></body></html>')).toBe(true);
  });

  it('经典外链脚本仍可走 srcDoc（跨域加载不需要 CORS）', () => {
    expect(canUseSrcDocPreview('<script src="https://cdn.example.com/a.js"></script>')).toBe(true);
  });

  /**
   * 内联 module 也不走 srcDoc（review 第二轮改判）。
   *
   * 原先按「有没有 src」区分，认为内联 module 不发跨域请求。可
   * `<script type="module">import './app.js'</script>` 里的那条 import 同样是按 CORS
   * 模式发的模块请求，在不透明源下照样被拦、照样白屏。与其继续追着「哪种 module 会发
   * 跨域请求」逐条补（每补一条就是下一次漏判的温床），不如认所有 module。
   */
  it('内联 module 脚本也不走 srcDoc —— 里面的 import 同样按 CORS 模式取', () => {
    expect(canUseSrcDocPreview('<script type="module">console.log(1)</script>')).toBe(false);
    expect(canUseSrcDocPreview(`<script type="module">import './app.js'</script>`)).toBe(false);
  });

  it('外链 module 脚本不能走 srcDoc —— 不透明源下会因缺 CORS 被拦成白屏', () => {
    expect(canUseSrcDocPreview('<script type="module" src="/assets/index-abc.js"></script>')).toBe(false);
  });

  it('属性顺序反过来也要认出来', () => {
    expect(canUseSrcDocPreview('<script src="/assets/index.js" type="module"></script>')).toBe(false);
  });

  it('带 crossorigin 等额外属性的 Vite 产物入口也要认出来', () => {
    const vite = '<script type="module" crossorigin src="/assets/index-DkZ1s.js"></script>';
    expect(canUseSrcDocPreview(vite)).toBe(false);
  });

  it('空内容不走 srcDoc', () => {
    expect(canUseSrcDocPreview('')).toBe(false);
  });

  /**
   * 属性写法的等价形式必须一视同仁。
   *
   * 第一版判据写成 `type\s*=\s*["']module["']`，硬要求引号存在——而 HTML 允许
   * 不带引号的属性值，`<script type=module src=...>` 完全合法。于是这类页面被判成
   * 「能走 srcDoc」，进去之后模块脚本因缺 CORS 被拦，白屏。
   * 这就是 predicate-and-wiring-discipline 形状 1：语义相同、写法不同 → 判据翻转。
   */
  describe('属性写法的等价形式', () => {
    const moduleForms = [
      '<script type=module src=/assets/app.js></script>',
      "<script type='module' src='/assets/app.js'></script>",
      '<script type="module" src=/assets/app.js></script>',
      '<script type=module src="/assets/app.js"></script>',
      '<script TYPE=MODULE SRC="/assets/app.js"></script>',
      '<script   type = "module"   src = "/assets/app.js" ></script>',
      '<script src=/assets/app.js type=module></script>',
      '<script defer type=module src=/a.js></script>',
      '<script type="module" crossorigin src=/assets/index-DkZ1s.js></script>',
      '<script type=module>console.log(1)</script>',         // 内联 module，同样不放行
    ];

    it.each(moduleForms)('识别为 module，不走 srcDoc：%s', (html) => {
      expect(canUseSrcDocPreview(html)).toBe(false);
    });

    const safeForms = [
      '<script src=/a.js></script>',                         // 经典脚本，跨域不需要 CORS
      '<script type=text/javascript src=/a.js></script>',
      '<script type=modulepreload href=/a.js></script>',     // 不是 module，别误伤
      '<div data-type="module" data-src="/a.js"></div>',     // 压根不是 script 标签
    ];

    it.each(safeForms)('不该误判，仍可走 srcDoc：%s', (html) => {
      expect(canUseSrcDocPreview(html)).toBe(true);
    });
  });
});

/**
 * 准备期不能变成无期。
 *
 * 由 PR #1351 第二轮 review 立下：那层「正在准备预览」是不透明全屏，loading 永不结束时
 * 不能永远盖着。2026-09-18 这条契约换了实现但**没有放松**——pending 期间 iframe 是空的
 * （不向托管域名发文档请求，那一次请求正是某 App 弹「Download：(null)」的来源），
 * 所以「让位」不再是露出底下已加载的直链，而是到点**才开始**走直链。
 * 判据整个收敛进 resolvePreviewSource，这里只剩「pending 才遮」。
 */
describe('shouldMaskDirectPreview', () => {
  it('还在等正文时显示准备中', () => {
    expect(shouldMaskDirectPreview({ source: 'pending' })).toBe(true);
  });

  it('转成直链之后必须让位 —— 这一档正是「原文始终没回来」', () => {
    expect(shouldMaskDirectPreview({ source: 'direct' })).toBe(false);
  });

  it('已经拿到 srcDoc 就不再需要遮罩', () => {
    expect(shouldMaskDirectPreview({ source: 'srcdoc' })).toBe(false);
  });

  it('等待窗口必须短于任何合理的 HTTP 超时，否则等于没限', () => {
    expect(DIRECT_FALLBACK_TIMEOUT_MS).toBeGreaterThan(0);
    // 服务端代理自己的超时以十秒计，转直链必须远早于它
    expect(DIRECT_FALLBACK_TIMEOUT_MS).toBeLessThanOrEqual(10000);
  });
});

/**
 * 首帧不许向托管域名发文档请求（2026-09-18 事故的正题）。
 *
 * 旧写法 `src={iframeHtml ? undefined : site.siteUrl}`：首帧 iframeHtml 必然为 null，
 * 于是**每一次打开分享页都先发一次跨域直链请求**，之后才切 srcDoc。桌面浏览器上它只是
 * 闪一下白，没人注意；而某 App 的内置浏览器把那次 text/html 响应当成下载，弹出
 * 「Download：(null) File Size：599KB」——599KB 正是那份 HTML 注入翻页垫片后的大小。
 *
 * 这条退化删掉之后不会有任何单测变红（它是 JSX 里的一个三元），所以按源码守住。
 */
describe('预览源接线', () => {
  const source = stripComments(fs.readFileSync(SHARE_VIEW, 'utf8'));

  it('iframe 的 src 由 previewSource 决定，不再是「有没有 srcDoc」的三元', () => {
    expect(source).toContain('resolvePreviewSource');
    // 钉「src 由 previewSource 决定」，不钉整句字面量——否则给空 siteUrl 加一道防护
    // 这类正当改动也会把守卫打红，而它要防的其实只有「回到首帧无条件挂直链」那一种
    expect(source).toMatch(/src=\{previewSource === 'direct'/);
    // 这正是被替换掉的那个写法，不许回来
    expect(source, '首帧又会发一次跨域直链请求').not.toMatch(/src=\{iframeHtml \? undefined : site\.siteUrl\}/);
    expect(source).not.toMatch(/src=\{[^}]*\?\s*undefined\s*:\s*site\.siteUrl\}/);
  });

  /**
   * 「取到哪一步了」必须带上它说的是哪个 siteUrl。
   *
   * 两个坑叠在一起，缺一条都会让那次跨域请求回来：
   * ① 布尔的 loading=false 在「还没开始」与「已经结束」上读起来一样，effect 又总晚一帧，
   *    首帧把前者读成后者就判 direct；
   * ② 就算改成三态，换密码重进 / data 刷新时那一帧读到的仍是**上一趟**的 settled，
   *    照样判一次 direct。对不上 siteUrl 就当没开始，这两种都堵死（形状 1）。
   */
  it('取正文的进度必须按 siteUrl 归属，不能是一个全局布尔', () => {
    expect(source).toContain('previewFetch');
    expect(source).toMatch(/previewSettled = previewFetch\?\.siteUrl === site\.siteUrl && previewFetch\.settled/);
    expect(source).toMatch(/settled:\s*previewSettled/);
    expect(source).toMatch(/waitedOut:\s*directFallbackFor === site\.siteUrl/);
    // 退回裸布尔就等于把上一趟的结论泄给下一趟
    expect(source).not.toMatch(/useState<boolean>\(false\);\s*\n\s*const \[directFallback\]/);
  });
});

/**
 * `<base href>` 必须在 srcDoc 下仍然指向托管域名。
 *
 * 由 PR #1351 第十六轮 Codex review 抓出。相对 base（`./`、`/assets/`）在直链 iframe 里
 * 完全正确——文档 URL 就是托管域名。可一旦把同一份 HTML 注进 srcDoc，文档 URL 变成了
 * MAP 的分享页地址，`./` 于是解析到 `/s/wp/{token}/`，页面的脚本样式全都去 MAP 上找，
 * 一个都取不到，白屏。而上传通道本身会把根相对 href 改写成 `./`，这类页面真实存在。
 *
 * 原实现见到任何 `<base>` 就原样返回（"人家已经有了"），恰好把最需要改写的那一类放过了：
 * 判据比它该管的范围窄，predicate-and-wiring-discipline 形状 1。
 */
describe('withPreviewBase', () => {
  const SITE = 'https://cfi.example.org/data/web-hosting/sites/abc/index.html';
  const DIR = 'https://cfi.example.org/data/web-hosting/sites/abc/';

  it('没有 base 时注入站点目录', () => {
    const out = withPreviewBase('<html><head></head><body>x</body></html>', SITE);
    expect(out).toContain(`<base href="${DIR}">`);
  });

  it('没有 head 时也要注入', () => {
    expect(withPreviewBase('<div>x</div>', SITE)).toContain(`<base href="${DIR}">`);
  });

  it('绝对 base 原样保留 —— 人家指的就是别处，不该改', () => {
    const html = '<head><base href="https://cdn.example.com/app/"></head>';
    expect(withPreviewBase(html, SITE)).toBe(html);
  });

  it('协议相对 base 也算绝对', () => {
    const html = '<head><base href="//cdn.example.com/app/"></head>';
    expect(withPreviewBase(html, SITE)).toBe(html);
  });

  const relativeForms: Array<[string, string]> = [
    ['<head><base href="./"></head>', DIR],
    ["<head><base href='./'></head>", DIR],
    ['<head><base href=./></head>', DIR],
    ['<head><base href="/"></head>', 'https://cfi.example.org/'],
    ['<head><base href="/assets/"></head>', 'https://cfi.example.org/assets/'],
    ['<head><base href="../"></head>', 'https://cfi.example.org/data/web-hosting/sites/'],
    ['<head><BASE HREF="./"></head>', DIR],
    ['<head><base target="_blank" href="./"></head>', DIR],
  ];

  function baseHrefs(html: string): string[] {
    return [...html.matchAll(/<base\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+))/gi)]
      .map((m) => m[1] ?? m[2] ?? m[3] ?? '');
  }

  it.each(relativeForms)('相对 base 必须按站点地址重解析：%s', (html, expected) => {
    const out = withPreviewBase(html, SITE);
    // 关键断言：产物里不能再有任何相对 base —— 只要还剩一个，srcDoc 下就会解析到 MAP 自己身上
    const hrefs = baseHrefs(out);
    expect(hrefs).toEqual([expected]);
  });

  /**
   * 有 base 标签但没写 href（review 第二轮抓出）。
   *
   * `<base target="_blank">` 是完全合法的写法。原实现的正则要求 href 必须存在，
   * 匹配不上就走到「有 base 就原样返回」那一支——既不改写也不注入，而注释写的却是
   * 「当作没有，照常注入」：代码与它自己的说明相反。后果是这类页面在 srcDoc 下
   * 所有相对资源都解析到 MAP 的分享页，整页丢样式丢脚本。
   */
  it('有 base 但没写 href：必须补上站点目录，且保留原有属性', () => {
    const out = withPreviewBase('<head><base target="_blank"></head>', SITE);
    expect(baseHrefs(out)).toEqual([DIR]);
    expect(out).toContain('target="_blank"');
    expect(out.match(/<base\b/gi)?.length).toBe(1);
  });

  it('href 为空串也当作没写', () => {
    expect(baseHrefs(withPreviewBase('<head><base href=""></head>', SITE))).toEqual([DIR]);
  });

  it('改写相对 base 时保留同标签上的其它属性', () => {
    const out = withPreviewBase('<head><base target="_blank" href="./"></head>', SITE);
    expect(baseHrefs(out)).toEqual([DIR]);
    expect(out).toContain('target="_blank"');
  });

  it('相对 base 改写后不新增第二个 base 标签', () => {
    const out = withPreviewBase('<head><base href="./"><title>t</title></head>', SITE);
    expect(out.match(/<base\b/gi)?.length).toBe(1);
    // 位置要保持：base 仍在 title 之前（<head> 里的先后顺序会影响它之后的相对 URL）
    expect(out.indexOf('<base')).toBeLessThan(out.indexOf('<title>'));
  });
});

describe('分享预览的章节历史', () => {
  it('在页面脚本前安装，保留原生 history 参数和跨页限制', () => {
    const source = '<!doctype html><html><head><script>start()</script></head></html>';
    const output = withSrcDocFragmentHistory(source);
    const runtime = output.match(/<script data-map-fragment-history>([\s\S]*?)<\/script>/)?.[1];
    expect(output.startsWith('<!doctype html><html><head><script data-map-fragment-history>')).toBe(true);
    expect(runtime).toBeDefined();
    if (!runtime) return;

    const calls: Array<{ method: string; args: unknown[] }> = [];
    const relativePathError = new DOMException('different document', 'SecurityError');
    const history = {
      pushState(...args: unknown[]) { calls.push({ method: 'push', args }); },
      replaceState(...args: unknown[]) {
        calls.push({ method: 'replace', args });
        if (args[2] === './other.html') throw relativePathError;
      },
    };
    const location = { protocol: 'about:', pathname: 'srcdoc' };
    runInNewContext(runtime, { history, location });

    const chapter = { index: 1 };
    history.pushState(chapter, '', '#main-changes');
    history.replaceState(chapter, '', '#flow');
    history.pushState(chapter, '');
    expect(() => history.replaceState(null, '', './other.html')).toThrow(relativePathError);
    expect(calls).toEqual([
      { method: 'push', args: [chapter, '', 'about:srcdoc#main-changes'] },
      { method: 'replace', args: [chapter, '', 'about:srcdoc#flow'] },
      { method: 'push', args: [chapter, ''] },
      { method: 'replace', args: [null, '', './other.html'] },
    ]);
  });

  it.each([
    '<head><meta http-equiv=Content-Security-Policy content="script-src none"><script>start()</script></head>',
    '<head><meta http-equiv="content&#45;security-policy" content="script-src none"><script>start()</script></head>',
    '<html data-map-artifact-mode="declarative-only"><script>start()</script></html>',
    '<a href="#chapter">目录</a>',
  ])('保留页面原有脚本限制和无脚本正文', source => {
    expect(withSrcDocFragmentHistory(source)).toBe(source);
  });

  it('忽略模板里的脚本和 CSP，在真实脚本前安装', () => {
    const template = '<template><template><meta http-equiv="content-security-policy"><script>templateOnly()</script></template></template>';
    const executable = '<script>start()</script>';
    expect(withSrcDocFragmentHistory(template)).toBe(template);
    const output = withSrcDocFragmentHistory(template + executable);
    expect(output.startsWith(`${template}<script data-map-fragment-history>`)).toBe(true);
    expect(output.endsWith(`</script>${executable}`)).toBe(true);
  });
});

/**
 * 只有「真的有 HTML 正文」的站点才去取原文。
 *
 * 由 review 第二轮（#1356）抓出：PDF / 视频 / Markdown 包装站的入口**也是** index.html，
 * 只有 pdfAssetUrl 会被挡掉；视频与 Markdown 壳子照样发起代理请求，而后端对任何非空
 * wrappedAssetType 一律拒绝。前端把这个预期之内的拒绝当成失败，在一个本来显示正常的
 * 直链预览上盖一条错误角标——用户看到「这页出错了」，其实什么事都没有。
 */
describe('hasFetchableHtml', () => {
  const html = { siteUrl: 'https://cfi.example.org/s/a/index.html', entryFile: 'index.html' };

  it('普通 HTML 站要取正文', () => {
    expect(hasFetchableHtml(html)).toBe(true);
  });

  // 2026-08-25 收紧：不再「一律不取」。Markdown 壳子就是服务端渲染好的完整正文，
  // 它取得回来、也最适合 srcDoc；一刀切排除会让 MD 站永远走直链，那正是白屏那条路。
  // 其余包装类型（含将来新增的）保持默认不取。
  it('Markdown 包装站要取正文', () => {
    expect(hasFetchableHtml({ ...html, wrappedAssetType: 'markdown' })).toBe(true);
  });

  it.each(['pdf', 'video', 'PDF', 'audio'])('壳子里没有正文的包装站不取：%s', (type) => {
    expect(hasFetchableHtml({ ...html, wrappedAssetType: type })).toBe(false);
  });

  it('PDF 直链站不取正文', () => {
    expect(hasFetchableHtml({ ...html, pdfAssetUrl: 'https://cfi.example.org/s/a/x.pdf' })).toBe(false);
  });

  it('入口不是 html 的不取正文', () => {
    expect(hasFetchableHtml({ siteUrl: 'https://cfi.example.org/s/a/main.txt', entryFile: 'main.txt' })).toBe(false);
  });

  it('空 / null 包装类型当普通站处理', () => {
    expect(hasFetchableHtml({ ...html, wrappedAssetType: null })).toBe(true);
    expect(hasFetchableHtml({ ...html, wrappedAssetType: '' })).toBe(true);
  });
});
