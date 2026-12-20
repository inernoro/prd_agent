import { useEffect, useState } from 'react';
import { getDesignRuntimeCapabilities } from '@/services/real/webPages';

const messages = {
  checking: '正在检查能否接收新任务',
  unknown: '暂时无法确认能否接收新任务，30 秒后自动复查。',
  available: '可以接收新任务',
  cleanup: 'CDS 启动时的工作区清理尚未完成，暂时无法接收新任务或续跑。30 秒后自动复查。',
  unavailable: '工作区检查未通过，暂时无法接收新任务或续跑。30 秒后自动复查。',
};

type Admission = keyof typeof messages;

// This describes new requests only. Never infer a task outcome or resubmit from a probe.
export function useOpenDesignAdmission(enabled: boolean) {
  const [state, setState] = useState<Admission>('checking');
  useEffect(() => {
    if (!enabled) {
      setState('checking');
      return;
    }
    let active = true;
    let timer: number;
    const refresh = async () => {
      let next: Admission = 'unknown';
      try {
        const result = await getDesignRuntimeCapabilities();
        const capability = result?.success && result.data.runtimes.find(runtime => runtime.id === 'open-design');
        if (capability) {
          next = capability.configured && capability.healthy && capability.enabled ? 'available'
            : capability.reasonCode === 'workspace_startup_busy' ? 'cleanup' : 'unavailable';
        }
      } catch { /* A lost reply says nothing about the last accepted task. */ }
      if (!active) return;
      setState(next);
      timer = window.setTimeout(() => void refresh(), 30_000);
    };
    void refresh();
    return () => { active = false; window.clearTimeout(timer); };
  }, [enabled]);
  return {
    state, message: enabled ? messages[state] : '',
    blocked: enabled && (state === 'cleanup' || state === 'unavailable'),
  };
}
