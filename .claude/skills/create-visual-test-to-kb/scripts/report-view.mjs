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

// 在顶层页面运行。OwnerConsoleRoute 在原路径渲染访问范围页，未必会跳到 /login。
// 仅识别明确的访问限制，加载中的页面继续等，不能用固定延迟推断报告不可见。
export function reportEntryState({ document, location } = globalThis) {
  if (document.querySelector('#reportBody, iframe[sandbox][srcdoc]')) return 'report';
  if (location.pathname === '/login') return 'login';
  if (location.pathname === '/reports'
    && document.querySelector('section[role="alert"]:has(> h1) a[href="/project-list"]')) return 'owner-gate';
  return false;
}

// 由 Playwright 在图片所属的文档中执行。缩略图和正文图即使同源同址，也有独立的加载状态。
export async function readLoadedEvidenceImage(image, { timeoutMs, role }) {
  const source = image.src;
  if (!source) throw new Error(`${role}缺少图片地址`);
  const listeners = new AbortController();
  let timer;
  let phase = '加载';
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${role}${phase}超时`)), timeoutMs);
  });
  try {
    // 锚点到达时，懒加载可能刚开始。此时即使已有宽度，decode 也可能被后续加载打断。
    if (!image.complete) {
      const loaded = new Promise((resolve, reject) => {
        const options = { once: true, signal: listeners.signal };
        image.addEventListener('load', resolve, options);
        image.addEventListener('error', () => reject(new Error(`${role}加载失败`)), options);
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
    return current;
  } finally {
    clearTimeout(timer);
    listeners.abort();
  }
}
