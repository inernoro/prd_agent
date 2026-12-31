import { useReaderSidebar } from '@/components/context-ask/ReaderSidebar';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { SidebarResizeHandle } from '@/components/ui/SidebarResizeHandle';
import { AiPending } from '@/components/streaming/AiPending';
import { AiAnswer } from '@/components/streaming/AiAnswer';
import { AiComposer } from '@/components/design/AiComposer';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Sparkles, X, Wand2, PenLine, Copy, Check } from 'lucide-react';
import { connectSse } from '@/lib/useSseStream';
import { EMAIL_DRAFT_STREAM_URL, EMAIL_POLISH_STREAM_URL } from '@/services';
import type { EmailTemplate } from '@/services';
import { copyToClipboard } from './emailTemplateUtils';
import { toast } from '@/lib/toast';

type Mode = 'draft' | 'polish';

function safeJson(s: string): Record<string, unknown> | null {
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return null;
  }
}

interface Props {
  open: boolean;
  onClose: () => void;
  /** 初始模式 */
  initialMode?: Mode;
  /** 润色模式的初始内容（当前模板正文渲染结果） */
  initialContent?: string;
  /** 可选：起草时作为写法参考的模板 */
  baseTemplate?: EmailTemplate | null;
  /** 生成结果 "应用" 回调（可空；用于回填到编辑器） */
  onApply?: (text: string) => void;
}

const TONES = ['正式', '简洁', '委婉', '诚恳'];

export function EmailAiDrawer({ open, onClose, initialMode = 'draft', initialContent, baseTemplate, onApply }: Props) {
  const [mode, setMode] = useState<Mode>(initialMode);
  const [scenario, setScenario] = useState('');
  const [tone, setTone] = useState<string>('');
  const [content, setContent] = useState('');
  const [instruction, setInstruction] = useState('');
  const [output, setOutput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [complete, setComplete] = useState(false);
  const [model, setModel] = useState<{ name?: string; platform?: string } | null>(null);
  const [phaseMsg, setPhaseMsg] = useState('');
  const [copied, setCopied] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const { isMobile } = useBreakpoint();
  const sidebar = useReaderSidebar(undefined, 150, 520);

  useEffect(() => {
    if (open) {
      setStreaming(false);
      setComplete(false);
      setMode(initialMode);
      setContent(initialContent ?? '');
      setOutput('');
      setModel(null);
      setPhaseMsg('');
    }
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [open, initialMode, initialContent]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [open, onClose]);

  const stop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStreaming(false);
  }, []);

  const run = useCallback(async () => {
    if (mode === 'draft' && !scenario.trim()) {
      toast.warning('请先描述要写的邮件场景');
      return;
    }
    if (mode === 'polish' && !content.trim()) {
      toast.warning('请先填写要润色的内容');
      return;
    }

    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;

    setStreaming(true);
    setComplete(false);
    setCopied(false);
    setOutput('');
    setModel(null);
    setPhaseMsg('连接中…');

    const url = mode === 'draft' ? EMAIL_DRAFT_STREAM_URL : EMAIL_POLISH_STREAM_URL;
    const body =
      mode === 'draft'
        ? { scenario: scenario.trim(), tone: tone || undefined, baseTemplateId: baseTemplate?.id }
        : { content: content.trim(), instruction: instruction.trim() || undefined };

    const { success, errorMessage } = await connectSse({
      url,
      method: 'POST',
      body,
      signal: ac.signal,
      onEvent: (evt) => {
        if (ac.signal.aborted || abortRef.current !== ac) return;
        const data = evt.data ? safeJson(evt.data) : null;
        if (!data) return;
        switch (evt.event) {
          case 'phase':
            if (typeof data.message === 'string') setPhaseMsg(data.message);
            break;
          case 'model':
            setModel({
              name: typeof data.model === 'string' ? data.model : undefined,
              platform: typeof data.platform === 'string' ? data.platform : undefined,
            });
            break;
          case 'typing':
            if (typeof data.text === 'string') setOutput((prev) => prev + data.text);
            break;
          case 'done':
            setComplete(true);
            setStreaming(false);
            setPhaseMsg('完成');
            break;
          case 'error':
            setStreaming(false);
            setPhaseMsg('');
            toast.error('生成失败', typeof data.message === 'string' ? data.message : undefined);
            break;
        }
      },
    });

    if (ac.signal.aborted || abortRef.current !== ac) return;
    abortRef.current = null;
    setStreaming(false);
    if (!success) {
      toast.error('生成失败', errorMessage);
    }
  }, [mode, scenario, tone, baseTemplate, content, instruction]);

  const doCopy = async () => {
    const ok = await copyToClipboard(output);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
      toast.success('已复制生成结果');
    } else {
      toast.error('复制失败');
    }
  };

  if (!open) return null;

  const drawer = (
    <div className="fixed inset-0 z-[100] flex justify-end" style={{ background: 'var(--modal-overlay)' }} onClick={onClose}>
      <aside
        aria-label="AI 邮件助手"
        className="relative flex h-full min-w-0 max-w-full flex-col bg-token-dialog text-token-primary shadow-2xl"
        style={{ width: isMobile ? '100%' : sidebar.width, maxHeight: '100dvh' }}
        onClick={(e) => e.stopPropagation()}
      >
        {!isMobile && <SidebarResizeHandle {...sidebar} className="reader-resize-handle !-left-2" label="调整邮件助手宽度" />}
        <header className="shrink-0 px-5 py-4 border-b border-token-subtle flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-[color:var(--accent-fg-blue)]" />
            <h2 className="text-base font-semibold text-token-primary">AI 邮件助手</h2>
          </div>
          <button type="button" aria-label="关闭邮件助手" onClick={onClose} className="p-1.5 rounded-lg hover-bg-soft text-token-secondary">
            <X className="w-4 h-4" />
          </button>
        </header>

        {/* 模式切换 */}
        <div className="shrink-0 px-5 pt-4">
          <div className="inline-flex rounded-lg border border-token-subtle bg-token-nested p-0.5">
            <button
              type="button"
              aria-pressed={mode === 'draft'} disabled={streaming}
                onClick={() => { if (mode !== 'draft') { setMode('draft'); setOutput(''); } }}
              className={`h-8 px-3 rounded-md text-xs inline-flex items-center gap-1.5 transition ${
                mode === 'draft' ? 'bg-token-nested text-token-primary font-semibold' : 'text-token-secondary hover-text-primary'
              }`}
            >
              <Wand2 className="w-3.5 h-3.5" /> 一句话起草
            </button>
            <button
              type="button"
              aria-pressed={mode === 'polish'} disabled={streaming}
                onClick={() => { if (mode !== 'polish') { setMode('polish'); setOutput(''); } }}
              className={`h-8 px-3 rounded-md text-xs inline-flex items-center gap-1.5 transition ${
                mode === 'polish' ? 'bg-token-nested text-token-primary font-semibold' : 'text-token-secondary hover-text-primary'
              }`}
            >
              <PenLine className="w-3.5 h-3.5" /> 润色现有内容
            </button>
          </div>
        </div>

        <div
          className="flex-1 px-5 py-4 space-y-4"
          style={{ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}
        >
          {mode === 'draft' ? (
            <>
              <div>
                <label className="block text-xs text-token-secondary mb-1.5">语气偏好（可选）</label>
                <div className="flex flex-wrap gap-1.5">
                  {TONES.map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setTone(tone === t ? '' : t)}
                      className={`h-7 px-2.5 rounded-full text-xs border transition ${
                        tone === t
                          ? 'border-[var(--text-primary)] bg-token-nested text-token-primary font-medium'
                          : 'border-token-subtle bg-token-nested text-token-secondary hover-text-primary'
                      }`}
                    >
                      {t}
                    </button>
                  ))}
                </div>
              </div>
              {baseTemplate && (
                <p className="text-[11px] text-token-muted">
                  将参考模板「{baseTemplate.title}」的写法生成。
                </p>
              )}
            </>
          ) : (
            <>
              <div>
                <label className="block text-xs text-token-secondary mb-1.5">润色指令（可选）</label>
                <input
                  value={instruction}
                  onChange={(e) => setInstruction(e.target.value)}
                  placeholder="例：更简洁 / 更委婉 / 突出紧急"
                  className="w-full h-9 rounded-lg border border-token-subtle bg-token-nested px-3 text-sm text-token-primary placeholder-token-muted outline-none focus:border-indigo-400/40"
                />
              </div>
            </>
          )}

          {/* 输出区 */}
          {(output || streaming) && (
            <div className="min-w-0">
              <div className="px-3 py-2 border-b border-token-subtle flex items-center justify-between gap-2">
                {model?.name ? (
                  <span className="text-[11px] text-token-muted font-mono truncate">
                    ● {model.name}
                    {model.platform ? ` · ${model.platform}` : ''}
                  </span>
                ) : (
                  <span className="text-[11px] text-token-muted">生成结果</span>
                )}
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={doCopy}
                    disabled={!output}
                    className="h-7 px-2 rounded-md text-[11px] text-token-secondary hover-bg-soft inline-flex items-center gap-1 disabled:opacity-40"
                  >
                    {copied ? <Check className="w-3 h-3 text-emerald-300" /> : <Copy className="w-3 h-3" />} 复制
                  </button>
                  {onApply && (
                    <button
                      type="button"
                      onClick={() => {
                        onApply(output);
                        toast.success('已应用到正文');
                      }}
                      disabled={!complete || !output || streaming}
                      className="h-7 px-2 rounded-md text-[11px] text-[color:var(--accent-fg-blue)] hover:bg-indigo-500/15 inline-flex items-center gap-1 disabled:opacity-40"
                    >
                      应用到正文
                    </button>
                  )}
                </div>
              </div>
              {output && !streaming && !complete &&
                <p role="status" className="text-xs text-token-secondary">这封邮件还没写完，已保留收到的内容。</p>}
              {output ? <AiAnswer text={output} streaming={streaming} /> : <AiPending label={phaseMsg || '正在生成邮件'} />}
            </div>
          )}
        </div>
        <div className="shrink-0 px-4 pt-1 pb-[max(1rem,env(safe-area-inset-bottom))]">
          <AiComposer value={mode === 'draft' ? scenario : content}
            onChange={mode === 'draft' ? setScenario : setContent}
            placeholder={mode === 'draft' ? '描述要写给谁、说什么' : '粘贴或填写要润色的正文'}
            onSubmit={run} busy={streaming} onStop={stop} stopLabel="停止接收"
            manuscript={mode === 'polish'} multilineOnly={mode === 'polish'} showLabel sendLabel={mode === 'draft' ? '生成邮件' : '开始润色'}
            disabled={!(mode === 'draft' ? scenario : content).trim()} blocked={streaming} />
        </div>
      </aside>
    </div>
  );

  return createPortal(drawer, document.body);
}
