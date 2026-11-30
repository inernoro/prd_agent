import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, BookOpen, Check, ChevronLeft, ClipboardPaste, FileUp, Sparkles, X } from 'lucide-react';
import { addSource, createDraft, listTemplates, uploadSource } from '@/services/real/tutorialAgent';
import { Act, Busy } from './primitives';
import type { TutorialFormats, TutorialSource, TutorialTemplate } from './types';
import './learningCourse.css';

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

  return (
    <div className="lc-root lc-scroll h-full" data-lc-ready="agent-new">
      <div className="lc-col pb-16">
        <div className="flex items-center gap-2 pt-2 t-s t-mute">
          <Link to="/tutorial-agent" className="lc-link" data-lc="back-agent"><ChevronLeft size={16} />教程智能体</Link><span>/</span><span>新建教程</span>
        </div>
        <h1 className="t-xl mt-4">新建教程</h1>
        <p className="t-mute mt-2">三步说清楚，智能体先拟大纲给你确认，确认后才开始生成。</p>

        <section className="lc-sec" aria-label="选模板">
          <h2 className="t-l"><span className="t-mute lc-num mr-3">1</span>选模板</h2>
          <ul className="lc-outline mt-6" role="radiogroup" aria-label="模板">
            {(templates ?? []).map((t, i) => (
              <li key={t.id}>
                <button type="button" role="radio" aria-checked={t.id === templateId} className="lc-outline-row lc-tpl-row" data-template={t.id} onClick={() => setTemplateId(t.id)}>
                  <span className="lc-radio" />
                  <span className="lc-outline-no">{String(i + 1).padStart(2, '0')}</span>
                  <span className="min-w-0"><span className="block">{t.name}</span><span className="block t-s t-mute" data-order-prose>{t.summary}</span></span>
                  <span className="t-s t-mute whitespace-nowrap pr-2 lc-tpl-structure">{t.structure}</span>
                </button>
              </li>
            ))}
            {!templates && [0, 1, 2].map(i => <li key={i}><div className="lc-skel my-2" style={{ height: 56 }} /></li>)}
          </ul>
        </section>

        <section className="lc-sec" aria-label="给资料">
          <h2 className="t-l"><span className="t-mute lc-num mr-3">2</span>给资料</h2>
          <label className="flex flex-col gap-2 mt-6">
            <span className="t-strong">教程主题</span>
            <input className="lc-input" value={title} onChange={e => setTitle(e.target.value)} placeholder="例如：新同事用 MAP 知识库整理团队文档" data-lc="topic" />
          </label>
          <div className="mt-6">
            <div className="t-strong">资料</div>
            <p className="t-s t-mute mt-1">智能体只按这些资料写，不会编资料里没有的内容。可以放多份。</p>
            <div className="flex gap-2 flex-wrap mt-4">
              <input ref={fileRef} type="file" accept=".md,.txt,.pdf,.doc,.docx" hidden onChange={e => { const f = e.target.files?.[0]; if (f) void add(() => uploadSource(f), 'upload'); e.target.value = ''; }} data-lc="file-input" />
              <Act onClick={() => fileRef.current?.click()} disabled={!!busy}>{busy === 'upload' ? <Busy /> : <FileUp size={16} />}上传文件</Act>
              <Act onClick={() => setPasteOpen(o => !o)} aria-expanded={pasteOpen} data-lc="paste-toggle"><ClipboardPaste size={16} />粘贴文字</Act>
              <Act onClick={() => void add(() => addSource({ kind: 'knowledge', entryId: 'kb-team-docs' }), 'kb')} disabled={!!busy}>{busy === 'kb' ? <Busy /> : <BookOpen size={16} />}从知识库选</Act>
              <Act tone="ghost" onClick={() => { setTitle(t => t || '新同事用 MAP 知识库整理团队文档'); void add(() => addSource({ kind: 'sample', entryId: 'sample-kb-guide' }), 'sample'); }} disabled={!!busy} data-lc="use-sample">{busy === 'sample' ? <Busy /> : <Sparkles size={16} />}用示例资料</Act>
            </div>
            {pasteOpen && (
              <div className="flex flex-col gap-3 mt-4">
                <textarea className="lc-input" rows={5} value={pasteText} onChange={e => setPasteText(e.target.value)} placeholder="把操作说明、会议纪要或制度原文贴在这里" data-lc="paste-input" />
                <div><Act disabled={!pasteText.trim() || !!busy} onClick={() => void add(() => addSource({ kind: 'paste', text: pasteText }), 'paste').then(() => { setPasteText(''); setPasteOpen(false); })}>加入资料</Act></div>
              </div>
            )}
            {sources.length > 0 && (
              <ul className="lc-outline mt-6" data-lc="source-list">
                {sources.map(s => (
                  <li key={s.id}>
                    <div className="lc-outline-row" style={{ gridTemplateColumns: '16px minmax(0, 1fr) auto auto' }} data-status={s.status === 'ready' ? 'done' : undefined}>
                      <span className="lc-outline-dot" style={s.status === 'failed' ? { background: 'var(--fail)' } : undefined} />
                      <span className="min-w-0"><span className="block truncate">{s.name}</span>{s.error && <span className="block t-s" style={{ color: 'var(--fail)' }}>{s.error}</span>}</span>
                      <span className="t-s t-mute whitespace-nowrap">{s.meta}</span>
                      <button type="button" className="lc-tool" aria-label={`移除 ${s.name}`} onClick={() => setSources(list => list.filter(x => x.id !== s.id))}><X size={16} /></button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>

        <section className="lc-sec" aria-label="生成什么">
          <h2 className="t-l"><span className="t-mute lc-num mr-3">3</span>生成什么</h2>
          <ul className="lc-outline mt-6">
            {([
              ['base', '图文与跟着做步骤', '每课必有：讲清楚的图文，加上一步步照着做的步骤和给智能体的话', null],
              ['pdf', 'PDF 教材', '由图文一键导出，方便下载和打印，约 1 分钟', 'pdf'],
              ['video', '视频', '用「快速创作」按图文生成讲解视频，每课约 30–60 分钟', 'video'],
            ] as const).map(([key, name, desc, f]) => {
              const on = f ? formats[f] : true;
              return (
                <li key={key}>
                  <button type="button" role="checkbox" aria-checked={on} disabled={!f} className="lc-outline-row lc-tpl-row" data-format={key} onClick={() => f && setFormats(x => ({ ...x, [f]: !x[f] }))}>
                    <span className="lc-checkbox" aria-hidden>{on ? <Check size={12} strokeWidth={3} /> : null}</span>
                    <span />
                    <span className="min-w-0"><span className="block">{name}</span><span className="block t-s t-mute">{desc}</span></span>
                    <span className="t-s t-mute whitespace-nowrap pr-2">{f ? (on ? '生成' : '不生成') : '必有'}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>

        <div className="lc-sec flex items-center gap-4 flex-wrap">
          <Act tone="primary" disabled={!!blocker || !!busy} onClick={() => void submit()} data-lc="start-outline">{busy === 'submit' ? <Busy /> : null}让智能体拟大纲<ArrowRight size={16} /></Act>
          <span className="t-s t-mute" data-lc="create-hint">{error ? <span style={{ color: 'var(--fail)' }}>{error}。填好的内容都还在，可以再点一次。</span> : blocker ?? '大纲约 1 分钟拟好，你确认后才开始生成教材'}</span>
        </div>
      </div>
    </div>
  );
}
