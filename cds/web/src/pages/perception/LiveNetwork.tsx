import {
  Activity,
  BookOpenText,
  Boxes,
  CircleAlert,
  Focus,
  MessagesSquare,
  Network,
  Radio,
  Wrench,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Button } from '@/components/ui/button';
import type { ObservationKind } from '../../../../src/shared/perception';
import { makeLayout, nodes, paintField, type PointName } from './signalField';
import { type Feed, type Live, timeOf } from './liveData';

const cause: Record<ObservationKind, PointName[]> = {
  version: [],
  poll: ['poll'],
  traffic: ['traffic'],
  ready: ['ready'],
  gap: ['poll'],
  sweep: ['catalog'],
  risk: ['catalog', 'risk'],
  warning: ['catalog', 'risk'],
  queue: ['risk', 'queue'],
  start: ['queue'],
  guard: ['queue', 'focus'],
  focus: ['focus'],
  verified: ['queue', 'focus'],
  restored: ['risk', 'focus'],
  interrupted: [],
  resumed: ['poll'],
  expedite: ['traffic', 'catalog'],
};
const marks = {
  poll: Radio,
  ready: Activity,
  traffic: BookOpenText,
  catalog: Boxes,
  risk: Network,
  queue: Wrench,
  focus: Focus,
  customer: MessagesSquare,
};

function sourceFor(key: PointName, s: Live) {
  const { logs, sweep, incident, ticket, focus } = s;
  return {
    poll: ['GET /', timeOf(logs?.lastAt), (logs?.polls ?? 0) + ' 次探活 · ' + (logs?.minutes ?? '—') + ' 分钟窗口'],
    ready: ['/api/health/ready', timeOf(s.ready?.at), s.ready?.ok ? 'healthy' : '未确认就绪'],
    traffic: [
      '/api/literary-agent · /api/open/literary',
      timeOf(logs?.at),
      logs ? logs.literary + ' 次完成 · ' + logs.errors + ' 次服务端错误' : '尚无读数',
    ],
    catalog: [
      '/api/healthz/deep',
      timeOf(sweep?.at),
      sweep ? '盘查 ' + sweep.selectors + ' 个场景 · 共 ' + sweep.entries + ' 个目录项' : '等待盘查',
    ],
    risk: [
      'MAP · 文学创作对话',
      timeOf(incident?.alertedAt ?? incident?.detectedAt),
      incident ? '首次捕获于 ' + timeOf(incident.detectedAt) : '尚无符合条件的风险',
    ],
    queue: ['HealingService', timeOf(ticket?.queuedAt), ticket ? '任务 ' + ticket.id.slice(0, 12) : '未开单'],
    focus: [
      '/api/healthz/perception/literary',
      timeOf(focus?.at),
      focus ? '允许恢复探测 ' + focus.probeEligible + ' 项 · 尚未发起模型推理' : '未取得专项读数',
    ],
    customer: ['VOC', '—', '发现提前量待验证'],
  }[key];
}

export function LiveNetwork({ feed }: { feed: Feed }) {
  const s = feed.data;
  const container = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [selection, select] = useState<PointName | null>(null);
  const selectedNode = useRef<HTMLButtonElement>(null);
  function dismissEvidence() {
    selectedNode.current?.focus({ preventScroll: true });
    select(null);
  }
  const prior = useRef<Live | undefined>(undefined);
  const drawn = useRef<Live>(s);
  const inactive = feed.status === 'stale' || !!s.fault;
  const slim = size.width > 0 && size.width <= 730;
  const layout = makeLayout(s, slim, inactive);
  const details = selection && sourceFor(selection, s);
  const [reduce, setReduce] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  useLayoutEffect(() => {
    const el = container.current;
    if (!el) return;
    const measure = () => setSize({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    const theme = new MutationObserver(measure);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const media = matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduce(media.matches);
    media.addEventListener('change', update);
    return () => {
      observer.disconnect();
      theme.disconnect();
      media.removeEventListener('change', update);
    };
  }, []);
  // Do not restart a pulse when a poll returns the same evidence or just advances the source clock.
  useLayoutEffect(() => {
    drawn.current = s;
  }, [s]);
  const tones = nodes.map((key) => layout[key].tone).join('/');
  useLayoutEffect(() => {
    if (!canvas.current || !size.width) return;
    const s = drawn.current;
    const prev = prior.current;
    const moved = new Set<PointName>();
    prior.current = s;
    if (prev && prev.revision === s.revision && prev.startedAt === s.startedAt && !inactive) {
      for (const e of s.events) {
        if (e.id <= prev.serial) continue;
        const keys: PointName[] = e.kind === 'expedite' && !e.value ? ['poll', 'catalog'] : cause[e.kind];
        keys.forEach((key) => moved.add(key));
      }
    }
    return paintField(canvas.current, makeLayout(s, slim, inactive), s, slim, moved, reduce);
  }, [s.revision, s.startedAt, s.serial, tones, size, slim, reduce, inactive]);
  useEffect(() => {
    if (!selection) return;
    const dismiss = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !(e.target instanceof Element && e.target.closest('dialog'))) dismissEvidence();
    };
    document.addEventListener('keydown', dismiss);
    return () => document.removeEventListener('keydown', dismiss);
  }, [selection]);

  return (
    <div ref={container} className="ps-field" data-slim={slim} role="group" aria-label="MAP 实时感知网络">
      <canvas ref={canvas} aria-hidden="true" />
      {nodes.map((key) => {
        const v = layout[key];
        const Mark = key === 'risk' && s.incident && !s.incident.closedAt ? CircleAlert : marks[key];
        const radius = v.r * (slim ? 0.84 : 1);
        const style = {
          left: v.x * 100 + '%',
          top: v.y * 100 + '%',
          '--diameter': radius * 2 + 'px',
          '--node-ink': 'var(--ps-' + v.tone + ')',
        } as CSSProperties;
        return (
          <button
            type="button"
            key={key}
            ref={selection === key ? selectedNode : undefined}
            className="ps-node"
            data-node={key}
            data-tone={v.tone}
            style={style}
            aria-expanded={selection === key}
            onClick={() => select(key === selection ? null : key)}
          >
            <span className="ps-mark">
              <Mark size={radius * 1.06} strokeWidth={1.8} aria-hidden />
            </span>
            <span className="ps-label">
              <b>{v.text}</b>
              <span>{v.label}</span>
            </span>
          </button>
        );
      })}
      {selection && details && (
        <div
          className="ps-inspect cds-bl-card"
          role="region"
          aria-label="关联证据"
          data-side={layout[selection].x > 0.5 ? 'left' : 'right'}
        >
          <div className="ps-row">
            <h2>{layout[selection].text}</h2>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="ps-icon"
              aria-label="关闭关联证据"
              onClick={dismissEvidence}
            >
              <X />
            </Button>
          </div>
          <p>{layout[selection].hint}</p>
          <div className="ps-row">
            <span>{details[2]}</span>
            <time>{details[1]}</time>
          </div>
          <code>{details[0]}</code>
        </div>
      )}
    </div>
  );
}
