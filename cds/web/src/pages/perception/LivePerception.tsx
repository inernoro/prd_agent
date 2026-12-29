import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronRight,
  Expand,
  Minimize,
  Radio,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { MotionLink as Link } from '@/components/layout/RouteMotion';
import { pageSkeletonForPath } from '@/components/skeletons/PageSkeletons';
import { Button } from '@/components/ui/button';
import { LiveNetwork } from './LiveNetwork';
import {
  describe,
  guardState,
  intervalLabel,
  latest,
  seconds,
  timeOf,
  titleFor,
  useLive,
  type Feed,
  type Live,
} from './liveData';
import './live.css';

export function ReadSource({ children }: { children: (feed: Feed) => JSX.Element }) {
  const { feed, retry } = useLive();
  if (feed.status === 'pending') return pageSkeletonForPath('/perception');
  if ('data' in feed) return children(feed);
  const info = {
    idle: ['等待感知进程', '尚未收到 MAP 实时摘要。请核对感知进程和测试分支版本。'],
    unavailable: ['暂时无法读取感知数据', '独立进程可能仍在运行。请检查采集目录或稍后重试。'],
    restricted: ['实时感知需要所有者权限', '请使用已登录的系统所有者账号查看实时摘要。'],
  }[feed.status];
  return (
    <section className="ps-empty">
      <Radio size={38} strokeWidth={1.45} aria-hidden />
      <h1>{info[0]}</h1>
      <p>{info[1]}</p>
      {feed.status === 'idle' && (
        <details className="cds-bl-fold ps-connect">
          <summary>接入 MAP 测试分支</summary>
          <p>
            在部署目录运行 <code>node perception/live.mjs --help</code>，按提示核对测试站地址、分支和运行版本。
          </p>
          <p>启动独立感知进程后，这里会自动显示首份摘要。页面无需填写任何密钥。</p>
        </details>
      )}
      <div className="flex items-center justify-center gap-3">
        {feed.status !== 'restricted' && (
          <Button size="sm" onClick={retry}>
            <RefreshCw />
            重新读取
          </Button>
        )}
        <Button asChild className="cds-bl-fill" variant="ghost" size="sm">
          <Link to="/perception?view=history">查看部署回放</Link>
        </Button>
      </div>
    </section>
  );
}

function Ledger({ events, expanded = false }: { events: Live['events']; expanded?: boolean }) {
  return (
    <ol className={expanded ? 'ps-log cds-bl-compact-list' : 'ps-log'}>
      {events.map((e) => (
        <li key={e.id} data-event={e.kind} className={expanded ? 'cds-bl-compact-row' : undefined}>
          <time>{timeOf(e.at)}</time>
          <i aria-hidden />
          <span>{describe(e)}</span>
        </li>
      ))}
    </ol>
  );
}

function Inset({ data: s }: { data: Live }) {
  const m = latest(s);
  const total = m?.total ?? 0;
  return (
    <>
      <div className="ps-row ps-smallTitle">
        <h2>文学对话模型</h2>
        <span className="cds-bl-pill">按目录项</span>
      </div>
      <div className="ps-bars" aria-hidden>
        {Array.from({ length: Math.min(total, 96) }, (_, n) => (
          <i
            key={n}
            data-state={m && n < m.available ? 'ok' : m && n < m.available + m.unavailable ? 'bad' : 'unknown'}
          />
        ))}
      </div>
      <div className="ps-tally">
        <span>
          <b>{m?.available ?? '—'}</b> 可用
        </span>
        <span>
          <b>{m?.unavailable ?? '—'}</b> 不可用
        </span>
        <span>
          <b>{m ? m.total - m.available - m.unavailable : '—'}</b> 未核实
        </span>
      </div>
      <p className="ps-caption">
        {s.sweep
          ? '全量盘查覆盖 ' + s.sweep.selectors + ' 个场景、' + s.sweep.entries + ' 个目录项'
          : '等待目录与运行时对照'}
      </p>
    </>
  );
}

function guardCaption(s: Live, offline: boolean) {
  if (offline) return '暂停判断，保留最后一份处置证据';
  if (s.incident?.closedAt) return '模型目录已连续两次可用';
  if (s.ticket?.verifiedAt) return latest(s)?.unavailable ? '模型仍有风险，继续复查' : '等待确认业务恢复';
  if (s.ticket?.appliedAt) return '已取得首份读数，等待第二次独立复查';
  return s.sweep ? '目录建议巡检间隔 ' + intervalLabel(s.sweep.declared) : '等待目录检查结果';
}

function Proof({ data: s, offline }: { data: Live; offline: boolean }) {
  const j = s.ticket;
  return (
    <>
      <div className="ps-row ps-smallTitle">
        <h2>自愈处置</h2>
        {j ? <code className="cds-bl-pill">#{j.id.slice(0, 8)}</code> : <span className="cds-bl-pill">尚无任务</span>}
      </div>
      <div className="ps-guard" data-confirmed={!!j?.verifiedAt && !offline}>
        <ShieldCheck size={19} />
        {offline ? '等待有效回执' : guardState(s)}
      </div>
      <p className="ps-caption">{guardCaption(s, offline)}</p>
      {j && (
        <Button asChild size="sm" className="ps-receiptLink">
          <Link to={'/status?view=healing&panel=perception&issue=' + j.id}>
            查看自愈回执 <ArrowUpRight aria-hidden />
          </Link>
        </Button>
      )}
    </>
  );
}

function NextCheck({ feed }: { feed: Feed }) {
  const s = feed.data;
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const due = s.next?.at;
  useEffect(() => {
    if (!due || feed.status === 'stale') return;
    // 依据服务端写入的实际检查期限，用单调时钟显示剩余时间。页面不派发检查。
    const left = due - (s.asOf + feed.ageMs);
    const begin = performance.now();
    const tick = () => setSecondsLeft(Math.max(0, Math.ceil((left - (performance.now() - begin)) / 1000)));
    tick();
    const timer = window.setInterval(tick, 500);
    return () => clearInterval(timer);
  }, [s.asOf, feed.ageMs, due, feed.status]);
  if (!s.next || secondsLeft === null || feed.status === 'stale') return null;
  const text = { sweep: '全量盘查', focus: '专项复查', confirm: '第二次盘查', retry: '重新采集' }[s.next.kind];
  return (
    <div className="ps-next">
      {text} <b>{secondsLeft > 0 ? secondsLeft + ' 秒后' : '读取中'}</b>
    </div>
  );
}

function Board({ feed }: { feed: Feed }) {
  const root = useRef<HTMLElement>(null);
  const logBtn = useRef<HTMLButtonElement>(null);
  const [logs, showLogs] = useState(false);
  const [full, setFull] = useState(false);
  const [denied, deny] = useState(false);
  const s = feed.data;
  const title = titleFor(feed);
  const inactive = feed.status === 'stale' || !!s.fault;
  useEffect(() => {
    const change = () => setFull(document.fullscreenElement === root.current);
    document.addEventListener('fullscreenchange', change);
    return () => document.removeEventListener('fullscreenchange', change);
  }, []);
  async function toggleFull() {
    try {
      if (!document.fullscreenElement) await root.current?.requestFullscreen();
      else await document.exitFullscreen();
      deny(false);
    } catch {
      deny(true);
    }
  }
  return (
    <section className="ps-board" ref={root} data-quiet={inactive} aria-label="文学创作实时感知">
      <div className="cds-bl-toolbar ps-row ps-meta">
        <div>
          <span className="cds-bl-pill ps-run">
            <i aria-hidden />
            {feed.status === 'stale' ? '已断流' : s.fault ? '待重试' : '实时'}
          </span>
          <b>MAP</b>
          <span className="ps-slash">/</span>文学创作
          <span className="cds-bl-pill ps-env">测试分支</span>
        </div>
        <div>
          <code className="ps-version">{s.revision.slice(0, 8)}</code>
          <span className="ps-zone">北京时间</span>
          <time>{timeOf(s.asOf)}</time>
          {document.fullscreenEnabled && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={full ? '退出全屏' : '全屏'}
              title={full ? '退出全屏' : '全屏'}
              onClick={toggleFull}
              className="cds-bl-fill ps-icon"
            >
              {full ? <Minimize /> : <Expand />}
            </Button>
          )}
        </div>
      </div>
      <div className="ps-head" data-tone={title.tone}>
        <div aria-live="polite">
          <div className="ps-claim">
            <h1>{title.title}</h1>
            <span className="cds-bl-pill ps-state">{title.tag}</span>
          </div>
          <p>{denied ? '浏览器未允许全屏' : title.sub}</p>
        </div>
        <div className="ps-aside">
          {s.incident?.alertedAt && (
            <div>
              首次信号到预警 <b>{seconds(s.incident.alertedAt, s.incident.detectedAt)}</b>
            </div>
          )}
          <div className="ps-lead">
            客户发现提前量 <b>待验证</b>
          </div>
          <NextCheck feed={feed} />
        </div>
      </div>
      <LiveNetwork feed={feed} />
      <div className="ps-panels">
        <section className="ps-list">
          <div className="ps-row ps-smallTitle">
            <h2>信号日志</h2>
            <Button
              ref={logBtn}
              type="button"
              variant="ghost"
              size="sm"
              className="cds-bl-fill"
              onClick={() => showLogs(true)}
              aria-haspopup="dialog"
              aria-expanded={logs}
            >
              查看记录 <ChevronRight aria-hidden />
            </Button>
          </div>
          <Ledger events={s.events.slice(0, 4)} />
          {!s.events.length && <p className="ps-caption">等待第一条日志</p>}
        </section>
        <section>
          <Inset data={s} />
        </section>
        <section>
          <Proof data={s} offline={inactive} />
        </section>
      </div>
      <div className="ps-row ps-foot">
        <span>风起于青萍之末，浪成于微澜之间</span>
        <span>
          {s.logs
            ? '探活 ' +
              s.logs.polls +
              ' 次 · 业务请求 ' +
              s.logs.requests +
              ' 次 · 最近 ' +
              s.logs.minutes / 60 +
              ' 小时'
            : '等待日志窗口'}
        </span>
      </div>
      {logs && (
        <HistoryLog
          s={s}
          close={() => {
            showLogs(false);
            logBtn.current?.focus();
          }}
        />
      )}
    </section>
  );
}

function HistoryLog({ s, close: onDismiss }: { s: Live; close: () => void }) {
  // 保持在浏览器顶层，关系图进入原生全屏后仍可打开，关闭时回到触发按钮。
  const dialog = useRef<HTMLDialogElement>(null);
  function close() {
    // 先解除模态，触发按钮才可以重新接收键盘焦点。
    dialog.current?.close();
    onDismiss();
  }
  useEffect(() => {
    const target = dialog.current;
    target?.showModal();
    return () => target?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="ps-logDrawer"
      aria-labelledby="ps-history-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div className="ps-row ps-drawerTitle">
        <h2 id="ps-history-title">信号记录</h2>
        <Button type="button" variant="ghost" size="icon" className="ps-icon" aria-label="关闭信号记录" onClick={close}>
          <X />
        </Button>
      </div>
      <div className="ps-provenance">
        <code>{s.branch}</code>
        <span>北京时间 · 最近 {s.events.length} 条 · 新记录在前</span>
      </div>
      <Ledger events={s.events} expanded />
    </dialog>
  );
}

export default function LivePerception() {
  return <ReadSource>{(feed) => <Board feed={feed} />}</ReadSource>;
}

export function HealingReceipt({ issue }: { issue: string | null }) {
  return (
    <ReadSource>
      {(feed) => {
        const s = feed.data;
        const j = s.ticket;
        if (!j || j.id !== issue)
          return (
            <section className="ps-empty">
              <h1>当前没有对应的自愈回执</h1>
              <Button variant="ghost" size="sm" className="cds-bl-fill" asChild>
                <Link to="/perception">
                  <ArrowLeft />
                  返回实时感知
                </Link>
              </Button>
            </section>
          );
        const offline = feed.status === 'stale' || !!s.fault;
        const records = [
          ['关联预警', s.incident?.alertedAt, '同一版本两次盘查均发现文学对话目录存在不可用项。'],
          ['自愈接手', j.startedAt, '诊断队列领取任务，按同一分支和版本读取专项探针。'],
          [
            '补充专项监测',
            j.appliedAt,
            (s.sweep ? '目录建议每 ' + intervalLabel(s.sweep.declared) + ' 巡检。' : '') +
              '文学对话增加 15 秒专项复查，持续异常时调为 30 秒。',
          ],
          ['核验监测效果', j.verifiedAt, '取得两个不同时间的有效读数，已写回自愈队列。'],
        ] as const;
        return (
          <section className="ps-receipt" data-quiet={offline}>
            <div className="ps-row ps-receiptTools">
              <Button asChild variant="ghost" size="sm" className="cds-bl-fill ps-back">
                <Link to="/perception">
                  <ArrowLeft aria-hidden />
                  返回感知
                </Link>
              </Button>
              <code className="cds-bl-pill">#{j.id.slice(0, 12)}</code>
            </div>
            <div className="ps-source">MAP · 文学创作 / 自愈回执</div>
            <h1>{offline ? '处置证据待更新' : guardState(s)}</h1>
            <p>
              {titleFor(feed).title}。
              {s.incident?.closedAt ? '已结束本轮专项监测。' : '未改动模型配置，未发起生成请求。'}
            </p>
            <ol>
              {records.map(([title, at, description]) => (
                <li key={title} data-done={!!at}>
                  <i>{at && <Check size={16} />}</i>
                  <time>{timeOf(at)}</time>
                  <div>
                    <h2>{title}</h2>
                    <p>{at ? description : '等待处理回执'}</p>
                  </div>
                </li>
              ))}
            </ol>
            <div className="ps-row ps-receiptFoot">
              <span>
                专项复查 {j.readings} 次 · 最近 {timeOf(s.focus?.at)}
              </span>
              <span>
                测试版本 <code>{s.revision.slice(0, 8)}</code>
              </span>
            </div>
          </section>
        );
      }}
    </ReadSource>
  );
}
