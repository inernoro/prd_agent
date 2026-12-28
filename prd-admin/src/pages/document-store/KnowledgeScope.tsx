import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUpRight, Check, ChevronDown, ChevronRight, Trash2, X } from 'lucide-react';
import { AnchoredMenu } from '@/components/ui/AnchoredMenu';
import { MapSpinner } from '@/components/ui/VideoLoader';
import {
  changeAskMemory, readAskMemory, type AskMemory, type AskScope, type MemoryAction,
} from '@/services/real/knowledgeAsk';
import { knowledgeScopes, questionFocus, type RetrievalInfo } from './knowledgeContext';
import { withDocumentStoreEntry } from './documentStoreDeepLink';
import './knowledgeScope.css';

export function useAskMemory(userId?: string) {
  const [state, setState] = useState<{ owner?: string; profile: AskMemory }>();
  const [error, setError] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [learnedId, setLearnedId] = useState('');
  const profile = userId && state?.owner === userId ? state.profile : undefined;
  const apply = useCallback((value: AskMemory) => {
    setState(prev => prev && prev.owner === userId && prev.profile.revision > value.revision
      ? prev : { owner: userId, profile: value });
    setError(false);
  }, [userId]);

  const reload = useCallback(async (signal?: AbortSignal) => {
    if (!userId) return;
    try {
      const result = await readAskMemory(signal);
      if (signal?.aborted) return;
      if (result.success) { apply(result.data); return result.data; }
    } catch { /* 点击重试时显示失败，提问仍可使用。 */ }
    if (!signal?.aborted) { setState(undefined); setError(true); }
  }, [apply, userId]);
  useEffect(() => {
    const cancel = new AbortController();
    const refresh = () => { if (!document.hidden) void reload(cancel.signal); };
    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => { cancel.abort(); document.removeEventListener('visibilitychange', refresh); };
  }, [reload]);
  useEffect(() => {
    if (!learnedId) return;
    const timer = window.setTimeout(() => setLearnedId(''), 6000);
    return () => window.clearTimeout(timer);
  }, [learnedId]);

  const recent = useRef<{ owner: string; revision: number; text: string; scope: AskScope }>();
  const change = useCallback(async (action: MemoryAction) => {
    if (!profile || updating) return;
    const learning = action.action === 'learn';
    if (!learning) { recent.current = undefined; setUpdating(true); setLearnedId(''); }
    try {
      const result = await changeAskMemory(profile.revision, action);
      if (result.success) {
        apply(result.data);
        if (learning && result.data.enabled && result.data.revision > profile.revision) {
          const added = result.data.items.find(i => !profile.items.some(old => old.id === i.id));
          if (added) setLearnedId(added.id);
        }
      } else {
        await reload();
        if (!learning) setError(true);
      }
    } catch { setError(true); }
    finally { if (!learning) setUpdating(false); }
  }, [profile, updating, reload, apply]);

  const remember = useCallback((text: string, scope: AskScope) => {
    if (!userId || !profile?.enabled || updating || error) return;
    const last = recent.current;
    const focus = questionFocus(text);
    recent.current = focus ? { owner: userId, revision: profile.revision, text, scope } : undefined;
    const normalize = (s: string) => s.replace(/[\s\p{P}]/gu, '');
    const repeated = focus && last?.owner === userId && last.scope === scope
      && last.revision === profile.revision && normalize(last.text) !== normalize(text) && questionFocus(last.text) === focus;
    const explicit = /我|记住|以后|今后|往后|每次|默认/.test(text);
    if (repeated || explicit) void change({
      action: 'learn', ...(explicit ? { question: text } : {}), ...(repeated ? { focus } : {}),
    });
  }, [userId, profile, updating, error, change]);

  // 另一窗口可能刚关闭或清空记忆。有内容时，实际发送前重新确认，失败就不附带。
  const forQuestion = useCallback(async (signal: AbortSignal) => {
    if (!userId || updating || error) return undefined;
    if (profile && (!profile.enabled || !profile.items.length)) return profile;
    return reload(signal);
  }, [userId, profile, reload, updating, error]);
  const learned = profile?.enabled ? profile.items.find(item => item.id === learnedId)?.text : undefined;
  return { profile, learned, change, reload, error, updating, forQuestion, remember };
}

export function KnowledgeScope({ scope, select, disabled, global, memory }: {
  scope: AskScope; select: (value: AskScope) => void; disabled: boolean; global: boolean;
  memory: ReturnType<typeof useAskMemory>;
}) {
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState(false);
  const [clear, setClear] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const { profile, change, error, updating } = memory;
  const close = useCallback(() => { setOpen(false); setClear(false); }, []);
  useEffect(() => {
    if (!open) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      close();
      trigger.current?.focus();
    };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [open, close]);
  useEffect(() => { if (disabled) close(); }, [disabled, close]);
  useEffect(() => {
    if (open) panel.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"],button:not([disabled])')?.focus();
  }, [open, details]);
  return <>
    <button type="button" className="kb-scope-trigger hover-bg-soft" ref={trigger}
      aria-expanded={open} aria-label={global ? '全部知识库，提问记忆' : '提问范围，' + knowledgeScopes[scope]}
      title={global ? '提问记忆' : '提问范围与记忆'}
      disabled={disabled} onClick={() => {
        if (open) close();
        else { setDetails(global); setOpen(true); void memory.reload(); }
      }}>
      {knowledgeScopes[scope]}<ChevronDown size={14} />
    </button>
    <AnchoredMenu open={open} onClose={close} anchorRef={trigger} minWidth={224}
      style={{ width: 'min(284px, calc(100vw - 28px))' }}>
      <div className="kb-scope-options" ref={panel}>
        {!details ? <>
          <p>提问范围</p>
          {(Object.keys(knowledgeScopes) as AskScope[]).map(value => <button type="button" key={value}
            onClick={() => { select(value); close(); }} aria-pressed={value === scope}>
            {knowledgeScopes[value]}{scope === value && <Check size={16} />}
          </button>)}
          <button type="button" onClick={() => setDetails(true)}>
            提问记忆<span>{profile ? profile.enabled ? '已开启' : '已关闭' : ''}<ChevronRight size={14} /></span>
          </button>
        </> : <>
          <div className="kb-memory-heading">
            <button type="button" aria-label={global ? '关闭记忆' : '返回提问范围'} onClick={() => {
              if (global) close(); else { setDetails(false); setClear(false); }
            }}>
              {global ? <X size={15} /> : <ArrowLeft size={15} />} 提问记忆
            </button>
            {profile && <button type="button" role="switch" aria-label="记住提问偏好" aria-checked={profile.enabled}
              disabled={updating} onClick={() => void change({ action: 'enable', enabled: !profile.enabled })}>
              {profile.enabled ? '已开启' : '已关闭'}
            </button>}
          </div>
          <p>{profile?.enabled === false ? '已停止记录和使用记忆。已有内容保留，随时可以删除。'
            : '仅自己可见。记住明确说过的偏好与职责，也会从连续两次提问中归纳常问方面。'}</p>
          {!profile && !error && <MapSpinner size={14} />}
          {profile?.items.map(item => <div className="kb-memory-item" key={item.id}>
            <span>{item.text}</span>
            <button type="button" aria-label={'删除记忆，' + item.text} title="删除记忆" disabled={updating}
              onClick={() => void change({ action: 'remove', id: item.id })}><Trash2 size={15} /></button>
          </div>)}
          {profile && !profile.items.length && <p>还没有记忆</p>}
          {profile && profile.items.length > 1 && <button type="button" disabled={updating} onClick={() => {
            if (clear) { void change({ action: 'clear' }); setClear(false); }
            else setClear(true);
          }}>{clear ? '确认清空全部记忆' : '清空记忆'}</button>}
        </>}
        {error && <button type="button" role="alert" onClick={() => void memory.reload()}>记忆未同步，点击重新读取</button>}
      </div>
    </AnchoredMenu>
  </>;
}

export function sourceLink(source: { entryId: string; storeId: string }) {
  return import.meta.env.BASE_URL.replace(/\/$/, '') + '/document-store' + withDocumentStoreEntry('', source.storeId, source.entryId);
}

export function KnowledgeSources({ info }: { info: RetrievalInfo }) {
  if (!info.sources?.length || !info.scope) return null;
  return <details className="kb-answer-sources">
    <summary>{knowledgeScopes[info.scope]} · 参考 {info.sources.length} 篇
      {(info.matched ?? 0) > info.sources.length && <span>（命中 {info.matched} 篇）</span>}
    </summary>
    {info.sources.map((source, index) => <a key={source.entryId} href={sourceLink(source)} target="_blank" rel="noopener noreferrer">
      <span>[{index + 1}]</span>
      <div><strong>{source.title}</strong><span>{source.storeName}</span></div>
      <ArrowUpRight size={15} aria-hidden="true" />
    </a>)}
  </details>;
}
