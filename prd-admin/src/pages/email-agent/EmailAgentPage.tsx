import { SearchField } from '@/components/design/ListPage';
import { PageHeader } from '@/components/design/PageHeader';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Mail, User, Plus, Copy, Check, Sparkles, Pencil, Trash2, Files,
  AlertCircle, Star, HelpCircle, X,
} from 'lucide-react';
import { createPortal } from 'react-dom';
import {
  getEmailAgentMeta,
  listEmailTemplates,
  deleteEmailTemplate,
  duplicateEmailTemplate,
  markEmailTemplateUsed,
} from '@/services';
import type { EmailAgentMeta, EmailTemplate } from '@/services';
import { Button } from '@/components/design/Button';
import { MapSectionLoader } from '@/components/ui/VideoLoader';
import { toast } from '@/lib/toast';
import { EmailTemplateEditorModal } from './EmailTemplateEditorModal';
import { EmailAiDrawer } from './EmailAiDrawer';
import { composeEmail, formatRecipients, renderText, copyToClipboard } from './emailTemplateUtils';

export function EmailAgentPage() {
  const mobile = useIsMobile();
  const [detailOpen, setDetailOpen] = useState(false);
  const [meta, setMeta] = useState<EmailAgentMeta | null>(null);
  const [templates, setTemplates] = useState<EmailTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [category, setCategory] = useState<string>('');
  const [keyword, setKeyword] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editSubject, setEditSubject] = useState('');
  const [editBody, setEditBody] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<EmailTemplate | null>(null);
  const [aiOpen, setAiOpen] = useState(false);

  const selected = useMemo(() => templates.find((t) => t.id === selectedId) ?? null, [templates, selectedId]);
  const showDetail = mobile && detailOpen && selected !== null;

  const loadMeta = useCallback(async () => {
    const res = await getEmailAgentMeta();
    if (res.success && res.data) setMeta(res.data);
  }, []);

  const loadTemplates = useCallback(async (opts?: { keepSelection?: boolean }) => {
    setLoading(true);
    const res = await listEmailTemplates({ category: category || undefined, keyword: keyword || undefined });
    if (res.success && res.data) {
      setTemplates(res.data.items);
      setError(null);
      if (!opts?.keepSelection) {
        setSelectedId((prev) => (prev && res.data!.items.some((t) => t.id === prev) ? prev : res.data!.items[0]?.id ?? null));
      }
    } else {
      setError(res.error?.message || '加载失败');
    }
    setLoading(false);
  }, [category, keyword]);

  useEffect(() => {
    void loadMeta();
  }, [loadMeta]);

  useEffect(() => {
    void loadTemplates();
  }, [loadTemplates]);

  // 切换模板时：用默认值预填主题/正文，直接进可编辑 textarea（不再逐字段填表单）
  useEffect(() => {
    if (!selected) {
      setEditSubject('');
      setEditBody('');
      return;
    }
    const defaults: Record<string, string> = {};
    for (const v of selected.variables) if (v.defaultValue) defaults[v.key] = v.defaultValue;
    setEditSubject(renderText(selected.subject, defaults));
    setEditBody(renderText(selected.body, defaults));
  }, [selectedId]); // eslint-disable-line react-hooks/exhaustive-deps

  const categories = meta?.categories ?? [];
  const catLabel = (key: string) => categories.find((c) => c.key === key)?.label ?? key;

  const doCopy = async (text: string, key: string, tpl: EmailTemplate) => {
    const ok = await copyToClipboard(text);
    if (!ok) {
      toast.error('复制失败，请手动选择复制');
      return;
    }
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((k) => (k === key ? null : k)), 1500);
    toast.success('已复制到剪贴板');
    // 复用打点（仅用户模板生效）
    const res = await markEmailTemplateUsed(tpl.id);
    if (res.success && res.data && !res.data.system) {
      setTemplates((arr) => arr.map((t) => (t.id === tpl.id ? { ...t, usageCount: res.data!.usageCount } : t)));
    }
  };

  const handleDelete = async (tpl: EmailTemplate) => {
    if (!window.confirm(`确定删除模板「${tpl.title}」？`)) return;
    const res = await deleteEmailTemplate(tpl.id);
    if (res.success) {
      toast.success('已删除');
      setDetailOpen(false);
      setSelectedId(null);
      void loadTemplates();
    } else {
      toast.error('删除失败', res.error?.message);
    }
  };

  const handleDuplicate = async (tpl: EmailTemplate) => {
    const res = await duplicateEmailTemplate(tpl.id);
    if (res.success && res.data) {
      toast.success('已另存为副本，可编辑');
      await loadTemplates({ keepSelection: true });
      setSelectedId(res.data.template.id);
      setDetailOpen(mobile);
    } else {
      toast.error('操作失败', res.error?.message);
    }
  };

  const onSaved = async (tpl: EmailTemplate) => {
    await loadTemplates({ keepSelection: true });
    setSelectedId(tpl.id);
    setDetailOpen(mobile);
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader
        title="邮件模板"
        onBack={showDetail ? () => setDetailOpen(false) : undefined}
        backLabel="返回模板列表"
        description={`填几个变量就能用，也可以让 AI 起草润色${meta?.authorName ? `。作者 ${meta.authorName}` : ''}`}
        actions={!showDetail && (
          <>
            <Button variant="secondary" size="sm" onClick={() => setHelpOpen(true)}><HelpCircle size={14} />使用帮助</Button>
            <Button variant="primary" size="sm" onClick={() => { setEditing(null); setEditorOpen(true); }}><Plus size={14} />新建模板</Button>
          </>
        )}
      />
      <div className="flex min-h-0 flex-1 flex-col gap-8 overflow-hidden md:flex-row">
        {/* 手机保留列表和筛选，只让当前一栏占用高度。 */}
        <div className={showDetail ? 'hidden' : 'flex w-full min-h-0 shrink-0 flex-col gap-3 max-md:flex-1 md:w-[300px]'}>
          <SearchField value={keyword} onChange={setKeyword} placeholder="搜索模板" className="sm:w-full" />
          {categories.length > 0 && (
            <select aria-label="模板分类" value={category} onChange={(e) => setCategory(e.target.value)} className="toolbar-fill h-[34px] max-md:min-h-11 px-3 text-[13px] text-token-primary">
              <option value="">全部分类</option>
              {categories.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
            </select>
          )}
          <div className="min-h-0 flex-1 overflow-auto">
            {loading ? (
              <div className="h-full flex items-center justify-center"><MapSectionLoader /></div>
            ) : error && mobile ? (
              <div className="flex flex-col items-center gap-3 px-4 py-5 text-center text-sm text-token-secondary">
                <p role="alert">模板列表没有更新，请重试。</p>
                <Button variant="secondary" size="sm" className="min-h-11" onClick={() => void loadTemplates()}>重试</Button>
                {selected && (
                  <button type="button" className="min-h-11 max-w-full break-words font-semibold text-token-primary"
                    onClick={() => setDetailOpen(true)}>
                    查看上次加载的模板「{selected.title}」
                  </button>
                )}
              </div>
            ) : error ? (
              <div className="h-full flex items-center justify-center text-sm text-red-300/80 px-4 text-center">
                <AlertCircle className="w-4 h-4 mr-1.5" /> {error}
              </div>
            ) : templates.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-center px-4 gap-2 max-md:h-auto max-md:min-h-full max-md:py-4 max-md:[&_button]:min-h-11">
                <Mail className="w-8 h-8 text-token-muted-faint" />
                <p className="text-sm text-token-muted">没有匹配的模板</p>
                {mobile && (
                  <Button variant="secondary" size="sm" onClick={() => setAiOpen(true)}>
                    <Sparkles className="w-3.5 h-3.5" /> 让 AI 起草
                  </Button>
                )}
                <Button variant="secondary" size="sm" onClick={() => { setEditing(null); setEditorOpen(true); }}>
                  <Plus className="w-3.5 h-3.5" /> 新建模板
                </Button>
              </div>
            ) : (
              <ul className="side-nav">
                {templates.map((t) => (
                  <li key={t.id}>
                    <button
                      type="button"
                      onClick={() => { setSelectedId(t.id); setDetailOpen(mobile); }}
                      aria-pressed={selectedId === t.id}
                      className="side-nav-item !block !h-auto py-2 max-md:min-h-11"
                    >
                      <div className="flex items-center gap-2">
                        <span className="text-sm text-token-primary truncate flex-1">{t.title}</span>
                        {t.isSystem && (
                          <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-token-nested text-token-secondary">预置</span>
                        )}
                      </div>
                      <div className="mt-1 flex items-center gap-2 text-[11px] text-token-muted max-md:text-xs max-md:text-token-secondary">
                        <span className="max-md:shrink-0">{catLabel(t.category)}</span>
                        {t.usageCount > 0 && (
                          <span className="inline-flex items-center gap-0.5"><Star className="w-2.5 h-2.5" /> {t.usageCount}</span>
                        )}
                        {t.scenario && <span className="truncate">{t.scenario}</span>}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {/* 右侧：详情 */}
        <div key={mobile ? selectedId : 'desktop'} className={mobile && !showDetail ? 'hidden' : 'min-h-0 flex-1 overflow-auto'}>
          {selected ? (
            <EmailTemplateDetail
              tpl={selected}
              subject={editSubject}
              body={editBody}
              onSubjectChange={setEditSubject}
              onBodyChange={setEditBody}
              catLabel={catLabel}
              copiedKey={copiedKey}
              onCopy={doCopy}
              onEdit={() => { setEditing(selected); setEditorOpen(true); }}
              onDuplicate={() => handleDuplicate(selected)}
              onDelete={() => handleDelete(selected)}
              onPolish={() => setAiOpen(true)}
            />
          ) : (
            <div className="h-full flex flex-col items-center justify-center text-center gap-3 px-6">
              <Mail className="w-10 h-10 text-token-muted-faint" />
              <p className="text-sm text-token-muted">从左侧选择一个模板，或新建一个</p>
              <div className="flex items-center gap-2">
                <Button variant="secondary" size="sm" onClick={() => setAiOpen(true)}>
                  <Sparkles className="w-3.5 h-3.5" /> 让 AI 起草
                </Button>
                <Button variant="primary" size="sm" onClick={() => { setEditing(null); setEditorOpen(true); }}>
                  <Plus className="w-3.5 h-3.5" /> 新建模板
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>

      <EmailTemplateEditorModal
        open={editorOpen}
        onClose={() => setEditorOpen(false)}
        categories={categories}
        editing={editing}
        onSaved={onSaved}
      />

      <EmailAiDrawer
        open={aiOpen}
        onClose={() => setAiOpen(false)}
        initialMode={selected ? 'polish' : 'draft'}
        initialContent={selected ? editBody : ''}
        baseTemplate={selected}
        onApply={selected ? (t) => setEditBody(t) : undefined}
      />

      <EmailHelpDrawer open={helpOpen} onClose={() => setHelpOpen(false)} />
    </div>
  );
}

function EmailTemplateDetail({
  tpl,
  subject,
  body,
  onSubjectChange,
  onBodyChange,
  catLabel,
  copiedKey,
  onCopy,
  onEdit,
  onDuplicate,
  onDelete,
  onPolish,
}: {
  tpl: EmailTemplate;
  subject: string;
  body: string;
  onSubjectChange: (v: string) => void;
  onBodyChange: (v: string) => void;
  catLabel: (k: string) => string;
  copiedKey: string | null;
  onCopy: (text: string, key: string, tpl: EmailTemplate) => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onPolish: () => void;
}) {
  const fullEmail = composeEmail(tpl, subject, body);

  return (
    <div className="p-5 space-y-4 max-md:px-1 max-md:pt-0 max-md:pb-6 max-md:[overflow-wrap:anywhere] max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11">
      {/* 标题行 + 操作 */}
      <div className="flex items-start gap-3 max-md:flex-col">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-lg font-semibold text-token-primary">{tpl.title}</h2>
            <span className="text-[11px] px-1.5 py-0.5 rounded bg-sky-500/10 text-[color:var(--accent-fg-blue)]">{catLabel(tpl.category)}</span>
            {tpl.isSystem && <span className="text-[10px] px-1.5 py-0.5 rounded bg-token-nested text-token-secondary">系统预置</span>}
          </div>
          {tpl.scenario && <p className="mt-1 text-xs text-token-secondary">{tpl.scenario}</p>}
          {tpl.createdByName && (
            <p className="mt-1 text-[11px] text-token-muted-faint inline-flex items-center gap-1">
              <User className="w-3 h-3" /> {tpl.createdByName}
            </p>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {tpl.isSystem ? (
            <Button variant="secondary" size="sm" onClick={onDuplicate}>
              <Files className="w-3.5 h-3.5" /> 另存为
            </Button>
          ) : (
            <>
              <Button variant="secondary" size="sm" onClick={onEdit}>
                <Pencil className="w-3.5 h-3.5" /> 编辑
              </Button>
              <Button variant="secondary" size="sm" onClick={onDuplicate} aria-label="另存为">
                <Files className="w-3.5 h-3.5" />
              </Button>
              <button type="button" onClick={onDelete} aria-label="删除模板" className="h-[28px] px-2 rounded-md text-token-muted hover:text-red-300 hover-bg-soft inline-flex items-center">
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </>
          )}
        </div>
      </div>

      {/* 收件人 / 抄送 */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <RecipientsBlock title="发送对象" list={tpl.toRecipients} />
        <RecipientsBlock title="抄送对象" list={tpl.ccRecipients} />
      </div>

      {/* 可编辑邮件内容：直接改，改完复制。主题 + 正文两个可编辑框 */}
      <div className="rounded-xl border border-token-subtle bg-token-nested overflow-hidden max-md:rounded-none max-md:border-0 max-md:bg-transparent">
        <div className="px-3 py-2 border-b border-token-subtle flex items-center justify-between gap-2 max-md:flex-col max-md:items-start max-md:px-0 max-md:border-0">
          <span className="text-[11px] text-token-muted max-md:text-sm max-md:font-semibold max-md:text-token-primary">邮件内容（可直接修改后复制）</span>
          <div className="flex items-center gap-1.5">
            <CopyBtn label="复制主题" active={copiedKey === 'subject'} onClick={() => onCopy(subject, 'subject', tpl)} />
            <CopyBtn label="复制正文" active={copiedKey === 'body'} onClick={() => onCopy(body, 'body', tpl)} />
          </div>
        </div>
        <div className="px-3 py-3 space-y-3 max-md:px-0 max-md:pt-0 max-md:[&_label]:text-sm max-md:[&_input]:min-h-11 max-md:[&_input]:text-base max-md:[&_textarea]:text-base max-md:[&_textarea]:max-h-[40dvh]">
          <div>
            <label className="block text-[11px] text-token-muted mb-1">主题</label>
            <input
              value={subject}
              onChange={(e) => onSubjectChange(e.target.value)}
              placeholder="邮件主题"
              className="w-full h-9 rounded-lg border border-token-subtle bg-token-nested px-3 text-sm text-token-primary placeholder-token-muted outline-none focus:border-sky-400/40"
            />
          </div>
          <div>
            <label className="block text-[11px] text-token-muted mb-1">正文</label>
            <textarea
              value={body}
              onChange={(e) => onBodyChange(e.target.value)}
              placeholder="邮件正文，可直接修改"
              rows={16}
              className="w-full rounded-lg border border-token-subtle bg-token-nested px-3 py-2 text-sm text-token-primary placeholder-token-muted outline-none focus:border-sky-400/40 resize-y leading-relaxed"
            />
          </div>
        </div>
      </div>

      {/* 主操作 */}
      <div className="flex items-center gap-2 flex-wrap">
        <Button variant="primary" size="sm" onClick={() => onCopy(fullEmail, 'full', tpl)}>
          {copiedKey === 'full' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />} 一键复制整封邮件
        </Button>
        <Button variant="secondary" size="sm" onClick={onPolish}>
          <Sparkles className="w-3.5 h-3.5" /> AI 润色正文
        </Button>
      </div>
    </div>
  );
}

function RecipientsBlock({ title, list }: { title: string; list: EmailTemplate['toRecipients'] }) {
  return (
    <div className="rounded-lg border border-token-subtle bg-token-nested px-3 py-2">
      <div className="text-[11px] text-token-muted mb-1">{title}</div>
      {list.length === 0 ? (
        <div className="text-xs text-token-muted-faint">无</div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {list.map((r, i) => (
            <span key={i} className="text-xs px-2 py-0.5 rounded-full bg-token-nested text-token-primary border border-token-subtle" title={r.email || r.note || ''}>
              {r.name}
              {r.note ? <span className="text-token-muted">（{r.note}）</span> : null}
            </span>
          ))}
        </div>
      )}
      <div className="sr-only">{formatRecipients(list)}</div>
    </div>
  );
}

function CopyBtn({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="h-7 px-2 rounded-md text-[11px] text-token-secondary hover-bg-soft inline-flex items-center gap-1 max-md:whitespace-nowrap max-md:text-sm max-md:font-semibold">
      {active ? <Check className="w-3 h-3 text-emerald-300" /> : <Copy className="w-3 h-3" />} {label}
    </button>
  );
}

function EmailHelpDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [open, onClose]);

  if (!open) return null;

  const drawer = (
    <div className="fixed inset-0 z-[100] flex justify-end" style={{ background: 'var(--modal-overlay)' }} onClick={onClose}>
      <aside
        className="h-full border-l border-token-subtle bg-token-card shadow-2xl flex flex-col"
        style={{ width: 'min(92vw, 480px)', maxHeight: '100vh' }}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="shrink-0 px-5 py-4 border-b border-token-subtle flex items-center justify-between gap-3">
          <h2 className="text-base font-semibold text-token-primary">邮件模板智能体使用帮助</h2>
          <button type="button" onClick={onClose} className="p-1.5 rounded-lg hover-bg-soft text-token-secondary">
            <X className="w-4 h-4" />
          </button>
        </header>
        <div className="flex-1 px-5 py-4 space-y-4 text-sm text-token-primary" style={{ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}>
          <section className="rounded-xl border border-token-subtle bg-token-nested p-4">
            <h3 className="text-sm font-medium text-token-primary mb-2">怎么用</h3>
            <ol className="list-decimal list-inside space-y-1.5 text-token-secondary">
              <li>左侧挑一个贴近你场景的模板（系统已内置请假 / 加班 / 汇报 / 通知 / 交接 / 报销）。</li>
              <li>右侧「填写变量」把姓名、日期、事由等填上，成品预览会实时套用。</li>
              <li>点「一键复制整封邮件」，收件人 / 抄送 / 主题 / 正文一起进剪贴板，粘贴到邮件客户端微调即可发送。</li>
              <li>没有合适模板时点「让 AI 起草」，一句话描述场景，AI 流式生成含收发建议的邮件。</li>
              <li>常用的自己写法可「新建」或把系统模板「另存为」后编辑，沉淀成你的专属模板库。</li>
            </ol>
          </section>
          <section className="rounded-xl border border-token-subtle bg-token-nested p-4">
            <h3 className="text-sm font-medium text-token-primary mb-2">占位符</h3>
            <p className="text-token-secondary">正文里 {'{{name}}'} 这类记号就是变量，填写后自动替换；没填的会原样保留，方便你一眼看到还差什么。</p>
          </section>
        </div>
      </aside>
    </div>
  );

  return createPortal(drawer, document.body);
}
