import type { EditOptions } from '../../context-ask/MicroReplace';
import { hasQuestion, matchesQuestion } from './askTypes';
import { useRef, useCallback, useEffect, useState } from 'react';
import { Globe2, X } from 'lucide-react';
import { AskHeading } from '../../context-ask/AskHeading';
import { ASK_REFUSAL_REGISTRY, resolveAskRefusal } from './askRefusal';
import { ReaderLibrary, ReaderCheckTool } from '../../context-ask/ReaderChecks';
import { ContextAsk } from '../../context-ask/ContextAsk';
import { AskExportMenu } from './AskExportMenu';
import { AskResizeHandle, useAskWidth } from './AskResizeHandle';
import { clampAskWidth } from './askDockGeometry';
import { hasEffectivePermission } from '@/lib/permissionAccess';
import { useAuthStore } from '@/stores/authStore';
import { ASK_MAX_QUESTION_LENGTH, type ReadingSkill, type AskSource } from './askTypes';
import { useAskQuota } from './useAskQuota';
import { useAskStream } from './useAskStream';

interface Props {
  source: AskSource;
  actions?: React.ReactNode;
  edit?: EditOptions;
  canEditSite?: boolean;
  /** 面板标题，通常是站点名 */
  title: string;
  welcome?: string | null;
  /** 服务端已算好的开场问题，前端直接渲染，不再自己合并 */
  openingQuestions: string[];
  /** 未登录访客能不能问；false 时空状态引导登录 */
  allowAnonymous: boolean;
  onClose: () => void;
  /** 移动端全屏 sheet，桌面端右侧抽屉 */
  isMobile: boolean;
  /**
   * 嵌入模式：面板由父容器（预览弹窗的右侧 aside）定位与开合，
   * 自己不再 fixed 定位、不出关闭按钮。
   */
  embedded?: boolean;
  /**
   * 收起时用 display:none 藏起来，而不是让父组件卸载本组件。
   *
   * 卸载会一并销毁 useAskStream 里的 messages 与 sessionId：重新打开就是一段空对话，
   * 而且如果是在回答流式输出中途关掉的，那次 fetch 没有卸载清理、会继续跑到底——
   * 钱花了、答案却没人看见。所以「关闭」只是藏起来。
   */
  hidden?: boolean;
}

/**
 * 提问面板本体。用抽屉而不是气泡：气泡会盖住 PPT 类托管页右下角的翻页控件，
 * 而托管内容里 reveal.js 幻灯片恰恰是最常见的形态之一。
 */
export default function AskPanel({
  source, title, welcome, openingQuestions, allowAnonymous, onClose, isMobile, embedded, hidden, actions, edit, canEditSite,
}: Props) {
  const canWrite = useAuthStore(s => hasEffectivePermission(s.permissions, 'web-pages.write', s.isRoot));
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const { messages, status, phaseMessage, elapsedSeconds, model, gateError, isBusy, ask, retry, cancel, rate } = useAskStream(source);
  const [chatWidth, setChatWidth] = useAskWidth();
  const [viewportWidth, setViewportWidth] = useState(window.innerWidth);
  useEffect(() => {
    const resize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);

  const userId = useAuthStore(s => s.user?.userId);
  const [draft, setDraft] = useState('');
  const pendingDraft = useRef<string>();
  const [skill, setSkill] = useState<ReadingSkill>();
  const token = source.mode === 'share' ? source.token : null;
  useEffect(() => { pendingDraft.current = undefined; setSkill(undefined); setDraft(''); }, [source.siteId, token, isAuthenticated, userId]);

  useEffect(() => {
    const pending = pendingDraft.current;
    if (status === 'error' && pending) setDraft(current => current || pending);
    if (status === 'done' || status === 'error' || status === 'idle') pendingDraft.current = undefined;
  }, [status]);

  useEffect(() => {
    if (!hidden || edit?.openRequest || isBusy || draft || !skill || status !== 'done') return;
    const previous = messages.at(-2);
    if (previous?.skill?.id === skill.id && previous.skill.kind === skill.kind) setSkill(undefined);
  }, [hidden, edit?.openRequest, isBusy, draft, skill, messages, status]);

  // 几种「问不了」各有各的下一步，判定收在 resolveAskRefusal 里（有守卫）
  const refusal = resolveAskRefusal({ isAuthenticated, allowAnonymous, gateErrorCode: gateError?.code });
  // 被拒时输入区一并禁用：留一个能打字却发不出去的输入框，只会让人白写一段
  const blocked = refusal !== null;

  // 剩余额度。面板收起时不拉——藏起来的面板照样发请求是白烧一次。
  // 同 AskDock：把额度窗口到期时间传下去，到点自动重拉，别让面板在窗口过后还锁着
  const { quota, refresh: refreshQuota } = useAskQuota(source, !hidden, gateError?.retryAfterMs ?? null);
  // 每问完一次（成功或失败）都重算：失败里含「读不到正文」那档，后端会把额度退回来，
  // 只在成功时减一会让用户看到一个偏小的数，而他并没有被扣。
  useEffect(() => {
    if (status === 'done' || status === 'error') void refreshQuota();
  }, [status, refreshQuota]);

  const submit = useCallback(
    (text: string) => {
      const q = text.trim();
      if (!hasQuestion(q, skill) || isBusy || blocked) return;
      pendingDraft.current = draft === text ? draft : undefined;
      setDraft(current => current === text ? '' : current);
      // 未编辑就重发时恢复原回合，不再追加一条相同的问题。
      if (messages.at(-1)?.stopped && matchesQuestion(messages.at(-2), q, skill)) {
        void retry();
      } else if (skill) void ask(q, undefined, skill);
      else void ask(q);
    },
    [ask, isBusy, blocked, skill, draft, messages, retry],
  );

  const author = source.mode === 'site' && canEditSite && canWrite && isAuthenticated;
  return (
    <ReaderLibrary source={author ? { kind: 'web', id: source.siteId } : undefined}>
    <div className="reader-ask-paper"
      style={{
        display: hidden ? 'none' : 'flex',
        flexDirection: 'column',
        // 手机选区保留正文，其余状态使用不透字的纸面。
        background: 'var(--ask-edit-background, var(--reader-paper))',
        color: 'var(--text-primary)',
        // 嵌入模式由父容器定位；浮层模式自己 fixed（移动端全屏、桌面端右侧抽屉）
        ...(embedded
          ? { position: 'relative', flex: 1, minHeight: 0, width: '100%' }
          : {
              position: 'fixed',
              zIndex: 60,
              ...(isMobile
                ? { inset: 0 }
                : {
                    top: 0,
                    right: 0,
                    bottom: 0,
                    width: clampAskWidth(chatWidth, viewportWidth),
                    boxShadow: 'var(--paper-lift-3)',
                  }),
            }),
      }}
      aria-hidden={hidden || undefined}
      role="dialog"
      aria-label="向我提问"
    >
      {!embedded && !isMobile && <AskResizeHandle width={clampAskWidth(chatWidth, viewportWidth)} viewportWidth={viewportWidth} onWidth={setChatWidth} onReset={() => setChatWidth()} />}
      {/* 顶栏：模型名必须可见（ai-model-visibility 规则第 1 条） */}
      <AskHeading source="当前网页" icon={<Globe2 size={15} className="shrink-0 text-token-secondary" />} subtitle={model ? [model.model, model.platform].filter(Boolean).join(' · ') : title}>
        {/* 还剩几次。放顶栏而不是消息区顶部：消息区会随对话滚走，而「还能问几次」
            恰恰是问到第三条时最需要看见的。读不到就整块不渲染——宁可不说，
            也不给一个编的数（no-rootless-tree）。 */}
        {quota && (
          <div
            title="两层独立计数：站点每日总量 + 你这一小时的额度"
            style={{
              flexShrink: 0, textAlign: 'right', lineHeight: 1.45,
              fontFamily: 'var(--font-code, ui-monospace, monospace)', fontSize: 11,
              color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums',
            }}
          >
            本页今日剩 {quota.siteRemaining} / {quota.siteLimit}
            <br />
            你这小时剩 {quota.visitorRemaining} / {quota.visitorLimit}
          </div>
        )}
        <ReaderCheckTool />
        {messages.length > 0 && <AskExportMenu title={title} messages={messages} busy={isBusy} />}
        {!embedded && (
          <button
            onClick={onClose}
            aria-label="关闭"
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              width: 30, height: 30, borderRadius: 'var(--radius-item)', border: 'none',
              background: 'transparent', color: 'var(--text-muted)', cursor: 'pointer', flexShrink: 0,
            }}
          >
            <X size={16} />
          </button>
        )}
      </AskHeading>

      {/* 消息区由 AskThread 承担（浮层坞与嵌入面板共用同一份渲染）。
          minHeight:0 在它内部——flex 子元素默认 min-height 是 auto，内容一多就不肯收缩，
          overflow 没机会触发，输入区会被顶出面板（frontend-modal.md 第 3 条硬约束）。 */}
      <ContextAsk
        messages={messages}
        onRate={rate}
        welcome={welcome}
        title={title}
        openingQuestions={openingQuestions}
        onPick={submit}
        refusal={refusal}
        // 后端这几档的原话带着真实数字（每小时几次、还剩多久），优先于注册表兜底文案。
        // 但只在错误码确实对应当前这一档时才用——未登录压过服务端错误码那条优先级里，
        // gateError 可能是上一次会话的残留，拿它的文案去配「需要登录」的标题就串了。
        refusalServerMessage={
          resolveAskRefusal({ isAuthenticated, allowAnonymous: true, gateErrorCode: gateError?.code }) === refusal
            ? gateError?.message
            : null
        }
        onLogin={() => {
          // 带 redirect 回到当前这一页：登录完还得让他自己找回来就白做了
          const back = encodeURIComponent(window.location.pathname + window.location.search);
          // 参数名必须是 returnUrl——LoginPage 只认这一个，传别的读不到就回首页。
          // 访客本来是冲着「登录完接着在这一页问」来的，落到首页等于让他自己找回来。
          window.location.href = `/login?returnUrl=${back}`;
        }}
        onRetry={retry}
        isBusy={isBusy}
        phaseMessage={phaseMessage}
        elapsedSeconds={elapsedSeconds}
        onCancel={() => {
          const pending = pendingDraft.current ?? messages.at(-2)?.content;
          if (pending) setDraft(current => current || pending);
          cancel();
        }}
        visible={!hidden}
        draft={draft}
        onDraft={setDraft}
        blocked={blocked}
        maxLength={ASK_MAX_QUESTION_LENGTH}
        placeholder={refusal ? ASK_REFUSAL_REGISTRY[refusal].placeholder : messages.length ? '继续追问' : '就这一页提个问题'}
        skill={skill}
        onSkill={isAuthenticated ? setSkill : undefined}
        actions={actions}
        edit={edit}
        beforeInput={status === 'error' && gateError && !blocked &&
          <div role="alert" className="mb-1 break-words text-xs text-token-error">{gateError.message}</div>}
        hint="回答仅依据本页内容"
      />
    </div>
    </ReaderLibrary>
  );
}
