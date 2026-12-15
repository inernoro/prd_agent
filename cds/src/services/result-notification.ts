import { resultEventPath } from '../shared/monitor-result.js';
import type { AlarmMessage } from './alarm-route.js';
import { buildBarkUrl } from './bark-message.js';
import type { Receipt } from './monitor-results.js';

type TestDestination = { consoleBase: string; serverUrl: string; key: string; projectId: string };

function base(input: string) {
  const url = new URL(input);
  const local = url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!local && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) {
    throw new Error('测试入口必须使用 HTTPS 或本机回环地址，且不包含凭据、查询参数和片段');
  }
  return url.toString().replace(/\/+$/, '');
}

/** 独立进程不继承 CDS 的通道配置。未单独配置时只写本机回执。 */
export function testDestination(env: NodeJS.ProcessEnv): TestDestination | undefined {
  const key = env.CDS_MONITOR_TEST_BARK_KEY?.trim();
  if (!key) return;
  const { CDS_MONITOR_TEST_CONSOLE, CDS_MONITOR_TEST_BARK_SERVER, CDS_MONITOR_TEST_PROJECT } = env;
  if (!CDS_MONITOR_TEST_CONSOLE || !CDS_MONITOR_TEST_BARK_SERVER || !CDS_MONITOR_TEST_PROJECT?.trim()) {
    throw new Error('必须同时指定测试控制台、测试通道地址和项目');
  }
  return { key, projectId: CDS_MONITOR_TEST_PROJECT.trim(), consoleBase: base(CDS_MONITOR_TEST_CONSOLE), serverUrl: base(CDS_MONITOR_TEST_BARK_SERVER) };
}

export function resultMessage(receipt: Receipt, consoleBase: string): AlarmMessage {
  const env = receipt.environment === 'staging' ? '测试环境' : '预览环境';
  return {
    title: receipt.title, body: env + ' · ' + (receipt.priority === 'key' ? '重点任务' : '常规任务'),
    contentFirst: true, group: env + ' · ' + receipt.projectId,
    level: receipt.state === 'recovered' ? 'passive' : 'active',
    icon: consoleBase + '/assets/monitor-' + receipt.state + '.png',
    url: consoleBase + resultEventPath(receipt.id),
  };
}

/** 落盘后才交给测试接收端。响应不明确时不重复推送。 */
export async function notifyTestReceipt(receipt: Receipt, destination?: TestDestination) {
  if (!destination || !receipt.hasDetail || receipt.projectId !== destination.projectId) return;
  try {
    const { serverUrl, key, consoleBase } = destination;
    const url = buildBarkUrl({ bark: { key, serverUrl } }, resultMessage(receipt, consoleBase));
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    const body = await response.json() as { code?: number };
    if (response.ok && body.code === 200) return 'accepted';
  } catch { /* 日志禁止包含带通道密钥的 URL */ }
  return 'unconfirmed';
}
