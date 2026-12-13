import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, BookOpen, Check, ChevronLeft, ClipboardPaste, FileText, FileUp, ListChecks, PlayCircle, Sparkles, X, type LucideIcon } from 'lucide-react';
import { addSource, createDraft, listTemplates, uploadSource } from '@/services/real/tutorialAgent';
import { Act, Busy } from './primitives';
import type { TutorialFormats, TutorialSource, TutorialTemplate } from './types';
import { Cover, TemplateShape } from './visuals';
import './learningCourse.css';

const SOURCE_ICON: Record<TutorialSource['kind'], LucideIcon> = { upload: FileUp, paste: ClipboardPaste, knowledge: BookOpen, sample: Sparkles };

/* 新建教程：一页三段——选模板、给资料、生成什么；点「拟大纲」后交给智能体，进入草稿页看它拟大纲。 */
export default function TutorialCreatePage() {
  const navigate = useNavigate();
  const [templates, setTemplates] = useState<TutorialTemplate[] | null>(null);
  const [templateId, setTemplateId] = useState<string>();
  const [title, setTitle] = useState('');
  const [sources, setSources] = useState<TutorialSource[]>([]);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [formats, setFormats] = useState<TutorialFormats>({ pdf: true, video: false });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => { void listTemplates().then(res => { if (res.success) { setTemplates(res.data.items); setTemplateId(res.data.items[0]?.id); } else setError(res.error?.message ?? '模板没有加载出来'); }); }, []);

  const add = async (fn: () => ReturnType<typeof addSource>, label: string) => {
    setBusy(label); setError(null);
    const res = await fn();
    setBusy(null);
    if (res.success) setSources(s => [...s, res.data]); else setError(res.error?.message ?? '资料没有加上');
  };
  const ready = sources.filter(s => s.status === 'ready');
  const blocker = !templateId ? '先选一个模板' : !title.trim() ? '写一句教程主题' : !ready.length ? '至少放一份资料，智能体按资料拟大纲' : null;

  const submit = async () => {
    if (blocker || !templateId) return;
    setBusy('submit'); setError(null);
    const res = await createDraft({ templateId, title: title.trim(), sourceIds: ready.map(s => s.id), formats });
    setBusy(null);
    if (res.success) navigate(`/tutorial-agent/drafts/${encodeURIComponent(res.data.id)}`); else setError(res.error?.message ?? '没有开始拟大纲');
  };

  const tpl = templates?.find(t => t.id === templateId);
  const formatCards: { key: string; name: string; desc: string; icon: LucideIcon; f: keyof TutorialFormats | null }[] = [
    { key: 'base', name: '图文与跟着做', desc: '每课必有：图文讲清楚，再加一步步照着做的步骤与给智能体的话', icon: ListChecks, f: null },
    { key: 'pdf', name: 'PDF 教材', desc: '由图文一键导出，方便下载打印，约 1 分钟', icon: FileText, f: 'pdf' },
    { key: 'video', name: '讲解视频', desc: '交给「快速创作」按图文生成，每课约 30–60 分钟', icon: PlayCircle, f: 'video' },
  ];
  const sourceActions: { key: string; label: string; desc: string; icon: LucideIcon; onClick: () => void; lc?: string; expanded?: boolean }[] = [
    { key: 'upload', label: '上传文件', desc: 'MD、TXT、PDF、Word', icon: FileUp, onClick: () => fileRef.current?.click() },
    { key: 'paste', label: '粘贴文字', desc: '操作说明、会议纪要、制度原文', icon: ClipboardPaste, onClick: () => setPasteOpen(o => !o), lc: 'paste-toggle', expanded: pasteOpen },
    { key: 'kb', label: '从知识库选', desc: '直接引用已整理的文档', icon: BookOpen, onClick: () => void add(() => addSource({ kind: 'knowledge', entryId: 'kb-team-docs' }), 'kb') },
    { key: 'sample', label: '用示例资料', desc: '先用一份示例看看效果', icon: Sparkles, onClick: () => { setTitle(t => t || '新同事用 MAP 知识库整理团队文档'); void add(() => addSource({ kind: 'sample', entryId: 'sample-kb-guide' }), 'sample'); }, lc: 'use-sample' },
  ];

  return (
    <div className="lc-root lc-shell h-full" style={{ ['--col' as string]: '1120px' }} data-lc-ready="agent-new">
      <div className="lc-scroll lc-body">
      <div className="lc-stage">
        <div className="lc-col lc-hero">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 t-s t-mute">
              <Link to="/tutorial-agent" className="lc-link" data-lc="back-agent"><ChevronLeft size={16} />教程智能体</Link><span>/</span><span>新建教程</span>
            </div>
            <h1 className="t-xl mt-4">新建教程</h1>
            <p className="t-mute mt-3">三步说清楚：选模板、给资料、选生成什么。智能体先拟大纲给你确认，确认后才开始生成。<span className="max-md:hidden">右边是这份教程的封面，随你的选择变化。</span></p>
          </div>
        </div>
      </div>

      <div className="lc-col pb-6 lc-create-layout">
        <div className="min-w-0">
        <section className="lc-sec-open" aria-label="选模板">
          <h2 className="t-l"><span className="lc-sec-no lc-num">1</span>选模板</h2>
          <div className="lc-tpl-grid mt-6" role="radiogroup" aria-label="模板">
            {(templates ?? []).map(t => (
              <button key={t.id} type="button" role="radio" aria-checked={t.id === templateId} className="lc-paper lc-tpl-card" data-template={t.id} onClick={() => setTemplateId(t.id)}>
                <TemplateShape lessons={t.shape.lessons} steps={t.shape.steps} templateId={t.id} />
                <span className="flex items-center gap-2 mt-4"><span className="t-strong">{t.name}</span><span className="flex-1" /><span className="lc-pick" aria-hidden>{t.id === templateId && <Check size={14} strokeWidth={3} />}</span></span>
                <span className="block t-s t-mute mt-1" data-order-prose>{t.summary}</span>
                <span className="block t-xs t-faint mt-3 lc-num">{t.structure}</span>
              </button>
            ))}
            {!templates && [0, 1, 2, 3].map(i => <div key={i} className="lc-skel" style={{ height: 200 }} />)}
          </div>
        </section>

        <section className="lc-sec-open" aria-label="给资料">
          <h2 className="t-l"><span className="lc-sec-no lc-num">2</span>给资料</h2>
          <div className="lc-paper p-6 mt-6 max-md:p-4">
            <label className="flex flex-col gap-2">
              <span className="t-strong">教程主题</span>
              <input className="lc-input" value={title} onChange={e => setTitle(e.target.value)} placeholder="例如：新同事用 MAP 知识库整理团队文档" data-lc="topic" />
            </label>
            <div className="t-strong mt-6">资料</div>
            <p className="t-s t-mute mt-1">智能体只按这些资料写，不会编资料里没有的内容。可以放多份。</p>
            <input ref={fileRef} type="file" accept=".md,.txt,.pdf,.doc,.docx" hidden onChange={e => { const f = e.target.files?.[0]; if (f) void add(() => uploadSource(f), 'upload'); e.target.value = ''; }} data-lc="file-input" />
            <div className="lc-src-grid mt-4">
              {sourceActions.map(a => {
                const Icon = a.icon;
                return (
                  <button key={a.key} type="button" className="lc-src-tile" onClick={a.onClick} disabled={!!busy && a.key !== 'paste'} aria-expanded={a.expanded} data-lc={a.lc}>
                    <span className="lc-icon-tile">{busy === a.key ? <Busy /> : <Icon size={20} />}</span>
                    <span className="min-w-0"><span className="block t-strong">{a.label}</span><span className="block t-xs t-faint" data-order-prose>{a.desc}</span></span>
                  </button>
                );
              })}
            </div>
            {pasteOpen && (
              <div className="flex flex-col gap-3 mt-4">
                <textarea className="lc-input" rows={5} value={pasteText} onChange={e => setPasteText(e.target.value)} placeholder="把操作说明、会议纪要或制度原文贴在这里" data-lc="paste-input" />
                <div><Act disabled={!pasteText.trim() || !!busy} onClick={() => void add(() => addSource({ kind: 'paste', text: pasteText }), 'paste').then(() => { setPasteText(''); setPasteOpen(false); })}>加入资料</Act></div>
              </div>
            )}
            {sources.length > 0 && (
              <ul className="lc-src-list mt-4" data-lc="source-list">
                {sources.map(s => {
                  const Icon = SOURCE_ICON[s.kind];
                  return (
                    <li key={s.id} className="lc-src-row" data-status={s.status}>
                      <span className="lc-icon-tile" data-tone={s.status === 'failed' ? 'fail' : 'pass'}><Icon size={18} /></span>
                      <span className="min-w-0 flex-1"><span className="block truncate">{s.name}</span><span className="block t-xs" style={{ color: s.error ? 'var(--fail)' : undefined }}>{s.error ?? <span className="t-faint">{s.meta}</span>}</span></span>
                      <button type="button" className="lc-tool" aria-label={`移除 ${s.name}`} onClick={() => setSources(list => list.filter(x => x.id !== s.id))}><X size={16} /></button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>

        <section className="lc-sec-open" aria-label="生成什么">
          <h2 className="t-l"><span className="lc-sec-no lc-num">3</span>生成什么</h2>
          <div className="lc-fmt-grid mt-6">
            {formatCards.map(({ key, name, desc, icon: Icon, f }) => {
              const on = f ? formats[f] : true;
              return (
                <button key={key} type="button" role="checkbox" aria-checked={on} disabled={!f} className="lc-paper lc-fmt-card" data-format={key} onClick={() => f && setFormats(x => ({ ...x, [f]: !x[f] }))}>
                  <span className="flex items-center gap-3"><span className="lc-icon-tile" data-tone={on ? 'hi' : undefined}><Icon size={20} /></span><span className="flex-1" /><span className="lc-chip" data-tone={on ? (f ? 'hi' : 'pass') : undefined}>{f ? (on ? '生成' : '不生成') : '必有'}</span></span>
                  <span className="block t-strong mt-4">{name}</span>
                  <span className="block t-s t-mute mt-1" data-order-prose>{desc}</span>
                </button>
              );
            })}
          </div>
        </section>
        </div>
        <aside className="lc-create-aside max-md:hidden" aria-label="教程预览">
          <div className="lc-create-cover"><Cover title={title.trim() || '你的教程'} kicker={tpl?.name ?? '选一个模板'} lessons={tpl?.shape.lessons ?? 4} templateId={templateId} steps={tpl ? Array(tpl.shape.lessons).fill(tpl.shape.steps) : undefined} size="m" /></div>
          <dl className="lc-create-facts">
            <div><dt>模板</dt><dd>{tpl?.name ?? '未选'}</dd></div>
            <div><dt>资料</dt><dd className="lc-num">{ready.length ? `${ready.length} 份` : '还没有'}</dd></div>
            <div><dt>生成</dt><dd>{['图文与步骤', formats.pdf ? 'PDF' : null, formats.video ? '视频' : null].filter(Boolean).join('、')}</dd></div>
          </dl>
        </aside>
      </div>

      </div>
      <div className="lc-actionbar">
        <span className="t-s min-w-0 flex-1" data-lc="create-hint">{error ? <span style={{ color: 'var(--fail)' }}>{error}。填好的内容都还在，可以再点一次。</span> : blocker ? <span className="t-mute">还差一步：{blocker}</span> : <span className="t-mute">大纲约 1 分钟拟好，你确认后才开始生成教材</span>}</span>
        <Act tone="primary" disabled={!!blocker || !!busy} onClick={() => void submit()} data-lc="start-outline">{busy === 'submit' ? <Busy /> : null}让智能体拟大纲<ArrowRight size={16} /></Act>
      </div>
    </div>
  );
}
