import { AiPending } from '@/components/streaming/AiPending';
import { useFollowAnswer } from '@/components/streaming/useFollowAnswer';
import { AiComposer, AiSubmitButton } from '@/components/design/AiComposer';
import { AiAnswer } from '@/components/streaming/AiAnswer';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  RefreshCw, FileDown, AlertCircle, Upload, BookOpen, X, LayoutList, FileStack,
} from 'lucide-react';
import { connectSse } from '@/lib/useSseStream';
import { CCAS_PRD_STREAM_URL } from '@/services';
import type { CcasMeta } from '@/services';
import { Button } from '@/components/design/Button';
import { toast } from '@/lib/toast';
import { CcasKnowledgePickerDrawer, type SelectedEntrySnapshot } from './CcasKnowledgePickerDrawer';
import {
  CcasPrdReviseChat,
  mergeCcasPrdParts,
  splitCcasPrdMerged,
} from './CcasPrdReviseChat';

interface Props {
  meta: CcasMeta;
}

type Phase = 'idle' | 'A-streaming' | 'A-done' | 'B-streaming' | 'B-done' | 'error';

interface ReferenceInfo {
  requested: number;
  included: number;
  totalChars: number;
  budget: number;
  skipped: string[];
}

/**
 * CCAS PRD 文档生成 Tab
 * 工作流：
 *   1) 选模板 → 填表 → （可选）上传 .md/.txt 或粘贴 → （可选）从知识库勾选参考资料
 *   2) 生成 Part A → 用户确认 → 生成 Part B
 *   3) 底部「改稿助手」多轮追问，在整篇 Markdown 上流式修订
 *   4) 下载完整 markdown
 */
export function CcasPrdTab({ meta }: Props) {
  const [templateKey, setTemplateKey] = useState<string>(meta.templates[0]?.key ?? 'engineering-main');
  const [input, setInput] = useState('');
  const [existingMarkdown, setExistingMarkdown] = useState('');
  const [partA, setPartA] = useState('');
  const [partB, setPartB] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [phaseMsg, setPhaseMsg] = useState('');
  const [model, setModel] = useState<{ name?: string; platform?: string }>({});
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const firstPreview = useRef<HTMLDivElement>(null);
  const secondPreview = useRef<HTMLDivElement>(null);
  useFollowAnswer(firstPreview, 'A');
  useFollowAnswer(secondPreview, 'B');
  useEffect(() => () => abortRef.current?.abort(), []);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // 知识库引用
  const [pickerOpen, setPickerOpen] = useState(false);
  const [referenceSelected, setReferenceSelected] = useState<SelectedEntrySnapshot[]>([]);
  const [referenceInfo, setReferenceInfo] = useState<ReferenceInfo | null>(null);
  const [previewMode, setPreviewMode] = useState<'split' | 'merged'>('split');
  const [reviseChatKey, setReviseChatKey] = useState(0);
  const [reviseBusy, setReviseBusy] = useState(false);
  // 生成中的内容仅供预览。直到本轮收到 done 才提交，两部分原文在断流、停止时保持完整。
  const [revision, setRevision] = useState('');
  const showingPreview = reviseBusy && !!revision;
  const hadPartBRef = useRef(false);

  // 关联模式标签（透传给抽屉做高亮提示）
  const associationModeLabel = (() => {
    // 简单从 input 文本中嗅探，不做强解析；找到第一个匹配的 mode label 即返回
    for (const m of meta.associationModes) {
      if (input.includes(m.label)) return m.label;
    }
    return undefined;
  })();

  // 上传 .md / .txt 文件填到 existingMarkdown
  const onFileUpload = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = ''; // 允许重选同名文件

    const name = file.name.toLowerCase();
    const supported = name.endsWith('.md') || name.endsWith('.markdown') || name.endsWith('.txt');
    if (!supported) {
      toast.error('仅支持 .md / .txt（其他格式可在「知识库」上传后引用）');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      toast.error('文件超过 2MB，建议拆分或在「知识库」上传');
      return;
    }

    try {
      const text = await file.text();
      setExistingMarkdown((prev) => {
        if (prev.trim()) {
          return `${prev}\n\n---\n\n${text}`;
        }
        return text;
      });
      toast.success(`已读入 ${file.name}（${text.length.toLocaleString()} 字符）`);
    } catch (err) {
      toast.error('文件读取失败：' + (err instanceof Error ? err.message : String(err)));
    }
  }, []);

  const streamPart = useCallback(
    async (target: 'A' | 'B') => {
      if (target === 'A' && !input.trim()) {
        toast.error('请填写产品/项目的基本描述');
        return;
      }

      setErrorMsg(null);
      const ac = new AbortController();
      abortRef.current?.abort();
      abortRef.current = ac;

      if (target === 'A') {
        setPartA('');
        setPartB('');
        setModel({});
        setReferenceInfo(null);
      } else {
        setPartB('');
      }
      setPhase(target === 'A' ? 'A-streaming' : 'B-streaming');
      setPhaseMsg('连接中…');

      const referenceEntryIds = referenceSelected
        .filter((s) => s.kind === 'entry' && !!s.entryId)
        .map((s) => s.entryId!);
      const referenceStoreIds = referenceSelected
        .filter((s) => s.kind === 'store')
        .map((s) => s.storeId);
      const body = {
        templateKey,
        phase: target,
        input,
        existingMarkdown: existingMarkdown.trim() || undefined,
        confirmedPartA: target === 'B' ? partA : undefined,
        referenceEntryIds: referenceEntryIds.length > 0 ? referenceEntryIds : undefined,
        referenceStoreIds: referenceStoreIds.length > 0 ? referenceStoreIds : undefined,
      };

      const setText = target === 'A' ? setPartA : setPartB;
      let ended = false;

      const { success, errorMessage } = await connectSse({
        url: CCAS_PRD_STREAM_URL,
        method: 'POST',
        body,
        signal: ac.signal,
        onEvent: (evt) => {
          if (ended || ac.signal.aborted) return;
          const data = evt.data ? safeJson(evt.data) : null;
          if (!data) return;
          switch (evt.event) {
            case 'phase':
              setPhaseMsg(typeof data.message === 'string' ? data.message : '');
              break;
            case 'model':
              setModel({
                name: typeof data.model === 'string' ? data.model : undefined,
                platform: typeof data.platform === 'string' ? data.platform : undefined,
              });
              break;
            case 'reference':
              setReferenceInfo({
                requested: typeof data.requested === 'number' ? data.requested : 0,
                included: typeof data.included === 'number' ? data.included : 0,
                totalChars: typeof data.totalChars === 'number' ? data.totalChars : 0,
                budget: typeof data.budget === 'number' ? data.budget : 24000,
                skipped: Array.isArray(data.skipped) ? (data.skipped as string[]) : [],
              });
              break;
            case 'thinking':
              break;
            case 'typing':
              if (typeof data.text === 'string') {
                setText((prev) => prev + data.text);
              }
              break;
            case 'done':
              ended = true;
              setPhase(target === 'A' ? 'A-done' : 'B-done');
              setPhaseMsg('完成');
              break;
            case 'error':
              ended = true;
              setPhaseMsg('生成中断');
              setPhase(target === 'B' ? 'A-done' : 'error');
              setErrorMsg(typeof data.message === 'string' ? data.message : '生成失败');
              break;
          }
        },
      });

      if (ac.signal.aborted) return;
      abortRef.current = null;
      if (!ended) {
        setPhaseMsg('生成中断');
        setPhase(target === 'B' ? 'A-done' : 'error');
        setErrorMsg(errorMessage || (success ? '未收到完成确认，已保留收到的内容' : '连接失败'));
      }
    },
    [templateKey, input, existingMarkdown, partA, referenceSelected]
  );

  const abort = useCallback(() => {
    abortRef.current?.abort();
    setPhase(previous => previous === 'B-streaming' ? 'A-done' : 'idle');
    setPhaseMsg('已停止');
  }, []);

  const reset = useCallback(() => {
    abortRef.current?.abort();
    setPartA('');
    setPartB('');
    setPhase('idle');
    setPhaseMsg('');
    setErrorMsg(null);
    setModel({});
    setReferenceInfo(null);
    setPreviewMode('split');
    hadPartBRef.current = false;
    setReviseChatKey((k) => k + 1);
  }, []);

  const mergedMarkdown = useMemo(
    () => mergeCcasPrdParts(partA, partB),
    [partA, partB]
  );

  const isStreaming = phase === 'A-streaming' || phase === 'B-streaming';

  const canRevise = !!partA.trim() && !isStreaming && !reviseBusy;

  const handleReviseDocumentChange = useCallback((markdown: string) => {
    setPreviewMode('merged');
    const split = splitCcasPrdMerged(markdown, hadPartBRef.current);
    setPartA(split.partA);
    setPartB(split.partB);
    if (split.partB.trim()) {
      setPhase('B-done');
    } else if (split.partA.trim()) {
      setPhase('A-done');
    }
  }, []);

  const downloadMarkdown = useCallback(() => {
    const merged = mergedMarkdown;
    if (!merged.trim()) {
      toast.error('暂无内容可下载');
      return;
    }
    const blob = new Blob([merged], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ccas-prd-${templateKey}-${Date.now()}.md`;
    a.click();
    URL.revokeObjectURL(url);
  }, [mergedMarkdown, templateKey]);

  // Part B 出现后记住，改稿拆分时按 --- 还原双栏
  if (partB.trim()) {
    hadPartBRef.current = true;
  }

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 auto-rows-max content-start gap-8 overflow-y-auto lg:grid-cols-2 lg:auto-rows-auto lg:content-stretch lg:overflow-hidden">
      {/* 左：表单 + 控制 */}
      <div className="flex flex-col gap-3 pr-1 lg:min-h-0 lg:overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
        <section className="rounded-xl bg-token-nested p-4">
          <h2 className="text-sm font-medium text-token-primary mb-3">1. 选择文档模板</h2>
          <div className="grid grid-cols-1 gap-2">
            {meta.templates.map((t) => (
              <label
                key={t.key}
                className={`block cursor-pointer rounded-md border px-3 py-2 transition ${
                  templateKey === t.key
                    ? 'border-transparent bg-token-card-hover'
                    : 'border-token-subtle bg-token-nested hover-bg-soft'
                }`}
              >
                <input
                  type="radio"
                  name="ccas-template"
                  value={t.key}
                  checked={templateKey === t.key}
                  onChange={() => setTemplateKey(t.key)}
                  className="hidden"
                />
                <div className="text-sm text-token-primary">{t.label}</div>
                <div className="text-xs text-token-secondary mt-0.5">{t.description}</div>
              </label>
            ))}
          </div>
        </section>

        <section className="rounded-xl bg-token-nested p-4">
          <h2 className="text-sm font-medium text-token-primary mb-3">2. 填写产品/项目描述</h2>
          <AiComposer value={input} onChange={setInput} manuscript multilineOnly showLabel label="产品或项目描述"
            placeholder="描述产品、设备和目标。如用工业相机核对瓶箱关联，剔除异常包装。"
            onSubmit={() => streamPart('A')} disabled={isStreaming || reviseBusy || !input.trim()}
            blocked={isStreaming || reviseBusy} busy={phase === 'A-streaming'} onStop={abort}
            sendLabel={partA && phase !== 'A-streaming' ? '重写价值层' : '生成价值层'} stopLabel="停止生成" />
          {phase === 'A-streaming' && <AiPending label={phaseMsg || '正在生成价值层'} />}
        </section>

        <section className="rounded-xl bg-token-nested p-4">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-medium text-token-primary">
              3. 已有 Markdown（可选，AI 会在此基础上补全/优化）
            </h2>
            <Button
              variant="ghost"
              onClick={() => fileInputRef.current?.click()}
              className="!h-7 !px-2 !text-[11px]"
              title="支持 .md / .txt，单文件 ≤ 2MB；其他格式（docx/pdf）请在「知识库」上传后引用"
            >
              <Upload className="w-3 h-3 mr-1" /> 上传 .md/.txt
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".md,.markdown,.txt,text/markdown,text/plain"
              onChange={onFileUpload}
              className="hidden"
            />
          </div>
          <AiComposer value={existingMarkdown} onChange={setExistingMarkdown} manuscript multilineOnly hideSend
            label="已有 Markdown" placeholder="粘贴已有文档，或上传 .md、.txt。将保留关键信息并补全章节。"
            blocked={isStreaming || reviseBusy} onSubmit={() => streamPart('A')} />
          {existingMarkdown && (
            <div className="mt-1 text-[10px] text-token-muted flex items-center justify-between">
              <span>已读入 {existingMarkdown.length.toLocaleString()} 字符</span>
              <button
                type="button"
                onClick={() => setExistingMarkdown('')}
                className="text-token-muted hover-text-primary"
              >
                清空
              </button>
            </div>
          )}
        </section>

        <section className="rounded-xl bg-token-nested p-4">
          <div className="flex items-center justify-between mb-2">
            <h2 className="text-sm font-medium text-token-primary flex items-center gap-1.5">
              <BookOpen className="w-4 h-4 text-token-muted" />
              4. 引用知识库（可选）
            </h2>
            <Button variant="ghost" onClick={() => setPickerOpen(true)} className="!h-7 !px-2 !text-[11px]">
              {referenceSelected.length > 0 ? `已选 ${referenceSelected.length} 个来源 · 编辑` : '选择知识库'}
            </Button>
          </div>
          <p className="text-[11px] text-token-muted mb-2">
            从「左侧导航 → 知识库」中选择整个知识库或单篇资料，AI 生成时会作为事实依据注入。
            多知识库会按模型上下文预算自动裁剪。
          </p>
          {referenceSelected.length > 0 && (
            <div className="flex flex-col gap-1 max-h-[120px] overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
              {referenceSelected.map((s) => (
                <div
                  key={referenceKey(s)}
                  className="flex items-center gap-2 text-[11px] bg-amber-500/8 rounded px-2 py-1"
                >
                  <span className="text-[color:var(--accent-fg-amber)] flex-1 min-w-0 truncate">
                    <span className="opacity-60">{s.storeName}</span>
                    <span className="opacity-40 mx-1">/</span>
                    {s.kind === 'store' ? `整库：${s.title}` : s.title}
                  </span>
                  <span className="text-token-muted shrink-0">~{Math.round(s.approxChars / 1000)}k 字</span>
                  <button
                    type="button"
                    onClick={() => setReferenceSelected((arr) => arr.filter((x) => referenceKey(x) !== referenceKey(s)))}
                    className="text-token-muted hover-text-primary"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
          {referenceInfo && (referenceInfo.requested > 0) && (
            <div className="mt-2 text-[10px] text-token-muted">
              本次生成已实际注入 <span className="text-[color:var(--accent-fg-amber)]">{referenceInfo.included}</span>{' '}
              条文档 · 共 {referenceInfo.totalChars.toLocaleString()} 字符
              {referenceInfo.skipped.length > 0 && (
                <span className="text-orange-300/65 ml-1">（{referenceInfo.skipped.length} 条被跳过）</span>
              )}
            </div>
          )}
        </section>

        <section className="rounded-xl bg-token-nested p-4 flex flex-col gap-2">
          <h2 className="text-sm font-medium text-token-primary">5. 确认价值层后生成设计层</h2>
          <div className="flex flex-wrap items-center gap-2">
            <AiSubmitButton showLabel sendLabel="确认生成设计层" onSubmit={() => streamPart('B')}
              disabled={isStreaming || reviseBusy || phase !== 'A-done' || !partA.trim()}
              busy={phase === 'B-streaming'} onStop={abort} stopLabel="停止生成"
              title={phase !== 'A-done' ? '先完成并确认 Part A' : '继续生成 Part B'} />
            <Button variant="ghost" onClick={reset} className="!h-9 !px-3 !text-xs">
              <RefreshCw className="w-3.5 h-3.5 mr-1" />
              重置
            </Button>
            <Button
              variant="ghost"
              onClick={downloadMarkdown}
              disabled={!partA && !partB}
              className="!h-9 !px-3 !text-xs"
            >
              <FileDown className="w-3.5 h-3.5 mr-1" />
              下载 Markdown
            </Button>
          </div>
          {(phaseMsg || model.name) && (
            <div className="mt-1 text-[11px] text-token-muted flex items-center gap-2">
              {phaseMsg && <span>{phaseMsg}</span>}
              {model.name && (
                <span className="font-mono opacity-70">
                  ● {model.name}
                  {model.platform ? ` · ${model.platform}` : ''}
                </span>
              )}
            </div>
          )}
          {errorMsg && (
            <div className="mt-1 text-xs text-[color:var(--accent-fg-danger)] flex items-center gap-1.5">
              <AlertCircle className="w-3.5 h-3.5" /> {errorMsg}
            </div>
          )}
        </section>
      </div>

      {/* 右：输出 + 改稿 */}
      <div className="flex flex-col gap-3 min-h-0">
        <div className="shrink-0 flex items-center justify-between gap-2 px-0.5">
          <div className="text-[11px] text-token-muted">
            {reviseBusy ? '停止改稿会保留原文' : canRevise ? '可在下方继续改稿' : '生成 Part A 后解锁改稿'}
          </div>
          {partA.trim() && !reviseBusy && (
            <div className="flex rounded-md border border-token-subtle overflow-hidden text-[10px]">
              <button
                type="button"
                onClick={() => setPreviewMode('split')}
                className={`px-2 py-1 inline-flex items-center gap-1 ${
                  previewMode === 'split' ? 'bg-token-card text-token-primary' : 'text-token-secondary hover-bg-soft'
                }`}
              >
                <LayoutList className="w-3 h-3" />
                分章
              </button>
              <button
                type="button"
                onClick={() => setPreviewMode('merged')}
                className={`px-2 py-1 inline-flex items-center gap-1 ${
                  previewMode === 'merged' ? 'bg-token-card text-token-primary' : 'text-token-secondary hover-bg-soft'
                }`}
              >
                <FileStack className="w-3 h-3" />
                整篇
              </button>
            </div>
          )}
        </div>

        {showingPreview || previewMode === 'merged' ? (
          <section className="flex-1 min-h-0 flex flex-col">
            <div className="shrink-0 py-2 flex items-center justify-between">
              <h2 className="text-sm font-medium text-token-primary">{showingPreview ? '改稿预览' : '整篇文档'}</h2>
              <div className="text-[11px] text-token-muted">
                {(showingPreview ? revision : mergedMarkdown).length.toLocaleString()} 字
              </div>
            </div>
            <div
              className="flex-1 px-4 py-3 text-sm text-token-primary min-w-0"
              style={{ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}
            >
              {mergedMarkdown ? <AiAnswer text={showingPreview ? revision : mergedMarkdown} streaming={showingPreview || isStreaming} /> : <span className="text-token-muted">点击左侧生成 Part A 开始</span>}
            </div>
          </section>
        ) : (
          <>
            <section className="flex-1 min-h-0 flex flex-col">
              <div className="shrink-0 py-2 flex items-center justify-between">
                <h2 className="text-sm font-medium text-token-primary">Part A · 价值层</h2>
                <div className="text-[11px] text-token-muted">
                  {phase === 'A-streaming' && '生成中…'}
                  {phase === 'A-done' && '完成'}
                </div>
              </div>
              <div ref={firstPreview}
                className="flex-1 px-4 py-3 text-sm text-token-primary min-w-0"
                style={{ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}
              >
                {partA ? <AiAnswer text={partA} streaming={phase === 'A-streaming'} /> : <span className="text-token-muted">填写描述后，点击「生成价值层」</span>}
              </div>
            </section>
            <section className="flex-1 min-h-0 flex flex-col">
              <div className="shrink-0 py-2 flex items-center justify-between">
                <h2 className="text-sm font-medium text-token-primary">Part B · 设计层 / 全局规范层</h2>
                <div className="text-[11px] text-token-muted">
                  {phase === 'B-streaming' && '生成中…'}
                  {phase === 'B-done' && '完成'}
                </div>
              </div>
              <div ref={secondPreview}
                className="flex-1 px-4 py-3 text-sm text-token-primary min-w-0"
                style={{ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}
              >
                {partB ? <AiAnswer text={partB} streaming={phase === 'B-streaming'} /> : <span className="text-token-muted">Part A 完成并确认后生成</span>}
              </div>
            </section>
          </>
        )}

        <CcasPrdReviseChat
          key={reviseChatKey}
          templateKey={templateKey}
          currentMarkdown={mergedMarkdown}
          originalInput={input}
          referenceSelected={referenceSelected}
          onDocumentChange={handleReviseDocumentChange}
          onPreview={setRevision}
          enabled={!!partA.trim() && !isStreaming}
          onBusyChange={setReviseBusy}
        />
      </div>

      <CcasKnowledgePickerDrawer
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        selectedSnapshot={referenceSelected}
        onConfirm={(arr) => setReferenceSelected(arr)}
        associationModeLabel={associationModeLabel}
      />
    </div>
  );
}

function safeJson(s: string): Record<string, unknown> | null {
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function referenceKey(ref: SelectedEntrySnapshot) {
  return ref.kind === 'store' ? `store:${ref.storeId}` : `entry:${ref.entryId ?? ref.storeId}`;
}
