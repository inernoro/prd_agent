import { useReferenceQa } from '@/components/streaming/useReferenceQa';
import { ReferenceAnswer } from '@/components/streaming/ReferenceAnswer';
import { AiComposer } from '@/components/design/AiComposer';
import { useState } from 'react';
import {
  Globe, BookOpen, Sparkles, MessageSquarePlus,
  X, ChevronUp, ChevronDown,
} from 'lucide-react';
import { CCAS_QA_STREAM_URL } from '@/services';
import type { CcasMeta } from '@/services';
import { Button } from '@/components/design/Button';
import { toast } from '@/lib/toast';
import { CcasKnowledgePickerDrawer, type SelectedEntrySnapshot } from './CcasKnowledgePickerDrawer';

interface Props {
  meta: CcasMeta;
}

const EXAMPLE_PROMPTS = [
  { label: '什么是瓶箱垛关联模式？', q: '什么是瓶箱垛关联模式？请结合知识库中的实际案例说明。' },
  { label: '裹包机如何与赋码工位联动？', q: '裹包机如何与赋码工位联动？需要哪些通信接口？' },
  { label: '产线 NC 剔除如何配置？', q: '产线 NC 剔除如何配置？知识库里有没有标准操作步骤？' },
  { label: '工业相机选型注意事项', q: '工业相机用于产线赋码采集时，选型有哪些注意事项？' },
];

/**
 * CCAS 智能客服 Tab —— 基于知识库的严格 RAG 问答（DeepSeek 风格对话）
 *
 * 核心约束：
 *   - 默认严格 RAG：只能答知识库覆盖到的内容，否则明说"知识库中没有"
 *   - 联网开关：放宽到"知识库优先 + 模型公开知识补充"，UI 上明确标注
 *   - 引用脚注：助手回复下方显示本次回答用到的知识库条目（[N] 与系统提示对应）
 *   - 模型可见性：每条助手回复底下显示 "● 模型 · 平台"
 */
export function CcasQaTab({ meta: _meta }: Props) {
  const [webSearch, setWebSearch] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [referenceSelected, setReferenceSelected] = useState<SelectedEntrySnapshot[]>([]);
  const [showRefList, setShowRefList] = useState(true);
  const storeIds = referenceSelected.filter(s => s.kind === 'store').map(s => s.storeId);
  const entryIds = referenceSelected.flatMap(s => s.kind === 'entry' && s.entryId ? [s.entryId] : []);
  const { turns, model, input, setInput, scrollRef, isStreaming, startNewSession, send, abort } = useReferenceQa({
    sessionPrefix: 'qa', url: CCAS_QA_STREAM_URL,
    scope: {
      referenceEntryIds: entryIds.length ? entryIds : undefined,
      referenceStoreIds: storeIds.length ? storeIds : undefined,
      webSearch,
    },
  });
  const totalRefChars = referenceSelected.reduce((s, x) => s + x.approxChars, 0);

  return (
    <div className="flex-1 min-h-0 min-w-0 flex flex-col">
      {/* 顶部状态栏 */}
      <div className="shrink-0 py-2 flex items-center gap-2 text-xs text-token-secondary">
        <Sparkles className="w-3.5 h-3.5 shrink-0" />
        <span className="truncate text-token-primary">{webSearch ? '知识库与模型知识' : '仅参考知识库'}</span>
        {model?.name && <span className="truncate" title={model.name}>{model.name}{model.platform && ` · ${model.platform}`}</span>}
        <div className="flex-1" />
        <Button
          variant="ghost"
          onClick={startNewSession}
          className="shrink-0 !h-8 !px-2 !text-xs"
          disabled={isStreaming}
        >
          <MessageSquarePlus className="w-3 h-3 mr-1" /> 新对话
        </Button>
      </div>

      {/* 已引用知识库条目折叠面板 */}
      {referenceSelected.length > 0 && (
        <div className="shrink-0 py-2 bg-amber-500/[0.04]">
          <button
            type="button"
            onClick={() => setShowRefList((v) => !v)}
            className="w-full flex items-center justify-between text-[11px] text-[color:var(--accent-fg-amber)]"
          >
            <span className="flex items-center gap-1.5">
              <BookOpen className="w-3.5 h-3.5" />
              已挂载 {referenceSelected.length} 个知识来源 · 约 {totalRefChars.toLocaleString()} 字符
            </span>
            {showRefList ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
          </button>
          {showRefList && (
            <div className="mt-2 flex flex-col gap-1" style={{ maxHeight: 120, overflowY: 'auto', overscrollBehavior: 'contain' }}>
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
                    disabled={isStreaming}
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 消息流 */}
      <div
        ref={scrollRef}
        className="flex-1 min-w-0 px-2 py-4 flex flex-col gap-5"
        style={{ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}
      >
        {turns.length === 0 ? (
          <Welcome
            onPick={(q) => setInput(q)}
            hasReference={referenceSelected.length > 0}
            onPickRef={() => setPickerOpen(true)}
          />
        ) : (
          turns.map(turn => <ReferenceAnswer key={turn.id} turn={turn} />)
        )}
      </div>

      {/* Composer */}
      <div className="ai-conversation-width shrink-0 pt-3">
        <AiComposer value={input} onChange={setInput} placeholder={referenceSelected.length || webSearch ? '输入你的问题' : '选择知识库后提问'}
          onSubmit={() => void send()} disabled={!input.trim()} busy={isStreaming} onStop={abort}
          context={<div className="ai-composer-context">
            <button type="button" className="inline-flex items-center gap-1 min-h-8 px-1 hover:text-token-primary"
              onClick={() => setPickerOpen(true)} disabled={isStreaming}>
              <BookOpen size={15} /> {referenceSelected.length ? `已选 ${referenceSelected.length} 个来源` : '引用知识库'}
            </button>
            <button type="button" className="inline-flex items-center gap-1 min-h-8 px-1 hover:text-token-primary aria-pressed:text-token-primary"
              title="开启后可补充模型公开知识，不实时联网" aria-pressed={webSearch}
              onClick={() => setWebSearch((v) => !v)} disabled={isStreaming}>
              <Globe size={15} /> {webSearch ? '已允许补充' : '补充模型知识'}
            </button>
          </div>}
        />
      </div>
      <CcasKnowledgePickerDrawer
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        selectedSnapshot={referenceSelected}
        onConfirm={(arr) => {
          setReferenceSelected(arr);
          if (arr.length > 0 && referenceSelected.length === 0) {
            toast.success(`已挂载 ${arr.length} 个知识来源`);
          }
        }}
      />
    </div>
  );
}

// ──────────────────────────────────────────────
// 子组件
// ──────────────────────────────────────────────

function Welcome({
  onPick,
  hasReference,
  onPickRef,
}: {
  onPick: (q: string) => void;
  hasReference: boolean;
  onPickRef: () => void;
}) {
  return (
    <div className="flex-1 flex flex-col items-center justify-center text-center max-w-xl mx-auto px-4 py-8">
      <div className="w-12 h-12 rounded-full bg-amber-500/10 flex items-center justify-center mb-4">
        <Sparkles className="w-6 h-6 text-[color:var(--accent-fg-amber)]" />
      </div>
      <h2 className="text-lg font-semibold text-token-primary mb-1.5">CCAS 智能客服</h2>
      <p className="text-sm text-token-secondary mb-1">
        基于<span className="text-[color:var(--accent-fg-amber)]">米多内部知识库</span>回答问题。
      </p>
      <p className="text-[12px] text-token-muted mb-6 leading-relaxed">
        默认只回答知识库覆盖到的内容；若想让 AI 在知识库不足时补充模型公开知识，可开启「补充模型知识」。
      </p>

      {!hasReference && (
        <div className="mb-5 w-full rounded-lg bg-amber-500/8 px-4 py-3 text-[12px] text-[color:var(--accent-fg-amber)]">
          <div className="flex items-center gap-2 mb-1.5">
            <BookOpen className="w-3.5 h-3.5" />
            <span className="font-medium">先选择参考资料</span>
          </div>
          <p className="text-token-secondary">
            从已有资料中选择要参考的内容。
          </p>
          <Button onClick={onPickRef} variant="primary" className="!h-7 !px-3 !text-[11px] mt-2">
            <BookOpen className="w-3 h-3 mr-1" /> 引用知识库
          </Button>
        </div>
      )}

      <div className="w-full grid grid-cols-1 sm:grid-cols-2 gap-2">
        {EXAMPLE_PROMPTS.map((p) => (
          <button
            key={p.label}
            type="button"
            onClick={() => onPick(p.q)}
            className="text-left rounded-xl bg-token-nested hover-bg-soft hover-border-token transition px-3 py-2.5"
          >
            <div className="text-[12px] text-token-primary">{p.label}</div>
            <div className="text-[10px] text-token-muted mt-0.5 truncate">{p.q}</div>
          </button>
        ))}
      </div>
    </div>
  );
}

function referenceKey(ref: SelectedEntrySnapshot) {
  return ref.kind === 'store' ? `store:${ref.storeId}` : `entry:${ref.entryId ?? ref.storeId}`;
}
