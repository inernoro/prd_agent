// 复用自愈系统的租约、重试、事件存储和处理回执。该队列只处理当前 MAP 测试版本的监测缺口。
import { HealingService } from '../cds/dist/services/healing.js';
import { LocalHealingStore } from '../cds/dist/services/healing-store.js';
import { fingerprint } from '../cds/dist/services/healing-queue.js';
import { acceptFocus, confirmRecovery, nextGuardDelay, note, MAX_GAP } from './analysis.mjs';
import { ObservationError } from './map.mjs';

const operation = 'MAP 文学创作 · 启用目录专项复查';
const code = 'perception.literary.coverage_gap';
const agentName = '文学创作监测修复';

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
          const result = await reader.focus(stop);
          if (stop.aborted || !acceptFocus(state, result)) throw new ObservationError('stale');
          return {
            area: 'application',
            finding: '检测到文学创作模型目录的可用性风险，已读取独立的专项探针。',
            evidence: '专项复查读取 ' + result.total + ' 项，其中 ' + result.unavailable + ' 项不可用。',
            nextStep: '按独立采样时间验证监测覆盖。上游恢复需要连续两次健康证据。',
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
    if (detail.lastSuccessAt) ticket.verifiedAt = detail.lastSuccessAt;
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
      const fresh = await reader.focus();
      if (!acceptFocus(state, fresh)) throw new ObservationError('stale');
    }
    const at = state.focus?.at;
    if (
      !ticket.verifiedAt &&
      ticket.firstProbeAt &&
      at - ticket.firstProbeAt >= 12_000 &&
      at - ticket.firstProbeAt <= MAX_GAP
    ) {
      // success 只属于监测缺口。上游模型的业务恢复使用另外的判据。
      service.success(ticket.id, at);
      await service.flush();
      const receipt = await service.detail(ticket.id);
      if (receipt?.lastSuccessAt !== at) throw new ObservationError('queue');
      ticket.verifiedAt = at;
      note(state, 'verified', at, ticket.readings);
    }
    confirmRecovery(state);
  }
  return { step, close: () => service.close(), detail: (id) => service.detail(id) };
}
