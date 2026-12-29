import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, Check, ScrollText, Expand, Minimize, Radio, RefreshCw, X } from 'lucide-react';
import { MotionLink as Link } from '@/components/layout/RouteMotion';
import { pageSkeletonForPath } from '@/components/skeletons/PageSkeletons';
import { Button } from '@/components/ui/button';
import { LiveNetwork } from './LiveNetwork';
import { describe, guardState, intervalLabel, timeOf, titleFor, useLive, type Feed, type Live } from './liveData';
import './network-palette.css';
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

function SensorMark() {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true" className="ps-glyph">
      <path d="M6 26L31 7L40 39Z" stroke="currentColor" strokeWidth="4.5" fill="none" />
      <g fill="currentColor">
        <circle cx="6" cy="26" r="6" />
        <circle cx="31" cy="7" r="6" />
        <circle cx="40" cy="39" r="6" />
      </g>
      <circle cx="26" cy="25" r="6" fill="var(--signal-cl0)" stroke="var(--signal-bg)" strokeWidth="2" />
      <circle cx="26" cy="25" r="2" fill="var(--signal-bg)" />
    </svg>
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
        <div className="ps-brand">
          <SensorMark />
          <h1>感知系统</h1>
          <strong lang="en">Perception</strong>
          <span className="cds-bl-pill ps-run">
            <i aria-hidden />
            {feed.status === 'stale' ? '已断流' : s.fault ? '待重试' : '实时'}
          </span>
        </div>
        <span className="ps-guard" data-confirmed={!!s.ticket?.verifiedAt && !inactive} aria-live="polite">
          {inactive ? '等待有效回执' : guardState(s)}
        </span>
        <div className="ps-tools">
          <span className="ps-clock">
            <time>{timeOf(s.asOf)}</time>
            <small>北京时间</small>
          </span>
          <Button
            ref={logBtn}
            type="button"
            variant="ghost"
            size="sm"
            aria-label="查看记录"
            className="cds-bl-fill ps-records"
            onClick={() => showLogs(true)}
            aria-haspopup="dialog"
            aria-expanded={logs}
          >
            <ScrollText />
            <span>查看记录</span>
          </Button>
          {s.ticket && (
            <Button asChild size="sm" className="ps-receiptLink">
              <Link to={'/status?view=healing&panel=perception&issue=' + s.ticket.id} aria-label="查看自愈回执">
                <span>查看自愈回执</span>
                <ArrowUpRight aria-hidden />
              </Link>
            </Button>
          )}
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
        <div className="ps-target">
          <b>MAP</b>
          <span className="ps-slash">/</span>文学创作
          <span className="cds-bl-pill ps-env">测试分支</span>
          <code className="ps-version">{s.revision.slice(0, 8)}</code>
        </div>
        <div className="ps-claim" aria-live="polite">
          <small>{denied ? '浏览器未允许全屏' : title.sub}</small>
          <strong>{title.title}</strong>
          <span className="cds-bl-pill ps-state">{title.tag}</span>
        </div>
      </div>
      <LiveNetwork feed={feed} />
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
