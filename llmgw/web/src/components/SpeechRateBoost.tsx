import { useCallback, useEffect, useRef, useState } from 'react';
import { AudioLines, ChevronDown } from 'lucide-react';
import { endSpeechRate, getSpeechRate, startSpeechRate, type SpeechRateAccount, type SpeechRateGrant } from '@/lib/api';
import { Button, Spinner } from './ui';
import './SpeechRateBoost.css';

const label = (user: Pick<SpeechRateAccount, 'username' | 'displayName'>) =>
  [user.displayName, '@' + user.username].filter(Boolean).join(' ');
const time = (utc: string) => new Date(utc).toLocaleString('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

export function SpeechRateBoost({ initiallyOpen = false }: { initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<SpeechRateAccount[]>([]);
  const [person, setPerson] = useState<SpeechRateAccount>();
  const [active, setActive] = useState<SpeechRateGrant[]>([]);
  const [factor, setFactor] = useState(2);
  const [minutes, setMinutes] = useState(60);
  const [reason, setReason] = useState('批量制作教程');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [ending, setEnding] = useState('');
  const request = useRef(0);

  const load = useCallback(async (account?: string) => {
    const id = ++request.current;
    setBusy(true);
    try {
      const r = await getSpeechRate(account);
      if (id !== request.current) return;
      if (!r.success || !r.data) { setNotice(r.error?.message || '无法读取语音扩容，请刷新。'); return; }
      setActive(r.data.active);
      if (account) {
        setMatches(r.data.matches);
        setPerson(r.data.matches.length === 1 ? r.data.matches[0] : undefined);
        setNotice(!r.data.matches.length ? '没有匹配的账号，请输入完整用户名或姓名。' : '');
      }
    } catch { if (id === request.current) setNotice('未能读取扩容信息，请刷新。'); }
    finally { if (id === request.current) setBusy(false); }
  }, []);
  useEffect(() => {
    if (!open) return;
    void load();
    return () => { request.current++; };
  }, [load, open]);
  useEffect(() => {
    if (!open || !active.length || busy) return;
    const delay = Math.max(1000, Math.min(...active.map(row => Date.parse(row.expiresAt))) - Date.now() + 500);
    const timer = setTimeout(() => void load(), delay);
    return () => clearTimeout(timer);
  }, [active, busy, open, load]);

  async function apply(stop?: SpeechRateGrant) {
    if (busy || (!stop && (!person || !reason.trim()))) return;
    setBusy(true);
    setNotice('');
    try {
      const r = stop ? await endSpeechRate(stop.id) : await startSpeechRate(person!, factor, minutes, reason.trim());
      if (r.success) {
        setNotice(stop ? '已恢复原频率。' : '个人语音频率已提高，排队中的配音会自动继续。');
        setPerson(undefined);
        setMatches([]);
        setQuery('');
      } else setNotice(r.error?.message || '设置未生效，请核对当前状态。');
    } catch { setNotice('提交结果暂不明确，请先核对生效名单。'); }
    finally { setEnding(''); await load(); }
  }

  const already = active.some(row => row.username === person?.username);
  return (
    <details className="lg-speech-rate" open={open}
      onToggle={event => setOpen(event.currentTarget.open)}>
      <summary><AudioLines size={16} aria-hidden />语音临时扩容<ChevronDown size={14} aria-hidden /></summary>
      {open && <div className="lg-speech-rate-body">
        <p>按人提高语音请求频率，到期自动恢复。每日字数请在语音创作的「环境配置」中调整。</p>
        <form onSubmit={e => { e.preventDefault(); if (!busy && query.trim()) void load(query.trim()); }}>
          <label>使用者<input value={query} placeholder="完整用户名或姓名" maxLength={100} disabled={busy}
            onChange={e => { setQuery(e.target.value); setPerson(undefined); setMatches([]); setNotice(''); }} /></label>
          <Button type="submit" size="sm" disabled={!query.trim() || busy}>查找账号</Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void load()}>刷新名单</Button>
        </form>
        {matches.length > 1 && <label>选择使用者
          <select value={person?.key ?? ''} disabled={busy} onChange={e => setPerson(matches.find(item => item.key === e.target.value))}>
            <option value="">请选择账号</option>
            {matches.map(item => <option value={item.key} key={item.key}>{label(item)}</option>)}
          </select>
        </label>}
        {person && (already ? <p>该账号已有生效中的扩容。</p> :
          <form onSubmit={e => { e.preventDefault(); void apply(); }}>
            <strong>{label(person)}</strong>
            <label>频率倍数<select value={factor} disabled={busy} onChange={e => setFactor(Number(e.target.value))}>
              <option value="2">2 倍</option><option value="5">5 倍</option>
            </select></label>
            <label>有效期<select value={minutes} disabled={busy} onChange={e => setMinutes(Number(e.target.value))}>
              <option value="15">15 分钟</option><option value="60">1 小时</option><option value="120">2 小时</option>
            </select></label>
            <label>操作原因<input required maxLength={200} value={reason} disabled={busy} onChange={e => setReason(e.target.value)} /></label>
            <Button size="sm" type="submit" variant="primary" disabled={busy || !reason.trim()}>确认扩容</Button>
            <p>仅调整该用户的分钟、小时和每日次数。租户总量、任务预算和供应商限制继续生效。</p>
          </form>)}
        {busy && <span role="status"><Spinner /> 正在处理</span>}
        {notice && <div role="status">{notice}</div>}
        {active.length > 0 && <strong>生效中 · 北京时间</strong>}
        {active.map(row => <div key={row.id} className="lg-speech-rate-line">
          <span>{label(row)} · {row.multiplier} 倍 · {time(row.expiresAt)} 到期</span>
          {ending === row.id ? <>
            <Button size="sm" disabled={busy} onClick={() => void apply(row)}>确认恢复</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEnding('')}>取消</Button>
          </> : <Button size="sm" disabled={busy} onClick={() => setEnding(row.id)}>提前结束</Button>}
        </div>)}
      </div>}
    </details>
  );
}
