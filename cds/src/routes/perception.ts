import { Router } from 'express';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { NoticeLedgerService } from '../services/notice-ledger.js';
import { forwardNoticeToMap, type NoticeOutboundConfig } from '../services/notice-outbound-map.js';
import { UptimeMonitorService } from '../services/uptime-monitor.js';
import { customProbeTargetId } from '../services/uptime-custom-monitor.js';
import type { UptimeCustomMonitor } from '../types.js';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { canInspectHealing } from './healing.js';
import { isPerceptionSnapshot, type PerceptionLive } from '../shared/perception.js';

// 与自愈中心演示样本完全隔离。只有独立感知进程可写，页面轮询不触发任何外部请求。
export async function readPerception(directory: string, now = Date.now()): Promise<PerceptionLive> {
  const file = path.join(directory, 'perception', 'live.json');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : undefined),
  );
  if (handle === null) return { status: 'idle' };
  if (!handle) return { status: 'unavailable' };
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 32 * 1024) return { status: 'unavailable' };
    const data: unknown = JSON.parse(await handle.readFile('utf8'));
    if (!isPerceptionSnapshot(data) || data.asOf > now + 8_000) return { status: 'unavailable' };
    const ageMs = Math.max(0, now - data.asOf);
    return { status: ageMs > 30_000 ? 'stale' : 'live', data, ageMs };
  } catch {
    return { status: 'unavailable' };
  } finally {
    await handle.close();
  }
}

export function createPerceptionRouter(directory: string, authEnabled: boolean): Router {
  const router = Router();
  router.get('/perception/live', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (!authEnabled || !canInspectHealing(req)) {
      res.status(403).json({ status: 'restricted' });
      return;
    }
    res.json(await readPerception(directory));
  });
  return router;
}

// CDS Self 不启动父实例的主机探测和外发。只对显式绑定的分支启用同一套 UptimeMonitorService，
// 固定读本地摘要，不探测网络、不接受调用方给出的 URL。即便独立进程退出，后台仍可判断断流。
interface GuardOptions {
  directory: string;
  target: string;
  preview: boolean;
  notify: () => void;
  outbound: () => NoticeOutboundConfig | null;
  now?: () => number;
  forward?: typeof forwardNoticeToMap;
}

export function perceptionGuard(options: GuardOptions) {
  const { directory, target, preview, now = Date.now } = options;
  if (!/^prd-agent-(?!main@)[a-z0-9-]{1,110}@[a-f0-9]{40}$/.test(target))
    throw new Error('感知监测必须绑定 MAP 测试分支与完整提交');
  const key = createHash('sha256').update(target).digest('hex').slice(0, 24);
  const started = now();
  const logger = { warn: (s: string) => console.warn('[perception]', s) };
  const ledger = new NoticeLedgerService({ storePath: path.join(directory, 'perception-inbox.json'), now, logger });
  const createdAt = new Date(started).toISOString();
  const targets: UptimeCustomMonitor[] = ['感知采集', '文学对话模型目录'].map((name, i) => ({
    id: 'perception-' + (i ? 'catalog-' : 'feed-') + key,
    name,
    enabled: true,
    kind: 'functional',
    environment: 'preview',
    publicVisible: false,
    createdAt,
    updatedAt: createdAt,
  }));
  const local = 'owner-inbox';
  const monitor: UptimeMonitorService = new UptimeMonitorService({
    state: { getAllBranches: () => [], getUptimeMonitors: () => targets },
    logger,
    now,
    config: {
      enabled: true,
      intervalMs: 5000,
      timeoutMs: 2000,
      failureThreshold: 2,
      recoveryThreshold: 2,
      maxSamples: 720,
      excludePatterns: [],
      scope: 'all',
      userViewEnabled: false,
      releaseTargetsEnabled: false,
      storePath: path.join(directory, 'perception-uptime.json'),
    },
    probe: async ({ profileId }) => {
      const at = now();
      const result = await readPerception(directory, at);
      const data = result.status === 'live' ? result.data : null;
      const bound = data && data.branch + '@' + data.revision === target;
      const hasRecentLogs = bound && data.sweep && data.logs && at - data.logs.at <= 30_000;
      const complete = hasRecentLogs && !data.fault;
      // 中心每 5 秒读一次本地摘要，可能反复读到同一次 503。按采集进程首次失败时间给它重试窗口。
      // 期间仍保存原始故障，缺证既不判正常，也不能用于恢复计时。
      const retrying =
        hasRecentLogs &&
        (data.fault?.code === 'source' || data.fault?.code === 'timeout') &&
        data.fault.at <= at + 8_000 &&
        at - data.fault.at < 30_000;
      const warming = at - started < 30_000 && (result.status === 'idle' || (bound && !data.fault && !data.sweep));
      const ms = Math.max(0, now() - at);
      if (warming || retrying || (!complete && profileId !== targets[0].id)) return { ms, up: false, noData: true };
      if (!complete || !data) return { ms, up: false, err: '未取得匹配且持续更新的采集摘要' };
      if (profileId === targets[0].id) return { ms, up: true };
      if (data.incident?.alertedAt && !data.incident.closedAt)
        return { ms, up: false, err: '两次独立盘查确认文学对话模型风险' };
      const latest = data.focus && data.focus.at > (data.sweep?.at ?? 0) ? data.focus : data.sweep;
      // 旧告警持久化在监测中心。采集进程重建或换盘后，单独出现的健康目录没有原模型的业务凭证。
      const pending = monitor.getRecord(customProbeTargetId(targets[1]))?.notification;
      if (
        pending?.open &&
        (!data.incident?.closedAt ||
          data.incident.closedAt < (pending.lastDownAttemptAt ?? 0) ||
          !data.ready?.ok ||
          data.incident.closedAt > at + 8_000)
      )
        return { ms, up: false, noData: true };
      if (
        !latest ||
        at - latest.at > 150_000 ||
        latest.unavailable ||
        // 全量盘查的失败数包含生图、视频等场景，只有专项复查的失败数属于文学对话。
        (latest === data.focus && latest.failures > 0) ||
        latest.total !== latest.available ||
        latest.defaultAvailable !== true
      )
        return { ms, up: false, noData: true };
      return { ms, up: true };
    },
    onAlert: async (type, event) => {
      const down = type === 'uptime.target.down';
      const received = (channel: string) => down || event.recoveryChannelIds?.includes(channel);
      if (!received(local)) return;
      const feed = event.targetId === customProbeTargetId(targets[0]);
      const id = 'perception:' + event.targetId + ':' + type + ':' + event.detectedAt;
      if (ledger.getByDedupeKey(id)) return;
      const evidence = !feed && down ? await readPerception(directory, now()) : null;
      const quota =
        evidence?.status === 'live' &&
        evidence.data.branch + '@' + evidence.data.revision === target &&
        !evidence.data.fault &&
        !evidence.data.incident?.closedAt &&
        evidence.data.focus?.lastQuotaAt;
      const { record } = ledger.upsert({
        id,
        source: 'uptime',
        level: down ? 'warning' : 'info',
        title: feed
          ? down
            ? '感知采集中断'
            : '感知采集已恢复'
          : down
            ? '文学对话模型存在不可用项'
            : '文学对话模型目录已恢复',
        body: !down
          ? feed
            ? '连续 10 分钟取得稳定读数，请查看感知页确认。'
            : '原模型已完成生成和保存，原线路复查通过并稳定 10 分钟。'
          : feed
            ? '无法持续核验 MAP 文学创作状态。请检查感知进程、绑定版本和最近一次采集。'
            : quota
              ? '同一线路上次因额度用尽被拒。请核对当前额度，再用原模型发起真实创作。'
              : '两次独立盘查均发现不可用项。请查看感知页的专项复查与自愈回执。',
        href: '/perception',
        actionLabel: '查看感知',
      });
      const mark = async (channel: string) => {
        if (down) await monitor.markAlarmDelivered(event.targetId, channel, event.detectedAt);
      };
      await mark(local);
      const status = (state: 'sent' | 'failed' | 'skipped', reason?: string) =>
        ledger.patchOutbound(record.dedupeKey, { status: state, at: new Date(now()).toISOString(), reason });
      try {
        const config = preview ? null : options.outbound();
        const recipient = config?.signing ? config.signing.targetUsername : config?.targetUserId;
        if (!config || !recipient?.trim()) {
          status('skipped', preview ? '隔离预览只通知本机系统所有者' : '没有明确的 MAP 收件人');
          return;
        }
        const identity = [config.signing?.endpoint ?? config.baseUrl, config.signing ? 'name' : 'id', recipient];
        const channel = 'map-' + createHash('sha256').update(JSON.stringify(identity)).digest('hex');
        if (!received(channel)) {
          status('skipped', '当前收件人没有本次故障的投递回执');
          return;
        }
        const sent = await (options.forward ?? forwardNoticeToMap)(record, config);
        status(sent.ok ? 'sent' : 'failed', sent.ok ? undefined : 'MAP 未确认接收');
        if (sent.ok) await mark(channel);
      } catch {
        status('failed', '无法确认 MAP 定向投递');
      } finally {
        // 公共事件只触发收件箱刷新，通知正文和标识仅从所有者私有账本读取。
        options.notify();
      }
    },
  });
  return { monitor, ledger };
}
