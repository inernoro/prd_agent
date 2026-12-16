/**
 * 托管站点在 iframe 里怎么渲染 —— 判据的唯一来源。
 *
 * 托管内容放在独立域名（与主站刻意跨域隔离，防止用户上传的 HTML 触达主站登录态），
 * 那个域名不返回 Access-Control-Allow-Origin，而且直链 iframe 在 Chrome 里存在
 * 「只绘制空白」的已知形态。可靠的显示路径只有一条：服务端同源代理取回入口 HTML，
 * 注入 `<base>` 之后塞进 srcDoc 渲染。
 *
 * 这套判据原先只长在 ShareViewPage 里（PR #1356 只修了分享页），
 * 卡片缩略图与站内大预览还留在直链上，于是同一个「空白」在列表页原样复发。
 * 抽到这里是为了让三处共用同一份判据，不让它再分裂出第二个口径
 * （.claude/rules/predicate-and-wiring-discipline.md 形状 3）。
 */

export function filmPreviewError(error?: { code?: string; message?: string } | null) {
  switch (error?.code) {
    case 'RATE_LIMITED': return '当前打开的影片较多，请稍后重新打开。';
    case 'FORBIDDEN':
    case 'UNAUTHORIZED': return '当前账号无法查看这部影片，请确认登录账号和分享权限。';
    case 'NOT_FOUND': return '找不到这部影片，请确认原作品和分享链接仍然有效。';
    case 'INVALID_FORMAT': if (error.message) return error.message;
  }
  return '影片加载失败，请检查网络后重新打开。';
}

function escapeHtmlAttr(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * 解码 href 分类所需的 HTML 字符引用。
 *
 * 属性扫描拿到的是源文本，但浏览器会在 URL 解析前解码字符引用。因此
 * `href="&#35;risk"`、`href="&#x23;risk"` 和 `href="&num;risk"`
 * 在浏览器里都等价于 `#risk`，必须按同一条页内锚点规则处理。
 */
function decodeHtmlCharacterReferences(value: string): string {
  // 生产路径交给浏览器的 HTML 解析器，覆盖完整 named character reference 集合。
  // textarea 是 raw-text 元素，不会把用户内容当标签或脚本执行。
  if (typeof document !== 'undefined') {
    const decoder = document.createElement('textarea');
    decoder.innerHTML = value;
    return decoder.value;
  }

  // Node 单测环境没有 DOM；覆盖 URL 分类会用到的字符，其余数字引用由通用分支处理。
  const named: Record<string, string> = {
    amp: '&',
    apos: "'",
    colon: ':',
    gt: '>',
    lt: '<',
    num: '#',
    quot: '"',
    sol: '/',
  };

  return value.replace(/&(?:#([0-9]+)|#x([0-9a-f]+)|([a-z][a-z0-9]+));?/gi, (match, decimal, hex, entity) => {
    if (decimal || hex) {
      const codePoint = Number.parseInt(decimal || hex, decimal ? 10 : 16);
      return Number.isSafeInteger(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match;
    }
    return named[String(entity).toLowerCase()] ?? match;
  });
}

function isHtmlEntry(siteUrl: string, entryFile?: string) {
  const target = entryFile || siteUrl.split('?')[0].split('#')[0];
  return /\.html?$/i.test(target);
}

/**
 * 这个站点有没有「可以取回来的 HTML 正文」。
 *
 * 光看入口是不是 .html 不够：PDF / 视频 / Markdown 包装站的入口**也是** index.html，
 * 只是那层壳子里没有正文，正文代理对任何非空 wrappedAssetType 一律拒绝。
 * 前端不看这个字段就会去问、拿回一个预期之内的拒绝，然后在一个本来显示得好好的
 * 直链预览上盖一条错误角标——用户看到的是「这页出错了」，其实什么事都没有。
 *
 * 但「任何包装类型一律跳过」又宽过头了：Markdown 包装站的壳子**就是**正文
 * （服务端把 .md 渲染成完整 HTML、样式内联、无外部引用），它拿得回来、也最适合 srcDoc。
 * 一刀切跳过的后果是 MD 站在分享页只能走直链 iframe，而直链正是那条会白屏的路径
 * —— 用户看到的就是标题栏下面一片白（2026-08-25 反馈）。
 *
 * 所以改成 default-deny 的白名单：只有确认「壳子即正文」的包装类型才放行，
 * 后端将来多一种包装形态时保持今天的行为，确认自包含之后才加进来。
 * 两侧判据必须同步 —— 后端 WebPagesController.SrcDocReadableWrappers 是同一份名单。
 */
const SRCDOC_READABLE_WRAPPERS = new Set(['markdown']);

export function hasFetchableHtml(site: {
  siteUrl: string;
  entryFile?: string;
  pdfAssetUrl?: string;
  wrappedAssetType?: string | null;
}): boolean {
  if (site.pdfAssetUrl) return false;
  if (site.wrappedAssetType && !SRCDOC_READABLE_WRAPPERS.has(site.wrappedAssetType)) return false;
  return isHtmlEntry(site.siteUrl, site.entryFile);
}

/**
 * 多文件网站需要真实 URL 和来源：srcDoc 下 location.href 是 about:srcdoc，
 * 即使注入 base 也无法恢复 URL 构造、查询参数、子页面通信与同源 fetch。
 * 仅使用服务端文件清单分类，不扫描或改写用户脚本。包装站保持原有专用流程；
 * 未下发分类的旧服务端沿用原策略，不能拿文件数量猜（生成站包含系统 sidecar）。
 */
export function shouldFetchPreviewHtml(site: Parameters<typeof hasFetchableHtml>[0] & {
  contentShape?: 'self-contained-html' | 'multi-file';
  pdfFilePaths?: readonly string[];
  requiresPreviewBridge?: boolean;
}): boolean {
  return hasFetchableHtml(site)
    // PDF 课程的下载桥由内联正文注入；迁移前必须保留受控附件下载能力。
    && (Boolean(site.wrappedAssetType) || site.requiresPreviewBridge === true
      || Boolean(site.pdfFilePaths?.length) || site.contentShape !== 'multi-file');
}

/**
 * 这份 HTML 能不能安全地走 srcDoc 预览。
 *
 * srcDoc 路径刻意不给 allow-same-origin（否则用户上传的任意 HTML 就拿到 MAP 同源能力），
 * 代价是文档处于**不透明源**。经典 `<script src>` 跨域不需要 CORS，照常能加载；
 * 但 `<script type="module">` 是按 CORS 模式取的——而托管域名不返回
 * Access-Control-Allow-Origin（正是本文件到处在说的那件事），模块脚本会被浏览器拦掉。
 *
 * 后果很具体：Vite/webpack 打包出来的 SPA 入口恰恰是 `<script type="module" src="...">`，
 * 走 srcDoc 会白屏。这类站点必须留在直链 iframe 上——直链是同源加载，模块脚本没问题。
 *
 * 所以判据是「有没有模块脚本」，而不是「是不是 HTML」。内联的 module 也算——
 * 它里面的 `import` 同样按 CORS 模式取，理由见 hasModuleScript。
 */
export function canUseSrcDocPreview(html: string): boolean {
  if (!html) return false;
  return !hasModuleScript(stripInjectedTelemetry(html));
}

/**
 * 剥掉**传输途中被注入的**遥测脚本。
 *
 * 托管域名前面挂着 CDN，它会往每一份 HTML 里塞一条
 * `<script type="module" src="https://static.cloudflareinsights.com/beacon.min.js/...">`。
 * 那不是用户上传的内容，却是 `type="module"` —— 于是 canUseSrcDocPreview 一律判否，
 * **每一个**经过该 CDN 的托管站点都被踢出 srcDoc、落到会白屏的直链路径上。
 * （2026-08-25 每日验收脚本第一次跑就抓到：自己传的 200 字节纯 HTML，取回来 9336 字节、
 * 带着这条 beacon，于是 mode=direct、正文 0 字。）
 *
 * 判据刻意窄：只认「已知的第三方遥测端点」，逐条列出。
 * 不做「凡是跨域 module 一律剥」——那种页面可能真的靠 CDN 上的 ESM 依赖跑，
 * 剥掉等于把内容也剥了；它们留在直链路径上是对的。
 */
const INJECTED_TELEMETRY_HOSTS = [
  'static.cloudflareinsights.com',
];

export function stripInjectedTelemetry(html: string): string {
  if (!html) return html;
  let out = html;
  for (const host of INJECTED_TELEMETRY_HOSTS) {
    // 只删「开标签里 src 指向该 host」的那一对 script，不碰别的
    const re = new RegExp(`<script\\b[^>]*\\bsrc\\s*=\\s*["']?[^"'>]*${host.replace(/\./g, '\\.')}[^"'>]*["']?[^>]*>\\s*</script>`, 'gi');
    out = out.replace(re, '');
  }
  return out;
}

/**
 * 有没有模块脚本（任何一种）。
 *
 * 判据经过两次收窄失败，现在取**最保守**的形态：只要页面上有 `type="module"` 的 script，
 * 无论外链还是内联，一律不走 srcDoc。
 *
 * 第一版写 `type\s*=\s*["']module["']`，硬要求引号存在——而 `<script type=module src=...>`
 * 是合法 HTML，这类页面被判成安全，进去白屏。改成逐属性解析后仍然漏一类：
 * 内联的 `<script type="module">import './app.js'</script>` 没有 `src`，被判成安全，
 * 可那条 `import` 同样是按 CORS 模式发的模块请求，在不透明源下照样被拦，照样白屏。
 *
 * 与其继续追着「哪种 module 会发跨域请求」逐条补（每补一条就是下一次漏判的温床），
 * 不如认所有 module。代价很小：真正自包含、不 import 任何东西的内联 module 页面会
 * 退回直链 iframe——而直链本来就能正常显示，只是拿不到 srcDoc 那点额外好处。
 *
 * 属性值三种合法写法（双引号 / 单引号 / 不带引号）都要认，属性顺序与大小写也不能挑。
 */
function hasModuleScript(html: string): boolean {
  // 只取 <script ...> 的开标签部分，逐个解析里面的属性
  const openTags = html.match(/<script\b[^>]*>/gi);
  if (!openTags) return false;

  for (const tag of openTags) {
    if (parseAttributes(tag).type === 'module') return true;
  }
  return false;
}

/** 解析标签里的属性；值支持双引号、单引号、无引号三种写法，键统一小写。 */
function parseAttributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  // 去掉开头的 `<script` 与结尾的 `>`，只留属性区
  const body = tag.replace(/^<\s*script\b/i, '').replace(/\/?>$/, '');
  const re = /([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const key = m[1].toLowerCase();
    if (!key) continue;
    const value = (m[2] ?? m[3] ?? m[4] ?? '').trim().toLowerCase();
    out[key] = value;
  }
  return out;
}

/**
 * 已有的 `<base href>` 是不是相对值（`./` `/assets/` `../` 这类）。
 *
 * 相对 base 在直链 iframe 里没问题——文档 URL 就是托管域名，解析出来还是托管域名。
 * 但注进 srcDoc 之后文档 URL 变成了**MAP 自己的页面地址**，同一个 `./` 会解析到
 * MAP 的路由上，于是页面的脚本、样式、链接全都去 MAP 上找，一个都取不到。
 * 上传通道本身会把根相对的 href 改写成 `./`，所以这类站点在真实数据里很常见。
 *
 * 判据只认「能不能独立成立的绝对地址」：带协议（http:、https:、data:）或协议相对（//）
 * 才算绝对，其余一律要按 siteUrl 重解析一次。
 */
function isAbsoluteBaseHref(href: string): boolean {
  const v = href.trim();
  if (!v) return false;
  return v.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(v);
}

type HtmlAttributeMatch = {
  start: number;
  end: number;
  value: string;
};

type HtmlStartTag = {
  start: number;
  end: number;
  name: string;
  text: string;
};

type HtmlTag = HtmlStartTag & {
  closing: boolean;
};

const RAW_OR_RCDATA_ELEMENTS = new Set([
  'iframe',
  'noembed',
  'noframes',
  'noscript',
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
]);

function findClosingTagStart(html: string, name: string, from: number): number {
  const lower = html.toLowerCase();
  const prefix = `</${name}`;
  let cursor = from;
  while (cursor < html.length) {
    const start = lower.indexOf(prefix, cursor);
    if (start < 0) return -1;
    const boundary = lower[start + prefix.length] ?? '';
    if (!boundary || /[\s/>]/.test(boundary)) return start;
    cursor = start + prefix.length;
  }
  return -1;
}

/**
 * 扫描完整 HTML 开始标签，结束位置必须在引号外的 `>`。
 *
 * 不能再用 `<a\b[^>]*>`：`title="score > 0"` 里的大于号是合法属性值，
 * 正则会把标签截成半截，后面的真实 href 永远看不到。这个扫描器是开始标签
 * 边界的唯一来源，a/area/base/head 都复用它。
 */
function scanHtmlTags(html: string, acceptedNames?: ReadonlySet<string>): HtmlTag[] {
  const tags: HtmlTag[] = [];
  let cursor = 0;

  while (cursor < html.length) {
    const start = html.indexOf('<', cursor);
    if (start < 0) break;
    if (html.startsWith('<!--', start)) {
      const commentEnd = html.indexOf('-->', start + 4);
      cursor = commentEnd < 0 ? html.length : commentEnd + 3;
      continue;
    }
    const closing = html[start + 1] === '/';
    const nameStart = start + (closing ? 2 : 1);
    if (!/[a-z]/i.test(html[nameStart] ?? '')) {
      cursor = start + 1;
      continue;
    }

    let nameEnd = nameStart + 1;
    while (nameEnd < html.length && /[a-z0-9:-]/i.test(html[nameEnd])) nameEnd += 1;
    const name = html.slice(nameStart, nameEnd).toLowerCase();
    let quote: '"' | "'" | null = null;
    let end = nameEnd;
    for (; end < html.length; end += 1) {
      const char = html[end];
      if (quote) {
        if (char === quote) quote = null;
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        continue;
      }
      if (char === '>') {
        end += 1;
        break;
      }
    }

    if (end > html.length || html[end - 1] !== '>') break;
    if (!acceptedNames || acceptedNames.has(name)) {
      tags.push({ start, end, name, text: html.slice(start, end), closing });
    }
    cursor = end;
    if (!closing && RAW_OR_RCDATA_ELEMENTS.has(name)) {
      const rawTextEnd = findClosingTagStart(html, name, cursor);
      if (rawTextEnd >= 0) cursor = rawTextEnd;
    }
    if (!closing && name === 'plaintext') cursor = html.length;
  }

  return tags;
}

function scanHtmlStartTags(html: string, acceptedNames?: ReadonlySet<string>): HtmlStartTag[] {
  return scanHtmlTags(html, acceptedNames).filter((tag) => !tag.closing);
}

function scanActiveHtmlTags(html: string, acceptedNames: ReadonlySet<string>): HtmlTag[] {
  let templateDepth = 0;
  return scanHtmlTags(html, new Set([...acceptedNames, 'template'])).filter((tag) => {
    if (tag.name !== 'template') return templateDepth === 0;
    templateDepth = Math.max(0, templateDepth + (tag.closing ? -1 : 1));
    return false;
  });
}

/** 只认真实 head 上下文里的首个 base；模板、RCDATA 与 raw-text 中的字样均为惰性文本。 */
function findActiveHeadBase(html: string): HtmlStartTag | undefined {
  const tags = scanActiveHtmlTags(html, new Set(['base', 'body', 'head']));
  const hasExplicitHead = tags.some((tag) => tag.name === 'head' && !tag.closing);
  let inHead = !hasExplicitHead;

  for (const tag of tags) {
    if (tag.name === 'head') {
      inHead = !tag.closing;
      continue;
    }
    if (tag.name === 'body' && !tag.closing) {
      inHead = false;
      continue;
    }
    if (tag.name === 'base' && !tag.closing && inHead) return tag;
  }
  return undefined;
}

/**
 * 在一个开始标签里按 HTML 属性边界查找属性。
 *
 * `\bhref` 会命中 data-href，`\shref` 仍可能命中带引号属性值内部的文本。
 * 这里逐段跳过属性值，只在属性名位置比较，返回可原地替换的精确范围。
 */
function findHtmlAttribute(tag: string, targetName: string): HtmlAttributeMatch | null {
  let cursor = 1;
  if (tag[cursor] === '/') cursor += 1;
  while (cursor < tag.length && !/[\s/>]/.test(tag[cursor])) cursor += 1;

  while (cursor < tag.length) {
    while (cursor < tag.length && /\s/.test(tag[cursor])) cursor += 1;
    if (cursor >= tag.length || tag[cursor] === '>' || tag[cursor] === '/') break;

    const nameStart = cursor;
    while (cursor < tag.length && !/[\s=/>]/.test(tag[cursor])) cursor += 1;
    const name = tag.slice(nameStart, cursor);
    while (cursor < tag.length && /\s/.test(tag[cursor])) cursor += 1;

    if (tag[cursor] !== '=') {
      if (name.toLowerCase() === targetName.toLowerCase()) return null;
      continue;
    }

    cursor += 1;
    while (cursor < tag.length && /\s/.test(tag[cursor])) cursor += 1;
    const quote = tag[cursor] === '"' || tag[cursor] === "'" ? tag[cursor] : null;
    let value = '';

    if (quote) {
      cursor += 1;
      const valueStart = cursor;
      while (cursor < tag.length && tag[cursor] !== quote) cursor += 1;
      value = tag.slice(valueStart, cursor);
      if (tag[cursor] === quote) cursor += 1;
    } else {
      const valueStart = cursor;
      while (cursor < tag.length && !/[\s>]/.test(tag[cursor])) cursor += 1;
      value = tag.slice(valueStart, cursor);
    }

    if (name.toLowerCase() === targetName.toLowerCase()) {
      return { start: nameStart, end: cursor, value };
    }
  }

  return null;
}

/**
 * srcDoc 中的纯片段链接必须继续指向当前文档。
 *
 * 浏览器会用 `<base href>` 解析 `href="#section"`，结果变成对象存储目录
 * `.../site-id/#section`。对象存储没有目录对象，最终显示 NoSuchKey。
 * `about:srcdoc#section` 是绝对地址，不受 base 影响，同时仍在当前 iframe 内完成页内跳转。
 *
 * 只处理 a / area 的纯片段 href；SVG 的 `<use href="#icon">` 等资源引用不能改。
 */
export function preserveSrcDocFragmentLinks(html: string): string {
  if (!html) return html;
  const tags = scanHtmlStartTags(html, new Set(['a', 'area']));
  if (tags.length === 0) return html;

  let output = '';
  let lastEnd = 0;
  for (const tag of tags) {
    output += html.slice(lastEnd, tag.start);
    const hrefAttr = findHtmlAttribute(tag.text, 'href');
    const href = hrefAttr ? decodeHtmlCharacterReferences(hrefAttr.value).trim() : '';
    output += !hrefAttr || !href.startsWith('#')
      ? tag.text
      : `${tag.text.slice(0, hrefAttr.start)}href="${escapeHtmlAttr(`about:srcdoc${href}`)}"${tag.text.slice(hrefAttr.end)}`;
    lastEnd = tag.end;
  }
  return output + html.slice(lastEnd);
}

export function withPreviewBase(html: string, siteUrl: string, parentOrigin = typeof location === 'undefined' ? undefined : location.origin) {
  // 同一处剥干净：srcDoc 里留着一条注定加载不了的第三方 beacon 没有意义，
  // 还会在访客的控制台里刷一条 CORS 报错，让真问题更难被看见。
  html = preserveSrcDocFragmentLinks(stripInjectedTelemetry(html));
  const baseHref = new URL('.', new URL(siteUrl, parentOrigin)).toString();

  // 先找到那个 <base> 标签本身，再看它有没有 href —— 两件事分开判。
  // 合成一条正则要求 href 必须存在，会让 `<base target="_blank">` 这种「有标签、没 href」
  // 的页面整个漏过去：不改写，也不注入，相对资源在 srcDoc 下全部解析到 MAP 自己的页面。
  const baseTagMatch = findActiveHeadBase(html);
  if (baseTagMatch) {
    const tag = baseTagMatch.text;
    const hrefAttr = findHtmlAttribute(tag, 'href');
    const href = hrefAttr ? decodeHtmlCharacterReferences(hrefAttr.value).trim() : null;

    // 已经是绝对地址：人家指的就是别处，不该动
    if (href !== null && isAbsoluteBaseHref(href)) return html;

    // 相对值按站点地址重解析；压根没写 href 就直接补上站点目录。
    // 原地改写而不是另插一个 <base>：浏览器只认第一个 base，追加的那个不生效。
    // 其余属性（target 等）原样保留。
    const resolved = href ? new URL(href || '.', baseHref).toString() : baseHref;
    const rewritten = hrefAttr
      ? `${tag.slice(0, hrefAttr.start)}href="${escapeHtmlAttr(resolved)}"${tag.slice(hrefAttr.end)}`
      : tag.replace(/^<\s*base\b/i, (m) => `${m} href="${escapeHtmlAttr(resolved)}"`);
    return `${html.slice(0, baseTagMatch.start)}${rewritten}${html.slice(baseTagMatch.end)}`;
  }

  const baseTag = `<base href="${escapeHtmlAttr(baseHref)}">`;
  const headTag = scanHtmlStartTags(html, new Set(['head']))[0];
  if (headTag) {
    return `${html.slice(0, headTag.end)}${baseTag}${html.slice(headTag.end)}`;
  }
  return `${baseTag}${html}`;
}

/** 把分享预览脚本写入的纯片段地址指回当前文档，沿用浏览器原生历史记录和安全校验。 */
export function withSrcDocFragmentHistory(html: string): string {
  if (/data-map-artifact-mode\s*=\s*["']declarative-only["']/i.test(html)) return html;
  const tags = scanActiveHtmlTags(html, new Set(['html', 'head', 'meta', 'script'])).filter(tag => !tag.closing);
  const firstScript = tags.find(tag => tag.name === 'script');
  if (!firstScript) return html;
  const hasContentSecurityPolicy = tags.some(tag => {
    if (tag.name !== 'meta') return false;
    const value = findHtmlAttribute(tag.text, 'http-equiv')?.value ?? '';
    return decodeHtmlCharacterReferences(value).trim().toLowerCase() === 'content-security-policy';
  });
  if (hasContentSecurityPolicy) return html;

  const script = `<script data-map-fragment-history>
(() => {
  if (location.protocol !== 'about:' || location.pathname !== 'srcdoc') return;
  for (const method of ['pushState', 'replaceState']) {
    const original = history[method];
    history[method] = function (...args) {
      const url = args[2];
      // 资源仍沿用托管目录的 <base>，纯片段历史则由当前 iframe 自己持有。
      if (typeof url === 'string' && url.startsWith('#')) args[2] = 'about:srcdoc' + url;
      return Reflect.apply(original, this, args);
    };
  }
})();
</script>`;
  const head = tags.find(tag => tag.name === 'head' && tag.end <= firstScript.start);
  const root = tags.find(tag => tag.name === 'html' && tag.end <= firstScript.start);
  const insertion = head?.end ?? root?.end ?? firstScript.start;
  return `${html.slice(0, insertion)}${script}${html.slice(insertion)}`;
}

/**
 * srcDoc 预览的 sandbox 组合 —— 三处共用一份，不再各写各的。
 *
 * 不含 allow-same-origin：srcDoc 的内容是用户上传的任意 HTML，给了同源就等于把 MAP 的
 * localStorage（含登录令牌）交出去。也不含 `allow-fullscreen`——**那不是 sandbox 的合法取值**，
 * 浏览器会报 "invalid sandbox flag" 并整条忽略；全屏权限归 `allow="fullscreen"` 管。
 */
export const SRCDOC_PREVIEW_SANDBOX = 'allow-scripts allow-popups allow-forms';

/** 直链 iframe 的 sandbox 组合。直链文档来自托管域名，本就与 MAP 不同源，给 same-origin 不会泄漏 MAP 凭据。 */
export const DIRECT_PREVIEW_SANDBOX = 'allow-scripts allow-same-origin allow-popups allow-forms';

/** 只有真实的跨源 HTTP(S) 托管页才可保留其自身来源；同源部署不能获得后台权限。 */
export function directPreviewSandbox(siteUrl: string, parentOrigin = typeof location === 'undefined' ? '' : location.origin) {
  try {
    const url = new URL(siteUrl, parentOrigin);
    if (/^https?:$/.test(url.protocol) && url.origin !== new URL(parentOrigin).origin) return DIRECT_PREVIEW_SANDBOX;
  } catch { /* 无法证明隔离时保留不透明来源 */ }
  return SRCDOC_PREVIEW_SANDBOX;
}

/** iframe 这一刻该拿什么当内容源。 */
export type PreviewSource =
  /** 还在等正文：iframe **不给任何 src**，只显示准备中的提示 */
  | 'pending'
  /** 正文已取回且可内联：srcDoc 渲染，浏览器不为这份内容发任何跨域请求 */
  | 'srcdoc'
  /** 只能直链：包装资产站、正文取不回来、或内容不适合内联 */
  | 'direct';

/**
 * 为什么 pending 阶段必须**空着** iframe，而不是先挂上直链再等正文。
 *
 * 2026-09-18 的真实事故：一份 599KB 的托管 HTML 分享给客户，对方在某 App 的内置浏览器里
 * 打开，弹出「Download：(null) File Size：599KB」。那份响应实测是 text/html、没有
 * Content-Disposition，弹窗来自那个 WebView 对**跨域 HTML 文档请求**的下载拦截。
 *
 * 而当时的写法是 `src={inlineHtml ? undefined : site.siteUrl}`：首帧 inlineHtml 必然为
 * null，于是**每一次打开分享页都先向托管域名发一次直链请求**，之后才切成 srcDoc。
 * 那一次请求就是被拦下来的那一次——在桌面浏览器上它只是「闪一下白」，没人注意得到。
 *
 * 所以判据改成：不知道该用哪条路时就什么都不发。代价是需要直链的那一档（包装站除外）
 * 要多等一个来回；收益是绝大多数普通 HTML 站根本不再产生那次跨域文档请求。
 *
 * 三条既有的不变量都没有动：
 *  - 包装资产站（PDF/视频）一开始就知道只能直链，立刻直链，不必空等；
 *  - 正文取不回来、或取回了但不能内联，立刻转直链；
 *  - 等待有上限（waitedOut），代理挂掉不会让人永远停在准备中。
 */
export function resolvePreviewSource(state: {
  /** 这个站点有没有可取回的正文（hasFetchableHtml 的结果）。false = 包装站，注定直链 */
  fetchable: boolean;
  /** 已取回且可内联的正文；null 表示还没有 */
  inlineHtml: string | null;
  /** 取正文这一趟已经有结论了（失败，或取回了但不能内联） */
  settled: boolean;
  /** 等待已超时，不能再让人干等 */
  waitedOut: boolean;
}): PreviewSource {
  if (!state.fetchable) return 'direct';
  if (state.inlineHtml) return 'srcdoc';
  if (state.settled || state.waitedOut) return 'direct';
  return 'pending';
}
