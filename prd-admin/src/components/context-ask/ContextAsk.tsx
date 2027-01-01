import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { AtSign, Check, Search, X } from 'lucide-react';
import { AskField } from './AskField';
import { AskViewport } from './AskViewport';
import { MicroReplace, type EditOptions } from './MicroReplace';
import { useAuthStore } from '@/stores/authStore';
import { hasEffectivePermission } from '@/lib/permissionAccess';
import { listMarketplaceSkillsReal } from '@/services/real/marketplaceSkills';
import type { ReprocessAgent } from '@/services/contracts/documentStore';
import { listReprocessAgents } from '@/services/real/documentStore';
import { listToolboxItems } from '@/services/real/aiToolbox';
import { MapSpinner } from '@/components/ui/VideoLoader';
import AskThread from '../web-hosting/ask/AskThread';
import { useImeSubmit } from '@/hooks/useImeSubmit';
import { hasQuestion, matchesQuestion, type ReadingSkill } from '../web-hosting/ask/askTypes';
import './contextAsk.css';

export type SkillOption = ReadingSkill & { detail?: string; origin?: '内置' | '自建' | '海鲜市场' };

type MenuAgent = Pick<ReprocessAgent, 'id' | 'key' | 'label' | 'description' | 'visibility'>;

export function agentSkillOptions(agents: readonly MenuAgent[]): SkillOption[] {
  const options: SkillOption[] = [];
  const builtins = new Set<string>();
  for (const a of agents) {
    // 同一个内置 key 可能有多条初始化记录。沿用按 key 恢复会话的首项，不合并个人技能。
    if (a.visibility === 'system' && a.key?.trim()) {
      if (builtins.has(a.key)) continue;
      builtins.add(a.key);
    }
    options.push({ id: a.id, kind: 'quick', label: a.label, detail: a.description,
      origin: a.visibility === 'system' ? '内置' : '自建' });
  }
  return options;
}

type Props = ComponentProps<typeof AskThread> & {
  /** 预览侧栏收起时仍然挂载。焦点只跟随主动打开，不跟随流式更新。 */
  visible?: boolean;
  cursor?: { start: number; end: number };
  draft: string;
  onDraft: (value: string) => void;
  placeholder: string;
  hint?: ReactNode;
  beforeInput?: ReactNode;
  actions?: ReactNode;
  edit?: EditOptions;
  inputId?: string;
  inputLabel?: string;
  sendLabel?: string;
  inputRef?: RefObject<HTMLTextAreaElement>;
  blocked?: boolean;
  disableSend?: boolean;
  maxLength?: number;
  skill?: ReadingSkill;
  onSkill?: (skill?: ReadingSkill) => void;
  localSkills?: SkillOption[];
  allowMarket?: boolean;
};

/** 阅读问答的公共交互。宿主负责数据源、权限与流式传输，特殊成果物可自行渲染。 */
export function ContextAsk({
  visible = true, cursor, draft, onDraft, placeholder, hint, beforeInput, actions, edit, inputId, inputLabel, sendLabel,
  inputRef, blocked, disableSend, maxLength, skill, onSkill, localSkills, allowMarket = true, onCancel, ...thread
}: Props) {
  const internal = useRef<HTMLTextAreaElement>(null);
  const field = inputRef ?? internal;
  const [trigger, setTrigger] = useState<{ start: number; end: number } | null>(null);
  const [filter, setFilter] = useState('');
  const tools = useRef<HTMLDivElement>(null);
  const disabled = blocked || disableSend || thread.isBusy || !hasQuestion(draft, skill);
  const dismissed = useRef<string>();
  const canEdit = !!edit;
  useLayoutEffect(() => {
    const el = field.current;
    if (!visible || !el || el.disabled) return;
    const opener = document.activeElement;
    const panel = el.closest('[data-drawer], [role="dialog"]');
    if (cursor) el.setSelectionRange(cursor.start, cursor.end);
    if (window.innerWidth < 768 || window.matchMedia?.('(pointer: coarse)').matches) return;
    el.focus({ preventScroll: true });
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected && panel?.contains(document.activeElement)) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [visible, field, cursor, canEdit]);
  const closeSkills = () => {
    if (trigger && trigger.end > trigger.start) dismissed.current = draft.slice(0, trigger.start + 1);
    setTrigger(null);
    field.current?.focus({ preventScroll: true });
  };
  const send = () => {
    if (disabled) return;
    setTrigger(null);
    dismissed.current = undefined;
    thread.onPick(draft);
  };
  const enter = () => {
    if (trigger) {
      const first = tools.current?.querySelector<HTMLButtonElement>('.context-skill-results button');
      if (first) { first.click(); return; }
      // 候选加载期间不把半截命令当成问题。零匹配的普通文本仍可以发送。
      if (!filter || tools.current?.querySelector('.context-skill-results[aria-busy=true]')) return;
    }
    send();
  };
  const open = (start: number, end: number, query: string) => {
    dismissed.current = undefined;
    setTrigger({ start, end });
    setFilter(query);
  };
  // 自动回填的失败请求属于原技能。切换后暂存，切回来才复原，用户手写或编辑过的附言始终跟随输入框。
  const parked = useRef<{ turn: string; text: string }>();
  const typed = useRef<string>();
  const choose = (item?: ReadingSkill) => {
    let position = trigger && trigger.end > trigger.start ? trigger.start : field.current?.selectionStart;
    const last = thread.messages.at(-1), question = thread.messages.at(-2);
    let next = item && trigger && trigger.end > trigger.start
      ? draft.slice(0, trigger.start) + draft.slice(trigger.end) : draft;
    if (item && last?.role === 'assistant' && (last.error || last.stopped) && question?.skill) {
      if (next.trim() && typed.current !== last.id && matchesQuestion(question, next, skill)
        && (skill?.kind !== item.kind || skill.id !== item.id)) {
        parked.current = { turn: last.id, text: next };
        next = '';
      } else if (!next.trim() && parked.current?.turn === last.id && matchesQuestion(question, parked.current.text, item)) {
        next = parked.current.text;
        parked.current = undefined;
        position = next.length;
      }
    }
    if (next !== draft) onDraft(next);
    onSkill?.(item && { id: item.id, kind: item.kind, label: item.label });
    setTrigger(null);
    requestAnimationFrame(() => {
      const el = field.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      if (position != null) el.setSelectionRange(position, position);
    });
  };

  const toggleSkills = () => trigger ? closeSkills() : open(0, 0, '');
  const input = (toggle?: ReactNode, notice?: ReactNode) => (
    <div ref={tools} className="context-ask-input" onSelect={e => {
      const el = field.current;
      if (cursor && el && e.target === el) { cursor.start = el.selectionStart; cursor.end = el.selectionEnd; }
    }} onKeyDown={e => {
      if (e.key === 'Escape' && trigger && !e.nativeEvent.isComposing) { e.stopPropagation(); closeSkills(); }
    }}>
      {notice}
      {beforeInput}
      {trigger && onSkill && <SkillMenu local={localSkills} query={filter} search={setFilter}
        autoFocus={trigger.start === trigger.end} selected={skill} onSelect={choose} allowMarket={allowMarket}
        close={closeSkills} />}
      {(actions || toggle) && <div className="context-ask-tools">{actions}{toggle}</div>}
      <AskField inputRef={field} id={inputId} label={inputLabel} placeholder={skill && !thread.isBusy ? '直接发送，或补充要求' : placeholder} value={draft}
        maxLength={maxLength} blocked={blocked} busy={thread.isBusy} onStop={onCancel} disabled={disabled || !!trigger}
        context={onSkill && skill && <div className="context-ask-tools">
          <button type="button" aria-label="选择问答技能" title="输入 @ 或 / 选择技能"
            aria-expanded={!!trigger} data-selected="" disabled={thread.isBusy || blocked} onClick={toggleSkills}>
            <AtSign size={14} /><span>{skill.label}</span>
          </button>
          <button type="button" aria-label="移除技能" disabled={thread.isBusy} onClick={() => choose()}><X size={13} /></button>
        </div>}
        leading={onSkill && !skill && <button type="button" aria-label="选择问答技能" title="输入 @ 或 / 选择技能"
          className="ai-tool" aria-expanded={!!trigger} disabled={thread.isBusy || blocked}
          onClick={toggleSkills}><AtSign size={18} /></button>}
        sendLabel={sendLabel} onEnter={enter} onSubmit={send}
        onChange={(value, end) => {
          typed.current = thread.messages.at(-1)?.id;
          onDraft(value);
          if (cursor) cursor.start = cursor.end = end;
          if (dismissed.current && !value.startsWith(dismissed.current)) dismissed.current = undefined;
          // 中文句中可直接 @，斜线只在开头或空白后触发，保留「线上/线下」等常用写法。
          const hit = value.slice(0, end).match(/([@/][^\s@/，。！？、；,!?]{0,40})$/u);
          const start = hit ? end - hit[1].length : end;
          const boundary = !start || /\s/u.test(value[start - 1])
            || (value[start] === '@' && /[\p{Script=Han}，。]/u.test(value[start - 1]));
          if (onSkill && !thread.isBusy && hit && boundary && dismissed.current !== value.slice(0, start + 1)) {
            open(start, end, hit[1].slice(1));
          } else setTrigger(null);
        }} />
      <div className="context-ask-hint"><span>{hint}</span>
        {maxLength && draft.length >= maxLength - 50 && <span>{draft.length} / {maxLength}</span>}
      </div>
    </div>
  );

  const conversation = (toggle?: ReactNode, notice?: ReactNode, editor?: ReactNode) => <>
    <AskThread {...thread} editing={!!editor} />
    {editor ?? input(toggle, notice)}
  </>;
  return <AskViewport>{edit ? <MicroReplace key={edit.sourceKey} {...edit} disabled={edit.disabled || thread.isBusy}
    skill={skill} onBegin={() => setTrigger(null)}>{conversation}</MicroReplace> : conversation()}</AskViewport>;
}

function SkillMenu({ local, query, search, selected, onSelect, close, autoFocus, allowMarket }: {
  local?: SkillOption[];
  query: string;
  search: (q: string) => void;
  selected?: ReadingSkill;
  onSelect: (item: SkillOption) => void;
  close: () => void;
  autoFocus: boolean;
  allowMarket: boolean;
}) {
  const [market, setMarket] = useState(allowMarket && selected?.kind === 'market');
  const [personal, setPersonal] = useState<SkillOption[]>([]);
  const [remote, setRemote] = useState<SkillOption[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const canRead = useAuthStore(s => hasEffectivePermission(s.permissions, 'document-store.read', s.isRoot));
  const canChat = useAuthStore(s => hasEffectivePermission(s.permissions, 'ai-toolbox.use', s.isRoot));
  const provided = local != null;
  useEffect(() => {
    if (provided) return;
    let live = true;
    void Promise.all([canRead ? listReprocessAgents() : null, canChat ? listToolboxItems() : null]).then(([kb, tools]) => {
      if (!live) return;
      setPersonal([
        ...(kb?.success ? agentSkillOptions(kb.data.items) : []),
        ...(tools?.success ? tools.data.items.filter(t => t.systemPrompt).map(t =>
          ({ id: t.id, kind: 'toolbox' as const, label: t.name, detail: t.description })) : []),
      ]);
    }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [provided, canRead, canChat]); // 同一菜单打开期间，宿主传来的选项直接使用
  useEffect(() => {
    if (!allowMarket) return;
    let live = true;
    setBusy(true);
    setFailed(false);
    setRemote([]);
    const timer = window.setTimeout(async () => {
      try {
        const scopes: ('all' | 'mine' | 'favorites')[] = market ? ['all'] : ['mine', 'favorites'];
        if (!market && query.trim()) scopes.push('all');
        const results = await Promise.all(scopes.map(scope => listMarketplaceSkillsReal({ scope, keyword: query.trim() })));
        if (!live) return;
        const found = new Map<string, SkillOption>();
        results.forEach((result, index) => {
          if (!result.success) return;
          for (const item of result.data.items) {
            if (!item.hasSkillMd || item.kind === 'bundle' || found.has(item.id)) continue;
            found.set(item.id, { kind: 'market', id: item.id, label: item.title, detail: item.description,
              origin: !market && scopes[index] === 'all' ? '海鲜市场' : undefined });
          }
        });
        setRemote([...found.values()]);
        setFailed(results.some(r => !r.success));
      } catch { if (live) setFailed(true); }
      finally { if (live) setBusy(false); }
    }, query ? 220 : 0);
    return () => { live = false; window.clearTimeout(timer); };
  }, [allowMarket, market, query]);
  const mine = (local ?? personal).filter(t => (t.label + ' ' + (t.detail ?? '')).toLowerCase().includes(query.trim().toLowerCase()));
  const items = market ? remote : [...mine, ...remote];
  const counts = new Map<string, number>();
  for (const t of items) counts.set(t.label.trim(), (counts.get(t.label.trim()) ?? 0) + 1);
  const chooseFirst = useImeSubmit(() => { if (items[0]) onSelect(items[0]); });
  return <section className="context-skills surface-popover" aria-label="引用问答技能">
    <div className="context-ask-tools">
      <button type="button" aria-pressed={!market} onClick={() => setMarket(false)}>我的技能</button>
      {allowMarket && <button type="button" aria-pressed={market} onClick={() => setMarket(true)}>海鲜市场</button>}
      <button style={{marginLeft:'auto'}} type="button" aria-label="关闭技能列表" onClick={close}><X size={15} /></button>
    </div>
    <label><Search size={14} /><input autoFocus={autoFocus} placeholder="搜索技能" value={query}
      onChange={e => search(e.target.value)} {...chooseFirst} /></label>
    <div className="context-skill-results" aria-busy={busy}>
      {items.map(t => <button type="button" key={t.kind + t.id} onClick={() => onSelect(t)}>
        <strong>{t.label}</strong>
        {(t.origin === '海鲜市场' || (counts.get(t.label.trim()) ?? 0) > 1) && <span className="text-xs text-token-secondary">
          {' · '}{t.origin ?? (t.kind === 'market' ? '海鲜市场' : t.kind === 'quick' ? '知识库' : '百宝箱')}
        </span>}
        {selected?.kind === t.kind && selected.id === t.id && <Check size={13} />}
        {t.detail?.trim() && t.detail.trim() !== t.label.trim() && <small>{t.detail}</small>}</button>)}
      {busy ? <MapSpinner size={14}/> : failed ? <small>部分技能未加载，请稍后重试。</small> : !items.length && <small>没有匹配的技能</small>}
    </div>
    <small>{market ? '选择后可直接发送或补充要求，不会收藏或安装。' : '输入 @ 或 / 选技能，按发送才调用。'}</small>
  </section>;
}
