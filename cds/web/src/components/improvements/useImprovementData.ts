import { useCallback, useEffect, useRef, useState } from 'react';
import { apiRequest, ApiError } from '@/lib/api';
import { useDrawerPolling, type DrawerReadTask } from '../useDrawerPolling';
import { improvementPageSize, readImprovement, type ImprovementPage, type ImprovementRecord } from '../../../../src/shared/improvements';

type Data = ImprovementPage & { at: number };
type Source = 'first' | 'more';
function validate(row: ImprovementRecord) {
  const { publishedAt, revision, digest, ...input } = row;
  const valid = readImprovement(input, publishedAt);
  if (!Number.isSafeInteger(revision) || revision < 1 || !Number.isSafeInteger(publishedAt)
    || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) || !valid) throw Error('invalid receipt');
  return { ...valid, publishedAt, revision, digest };
}

/** Only merge verified summary fields. A head jump while hidden must not skip a page. */
export function mergeImprovementPage(current: Data | undefined, page: ImprovementPage, source: Source, at: number): Data {
  if (!Number.isSafeInteger(page.revision) || page.revision < 0 || !Array.isArray(page.records) || !Array.isArray(page.latest))
    throw Error('invalid page');
  const head = source === 'first';
  if (current && page.revision < current.revision) throw Error('stale head');
  if (!head && !current?.nextBefore) throw Error('missing first page');
  const expected = head ? page.revision : current!.nextBefore! - 1;
  const length = Math.min(expected, improvementPageSize);
  const next = expected > length ? expected - length + 1 : null;
  if (page.records.length !== length || page.nextBefore !== next) throw Error('missing page');
  const received = page.records.map(validate);
  if (received.some((row, i) => row.revision !== expected - i)) throw Error('missing revision');
  const latest = head ? page.latest.map(validate) : current!.latest;
  if ((head && !!page.revision !== !!latest.length) || new Set(latest.map(row => row.scenario)).size !== latest.length
    || latest.some(row => row.revision > page.revision)) throw Error('inconsistent scenario index');
  const previous = current?.records ?? [];
  const seen = new Map(previous.map(row => [row.revision, row]));
  // Retain a former latest result even if it was published long before the
  // first visible page. Refreshing must not lose an open historical detail.
  for (const row of [...received, ...latest]) {
    const prior = seen.get(row.revision);
    if (prior && JSON.stringify(prior) !== JSON.stringify(row)) throw Error('conflicting revision');
    seen.set(row.revision, row);
  }
  const index = new Map(latest.map(row => [row.scenario, row]));
  for (const row of seen.values()) {
    const top = index.get(row.scenario);
    if (!top || row.after.to > top.after.to || (row.after.to === top.after.to && row.revision > top.revision))
      throw Error('stale scenario');
  }
  const newest = head ? page.revision : current!.revision;
  let until = newest;
  while (until && seen.has(until)) --until;
  return {
    revision: newest, latest,
    records: [...seen.values()].sort((a, b) => b.revision - a.revision),
    nextBefore: until ? until + 1 : null, at: head ? at : current!.at,
  };
}

export function useImprovementData() {
  const [data, setData] = useState<Data>();
  const cache = useRef<Data>();
  const [issue, setIssue] = useState<string>();
  const [busy, setBusy] = useState<Source>();
  const [denied, setDenied] = useState(false);
  const [visible, setVisible] = useState(!document.hidden);
  const next = useRef<Source>('first');
  useEffect(() => {
    const onVisibility = () => { setVisible(!document.hidden); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  const unavailable = useCallback(() => {
    cache.current = undefined;
    setData(undefined);
    setDenied(true);
    setIssue('当前会话无法查看持续优化。请重新确认登录状态。');
  }, []);
  const read = useCallback<DrawerReadTask>(async (signal, current, manual) => {
    const before = manual && next.current === 'more' ? cache.current?.nextBefore : null;
    next.current = 'first';
    const source = before ? 'more' : 'first';
    setBusy(source);
    try {
      const page = await apiRequest<ImprovementPage>('/api/improvements' + (before ? '?before=' + before : ''), { signal });
      if (!current()) return;
      if (signal.aborted) throw Error('timeout');
      const merged = mergeImprovementPage(cache.current, page, source, Date.now());
      cache.current = merged;
      setData(merged);
      setIssue(undefined);
    } catch (error) {
      if (!current()) return;
      if (error instanceof ApiError && (error.status === 403 || error.status === 401)) { unavailable(); return; }
      setIssue(source === 'more' ? '历史记录暂时无法读取，请再次加载。'
        : cache.current ? '更新失败，当前仍显示上次读取的结果。' : '读取失败，请刷新重试。');
    } finally { if (current()) setBusy(undefined); }
  }, [unavailable]);
  const reload = useDrawerPolling(visible && !denied ? read : null, 60_000);
  return { data, issue, busy, denied, unavailable,
    refresh: () => { next.current = 'first'; void reload(); },
    loadMore: () => {
      if (!busy && cache.current?.nextBefore) { next.current = 'more'; void reload(); }
    },
  };
}
