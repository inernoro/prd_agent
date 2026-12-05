import { memo, useMemo } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { Sparkle, Zap, Star, CheckCircle2, Pencil, Clock, Lightbulb, AlertTriangle, BrainCircuit } from 'lucide-react';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { parseLiveNodePreview, stableThinkingWindow } from './liveNodePreview';

// ── 节点数据类型 ──
export interface EmergenceNodeData {
  [key: string]: unknown;
  label: string;
  description: string;
  dimension: 1 | 2 | 3;
  nodeType: 'seed' | 'capability' | 'combination' | 'fantasy';
  valueScore: number;
  difficultyScore: number;
  status: 'idea' | 'planned' | 'building' | 'done';
  groundingContent: string;
  bridgeAssumptions: string[];
  missingCapabilities: string[];
  tags: string[];
  onExplore?: () => void;
  onInspire?: () => void;
  onStatusChange?: (newStatus: string) => void;
  /** 占位骨架节点：展示 shimmer 动效，不响应交互 */
  isPlaceholder?: boolean;
  /** 占位序号：用于错开 shimmer 动画起始点 */
  placeholderIndex?: number;
  /** 新节点刚到达的标记：触发入场动画（0.5s 后由画布清除） */
  isJustArrived?: boolean;
  /** 该节点当前正在流式探索中：按钮进入 loading 禁用态,避免重复点击 */
  isExploring?: boolean;
  /**
   * 流式实时文字（仅对第一个占位卡片有效）：
   * 有值时增量解析成「正在生长的节点卡」替换 shimmer（产物即体验，
   * 禁止把原始 JSON token 流裸露给用户）。
   */
  liveText?: string;
  /**
   * LLM 思考过程文字（thinking 事件累积）：
   * JSON 正文还没开始前用它填充等待期，消灭推理模型思考阶段的空白。
   */
  liveThinking?: string;
}

type EmergenceNodeType = NodeProps & { data: EmergenceNodeData };

const tint = (color: string, percent: number) => `color-mix(in srgb, ${color} ${percent}%, transparent)`;
const dimension = (accent: string, Icon: typeof Zap) => ({ accent, accentBg: tint(accent, 10), Icon });
const dimensionConfig: Record<number, ReturnType<typeof dimension>> = {
  1: dimension('var(--accent-fg-blue)', Zap),
  2: dimension('var(--accent-fg-violet)', Sparkle),
  3: dimension('var(--accent-fg-amber)', Star),
};

// 卡片是一张实心的纸，想法的种类只用左上角的小图标区分
const paper: React.CSSProperties = {
  background: 'var(--panel-solid)', borderRadius: 'var(--radius-card)', boxShadow: 'var(--shadow-card)', minWidth: 220, maxWidth: 300,
};

const statusConfig: Record<string, { icon: typeof CheckCircle2; label: string; color: string; bg: string; next: string }> = {
  idea: { icon: Lightbulb, label: '想法', color: 'var(--text-muted)', bg: 'var(--nested-block-bg)', next: 'planned' },
  planned: { icon: Clock, label: '计划中', color: 'var(--accent-fg-blue)', bg: tint('var(--accent-fg-blue)', 10), next: 'building' },
  building: { icon: Pencil, label: '开发中', color: 'var(--accent-fg-amber)', bg: tint('var(--accent-fg-amber)', 10), next: 'done' },
  done: { icon: CheckCircle2, label: '已完成', color: 'var(--accent-fg-success)', bg: tint('var(--accent-fg-success)', 10), next: 'idea' },
};

function StarRating({ score, max = 5 }: { score: number; max?: number }) {
  return (
    <span className="inline-flex gap-px">
      {Array.from({ length: max }, (_, i) => (
        <span key={i} className="text-[11px]" style={{ opacity: i < score ? 1 : 0.2 }}>★</span>
      ))}
    </span>
  );
}

// ── 流式打字光标（跟随最新长出的文字末尾）──
function TypingCursor({ accent }: { accent: string }) {
  return (
    <span
      className="inline-block ml-0.5 align-middle emergence-typing-cursor"
      style={{ width: 4, height: 9, background: accent, borderRadius: 1 }}
    />
  );
}

/**
 * 底部锚定日志窗：流式文字自然追加换行，新行把旧行往上推出固定高度的窗口，
 * 顶部渐隐遮罩。文字永远不重排、只在末尾生长（借鉴 ChatGPT 推理预览 /
 * 终端日志的呈现方式）——替代"每 chunk 重截尾巴"的滑动窗口，
 * 后者会让整段文字反复重新换行，看起来像乱码在折叠收缩。
 */
function StreamTailWindow({ height, fade = 18, children }: {
  height: number; fade?: number; children: React.ReactNode;
}) {
  const mask = `linear-gradient(180deg, transparent 0, #000 ${fade}px)`;
  return (
    <div style={{
      height,
      overflow: 'hidden',
      display: 'flex',
      flexDirection: 'column',
      justifyContent: 'flex-end',
      maskImage: mask,
      WebkitMaskImage: mask,
    }}>
      {children}
    </div>
  );
}

// ── 占位节点（正在生成中）：产物即体验 ──
// 等待期主视觉 = 节点卡本身在生长：思考中 → 标题逐字出现 → 描述逐字出现
// → 评分/标签解析到即显示 → 已完成节点变成勾选 chip。
// 原始 JSON token 流不再裸露给用户（.claude/rules/artifact-is-experience.md）。
// 注: 不接 <StreamingText> 动效 — 曾导致父节点消失（issue #603），此处全部裸文本渲染。
function PlaceholderNode({ data }: EmergenceNodeType) {
  const dim = dimensionConfig[data.dimension] ?? dimensionConfig[1];
  const idx = data.placeholderIndex ?? 0;
  // 错开每个占位卡片的动画，制造"波纹"感
  const delay = `${idx * 0.18}s`;
  const liveText = data.liveText ?? '';
  const liveThinking = (data.liveThinking ?? '').trim();

  // 增量解析 LLM 原文 → 节点卡形状（解析失败自动退化为 shimmer）
  const preview = useMemo(() => parseLiveNodePreview(liveText), [liveText]);
  // 只在首个占位卡片（index = 0）上显示实时内容，其余继续 shimmer
  const showLive = idx === 0 && preview.hasAny;
  const showThinking = idx === 0 && !preview.hasAny && Boolean(liveThinking);

  const draft = preview.draft;
  const doneCount = preview.doneTitles.length;
  // 当前构思序号：草稿存在 = 第 done+1 个；两个对象之间的空档显示"酝酿下一个"
  const headerLabel = showLive
    ? (draft ? `正在构思第 ${doneCount + 1} 个` : doneCount > 0 ? '正在酝酿下一个' : 'AI 正在构思')
    : showThinking ? 'AI 深度思考中' : '';
  const footerLabel = showLive
    ? (doneCount > 0 ? `已构思 ${doneCount} 个，继续生成中…` : '构思成形中…')
    : showThinking ? '思路整理后开始构思…' : '即将涌现…';

  // 光标位置：跟着正在打字的那一段文字走
  const cursorOnTitle = Boolean(draft?.title) && !draft?.titleDone;
  const cursorOnDesc = Boolean(draft?.description) && !draft?.descriptionDone && draft?.titleDone;
  const cursorOnActive = Boolean(draft?.activeField) && !cursorOnTitle && !cursorOnDesc;

  return (
    <div
      className={`${showLive || showThinking ? '' : 'emergence-placeholder '}emergence-node-enter p-3`}
      style={{
        ...paper,
        width: 240,
        animationDelay: delay,
      }}
    >
      <Handle type="target" position={Position.Top}
        style={{ background: dim.accent, width: 8, height: 8, border: 'none', opacity: 0.4 }} />

      {/* 标题行：图标 + 阶段标签 / shimmer */}
      <div className="flex items-center gap-2 mb-2">
        <div className="w-7 h-7 rounded-md flex items-center justify-center flex-shrink-0"
          style={{ background: dim.accentBg }}>
          {showThinking
            ? <BrainCircuit size={13} className="emergence-pulse" style={{ color: dim.accent, opacity: 0.9 }} />
            : <dim.Icon size={13} style={{ color: dim.accent, opacity: showLive ? 0.9 : 0.5 }} />}
        </div>
        <div className="flex-1 min-w-0">
          {headerLabel ? (
            <div className="text-[11px] tracking-wider" style={{ color: dim.accent, opacity: 0.85 }}>
              {headerLabel}
            </div>
          ) : (
            <div className="shimmer-line" style={{ height: 10, width: '70%', borderRadius: 'var(--radius-tag)', animationDelay: delay }} />
          )}
        </div>
      </div>

      {showLive ? (
        <div className="mb-2">
          {/* 正在生长的节点卡：标题 → 描述 → 评分 → 标签 → 次要长字段 */}
          {draft?.title ? (
            <div className="text-[14px] font-semibold mb-1 emergence-live-text"
              style={{
                color: 'var(--text-primary)', wordBreak: 'break-word',
                display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
              }}>
              {draft.title}
              {cursorOnTitle && <TypingCursor accent={dim.accent} />}
            </div>
          ) : draft ? (
            <div className="shimmer-line mb-1.5" style={{ height: 12, width: '65%', borderRadius: 'var(--radius-tag)' }} />
          ) : null}

          {draft?.description ? (
            <p className="text-[12px] leading-[1.5] mb-1.5 emergence-live-text"
              style={{
                color: 'var(--text-muted)', wordBreak: 'break-word',
                display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden',
              }}>
              {draft.description}
              {cursorOnDesc && <TypingCursor accent={dim.accent} />}
            </p>
          ) : draft?.titleDone ? (
            <div className="shimmer-line mb-1.5" style={{ height: 8, width: '90%', borderRadius: 'var(--radius-tag)' }} />
          ) : null}

          {(draft?.valueScore !== undefined || draft?.difficultyScore !== undefined) && (
            <div className="flex items-center gap-3 text-[12px] mb-1.5 emergence-live-text"
              style={{ color: 'var(--text-muted)' }}>
              {draft?.valueScore !== undefined && <span>价值 <StarRating score={draft.valueScore} /></span>}
              {draft?.difficultyScore !== undefined && <span>难度 <StarRating score={draft.difficultyScore} /></span>}
            </div>
          )}

          {draft && draft.tags.length > 0 && (
            <div className="flex gap-1 flex-wrap mb-1.5" style={{ maxHeight: 40, overflow: 'hidden' }}>
              {draft.tags.slice(0, 3).map((tag) => (
                <span key={tag} className="surface-row text-[11px] px-1.5 py-0.5 rounded emergence-live-text">
                  {tag}
                </span>
              ))}
            </div>
          )}

          {draft?.activeField && (
            <div className="mb-1.5">
              <StreamTailWindow height={30} fade={10}>
                <p className="text-[11px] leading-[1.5] emergence-live-text"
                  style={{ color: 'var(--text-muted)', opacity: 0.75, wordBreak: 'break-word' }}>
                  <span style={{ color: dim.accent, opacity: 0.9 }}>{draft.activeField.label} </span>
                  {draft.activeField.text}
                  {cursorOnActive && <TypingCursor accent={dim.accent} />}
                </p>
              </StreamTailWindow>
            </div>
          )}

          {/* 已完成的构思：勾选 chip 让进度可感知 */}
          {doneCount > 0 && (
            <div className="flex gap-1 flex-wrap pt-1.5 mt-0.5" style={{ maxHeight: 44, overflow: 'hidden' }}>
              {preview.doneTitles.map((t) => (
                <span key={t} className="inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded emergence-live-text"
                  style={{
                    background: tint('var(--accent-fg-success)', 10),
                    color: 'var(--accent-fg-success)',
                    maxWidth: '100%',
                  }}>
                  <CheckCircle2 size={9} className="flex-shrink-0" />
                  <span className="truncate" style={{ maxWidth: 92 }}>{t}</span>
                </span>
              ))}
            </div>
          )}
        </div>
      ) : showThinking ? (
        /* 思考期：JSON 正文还没开始，用底部锚定日志窗展示思考流填充等待
           （次要信息弱化展示；文字只追加不重排，旧行整行滚出顶部渐隐） */
        <div className="mb-2">
          <StreamTailWindow height={64}>
            <div className="emergence-live-text"
              style={{
                fontSize: 10,
                lineHeight: 1.6,
                fontStyle: 'italic',
                color: 'var(--text-muted)',
                opacity: 0.8,
                wordBreak: 'break-word',
                whiteSpace: 'pre-wrap',
              }}>
              {stableThinkingWindow(liveThinking)}
              <TypingCursor accent={dim.accent} />
            </div>
          </StreamTailWindow>
        </div>
      ) : (
        <>
          <div className="space-y-1.5 mb-2">
            <div className="shimmer-line" style={{ height: 8, width: '95%', borderRadius: 'var(--radius-tag)', animationDelay: delay }} />
            <div className="shimmer-line" style={{ height: 8, width: '60%', borderRadius: 'var(--radius-tag)', animationDelay: `calc(${delay} + 0.08s)` }} />
          </div>
          <div className="flex items-center gap-2 mb-2">
            <div className="shimmer-line" style={{ height: 8, width: 60, borderRadius: 'var(--radius-tag)', animationDelay: delay }} />
            <div className="shimmer-line" style={{ height: 8, width: 60, borderRadius: 'var(--radius-tag)', animationDelay: `calc(${delay} + 0.1s)` }} />
          </div>
        </>
      )}

      {/* 底部进度文案（随生成进度变化，不再是静止占位文案） */}
      <div className="pt-2 flex items-center justify-center gap-1.5">
        <Sparkle size={11} className="emergence-twinkle" style={{ color: dim.accent, animationDelay: delay }} />
        <span className="text-[11px] emergence-pulse" style={{ color: 'var(--text-muted)', animationDelay: delay }}>
          {footerLabel}
        </span>
      </div>

      <Handle type="source" position={Position.Bottom}
        style={{ background: dim.accent, width: 8, height: 8, border: 'none', opacity: 0.4 }} />
    </div>
  );
}

function EmergenceNodeInner(props: EmergenceNodeType) {
  const { data, selected } = props;

  const dim = dimensionConfig[data.dimension] ?? dimensionConfig[1];
  const sc = statusConfig[data.status] ?? statusConfig.idea;
  const isSeed = data.nodeType === 'seed';

  const cardStyle: React.CSSProperties = selected ? { ...paper, boxShadow: '0 0 0 2px var(--accent-primary)' } : paper;

  if (data.isPlaceholder) return <PlaceholderNode {...props} />;

  return (
    <div
      style={cardStyle}
      className={`p-3 ${data.isJustArrived ? 'emergence-node-enter' : ''}`}
    >
      {/* 入口 Handle */}
      {!isSeed && (
        <Handle type="target" position={Position.Top}
          style={{ background: dim.accent, width: 8, height: 8, border: 'none' }} />
      )}

      {/* 标题行 */}
      <div className="flex items-center gap-2 mb-2">
        <div className="w-7 h-7 rounded-md flex items-center justify-center flex-shrink-0"
          style={{ background: dim.accentBg }}>
          <dim.Icon size={13} style={{ color: dim.accent }} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
            {data.label}
          </div>
        </div>
        {/* 可点击状态徽章 */}
        <button
          onClick={(e) => { e.stopPropagation(); data.onStatusChange?.(sc.next); }}
          className="flex items-center gap-1 px-1.5 py-0.5 rounded cursor-pointer transition-all duration-200 flex-shrink-0 hover:brightness-125"
          style={{ background: sc.bg }}
          title={`点击切换状态 → ${statusConfig[sc.next]?.label}`}
        >
          <sc.icon size={10} style={{ color: sc.color }} />
          <span className="text-[11px] font-semibold" style={{ color: sc.color }}>{sc.label}</span>
        </button>
      </div>

      {/* 描述 */}
      <p className="text-[12px] leading-[1.5] mb-2"
        style={{ color: 'var(--text-muted)', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
        {data.description}
      </p>

      {/* 评分行 */}
      <div className="flex items-center gap-3 text-[12px] mb-2" style={{ color: 'var(--text-muted)' }}>
        <span>价值 <StarRating score={data.valueScore} /></span>
        <span>难度 <StarRating score={data.difficultyScore} /></span>
      </div>

      {/* 假设条件（二维/三维） */}
      {data.bridgeAssumptions?.length > 0 && (
        <p className="text-[11px] italic mb-2" style={{ color: 'var(--text-muted)', opacity: 0.7 }}>
          假设：{data.bridgeAssumptions.slice(0, 2).join('；')}
        </p>
      )}

      {/* 缺失能力警告 */}
      {data.missingCapabilities?.length > 0 && (
        <div className="mb-2 p-1.5 rounded"
          style={{ background: tint('var(--accent-fg-amber)', 8) }}>
          <div className="flex items-start gap-1.5">
            <AlertTriangle size={10} className="mt-0.5 flex-shrink-0" style={{ color: 'var(--accent-fg-amber)' }} />
            <div>
              <p className="text-[11px] font-semibold mb-0.5" style={{ color: 'var(--accent-fg-amber)' }}>需外部支持</p>
              {data.missingCapabilities.slice(0, 2).map((mc, i) => (
                <p key={i} className="text-[11px] leading-[1.4]" style={{ color: 'var(--text-muted)' }}>{mc}</p>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 标签 */}
      {data.tags?.length > 0 && (
        <div className="flex gap-1 flex-wrap mb-2">
          {data.tags.slice(0, 3).map((tag) => (
            <span key={tag} className="surface-row text-[11px] px-1.5 py-0.5 rounded">
              {tag}
            </span>
          ))}
        </div>
      )}

      {/* 操作按钮：左=增加灵感（带提示词） 右=探索（不带提示词） */}
      {(data.onExplore || data.onInspire) && (
        <div className="pt-2 flex items-stretch gap-1.5">
          {data.onInspire && (
            <button
              onClick={(e) => { e.stopPropagation(); if (!data.isExploring) data.onInspire?.(); }}
              disabled={data.isExploring}
              className="flex-1 h-7 rounded-md text-[12px] font-semibold flex items-center justify-center gap-1.5 transition-all duration-150 hover:brightness-125 active:scale-[0.97] disabled:active:scale-100"
              style={{
                background: 'var(--nested-block-bg)',
                color: 'var(--text-secondary)',
                opacity: data.isExploring ? 0.4 : 1,
                cursor: data.isExploring ? 'not-allowed' : 'pointer',
              }}
              title={data.isExploring ? '该节点正在探索中…' : '写一句想法，让 AI 按你的方向探索'}
            >
              <Lightbulb size={11} /> 增加灵感
            </button>
          )}
          {data.onExplore && (
            <button
              data-tour-id="emergence-explore-btn"
              onClick={(e) => { e.stopPropagation(); if (!data.isExploring) data.onExplore?.(); }}
              disabled={data.isExploring}
              className="flex-1 h-7 rounded-md text-[12px] font-semibold flex items-center justify-center gap-1.5 transition-all duration-150 hover:brightness-125 active:scale-[0.97] disabled:active:scale-100"
              style={{
                background: 'var(--nested-block-bg)',
                color: 'var(--text-primary)',
                cursor: data.isExploring ? 'progress' : 'pointer',
              }}
              title={data.isExploring ? '该节点正在流式探索中…' : '直接探索，AI 自由发散子能力'}
            >
              {data.isExploring ? (
                <>
                  <MapSpinner size={11} color={dim.accent} /> 探索中…
                </>
              ) : (
                <>
                  <Star size={11} /> 探索
                </>
              )}
            </button>
          )}
        </div>
      )}

      {/* 出口 Handle */}
      <Handle type="source" position={Position.Bottom}
        style={{ background: dim.accent, width: 8, height: 8, border: 'none' }} />
    </div>
  );
}

export const EmergenceFlowNode = memo(EmergenceNodeInner);
