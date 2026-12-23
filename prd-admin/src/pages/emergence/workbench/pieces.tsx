import { useEffect, useState, type CSSProperties } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, Copy, Download, ExternalLink, X } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { MaterialReader } from '@/components/emergence/Handoff';
import { refKey, whereOf } from '@/components/emergence/paragraph';
import { SitePreview } from '@/components/SitePreview';
import { WORK_REGISTRY } from '@/components/emergence/works';
import { leaveEmergence } from '@/components/emergence/returnTo';
import { useIsMobile } from '@/hooks/useBreakpoint';
import type { EmergenceRef, EmergenceWork } from '@/services/contracts/emergence';
import { clip, revisionMarkdown, revisionsOf, STATUS_LABEL, STATUS_ORDER, toneVar, treeMarkdown, type Direction, type Revision, type Session } from './model';
import { copyToClipboard } from '@/lib/clipboard';
import { toast } from '@/lib/toast';
import { WorkPicture } from './Stars';
import { useSession, useWorkbench } from './store';

export const tone = (s: Session, materialId: string) => ({ '--tone': toneVar(s, materialId) }) as CSSProperties;
export const toneOf = (color: string) => ({ '--tone': color }) as CSSProperties;

/** 打开一件作品。试一次就在画布上；画布被删掉的海报先让服务端另开一块 */
export function useOpenWork() {
  const navigate = useNavigate();
  return async (work: EmergenceWork) => {
    const { make, patch } = useWorkbench.getState();
    const at = work.kind === 'poster' && !work.workspaceId ? await make(work.nodeId, work.kind) : work;
    if (!at) return;
    /* 海报就在这一页画、这一页看；要细改再从里面去视觉创作 */
    if (at.kind === 'poster') return patch({ trying: at.id });
    const { path } = WORK_REGISTRY[at.kind];
    if (!path) return patch({ trying: at.id });
    /* 做完关掉回到这条方向，不停在接手页面的列表上 */
    leaveEmergence(at);
    navigate(path(at));
  };
}

/** 回答下面直接把原句摆出来：不用点开也看得见依据是什么 */
export function QuoteRef({ session, value }: { session: Session; value: EmergenceRef }) {
  const patch = useWorkbench((s) => s.patch);
  return <button type="button" className="emw-quote" data-testid="citation" style={tone(session, value.materialId)} disabled={!value.quote} onClick={() => patch({ reading: value })}>
    {value.quote && <q>{clip(value.quote, 46)}</q>}<small>{whereOf(value)}</small></button>;
}

export function AnswerQuote({ session, value }: { session: Session; value: EmergenceRef }) {
  const patch = useWorkbench(s => s.patch);
  return <blockquote className="emw-point-quote" data-testid="point-quote" style={tone(session, value.materialId)}>{value.quote}
    <small>{whereOf(value)} · <button type="button" data-testid="read-context" onClick={() => patch({ reading: value })}>在原文里看上下文</button></small></blockquote>;
}

/** 正文里的 [n] 只切换原文，不发送问题。 */
export function CitedText({ session, text, refs }: { session: Session; text: string; refs: EmergenceRef[] }) {
  const [open, setOpen] = useState<number>();
  const selected = open === undefined ? undefined : refs[open - 1];
  return <>
    <p className="emw-answer">{text.split(/(\[\d+\])/).map((part, i) => {
      const n = Number(part.match(/^\[(\d+)\]$/)?.[1]);
      if (!n) return part;
      const ref = refs[n - 1];
      return ref
        ? <button key={i} type="button" className="emw-sup" data-testid="citation" style={tone(session, ref.materialId)} disabled={!ref.quote}
            aria-pressed={open === n} aria-label={`看原文 ${n}：${whereOf(ref)}`} title={whereOf(ref)} onClick={() => setOpen(open === n ? undefined : n)}>{n}</button>
        : <span key={i} className="emw-sup">{n}</span>;
    })}</p>
    {selected && <AnswerQuote session={session} value={selected} />}
  </>;
}

export function Evidence({ session, direction }: { session: Session; direction: Pick<Direction, 'refs' | 'grounding'> }) {
  const patch = useWorkbench((s) => s.patch);
  if (!direction.refs.length) return <p className="emw-unknown" data-testid="legacy-grounding">{direction.grounding || '没有写下依据。'}<small>来自方向说明，不是能逐段核对的原文。</small></p>;
  return <ul className="emw-evidence">{direction.refs.map((ref) => (
    <li key={refKey(ref)} style={tone(session, ref.materialId)}>
      <button type="button" data-testid="evidence" disabled={!ref.quote} onClick={() => patch({ reading: ref })}>{ref.quote && <q>{ref.quote}</q>}<small>{whereOf(ref)}</small></button>
    </li>
  ))}</ul>;
}

/** 原文：整篇都在，被引用的那一段标出来。讨论和画布旁边有地方，开在右边；首页和手机没有，开成弹窗，不压住太阳和历史 */
export function SourceReader({ over }: { over?: boolean }) {
  const session = useSession();
  const reading = useWorkbench((s) => s.reading), patch = useWorkbench((s) => s.patch);
  const isMobile = useIsMobile();
  const navigate = useNavigate();
  if (!reading) return null;
  const material = session.materials.find((m) => m.id === reading.materialId);
  const title = material?.title ?? reading.materialTitle, close = () => patch({ reading: undefined });
  const inStore = material?.entryId && <Button variant="ghost" size="sm" aria-label="在知识库打开" title="在知识库打开" onClick={() => navigate(`/document-store?store=${material.storeId}&entry=${material.entryId}`)}><ExternalLink size={15} /></Button>;
  if (isMobile || over) return <ResponsiveDialog open onOpenChange={(open) => { if (!open) close(); }} title={title} titleAction={inStore} maxWidth={680} mobileHeight="full" content={<MaterialReader treeId={session.id} value={reading} style={tone(session, reading.materialId)} />} />;
  return (
    <aside className="emw-reader" aria-label="原文">
      <header style={tone(session, reading.materialId)}><i aria-hidden="true" /><div><strong>{title}</strong><small>{material?.storeName ?? (material?.kind === 'upload' ? '本次上传' : material?.kind === 'seed' ? '旧涌现的种子' : material?.kind === 'system' ? 'MAP' : '')}</small></div>
        {inStore}
        <Button variant="ghost" size="sm" aria-label="关闭原文" onClick={close}><X size={16} /></Button></header>
      <MaterialReader treeId={session.id} value={reading} style={tone(session, reading.materialId)} />
    </aside>
  );
}

/**
 * 作品缩略图：有封面的用封面；网页和演示没有封面，就把页面本身缩小，和网页托管列表同一种。
 * 条目和方案画成一页纸，试一次是几行勾，还没有成品时只放图标。每一种的底色和图标都不一样，一排放着也分得开。
 */
export function WorkThumb({ work, description }: { work: EmergenceWork; description?: string }) {
  const Icon = WORK_REGISTRY[work.kind].icon, [broken, setBroken] = useState(false);
  return <span className="emw-thumb" data-kind={work.kind} aria-hidden="true">
    {work.kind === 'trial' ? <span className="emw-paper emw-paper-trial">{(work.rows ?? []).map((r) => <i key={r.id} data-held={r.held ?? undefined}>{r.ask}</i>)}</span>
      : work.imageUrl && !broken ? <WorkPicture src={work.imageUrl} onBroken={() => setBroken(true)} />
        : work.page ? <SitePreview site={work.page} url={work.page.siteUrl} className="emw-thumb-page" decorative />
          : work.state === 'done' && ['web', 'video', 'deck'].includes(work.kind) ? <span className="emw-thumb-made"><Icon size={20} />{work.title}</span>
            : work.state === 'done' || work.kind === 'plan' ? <span className="emw-paper"><b>{work.title}</b><span>{description}</span></span> : <span className="emw-thumb-wait"><Icon size={20} /></span>}
    {(work.page || work.imageUrl || work.kind === 'knowledge' || work.kind === 'plan') && <Icon className="emw-thumb-kind" size={12} />}
  </span>;
}

/** 状态：点一下换到下一个 */
export function StatusChip({ direction }: { direction: Direction }) {
  const editNode = useWorkbench((s) => s.editNode), canEdit = useSession().canEdit;
  const { status } = direction, next = STATUS_ORDER[(STATUS_ORDER.indexOf(status) + 1) % STATUS_ORDER.length];
  return <button type="button" className="emw-status nodrag" data-testid="status" data-status={status} disabled={!canEdit} title={canEdit ? `点一下改成「${STATUS_LABEL[next]}」` : undefined}
    onClick={(event) => { event.stopPropagation(); void editNode(direction.id, { status: next }); }}><i aria-hidden />{STATUS_LABEL[status]}</button>;
}
export const Score = ({ label, value }: { label: string; value: number }) => (
  <span className="emw-score" role="img" aria-label={`${label} ${value} 分，满分 5 分`}>{label}<span aria-hidden>{[1, 2, 3, 4, 5].map((n) => <i key={n} data-on={n <= value || undefined} />)}</span></span>
);

/** 改完离开输入框再存：一边打字一边存会和服务端来回打架 */
export function Field({ label, value, testId, long, quiet, required, placeholder, maxLength, disabled, onSave }: {
  label: string; value: string; testId: string; long?: boolean; /** 名字只给读屏听 */ quiet?: boolean; /** 不能清空，清空就退回原来的 */ required?: boolean;
  placeholder?: string; maxLength?: number; disabled: boolean; onSave: (value: string) => void;
}) {
  const [text, setText] = useState(value);
  const save = () => {
    const next = text.trim();
    if (required && !next) setText(value); else if (next !== value.trim()) onSave(next);
  };
  const props = { 'data-testid': testId, value: text, readOnly: disabled, placeholder, maxLength, onBlur: save, onChange: (e: { target: { value: string } }) => setText(e.target.value) };
  return <label className="emw-field"><span className={quiet ? 'sr-only' : undefined}>{label}</span>{long ? <textarea rows={2} {...props} /> : <input {...props} />}</label>;
}

export function ExportDialog({ onClose }: { onClose: () => void }) {
  const session = useSession();
  const text = treeMarkdown(session);
  const save = () => { const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown' })); const a = document.createElement('a'); a.href = url; a.download = `${session.origin?.title ?? session.title}.md`; a.click(); URL.revokeObjectURL(url); };
  return <ResponsiveDialog open onOpenChange={(open) => { if (!open) onClose(); }} title="导出整棵树" maxWidth={720} mobileHeight="full" content={
    <div className="emw-export"><pre data-testid="export-text" tabIndex={0}>{text}</pre><footer><span>{session.directions.length} 条，含依据、已做成的作品{session.probes.length > 0 && `和 ${session.probes.length} 次追问`}</span><Button variant="primary" size="sm" onClick={save}>下载 Markdown</Button></footer></div>} />;
}

const REVISION_TAG: Record<Revision['kind'], string> = { goal: '先对齐目标', fix: '原文要补', idea: '新方向' };
const download = (name: string, text: string) => { const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown' })); const a = document.createElement('a'); a.href = url; a.download = name; a.click(); URL.revokeObjectURL(url); };
/**
 * 改回原文：这次涌现里加固过的、收进袋子的、目标没对上的，挑几条写成修订清单，复制或下载回去改原文档。
 * 只出清单，不动原文；原文怎么改还是人来定
 */
export function ReviseDialog({ onClose }: { onClose: () => void }) {
  const session = useSession();
  const items = revisionsOf(session);
  const [off, setOff] = useState<string[]>([]);
  const chosen = items.filter((r) => !off.includes(r.id)), text = revisionMarkdown(session, chosen);
  const copy = async () => { if (await copyToClipboard(text)) toast.success('修订清单已复制'); else toast.error('没复制成功，可以下载成文件'); };
  return <ResponsiveDialog open onOpenChange={(open) => { if (!open) onClose(); }} title="改回原文" maxWidth={640} mobileHeight="full" content={
    <div className="emw-export emw-revise" data-testid="revise">
      {items.length ? <>
        <p>挑几条拿回去改原文档。只出一份修订清单，原文不会被改动。</p>
        <ul aria-label="可以改回原文的">{items.map((r) => { const on = !off.includes(r.id); return <li key={r.id}>
          <button type="button" data-testid="revise-item" data-kind={r.kind} aria-pressed={on} onClick={() => setOff(on ? [...off, r.id] : off.filter((x) => x !== r.id))}>
            <i aria-hidden>{on && <Check size={12} />}</i><span><small>{REVISION_TAG[r.kind]}</small><b>{r.title}</b>{r.text && <em>{clip(r.text, 90)}</em>}{r.where.length > 0 && <q>{r.where.join('、')}</q>}</span></button></li>; })}</ul>
        <footer><span>选了 {chosen.length} 条</span><span>
          <Button variant="secondary" size="sm" data-testid="revise-copy" disabled={!chosen.length} onClick={() => void copy()}><Copy size={14} />复制清单</Button>
          <Button variant="primary" size="sm" data-testid="revise-download" disabled={!chosen.length} onClick={() => download(`修订清单-${session.origin?.title ?? session.title}.md`, text)}><Download size={14} />下载 Markdown</Button></span></footer>
      </> : <p className="emw-revise-empty" data-testid="revise-empty">还没有可以拿回去改的。卡上的问题点「补上」、好想法收进袋子，或者原点下面出现「没对上」，都会列在这里。</p>}
    </div>} />;
}

/** 生成用了多久、通常多久、用的哪个模型 */
export function RunClock() {
  const run = useSession().run;
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, []);
  if (!run) return null;
  const spent = Math.max(0, Math.round((now - Date.parse(run.createdAt)) / 1000));
  const model = run.resolvedModel ? ` · ${run.resolvedModel}${run.resolvedPlatform ? ` · ${run.resolvedPlatform}` : ''}` : '';
  return <span className="emw-clock">{run.status === 'Queued' && spent > 3 ? '排队中，' : ''}已用 {spent} 秒{run.estimateSeconds ? `，通常 ${run.estimateSeconds} 秒` : ''}{model}</span>;
}
