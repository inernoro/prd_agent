import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { AtSign, Check, Search, Send, X } from 'lucide-react';
import { useImeSubmit } from '@/hooks/useImeSubmit';
import { useAuthStore } from '@/stores/authStore';
import { hasEffectivePermission } from '@/lib/permissionAccess';
import { listMarketplaceSkillsReal } from '@/services/real/marketplaceSkills';
import { listReprocessAgents } from '@/services/real/documentStore';
import { listToolboxItems } from '@/services/real/aiToolbox';
import { MapSpinner } from '@/components/ui/VideoLoader';
import AskThread from '../web-hosting/ask/AskThread';
import type { ReadingSkill } from '../web-hosting/ask/askTypes';
import type { ReaderSource } from '@/services/real/readerChecks';
import { ReaderLibrary, ReaderCheckTool } from './ReaderChecks';
import './contextAsk.css';

export type SkillOption = ReadingSkill & { detail?: string };
type Props = ComponentProps<typeof AskThread> & {
  draft: string;
  onDraft: (value: string) => void;
  placeholder: string;
  hint?: ReactNode;
  beforeInput?: ReactNode;
  actions?: ReactNode;
  readerSource?: ReaderSource;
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
  draft, onDraft, placeholder, hint, beforeInput, actions, readerSource, inputId, inputLabel, sendLabel,
  inputRef, blocked, disableSend, maxLength, skill, onSkill, localSkills, allowMarket = true, ...thread
}: Props) {
  const internal = useRef<HTMLTextAreaElement>(null);
  const field = inputRef ?? internal;
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(120, Math.max(44, el.scrollHeight + 2)) + 'px';
  }, [draft, field]);
  const [trigger, setTrigger] = useState<{ start: number; end: number } | null>(null);
  const [filter, setFilter] = useState('');
  const tools = useRef<HTMLDivElement>(null);
  const disabled = blocked || disableSend || thread.isBusy || !draft.trim();
  const submit = useImeSubmit(() => {
    if (trigger) tools.current?.querySelector<HTMLButtonElement>('.context-skill-results button')?.click();
    else if (!disabled) thread.onPick(draft);
  });
  const open = (start: number, end: number, query: string) => {
    setTrigger({ start, end });
    setFilter(query);
  };
  const choose = (item?: ReadingSkill) => {
    if (trigger) onDraft(draft.slice(0, trigger.start) + draft.slice(trigger.end));
    onSkill?.(item && { id: item.id, kind: item.kind, label: item.label });
    setTrigger(null);
    requestAnimationFrame(() => field.current?.focus());
  };

  return <ReaderLibrary source={readerSource}>
    <AskThread {...thread} />
    <div ref={tools} className="context-ask-input" onKeyDown={e => {
      if (e.key === 'Escape' && trigger) { e.stopPropagation(); setTrigger(null); field.current?.focus(); }
    }}>
      {beforeInput}
      {trigger && onSkill && <SkillMenu local={localSkills} query={filter} search={setFilter}
        autoFocus={trigger.start === trigger.end} selected={skill} onSelect={choose} allowMarket={allowMarket}
        close={() => { setTrigger(null); field.current?.focus(); }} />}
      {(onSkill || actions) && <div className="context-ask-tools">
        {onSkill && <button type="button" aria-label="选择问答技能" aria-expanded={!!trigger} disabled={thread.isBusy || blocked}
          onClick={() => trigger ? setTrigger(null) : open(0, 0, '')}>
          <AtSign size={14} /><span>{skill?.label ?? '引用技能'}</span>
        </button>}
        {skill && <button type="button" aria-label="移除技能" disabled={thread.isBusy} onClick={() => choose()}><X size={13} /></button>}
        {actions}
        <ReaderCheckTool />
      </div>}
      <div className="context-ask-row">
        <textarea ref={field} id={inputId} aria-label={inputLabel ?? placeholder} rows={1}
          placeholder={placeholder} disabled={blocked} value={draft} maxLength={maxLength} {...submit}
          onChange={event => {
            const { value, selectionStart: end } = event.currentTarget;
            onDraft(value);
            const hit = value.slice(0, end).match(/(?:^|\s|[\p{Script=Han}，。])([@/][^\s@/]{0,40})$/u);
            if (onSkill && !thread.isBusy && hit) open(end - hit[1].length, end, hit[1].slice(1));
            else setTrigger(null);
          }} />
        <button type="button" disabled={disabled || !!trigger} aria-label={sendLabel ?? '发送'}
          onClick={() => thread.onPick(draft)}>
          {thread.isBusy ? <MapSpinner size={14}/> : <Send size={15} />}{sendLabel}
        </button>
      </div>
      <div className="context-ask-hint"><span>{hint}</span>
        {maxLength && draft.length >= maxLength - 50 && <span>{draft.length} / {maxLength}</span>}
      </div>
    </div>
  </ReaderLibrary>;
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
        ...(tools?.success ? tools.data.items.filter(t => t.systemPrompt).map(t =>
          ({ id: t.id, kind: 'toolbox' as const, label: t.name, detail: t.description })) : []),
        ...(kb?.success ? kb.data.items.map(a =>
          ({ id: a.id, kind: 'quick' as const, label: a.label, detail: a.description })) : []),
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
  const mine = (local ?? personal).filter(t => (t.label + ' ' + t.detail).toLowerCase().includes(query.trim().toLowerCase()));
  const items = market ? remote : [...mine, ...remote];
  return <section className="context-skills surface-popover" aria-label="引用问答技能">
    <div className="context-ask-tools">
      <button type="button" aria-pressed={!market} onClick={() => setMarket(false)}>我的技能</button>
      {allowMarket && <button type="button" aria-pressed={market} onClick={() => setMarket(true)}>海鲜市场</button>}
      <button style={{marginLeft:'auto'}} type="button" aria-label="关闭技能列表" onClick={close}><X size={15} /></button>
    </div>
    <label><Search size={14} /><input autoFocus={autoFocus} placeholder="搜索技能" value={query}
      onChange={e => search(e.target.value)} onKeyDown={e => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing && items[0]) { e.preventDefault(); onSelect(items[0]); }
      }} /></label>
    <div className="context-skill-results">
      {items.map(t => <button type="button" key={t.kind + t.id} onClick={() => onSelect(t)}>
        <strong>{t.label}</strong>{selected?.id === t.id && <Check size={13} />}
        <small>{t.detail}</small></button>)}
      {busy ? <MapSpinner size={14}/> : failed ? <small>部分技能未加载，请稍后重试。</small> : !items.length && <small>没有匹配的技能</small>}
    </div>
    <small>{market ? '临时引用技能说明，不会收藏或安装。' : '选择后可继续追问，随时切换或移除。'}</small>
  </section>;
}
