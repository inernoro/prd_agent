import type { EvidenceInput } from '../../../src/shared/experience-diagnostics';
import { apiUrl } from '@/lib/api';

const STORE = 'events';
const BATCH = 12;
const LIMIT = 4096;
type Row = { event: EvidenceInput; state: 'pending' | 'rejected' };
const memory = new Map<string, Row>();
let opening: Promise<IDBDatabase> | undefined;
let scheduled = false;
let changed = false;
let failures = 0;
let dropped = 0;

function database(): Promise<IDBDatabase> {
  if (opening) return opening;
  opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('cds-experience-v1', 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(STORE, { keyPath: 'event.id' });
      store.createIndex('state', 'state');
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = db.onclose = () => { db.close(); opening = undefined; };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  }).catch(error => { opening = undefined; throw error; });
  return opening;
}

// 以事务完成为准。读取、回执写入都不跨越网络等待持有数据库事务。
async function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore, result: (value: T) => void) => void) {
  const db = await database();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    let value: T;
    tx.oncomplete = () => resolve(value);
    tx.onabort = () => reject(tx.error);
    run(tx.objectStore(STORE), result => { value = result; });
  });
}

function persist(event: EvidenceInput) {
  return transaction<boolean>('readwrite', (store, result) => {
    const size = store.count();
    size.onsuccess = () => {
      if (size.result < LIMIT) store.put({ event, state: 'pending' });
      result(size.result < LIMIT);
    };
  });
}

async function send(events: EvidenceInput[], keepalive = false) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(apiUrl('/api/client-performance'), {
      method: 'POST', credentials: 'same-origin', signal: controller.signal,
      referrerPolicy: 'no-referrer', redirect: 'error', keepalive,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ events }),
    });
    // 旧版 204 只表示进程收到请求，不能据此清理待发送记录。
    if (response.status === 429) failures = 5;
    if (!response.ok || response.status === 204) throw new Error();
    const { acknowledged, rejected } = await response.json();
    if (!Array.isArray(acknowledged)) throw new Error();
    return { ok: new Set(acknowledged), invalid: new Set(Array.isArray(rejected) ? rejected : []) };
  } finally {
    clearTimeout(timeout);
  }
}

export function enqueueExperience(event: EvidenceInput): void {
  // 页面关闭时最后一个事务可能来不及提交。只为离开前的终态用同一 ID 额外尝试一次。
  const exiting = !failures && event.sample.kind === 'page'
    && (event.sample.phase === 'hidden' || event.sample.phase === 'abandoned');
  const receipt = exiting ? send([event], true).then(({ ok }) => ok.has(event.id), () => false) : false;
  void Promise.all([persist(event).catch(() => false), receipt]).then(([saved, received]) => {
    if (received) {
      if (saved) void transaction<void>('readwrite', store => store.delete(event.id)).catch(resumeExperience);
      return;
    }
    if (!saved) {
      if (memory.size < 256) {
        if (!memory.size) console.warn('CDS 浏览器性能记录暂时只能留在当前页面');
        memory.set(event.id, { event, state: 'pending' });
      } else {
        dropped++;
        if (dropped === 1 || dropped % 100 === 0) console.warn('CDS 浏览器性能记录已满，未能暂存条数', dropped);
      }
    }
    resumeExperience();
  });
}

async function deliver() {
  const persisted = await transaction<Row[]>('readonly', (store, result) => {
    const query = store.index('state').getAll('pending', BATCH);
    query.onsuccess = () => result(query.result);
  }).catch(error => {
    if (!memory.size) throw error;
    return [];
  });
  // 存储满时也让本页临时记录有机会优先上报。
  const temporary = [...memory.values()].filter(row => row.state === 'pending').slice(0, BATCH - Math.min(BATCH / 2, persisted.length));
  const rows = [...temporary, ...persisted].slice(0, BATCH);
  if (!rows.length) return;

  const { ok, invalid } = await send(rows.map(row => row.event));
  const settle = (row: Row, store?: IDBObjectStore) => {
    const id = row.event.id;
    if (ok.has(id)) {
      if (store) store.delete(id);
      else memory.delete(id);
    } else if (invalid.has(id)) {
      // 非法格式保留并隔离，不能永久堵住后续的合法记录。
      if (store) store.put({ ...row, state: 'rejected' });
      else row.state = 'rejected';
      console.warn('CDS 浏览器性能记录格式未通过校验，已隔离');
    }
  };
  temporary.forEach(row => settle(row));
  if (temporary.length < rows.length) {
    await transaction<void>('readwrite', store => rows.slice(temporary.length).forEach(row => settle(row, store)));
  }
  if (rows.some(({ event }) => !ok.has(event.id) && !invalid.has(event.id))) throw new Error();
  if (rows.length === BATCH) changed = true;
}

async function flush() {
  changed = false;
  try {
    // 多标签共享一个队列。切页时即便尚未收到回执，下次仍用相同 id 重传。
    if (!memory.size && navigator.locks) await navigator.locks.request('cds-experience-send', deliver);
    else await deliver();
    failures = 0;
  } catch {
    failures = Math.min(failures + 1, 6);
    changed = true;
  } finally {
    scheduled = false;
    if (changed) resumeExperience();
  }
}

export function resumeExperience(): void {
  changed = true;
  if (scheduled) return;
  scheduled = true;
  setTimeout(flush, failures ? 1000 * 2 ** failures + Math.random() * 500 : 750);
}
