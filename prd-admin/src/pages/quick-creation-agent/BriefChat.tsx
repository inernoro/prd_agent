import * as Popover from '@radix-ui/react-popover';
import { useEffect, useRef, type ReactNode } from 'react';
import { ArrowRight, Check, Circle, Clapperboard, Play, Sparkles } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { Markdown } from '@/components/markdown/Markdown';
import { StreamingText } from '@/components/streaming';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { AgentTurn, UserTurn } from './Conversation';
import { StyleFrame } from './TemplateFrames';
import { formatClock } from './format';
import type { QcBriefSession, QcTemplate } from './types';

export const BRIEF_STARTERS = ['我想做一个宣传片', '给新同事做个培训短片', '不知道选什么风格'];

export function BriefPill({ session, ready }: { session: QcBriefSession; ready: boolean }) {
  const { fields } = session.brief;
  const required = fields.filter(field => field.required);
  const filled = required.filter(field => field.value).length;
  const progress = required.length ? `${filled}/${required.length}` : null;
  const percent = required.length ? filled * 100 / required.length : ready ? 100 : 0;
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button type="button" data-qc="brief" data-ready={ready} data-filled={filled}
          className="qc-brief-pill" aria-label={`查看创作简报${progress ? `，必填 ${progress}` : ''}${ready ? '，已就绪' : ''}`}>
          <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden>
            <circle cx="10" cy="10" r="7" fill="none" stroke="var(--border-default)" strokeWidth="2.5" />
            <circle cx="10" cy="10" r="7" fill="none" stroke={ready ? 'var(--accent-fg-success)' : 'var(--accent-primary)'}
              strokeWidth="2.5" pathLength={100} strokeDasharray={`${percent} 100`} transform="rotate(-90 10 10)" />
          </svg>
          {progress ? `简报 ${progress}` : ready ? '简报已就绪' : '创作简报'}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content side="top" align="start" sideOffset={8} collisionPadding={12} aria-label="创作简报" data-qc="brief-popover"
          className="qc-menu-surface z-[110] max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-24px)] overflow-y-auto rounded-2xl border border-token-subtle p-4 shadow-lg">
          <h3 className="m-0 text-sm font-semibold">创作简报</h3>
          {!fields.length ? (
            <p className="mb-0 mt-2 text-[13px] text-token-secondary [overflow-wrap:anywhere]">
              {session.brief.summary.join(' · ') || session.brief.title || (ready ? '创作要求已确认' : '等待补充创作要求')}
            </p>
          ) : <dl className="mb-0 mt-3 flex flex-col gap-2.5 text-[13px]" data-qc="brief-line">
            {fields.map(field => (
              <div key={field.key} className="flex items-start gap-2" data-brief-field={field.key} data-filled={!!field.value}>
                <dt className="flex w-20 shrink-0 items-center gap-1.5 text-token-secondary">
                  {field.value ? <Check size={14} className="text-[color:var(--accent-fg-success)]" aria-hidden /> : <Circle size={12} aria-hidden />}
                  {field.label}
                </dt>
                <dd className="m-0 min-w-0 flex-1 [overflow-wrap:anywhere]">
                  {field.value || (field.required ? '待补充' : '可选')}{field.source === 'default' && '（默认）'}
                </dd>
              </div>
            ))}
          </dl>}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export interface BriefPending {
  mode: 'message' | 'script';
  text: string;
  reply: string;
  phase: string;
  model?: string;
  platform?: string;
}

function renderBriefReply(text: string) {
  return (
    <div data-qc="brief-reply" className="space-y-2 text-[14px] leading-6 [overflow-wrap:anywhere] [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5 [&_pre]:whitespace-pre-wrap">
      <Markdown allowedElements={['p', 'br', 'strong', 'em', 'del', 'ul', 'ol', 'li', 'blockquote', 'code', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']} unwrapDisallowed>
        {text}
      </Markdown>
    </div>
  );
}

export function BriefConversation({ session, pending, templates, disabled, ready, onSend, onPick, onGenerate, targetDuration, trialControl, trialOn }: {
  session: QcBriefSession | null;
  pending: BriefPending | null;
  templates: QcTemplate[];
  disabled: boolean;
  ready: boolean;
  targetDuration?: number;
  trialControl?: ReactNode;
  onSend: (text: string) => void;
  onPick: (styleId: string) => void;
  trialOn: boolean;
  onGenerate: (mode: 'skip' | 'confirm') => void;
}) {
  const generateLabel = trialOn ? '先做试看' : '生成视频';
  const end = useRef<HTMLDivElement>(null);
  const hasPending = !!pending;
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest' }); }, [session?.revision, hasPending, ready]);
  const messages = session?.messages ?? [];
  const lastMessage = messages.at(-1);
  return (
    <>
      {messages.map(message => message.role === 'user'
        ? <UserTurn key={message.id}><p className="m-0 whitespace-pre-wrap text-[14px]">{message.text}</p></UserTurn>
        : (
          <AgentTurn key={message.id} status={message.model && [message.model, message.platform].filter(Boolean).join(' · ')}>
            {renderBriefReply(message.text)}
            {message === lastMessage && !pending && !!message.quickReplies?.length && (
              <div className="flex flex-wrap gap-1.5" aria-label="可以直接点的回答">
                {message.quickReplies.map(value => <button key={value} type="button" className="qc-face qc-face-chip relative inline-flex items-center px-3 text-[12.5px] text-token-primary disabled:opacity-50"
                  data-qc="quick-reply" data-value={value} disabled={disabled} onClick={() => onSend(value)}>{value}</button>)}
              </div>
            )}
            {!!message.recommendations?.length && (
              <div className="grid grid-cols-1 gap-2 lg:grid-cols-3" aria-label="推荐的风格">
                {message.recommendations.map((item, index) => {
                  const template = templates.find(style => style.id === item.templateId);
                  if (!template) return null;
                  return (
                    <div key={template.id} className="flex flex-col gap-2 max-sm:flex-row max-sm:gap-3" data-qc="rec-style" data-style={template.id}>
                      <div className={`overflow-hidden rounded-xl max-sm:w-28 max-sm:shrink-0 max-sm:self-start ${session?.styleId === template.id ? 'outline outline-2 outline-[color:var(--accent-primary)]' : 'shadow-[var(--shadow-card-sm)]'}`}><StyleFrame template={{ ...template, frame: undefined }} /></div>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="text-[13px] font-medium">{index + 1}. {template.name}</div>
                        <p className="m-0 text-[12px] leading-5 text-token-secondary">{item.reason}</p>
                        {message === lastMessage && <button type="button" className="-ml-1 inline-flex h-7 items-center gap-1 rounded-md px-1 text-[12.5px] font-medium text-[color:var(--accent-primary)] hover:underline disabled:no-underline max-md:h-11" data-qc="rec-use"
                          disabled={disabled || session?.styleId === template.id} onClick={() => onPick(template.id)}>
                          {session?.styleId === template.id ? <><Check size={13} aria-hidden />已选这个</> : <>用这个风格<ArrowRight size={13} aria-hidden /></>}
                        </button>}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </AgentTurn>
        ))}
      {pending && <>
        {pending.mode === 'message' && <UserTurn><p className="m-0 whitespace-pre-wrap text-[14px]">{pending.text}</p></UserTurn>}
        <AgentTurn status={[pending.model, pending.platform].filter(Boolean).join(' · ')}>
          {pending.reply
            ? <StreamingText text={pending.reply} streaming markdown renderMarkdown={renderBriefReply} />
            : <span className="inline-flex items-center gap-2 text-[13px] text-token-secondary" role="status"><MapSpinner size={14} />{pending.phase}</span>}
        </AgentTurn>
      </>}
      {ready && session?.brief.ready && (
        <AgentTurn>
          {session.script.length ? (
            <section className="qc-card overflow-hidden" data-qc="script-draft">
              <header className="flex items-center gap-2 border-b border-token-subtle px-3 py-2 text-[14px] font-semibold"><Clapperboard size={15} />分镜脚本 · {session.script.length} 幕
                {session.script.some(scene => scene.durationSec != null) && <span className="text-[12px] text-token-muted">
                  合计约 {formatClock(session.script.reduce((sum, scene) => sum + (scene.durationSec ?? 0), 0))}
                  {targetDuration ? ` · 目标约 ${formatClock(targetDuration)}` : ''}
                </span>}
              </header>
              <ol className="m-0 max-h-56 list-none overflow-y-auto overscroll-contain p-0">
                {session.script.map(scene => <li key={scene.index} className="border-b border-token-subtle p-2.5 text-[13px]">
                  <p className="m-0">{scene.index}. {scene.visual}{scene.durationSec != null && <span className="ml-2 text-token-muted">约 {scene.durationSec} 秒</span>}</p>
                  <p className="m-0 mt-0.5 text-token-secondary">旁白 · {scene.narration}</p>
                </li>)}
              </ol>
              {trialControl && <div className="px-2.5 pt-2">{trialControl}</div>}
              <div className="flex flex-wrap items-center gap-2 p-2.5">
                <Button size="sm" variant="secondary" data-qc="script-confirm" className="qc-face qc-face-secondary relative px-3.5" disabled={disabled} onClick={() => onGenerate('confirm')}><Play size={14} aria-hidden />按分镜{generateLabel}</Button>
                <Button size="sm" variant="ghost" data-qc="brief-skip-script" className="max-md:min-h-11" disabled={disabled}
                  onClick={() => onGenerate('skip')}>跳过分镜，{generateLabel}</Button>
                <Button size="sm" variant="ghost" disabled={disabled || targetDuration === 60} onClick={() => onSend('短一点')}>短一点</Button>
                <Button size="sm" variant="ghost" disabled={disabled || targetDuration === 600} onClick={() => onSend('长一点')}>长一点</Button>
              </div>
            </section>
          ) : (
            <section className="qc-card space-y-2 p-3" data-qc="ready-card">
              <div className="flex items-center gap-2 text-[14px] font-semibold"><Sparkles size={15} aria-hidden />准备好了</div>
              <p className="m-0 text-[13px] leading-5 text-token-secondary">{session.brief.summary.join(' · ')}</p>
              {session.kind === 'video' && <Button size="sm" variant="ghost" data-qc="brief-skip-script" className="max-md:min-h-11"
                disabled={disabled} onClick={() => onGenerate('skip')}>跳过分镜，{generateLabel}</Button>}
            </section>
          )}
        </AgentTurn>
      )}
      <div ref={end} aria-hidden />
    </>
  );
}
