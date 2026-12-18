import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import type { PlanningCheckupNotice, PlanningDebt } from '../shared/engineering-planning.js';
import { debtAnchorKey, debtTitleBigrams, debtTitlesAreSimilar, debtsSimilarWithoutAnchor, explicitlyDistinct, similarTitleOverlap } from './engineering-planning-proposal-matching.js';

export type PlanningNoticeRecord = PlanningCheckupNotice & { recipientId: string };

export function createCheckupNotices(notice: Omit<PlanningCheckupNotice, 'id' | 'readAt'>, recipients: Array<string | undefined>) {
  return [...new Set(recipients)].flatMap(recipientId => recipientId
    ? [{ ...notice, id: `notice-${randomUUID()}`, recipientId }] : []);
}

export const planningDuplicateKey = (left: string, right: string) => JSON.stringify([left, right].sort());
const active = (debt: PlanningDebt) => debt.status !== 'repaid' && debt.status !== 'dropped';

export function duplicatePresentAtBaseline(left: PlanningDebt | undefined, right: PlanningDebt | undefined) {
  return Boolean(left && right && active(left) && active(right) && !explicitlyDistinct(left, right)
    && (debtTitlesAreSimilar(debtTitleBigrams(left.title), debtTitleBigrams(right.title)) || debtsSimilarWithoutAnchor(left, right)));
}

// Scan in the original order (same anchor first, then first shared bigram). Callers
// publish only complete results. Returning false stops at a revision boundary.
export async function checkupDuplicatePairs(debts: Iterable<PlanningDebt>,
  visit: (left: PlanningDebt, right: PlanningDebt) => false | void, signal?: AbortSignal): Promise<void> {
  type Candidate = { debt: PlanningDebt; size: number; anchor?: string; shared: number };
  const byBigram = new Map<string, Candidate[]>();
  const byAnchor = new Map<string, Candidate[]>();
  const remaining = new WeakMap<PlanningDebt, ReadonlySet<string>>();
  let deadline = performance.now() + 8;
  let rows = 0;
  let postings = 0;
  let comparisons = 0;
  async function yieldToIO() {
    await setImmediate();
    deadline = performance.now() + 8;
    rows = 0;
  }

  for (const debt of debts) {
    // Check work, not only matches: a large scan can emit no pairs at all.
    if (++rows > 256 || performance.now() >= deadline) await yieldToIO();
    if (signal?.aborted) return;
    if (!active(debt)) continue;
    const grams = debtTitleBigrams(debt.title);
    const anchor = debtAnchorKey(debt);
    const candidate: Candidate = { debt, size: grams.size, anchor, shared: 0 };
    const similar = anchor ? byAnchor.get(anchor)?.slice() ?? [] : [];
    for (const gram of grams) {
      const entries = byBigram.get(gram) ?? [];
      for (const previous of entries) {
        if ((++postings & 4095) === 0 && performance.now() >= deadline) {
          await yieldToIO();
          if (signal?.aborted) return;
        }
        // Both titles contain each bigram at most once. Count their intersection
        // during the index walk instead of rescanning every candidate's title.
        if (previous.shared++ === 0 && (!anchor || previous.anchor !== anchor)) similar.push(previous);
      }
      entries.push(candidate);
      byBigram.set(gram, entries);
    }
    for (const previous of similar) {
      if ((++comparisons & 127) === 0 && performance.now() >= deadline) {
        await yieldToIO();
        if (signal?.aborted) return;
      }
      const shared = previous.shared;
      previous.shared = 0;
      if (explicitlyDistinct(previous.debt, debt)) continue;
      if (similarTitleOverlap(previous.size, grams.size, shared)
        || (anchor && previous.anchor === anchor && debtsSimilarWithoutAnchor(previous.debt, debt, remaining))) {
        if (visit(previous.debt, debt) === false) return;
      }
    }
    if (anchor) {
      const entries = byAnchor.get(anchor) ?? [];
      entries.push(candidate);
      byAnchor.set(anchor, entries);
    }
  }
}
