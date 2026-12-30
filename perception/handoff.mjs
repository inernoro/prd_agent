// 复用自愈系统的租约、重试、事件存储和处理回执。只在原线路完成业务且独立复核后回写成功。
import { setTimeout as delay } from 'node:timers/promises';
import { HealingService } from '../cds/dist/services/healing.js';
import { LocalHealingStore } from '../cds/dist/services/healing-store.js';
import { fingerprint } from '../cds/dist/services/healing-queue.js';
import { acceptFocus, canConfirmRecovery, nextGuardDelay, note } from './analysis.mjs';
import { ObservationError } from './map.mjs';

const operation = 'MAP 文学创作 · 核验原模型自动恢复';
const code = 'perception.literary.unavailable';
const agentName = '文学创作原线路复核';
// 与 MAP PerceptionHealth.ReadAsync 的跨读者缓存窗口一致。
const focusCacheMs = 12_000;

function signalFor(state) {
  return {
    source: 'platform',
    operation,
    code,
    priority: 1,
    projectId: 'prd-agent',
    branchId: state.branch,
    target: state.revision + ':' + state.incident.firstAt,
    evidence: { at: state.incident.alertedAt, commit: state.revision },
  };
}

export function handoff({ state, reader, filename, save, now = Date.now }) {
  const store = new LocalHealingStore(filename);
  let failure;

  async function inspect(signal) {
    const first = await reader.focus(signal);
    if (signal?.aborted) throw new ObservationError('stale');
    if (acceptFocus(state, first)) return first;
    // 另一实例可能刚在本次预警前刷新了共享缓存。旧读数不计入工单，也不据此宣告断流。
    // 仅在缓存仍有效时等到过期再读一次。过期、冻结或异常响应继续走正常故障处理。
    const remaining = first.at + focusCacheMs - now();
    if (remaining <= 0 || remaining > focusCacheMs) throw new ObservationError('stale');
    await delay(remaining + 100, undefined, { signal });
    const next = await reader.focus(signal);
    if (signal?.aborted || !acceptFocus(state, next)) throw new ObservationError('stale');
    return next;
  }

  const service = new HealingService(store, {
    now,
    agent: {
      name: agentName,
      async diagnose(task, stop) {
        // 不接受外部处置指令。复核租约及本轮身份，限定动作只有新增本进程内的只读专项探测。
        if (
          !state.incident?.alertedAt ||
          state.incident.closedAt ||
          task.id !== fingerprint(signalFor(state)) ||
          task.code !== code ||
          task.operation !== operation ||
          task.branchId !== state.branch
        )
          throw new ObservationError('queue');
        try {
          const ticket = state.ticket;
          ticket.state = 'diagnosing';
          ticket.startedAt = now();
          note(state, 'start', ticket.startedAt);
          await save();
          const result = await inspect(stop);
          return {
            area: 'application',
            finding: '检测到文学创作模型目录的可用性风险，已读取独立的专项探针。',
            evidence: '专项复查读取 ' + result.total + ' 项，其中 ' + result.unavailable + ' 项不可用。',
            nextStep: '网关限放真实请求。原线路生成并保存后，独立复查两次。',
          };
        } catch (error) {
          failure = error;
          throw error;
        }
      },
    },
  });

  async function ensureTicket() {
    const input = signalFor(state);
    const id = fingerprint(input);
    await service.flush();
    let detail = await service.detail(id);
    if (!detail) {
      if (service.capture(input) !== id) throw new ObservationError('queue');
      await service.flush();
      detail = await service.detail(id);
    }
    if (!detail || detail.code !== code || detail.branchId !== state.branch) throw new ObservationError('queue');
    if (state.ticket?.id !== id) {
      state.ticket = {
        id,
        state: detail.state,
        queuedAt: detail.queuedAt ?? detail.firstSeenAt,
        attempts: 0,
        startedAt: null,
        appliedAt: null,
        verifiedAt: null,
        firstProbeAt: null,
        readings: 0,
      };
      note(state, 'queue', state.ticket.queuedAt);
      await save();
    }
    return detail;
  }

  async function reconcile(detail) {
    const ticket = state.ticket;
    const attempt = detail.history.at(-1);
    ticket.state = detail.state;
    ticket.attempts = detail.attempts;
    ticket.startedAt = attempt?.startedAt ?? ticket.startedAt;
    if (detail.state !== 'diagnosed' || attempt?.status !== 'completed' || attempt.agent !== agentName) return;
    if (!ticket.appliedAt) {
      ticket.appliedAt = attempt.endedAt;
      note(state, 'guard', ticket.appliedAt, nextGuardDelay(state) / 1000);
    }
  }

  async function step() {
    if (!state.incident?.alertedAt || state.incident.closedAt) return;
    const previous = state.ticket;
    const detail = await ensureTicket();
    await reconcile(detail);
    const ticket = state.ticket;
    if (!previous || previous !== ticket) return;
    if (!ticket.appliedAt) {
      failure = undefined;
      await service.runAvailable();
      const current = await service.detail(ticket.id);
      if (!current) throw new ObservationError('queue');
      await reconcile(current);
      if (failure) throw failure;
      if (current.state === 'needs-human') throw new ObservationError('manual');
      if (!ticket.appliedAt) return;
    }
    // 独立于 CDS 页面定时运行。仅当自愈队列确认了本次处理才会改变探测频率。
    if (!state.focus || now() - state.focus.at >= nextGuardDelay(state)) {
      await inspect();
    }
    if (canConfirmRecovery(state)) {
      const at = state.focus.at;
      service.success(ticket.id, at);
      await service.flush();
      const receipt = await service.detail(ticket.id);
      if (receipt?.lastSuccessAt !== at) throw new ObservationError('queue');
      ticket.verifiedAt = at;
      state.incident.closedAt = at;
      note(state, 'verified', at, ticket.readings);
      note(state, 'restored', at, state.focus.available, state.focus.total);
    }
  }
  return { step, close: () => service.close(), detail: (id) => service.detail(id) };
}
