import { memo, useMemo, useState } from 'react';
import { ArrowRight, Check, ChevronRight, Copy, ExternalLink, KeyRound, ListTree } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { Button } from '@/components/design/Button';
import { SegmentPills } from '@/components/design/SegmentPills';
import { DESIGN_PREVIEW_EVENT_CSP } from '@/components/web-hosting/siteEditPreview';
import { copyWithFeedback } from '@/lib/clipboard';
import type { Lesson } from '@/services/real/emergenceTeaching';
import { MiniPage } from './BuilderShelf';
import { chosenPlan, shareAddress, type TeachingCard } from './teachingResults';

type Branch = { lesson: Lesson; cards: TeachingCard[]; show: (id: string) => void };

export function BranchTabs({ cards, current, show }: Omit<Branch, 'lesson'> & { current: string }) {
  return <nav className="emw-t-path" aria-label="该分支的成果">
    <Button size="sm" variant="ghost" data-testid="teaching-tree" aria-pressed={current === 'tree'} onClick={() => show('tree')}>
      <ListTree size={18} />教学分支
    </Button>
    <div className="emw-t-tabs">
      {cards.map(card => <span key={card.id}>
        <ChevronRight size={13} aria-hidden />
        <Button size="sm" variant="ghost" data-testid={'teaching-card-' + card.kind} title={card.title}
          data-site={card.artifact?.siteId} aria-pressed={current === card.id} onClick={() => show(card.id)}>
          <card.icon size={15} />{card.label}{card.artifact && card.kind !== 'host' && ' V' + card.artifact.version}
        </Button>
      </span>)}
    </div>
  </nav>;
}

function Overview({ lesson, cards, show }: Branch) {
  const groups = new Map<string, TeachingCard[]>();
  for (const item of cards) groups.set(item.kind, [...(groups.get(item.kind) ?? []), item]);
  return <div className="emw-t-overview" data-testid="teaching-overview">
    <small>{lesson.role === 'self' ? '我的教学' : <>{lesson.ownerName} <ArrowRight size={15} /> {lesson.teacherName}</>}</small>
    <h2>{lesson.nodeTitle}</h2>
    <ol>{[...groups].map(([kind, group]) => <li key={kind}>
      <b>{group[0].label}</b>
      <div>{group.map(item => {
        const html = item.kind === 'source' ? lesson.source.html : item.artifact?.html;
        return <button key={item.id} type="button" onClick={() => show(item.id)}>
          <span className="emw-thumb" aria-hidden>
            {html ? <><span className="absolute inset-0 flex"><MiniPage html={html} title={item.title} columns={1} /></span>
              <item.icon size={13} className="emw-thumb-kind" /></> : <item.icon size={20} />}
          </span>
          <span><strong>{item.title}</strong><small>{item.caption}</small></span>
        </button>;
      })}</div>
    </li>)}</ol>
  </div>;
}

/** 只预览该交接版本的不可变原文。即使网页托管与 MAP 共用域名，也不向网页开放登录态。 */
const Page = memo(function Page({ title, html }: { title: string; html?: string }) {
  const doc = useMemo(() => '<!doctype html><meta http-equiv="Content-Security-Policy" content="' +
    DESIGN_PREVIEW_EVENT_CSP + '">' + html, [html]);
  if (!html) return <div className="emw-b-wait" role="alert">没有读到这份作品，请刷新后重试。</div>;
  return <iframe title={title} sandbox="allow-scripts allow-forms" srcDoc={doc} referrerPolicy="no-referrer" allow="fullscreen" />;
});

function CourseShare({ lesson, show }: Pick<Branch, 'lesson' | 'show'>) {
  const url = shareAddress(lesson.share?.url);
  const files = [...lesson.artifacts].reverse();
  const course = [files.find(i => i.kind === 'tutorial'), files.find(i => i.kind === 'video'), files.find(i => i.kind === 'host')];
  return <div className="emw-t-share">
    <div>
      <small><KeyRound size={16} />密码访问 · 有效期 7 天</small>
      <h2>培训合集已分享</h2>
      <p>{lesson.share?.views} 次访问</p>
      {course.map(file => file && <button type="button" key={file.siteId} onClick={() => show(file.siteId)}>
        <span>{file.title}</span>V{file.version}<ChevronRight size={16} />
      </button>)}
      {url && <div className="emw-t-invite">
        <a href={url} title={url} data-testid="teaching-link" target="_blank" rel="noreferrer">打开学员入口 <ExternalLink size={15} /></a>
        <Button size="sm" onClick={() => void copyWithFeedback(url)}><Copy size={15} />复制链接</Button>
      </div>}
    </div>
    {url && <div className="emw-t-qr">
      <QRCodeSVG value={url} size={168} marginSize={4} title="培训合集入口" />
      <small>{['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname) ? '本机链接，仅本机可用' : '请单独告知学员访问密码'}</small>
    </div>}
  </div>;
}

export function TeachingStage({ lesson, cards, show, current, choice, choose, editable }: Branch & {
  current?: TeachingCard; choice: string; choose: (title: string) => void; editable: boolean;
}) {
  const [practice, setPractice] = useState<'read' | 'try'>('read');
  if (!current) return <Overview cards={cards} lesson={lesson} show={show} />;
  const host = lesson.artifacts.find(item => item.kind === 'host');
  const selected = chosenPlan(lesson) ?? choice;
  const kind = current.kind;
  if (kind === 'plan') return <div className="emw-t-plan">
    <small>{lesson.source.title} · 成品 V{lesson.source.version}</small>
    <h2>{host || !editable ? '教学方向' : '想从哪个方向开始教？'}</h2>
    {lesson.directions.map((item, i) => <button type="button" key={item.title} data-testid="teaching-direction"
      disabled={!!host || !editable} aria-pressed={selected === item.title} onClick={() => choose(item.title)}>
      <span>{String(i + 1).padStart(2, '0')}</span>
      <span><strong>{item.title}</strong><span>{item.detail}</span></span>
      {selected === item.title && <Check size={19} aria-label="已选" />}
    </button>)}
  </div>;
  if (kind === 'share') return <CourseShare lesson={lesson} show={show} />;
  return <div className="emw-b-sheet emw-t-sheet">
    <h3><span>{current.label} · {current.caption}</span><small title={current.title}>{current.title}</small>
      {kind === 'tutorial' && host && <>
        <b>右侧同步练习</b>
        <SegmentPills<'read' | 'try'> dense className="emw-t-mobile-tabs" options={[{ value: 'read', label: '看教程' }, { value: 'try', label: '动手练' }]}
          onChange={setPractice} value={practice} ariaLabel="跟练" />
      </>}
    </h3>
    {kind === 'source' && <Page title="交接成品" html={lesson.source.html} />}
    {kind === 'host' && <Page title="托管练习页" html={current.artifact?.html} />}
    {kind === 'video' && <Page title="教学短片" html={current.artifact?.html} />}
    {kind === 'tutorial' && <div className="emw-t-practice" data-practice={practice}>
      <Page title="图文教程" html={current.artifact?.html} />
      {host && <Page title="跟练网页" html={host.html} />}
    </div>}
  </div>;
}
