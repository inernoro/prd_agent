import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { toUserReadableErrorMessage } from '@/lib/userReadableError';
import { readLiveRoom, type LiveRoom, type LiveIdea, type LiveQuery } from '@/services/real/emergenceLive';
import type { LiveSend } from './useLiveSession';

type Props = {
  room: LiveRoom; guest: boolean; resume?: string; send: LiveSend;
  renderIdea: (idea: LiveIdea, submit: LiveSend) => ReactNode;
};
const pageSize = 25;
const pageIdeas = (room: LiveRoom) => {
  const byNumber = new Map(room.ideas.filter(i => i.isPublic && i.number).map(i => [i.number, i]));
  return (room.pageNumbers ?? [...byNumber.keys()].reverse()).flatMap(n => byNumber.get(n) ?? []);
};

// 列表按页读取，选定的一页和补充中的原文不随新发言滑走。本人回执与接手进度持续更新。
export function LiveAudienceFeed({ room, guest, resume, renderIdea, send }: Props) {
  const [browse, show] = useState<{ query: LiveQuery; snapshot: LiveRoom }>();
  const [number, type] = useState('');
  const [error, warn] = useState('');
  const [pending, wait] = useState(false);
  const request = useRef<AbortController>();
  const update = useRef<AbortController>();
  const header = useRef<HTMLDivElement>(null);
  useEffect(() => () => { request.current?.abort(); update.current?.abort(); }, []);
  useEffect(() => {
    if (!browse && room.ideas.some(i => i.isPublic)) show({ query: {}, snapshot: room });
  }, [browse, room]);

  const query = browse?.query ?? {};
  const { page = 0, topic = '' } = query;
  const snapshot = browse?.snapshot ?? room;
  const count = topic ? room.groups.find(g => g.title === topic)?.ideaIds.length ?? 0 : room.publicCount ?? 0;
  const pages = Math.max(1, Math.ceil(count / pageSize));
  const mine = room.ideas.filter(i => i.mine || (i.isPublic && (i.id === resume || i.takes.some(t => t.mine)))).reverse();
  const cards = new Map(room.ideas.map(i => [i.id, i]));
  const source = query.number ? snapshot.ideas.filter(i => i.isPublic && i.number === query.number) : pageIdeas(snapshot);
  const showing = source.map(i => room.revision >= snapshot.revision ? cards.get(i.id) ?? i : i);
  const extras = query.number || topic || page ? [] : mine.filter(i => !showing.some(t => t.id === i.id));
  const priority = (i: LiveIdea) => i.id === resume ? 2 : i.mine || i.takes.some(t => t.mine) ? 1 : 0;
  const visible = [...extras, ...showing].sort((a, b) => priority(b) - priority(a));
  const fresh = (room.publicCount ?? 0) - (snapshot.publicCount ?? 0);

  async function load(next: LiveQuery, scroll = false) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    wait(true);
    warn('');
    try {
      const result = await readLiveRoom(room.id, false, controller.signal, guest, next);
      if (controller.signal.aborted) return;
      if (!result.success) throw result.error;
      const data = result.data;
      if ('unchanged' in data || !data.audience || data.id !== room.id) throw new Error();
      show({ query: next, snapshot: data });
      if (scroll) header.current?.scrollIntoView?.({ block: 'start' });
    } catch (e) {
      if (!controller.signal.aborted) warn(toUserReadableErrorMessage(e, {
        fallbackMessage: '暂时读不到这一页', recoveryMessage: '保留了刚才的内容，请稍后再试',
      }));
    } finally {
      if (!controller.signal.aborted) wait(false);
    }
  }
  const submit: LiveSend = async command => {
    const failure = await send(command);
    if (!failure && 'ideaId' in command && !cards.has(command.ideaId)) {
      // 历史页不在轮询窗口内，主动拉回刚交互的那条，保留其他卡片的阅读位置。
      const selected = visible.find(i => i.id === command.ideaId);
      if (selected) {
        update.current?.abort();
        const controller = new AbortController();
        update.current = controller;
        try {
          const reply = await readLiveRoom(room.id, false, controller.signal, guest, { ideaId: selected.id });
          if (controller.signal.aborted) return '';
          if (!reply.success || 'unchanged' in reply.data || reply.data.id !== room.id) throw new Error();
          const updated = reply.data.ideas.find(i => i.isPublic && i.id === selected.id);
          if (!updated) throw new Error();
          show(prev => prev && ({ ...prev, snapshot: { ...prev.snapshot, ideas: prev.snapshot.ideas.map(i => i.id === updated.id ? updated : i) } }));
        } catch {
          if (!controller.signal.aborted) warn('已提交，暂时读不到最新结果。请按编号重新查看。');
        }
      }
    }
    return failure;
  };

  return <>
    <div ref={header} className="live-browse">
      <select aria-label="查看主题" value={topic} disabled={pending}
        onChange={e => { type(''); void load({topic: e.currentTarget.value, page: 0}); }}>
        <option value="">全部主题</option>
        {room.groups.map(g => <option key={g.title} value={g.title}>{g.title} · {g.ideaIds.length}</option>)}
      </select>
      <form onSubmit={e => { e.preventDefault(); if (Number(number)) void load({ number: Number(number) }); }}>
        <input aria-label="查找发言编号" inputMode="numeric" value={number} maxLength={6} placeholder="发言编号"
          onChange={e => type(e.currentTarget.value.replace(/\D/g, ''))} />
        <Button variant="ghost" type="submit" aria-label="按编号查找" disabled={pending || !Number(number)}><Search size={18} /></Button>
      </form>
    </div>
    {pending && <div role="status"><MapSpinner size={16} />正在读取</div>}
    {error && <p role="alert">{error}</p>}
    {(query.number || page || topic || fresh > 0) && <Button variant="ghost" disabled={pending}
      onClick={() => { type(''); void load({ topic: '', page: 0 }); }}>
      {fresh > 0 ? `查看新增的 ${fresh} 条想法` : '回到最新想法'}</Button>}
    {query.number && !visible.length && !pending && <p role="status">没有找到这条公开想法，请核对编号。</p>}
    {visible.map(i => renderIdea(i, submit))}
    {!query.number && (pages > 1 || page > 0) && <div className="live-turn">
      <Button variant="ghost" disabled={pending || page === 0}
        onClick={() => void load({ topic, page: page - 1 }, true)}><ChevronLeft size={17} />上一页</Button>
      <span>{page + 1} / {pages}</span>
      <Button variant="ghost" disabled={pending || page + 1 >= pages}
        onClick={() => void load({ topic, page: page + 1 }, true)}>下一页<ChevronRight size={17} /></Button>
    </div>}
  </>;
}
