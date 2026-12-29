import { X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { describeNodes, lanes, stopped, type PointName } from './signalField';
import { LiveCanvas, type Overlay, type Selection } from './liveCanvas';
import { type Feed, guardState, type Live, timeOf } from './liveData';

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
      focus ? '可复测 ' + focus.probeEligible + ' 项 · ' + guardState(s) : '未取得专项读数',
    ],
    customer: ['VOC', '—', '发现提前量待验证'],
  }[key];
}

export function LiveNetwork({ feed }: { feed: Feed }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const tooltip = useRef<HTMLDivElement>(null);
  const player = useRef<LiveCanvas | null>(null);
  const initial = useRef(feed);
  const [view, overlay] = useState<Overlay>();
  const [selection, select] = useState<Selection | null>(null);
  const selectedNode = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const s = feed.data;
  const layout = describeNodes(s, stopped(feed));
  const details = selection && sourceFor(selection.node, s);
  const reading = selection?.evidence;

  useLayoutEffect(() => {
    if (!canvas.current || !tooltip.current) return;
    const actor = new LiveCanvas(canvas.current, tooltip.current, initial.current, overlay, select);
    player.current = actor;
    return () => {
      actor.destroy();
      player.current = null;
    };
  }, []);
  useLayoutEffect(() => player.current?.update(feed), [feed]);
  function dismiss() {
    if (selectedNode.current) selectedNode.current.focus({ preventScroll: true });
    else canvas.current?.focus({ preventScroll: true });
    player.current?.reset();
  }
  useEffect(() => {
    if (!view?.manual) return;
    const handle = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !(e.target instanceof Element && e.target.closest('dialog'))) dismiss();
    };
    document.addEventListener('keydown', handle);
    return () => document.removeEventListener('keydown', handle);
  }, [view?.manual]);
  useEffect(() => {
    if (selection) close.current?.focus({ preventScroll: true });
  }, [selection]);

  return (
    <div
      className="ps-field"
      role="group"
      aria-label="MAP 实时感知网络"
      data-active={view && lanes[view.active]}
      data-focus={view?.focus == null ? 'overview' : lanes[view.focus]}
    >
      <canvas
        ref={canvas}
        tabIndex={0}
        aria-label="MAP 文学创作信号关系图"
        aria-describedby="ps-usage"
        onKeyDown={(e) => {
          if (e.key === 'Home' || e.key === '0') {
            e.preventDefault();
            player.current?.reset();
          }
          if (/^[1-6]$/.test(e.key)) {
            e.preventDefault();
            player.current?.pin(lanes[Number(e.key) - 1]);
          }
        }}
      />
      <span id="ps-usage" className="sr-only">
        选择触手或使用数字键 1 至 6 聚焦，再次选择查看证据，按 Escape 返回全景。窗口内的计数点只能查看对应汇总。
      </span>
      <div className="ps-keys">
        {view?.targets.map((t) => {
          const L = view.layout;
          const node = t.kind === 'source' ? (t.value ? 'customer' : 'ready') : lanes[Number(t.value)];
          const v = layout[node];
          const on = selection?.node === node;
          return (
            <button
              type="button"
              key={node}
              data-node={node}
              data-tone={v.tone}
              className="ps-node"
              ref={on ? selectedNode : undefined}
              aria-pressed={t.kind === 'tab' ? view.manual && view.focus === t.value : undefined}
              aria-expanded={on}
              aria-label={
                v.text + '，' + v.label + (t.kind === 'tab' ? '，聚焦后再次选择查看关联证据' : '，查看关联证据')
              }
              style={{
                left: (t.x / L.w) * 100 + '%',
                top: (t.y / L.h) * 100 + '%',
                width: (t.w / L.w) * 100 + '%',
                height: (t.h / L.h) * 100 + '%',
              }}
              onClick={() => player.current?.pin(node)}
            />
          );
        })}
      </div>
      <div ref={tooltip} className="ps-tooltip" hidden />
      {selection && details && (
        <section className="ps-inspect cds-bl-card" role="region" aria-label="关联证据">
          <div className="ps-row">
            <h2>{layout[selection.node].text}</h2>
            <Button
              type="button"
              ref={close}
              variant="ghost"
              size="icon"
              className="ps-icon"
              aria-label="关闭关联证据"
              onClick={dismiss}
            >
              <X />
            </Button>
          </div>
          {reading && (
            <div className="ps-row ps-reading">
              <strong>{reading.key}</strong>
              <time>{timeOf(reading.at)}</time>
            </div>
          )}
          {reading && <div>{reading.value}</div>}
          <p>{layout[selection.node].hint}</p>
          <div className="ps-row">
            <span>{details[2]}</span>
            <time>{details[1]}</time>
          </div>
          <code>{details[0]}</code>
        </section>
      )}
    </div>
  );
}
