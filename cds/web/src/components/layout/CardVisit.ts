import { createContext, useContext, useLayoutEffect } from 'react';
import { ConsoleAuthContext, type ShellAuthStatus } from '@/lib/consoleAuthContext';

// Only explicitly registered list state travels with a card. Never keep an
// offscreen page (timers, dialogs, shortcuts) or serialize responses to storage.
type Slots = Map<symbol, { scope: ShellAuthStatus; value: unknown }>;
export interface CardVisit { current: Slots; previous?: Slots }
export const CardVisitContext = createContext<CardVisit | null>(null);

/** Scoped to one router. The caller has already paired two history entries. */
export class CardVisits {
  private readonly pages = new Map<string, Slots>();

  leave(key: string, page: CardVisit) {
    this.pages.delete(key);
    if (!page.current.size) return;
    this.pages.set(key, new Map(page.current));
    if (this.pages.size > 4) this.pages.delete(this.pages.keys().next().value!);
  }

  enter(returnKey?: string): CardVisit {
    const previous = returnKey ? this.pages.get(returnKey) : undefined;
    if (returnKey) this.pages.delete(returnKey);
    return { current: new Map(), previous };
  }
}

/** Each list owns its type and selects the state safe to show on the first frame. */
export function cardSnapshot<T>() {
  const slot = Symbol();
  function usePrevious(): T | undefined {
    const visit = useContext(CardVisitContext);
    const { status, pending } = useContext(ConsoleAuthContext);
    const saved = visit?.previous?.get(slot);
    return !pending && status && saved?.scope === status ? saved.value as T : undefined;
  }
  function useRemember(value: T | undefined) {
    const visit = useContext(CardVisitContext);
    const { status, pending } = useContext(ConsoleAuthContext);
    useLayoutEffect(() => {
      if (!visit) return;
      if (status && !pending && value !== undefined) visit.current.set(slot, { scope: status, value });
      else visit.current.delete(slot);
    }, [visit, status, pending, value]);
  }
  return { usePrevious, useRemember };
}
