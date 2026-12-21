import { verifiedReportId } from './design-acceptance.mjs';

// 页面定位需要三个字段。URL 只解析核对，不能重新序列化后交付。
function reportLocation(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s<>\\\x00-\x1f]/.test(value)) {
    throw new Error('报告地址无效，请使用原始归档回执。');
  }
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/reports') {
    throw new Error('请使用 CDS 验收中心的报告直达链接。');
  }
  for (const key of ['project', 'folder', 'report']) {
    const values = url.searchParams.getAll(key);
    if (values.length > 1 || (values.length && !values[0].trim())) {
      throw new Error('报告地址的定位参数重复或为空，请重新读取原始回执。');
    }
  }
  return url;
}

// archive_report.py 的标准输出含有进度行。历史报告也可用 cdscli report deeplink 的 JSON 回执。
export function readReportReceipt(output) {
  const receipts = [];
  function parse(line) {
    try { return JSON.parse(line); } catch { return null; }
  }
  const json = parse(output.trim());
  for (const row of json ? [json] : output.trim().split(/\r?\n/).map(parse)) {
    if (row?.mode === 'cds') receipts.push(row);
    else if (row?.ok === true && row.data?.id && row.data?.url) {
      receipts.push({ cdsReportId: row.data.id, deeplink: row.data.url });
    }
  }
  if (receipts.length !== 1) throw new Error('需要本次单份报告的完整归档回执。');
  const receipt = receipts[0];
  const url = reportLocation(receipt.deeplink);
  if (!receipt.cdsReportId || url.searchParams.get('report') !== receipt.cdsReportId
      || (receipt.projectId && url.searchParams.get('project') !== receipt.projectId)
      || (Object.hasOwn(receipt, 'folderId') && url.searchParams.get('folder') !== (receipt.folderId || null))) {
    throw new Error('链接与归档回执的项目、文件夹或报告编号不一致，请从 CDS 重新读取回执。');
  }
  return receipt;
}

export function reportDelivery(original, opened, explicitId = '') {
  const target = new URL(original);
  const final = new URL(opened);
  if (target.protocol !== 'https:' || target.username || target.password || /[\s<>\\\x00-\x1f]/.test(original)) return null;
  if (target.pathname === '/reports') {
    const entry = reportLocation(original);
    // 访问范围页退到授权正文只能证明正文可读，不能作为网页直达成功的回执。
    if (!entry.searchParams.has('report') || final.pathname !== entry.pathname) return null;
    const current = reportLocation(opened);
    verifiedReportId(original, opened, explicitId);
    for (const key of ['project', 'folder', 'report']) {
      if (entry.searchParams.get(key) !== current.searchParams.get(key)) {
        throw new Error('打开后报告位置发生变化，请核对项目、文件夹和报告编号。');
      }
    }
  } else if (!/^\/r\/[^/]+$/.test(target.pathname) || target.href !== final.href) {
    return null;
  }
  return { url: original, markdown: '[打开验收报告](<' + original + '>)' };
}

// 与 CDS CLI 的既有 HTTP/HTTPS、裸主机和本机默认协议合同一致；只比较精确目标 host。
export function isConfiguredCdsTargetHost(targetHost, configuredHost) {
  let host = String(configuredHost || '').trim();
  if (!host) return false;
  if (!host.includes('://')) {
    const local = ['localhost', '127.', '0.0.0.0', '[::1]', '192.168.', '10.', '172.']
      .some(prefix => host.startsWith(prefix));
    host = (local ? 'http://' : 'https://') + host;
  }
  try {
    const parsed = new URL(host);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return false;
    return Boolean(parsed.host) && String(targetHost || '').toLowerCase() === parsed.host.toLowerCase();
  } catch {
    return false;
  }
}

// 需要本人身份的控制台只能在显式配置的同一 HTTPS 站点登录。
// 独立窗口使用正常的 /login 流程，完成登录后再从原始回执打开报告。
export function interactiveLoginOrigin(receipt, configuredHost) {
  const host = String(configuredHost || '').trim();
  if (receipt && host) {
    const target = reportLocation(receipt.deeplink);
    if (isConfiguredCdsTargetHost(target.host, host)
        && (!host.includes('://') || /^https:\/\//i.test(host))) return target.origin;
  }
  throw new Error('交互登录需要原始回执和同站点的 HTTPS CDS_HOST，请核对配置。');
}

export async function waitForConsoleLogin(page, origin) {
  await page.goto(origin + '/login', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForURL(url => url.origin === origin && url.pathname === '/project-list',
    { waitUntil: 'domcontentloaded', timeout: 180000 });
}

// 在顶层页面运行。OwnerConsoleRoute 在原路径渲染访问范围页，未必会跳到 /login。
// 仅识别明确的访问限制，加载中的页面继续等，不能用固定延迟推断报告不可见。
export function reportEntryState({ document, location } = globalThis) {
  if (document.querySelector('#reportBody, iframe[sandbox][srcdoc]')) return 'report';
  if (location.pathname === '/login') return 'login';
  if (location.pathname === '/reports'
    && document.querySelector('section[role="alert"]:has(> h1) a[href="/project-list"]')) return 'owner-gate';
  return false;
}

// 仅留可交给运维查询的编号。报告 URL、图片完整摘要、请求参数和原始响应头不得出现在日志。
export function reportAssetFailure(url, reason, headers) {
  const address = new URL(url);
  const hash = address.pathname.match(/\/api\/reports\/assets\/([a-f0-9]{64})\.(?:png|webp|jpe?g)$/i)?.[1];
  if (!hash) return '';
  const action = address.search === '?retry=1' ? '重试' : '加载';
  const line = '报告图片 ' + hash.slice(0, 12) + ' ' + action + '异常 ' + reason;
  if (!headers) return line;
  const safe = (key, rule) => rule.test(headers[key] ?? '') ? headers[key] : '-';
  const cds = safe('x-cds-request-id', /^[a-f0-9-]{8,36}$/i);
  const ray = safe('cf-ray', /^[a-f0-9]{16}-[A-Z]{3}$/i);
  const cache = safe('cf-cache-status', /^(?:HIT|MISS|EXPIRED|BYPASS|DYNAMIC|REVALIDATED|UPDATING|STALE|NONE)$/);
  return line + ' cds=' + cds + ' ray=' + ray + ' cache=' + cache;
}

// 由 Playwright 在图片所属的文档中执行。缩略图和正文图即使同源同址，也有独立的加载状态。
export async function readLoadedEvidenceImage(image, { timeoutMs, role }) {
  const source = image.src;
  if (!source) throw new Error(`${role}缺少图片地址`);
  // 阅读器可能自行恢复同一张不可变原图。校验器本身不发请求，不接受其他链接或图片。
  const isAsset = /^https?:\/\/[a-z0-9.:-]+\/api\/reports\/assets\/[a-f0-9]{64}\.(png|webp|jpe?g)$/i.test(source);
  const waiting = () => isAsset && image.dataset?.reportRetry === 'waiting';
  const isRetry = () => isAsset && image.srcset === source + '?retry=1';
  const listeners = new AbortController();
  let timer;
  let phase = '加载';
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${role}${phase}超时`)), timeoutMs);
  });
  try {
    // 锚点到达时，懒加载可能刚开始。此时即使已有宽度，decode 也可能被后续加载打断。
    if (!image.complete || waiting()) {
      const loaded = new Promise((resolve, reject) => {
        const options = { once: true, signal: listeners.signal };
        image.addEventListener('load', resolve, options);
        let recovering = waiting() || isRetry();
        image.addEventListener('error', () => {
          if (!recovering && (waiting() || isRetry())) { recovering = true; return; }
          reject(new Error(`${role}加载失败`));
        }, { signal: listeners.signal });
      });
      await Promise.race([loaded, deadline]);
    }
    const current = image.currentSrc;
    if (!image.complete || !current || !image.naturalWidth || !image.naturalHeight) {
      throw new Error(`${role}加载失败，未取得有效尺寸`);
    }
    phase = '解码';
    const decoded = image.decode().catch(() => { throw new Error(`${role}解码失败`); });
    await Promise.race([decoded, deadline]);
    if (!image.isConnected || image.src !== source || image.currentSrc !== current || !image.complete) {
      throw new Error(`${role}在核对期间发生变化`);
    }
    if (current === source) return current;
    if (isRetry() && current === image.srcset) return source;
    throw new Error(`${role}加载了与原图不符的候选图片`);
  } finally {
    clearTimeout(timer);
    listeners.abort();
  }
}
