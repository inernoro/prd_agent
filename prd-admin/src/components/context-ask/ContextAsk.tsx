import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react';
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
import type { ReadingSkill } from '../web-hosting/ask/askTypes';
import './contextAsk.css';

export type SkillOption = ReadingSkill & { detail?: string; origin?: '内置' | '自建' };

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

function canFocusDraft() {
  return window.innerWidth >= 768 && !window.matchMedia?.('(pointer: coarse)').matches;
}

/** 阅读问答的公共交互。宿主负责数据源、权限与流式传输，特殊成果物可自行渲染。 */
export function ContextAsk({
  visible = true, cursor, draft, onDraft, placeholder, hint, beforeInput, actions, edit, inputId, inputLabel, sendLabel,
  inputRef, blocked, disableSend, maxLength, skill, onSkill, localSkills, allowMarket = true, ...thread
}: Props) {
  const internal = useRef<HTMLTextAreaElement>(null);
  const field = inputRef ?? internal;
  const [trigger, setTrigger] = useState<{ start: number; end: number } | null>(null);
  const [filter, setFilter] = useState('');
  const tools = useRef<HTMLDivElement | null>(null);
  const source = edit?.sourceKey;
  const position = useRef<{
    source?: string;
    text: string;
    start: number;
    end: number;
    direction: HTMLTextAreaElement['selectionDirection'];
    top: number;
    bottom?: number;
  }>();
  const beginEdit = () => {
    setTrigger(null);
    const el = field.current;
    if (!el?.value) return;
    // 光标位于可见的末行时按距底部的距离还原。退出时如果可用宽度变窄，同一句可能多折一行。
    const remaining = el.scrollHeight - el.clientHeight - el.scrollTop;
    const atEnd = el.clientHeight > 0 && el.selectionStart === el.value.length
      && remaining <= parseFloat(getComputedStyle(el).lineHeight);
    position.current = {
      source, text: el.value, start: el.selectionStart, end: el.selectionEnd,
      direction: el.selectionDirection, top: el.scrollTop,
      bottom: atEnd ? Math.max(0, remaining) : undefined,
    };
  };
  // 微替换会卸载提问框。等它重新挂载且子输入框完成布局，再恢复同一份草稿的位置。
  const attachInput = useCallback((node: HTMLDivElement | null) => {
    tools.current = node;
    if (!node) return;
    const saved = position.current;
    position.current = undefined;
    const el = field.current;
    if (!saved || !visible || !el || el.disabled || saved.source !== source || saved.text !== el.value) return;
    el.setSelectionRange(saved.start, saved.end, saved.direction);
    if (canFocusDraft() && document.activeElement === document.body) el.focus({ preventScroll: true });
    el.scrollTop = saved.bottom === undefined
      ? saved.top
      : Math.max(0, el.scrollHeight - el.clientHeight - saved.bottom);
  }, [field, source, visible]);
  const disabled = blocked || disableSend || thread.isBusy || !draft.trim();
  const dismissed = useRef<string>();
  const canEdit = !!edit;
  useLayoutEffect(() => {
    const el = field.current;
    if (!visible || !el || el.disabled) return;
    const opener = document.activeElement;
    const panel = el.closest('[data-drawer], [role="dialog"]');
    if (cursor) el.setSelectionRange(cursor.start, cursor.end);
    if (!canFocusDraft()) return;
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
      // 等候候选时不把半截命令当成问题发出。没有匹配项时，允许按普通文本提交。
      if (!filter || tools.current?.querySelector('.context-skill-results[aria-busy=true]')) return;
    }
    send();
  };
  const open = (start: number, end: number, query: string) => {
    dismissed.current = undefined;
    setTrigger({ start, end });
    setFilter(query);
  };
  const choose = (item?: ReadingSkill) => {
    if (trigger) onDraft(draft.slice(0, trigger.start) + draft.slice(trigger.end));
    onSkill?.(item && { id: item.id, kind: item.kind, label: item.label });
    setTrigger(null);
    requestAnimationFrame(() => field.current?.focus({ preventScroll: true }));
  };

  const input = (toggle?: ReactNode, notice?: ReactNode) => (
    <div ref={attachInput} className="context-ask-input" data-cds-dock="" onSelect={e => {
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
      {(onSkill || actions || toggle) && <div className="context-ask-tools">
        {onSkill && <button type="button" aria-label="选择问答技能" title="输入 @ 或 / 选择技能"
          aria-expanded={!!trigger} disabled={thread.isBusy || blocked}
          onClick={() => trigger ? closeSkills() : open(0, 0, '')}>
          <AtSign size={14} /><span>{skill?.label ?? '引用技能'}</span>
        </button>}
        {skill && <button type="button" aria-label="移除技能" disabled={thread.isBusy} onClick={() => choose()}><X size={13} /></button>}
        {actions}{toggle}
      </div>}
      <AskField inputRef={field} id={inputId} label={inputLabel} placeholder={placeholder} value={draft}
        maxLength={maxLength} blocked={blocked} busy={thread.isBusy} disabled={disabled}
        sendLabel={sendLabel} onEnter={enter} onSubmit={send}
        onChange={(value, end) => {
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
  return <AskViewport visible={visible}>{edit ? <MicroReplace key={edit.sourceKey} {...edit} disabled={edit.disabled || thread.isBusy}
    skill={skill} onBegin={beginEdit}>{conversation}</MicroReplace> : conversation()}</AskViewport>;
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
  const [market, setMarket] = useState(selected?.kind === 'market');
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
        const scopes = market ? ['all' as const] : ['mine' as const, 'favorites' as const];
        const results = await Promise.all(scopes.map(scope => listMarketplaceSkillsReal({ scope, keyword: query.trim() })));
        if (!live) return;
        const items = results.flatMap(r => r.success ? r.data.items : []).filter(t => t.hasSkillMd && t.kind !== 'bundle');
        setRemote(Array.from(new Map(items.map(t => [t.id, {
          kind: 'market' as const, id: t.id, label: t.title, detail: t.description,
        }])).values()));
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
  return <section className="context-skills surface-popover" data-cds-dock="" aria-label="引用问答技能">
    <div className="context-ask-tools">
      <button type="button" aria-pressed={!market} onClick={() => setMarket(false)}>我的技能</button>
      {allowMarket && <button type="button" aria-pressed={market} onClick={() => setMarket(true)}>海鲜市场</button>}
      <button style={{marginLeft:'auto'}} type="button" aria-label="关闭技能列表" onClick={close}><X size={15} /></button>
    </div>
    <label><Search size={14} /><input autoFocus={autoFocus} placeholder="搜索技能" value={query}
      onChange={e => search(e.target.value)} onKeyDown={e => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing && items[0]) { e.preventDefault(); onSelect(items[0]); }
      }} /></label>
    <div className="context-skill-results" aria-busy={busy}>
      {items.map(t => <button type="button" key={t.kind + t.id} onClick={() => onSelect(t)}>
        <strong>{t.label}</strong>
        {(counts.get(t.label.trim()) ?? 0) > 1 && <span className="text-xs text-token-secondary">
          {' · '}{t.origin ?? (t.kind === 'market' ? '海鲜市场' : t.kind === 'quick' ? '知识库' : '百宝箱')}
        </span>}
        {selected?.kind === t.kind && selected.id === t.id && <Check size={13} />}
        {t.detail?.trim() && t.detail.trim() !== t.label.trim() && <small>{t.detail}</small>}</button>)}
      {busy ? <MapSpinner size={14}/> : failed ? <small>部分技能未加载，请稍后重试。</small> : !items.length && <small>没有匹配的技能</small>}
    </div>
    <small>{market ? '临时引用技能说明，不会收藏或安装。' : '输入 @ 或 / 也能选技能，随时切换或移除。'}</small>
  </section>;
}
