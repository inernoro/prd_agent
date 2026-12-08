import { useEffect, useMemo, useRef, useState } from 'react';
import { readEmergenceMaterial } from '@/services';
import { toneVar, type Session } from '../model';
import { DESK, PHONE, riverLines, systemSource, type RiverLine, type RiverSource } from './lines';

/** 一次最多读几份材料的原文：河里只放得下六句 */
const READ = 6;
/**
 * 河里现在放哪几句。没放材料用系统能力的原文；放了就读那几份材料，只取能引用的段落。
 * 原文没读到之前先留着系统能力的，读不到的那份就不出句子。
 * 还没放材料、示例在范围里：河里流的是示例的句子。
 */
export function useRiverLines(session: Session, active: boolean, phone: boolean, sample?: { title: string; paragraphs: readonly string[] }): { lines: RiverLine[]; fed: boolean } {
  const [texts, setTexts] = useState<Record<string, string[]>>({});
  const asked = useRef(new Set<string>());
  const own = session.materials.filter(m => m.kind !== 'system' && m.state === 'ok'), wanted = own.slice(0, READ).map(m => m.id).join();
  useEffect(() => {
    if (!active || !wanted) return;
    for (const id of wanted.split(',')) {
      if (asked.current.has(id)) continue;
      asked.current.add(id);
      void readEmergenceMaterial(session.id, id).then(r => { if (r.success) setTexts(t => ({ ...t, [id]: r.data.paragraphs })); else asked.current.delete(id); });
    }
  }, [active, wanted, session.id]);

  const read = own.filter(m => texts[m.id]?.length).map(m => ({ id: m.id, title: m.title, tone: toneVar(session, m.id), paragraphs: texts[m.id] }));
  const system = systemSource(session.materials.length ? toneVar(session, 'system') : 'var(--emw-m0)');
  const first: RiverSource[] = read.length ? read : sample ? [{ id: 'sample', title: sample.title, tone: 'var(--emw-m0)', paragraphs: sample.paragraphs }] : [];
  const limit = phone ? PHONE : DESK, next = riverLines(first.length ? [...first, ...(session.system ? [system] : [])] : [system], limit.count, limit.max);
  const key = JSON.stringify(next), fed = first.length > 0;
  return useMemo(() => ({ lines: JSON.parse(key) as RiverLine[], fed }), [key, fed]);
}
