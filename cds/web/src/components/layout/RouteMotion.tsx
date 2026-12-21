import { loadingSceneForPath } from '@/components/skeletons/loadingScenes';
import { createContext, forwardRef, useCallback, useContext, useEffect, useLayoutEffect, useRef, startTransition, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createBrowserHistory, createPath } from '@remix-run/router';
import { cardFocus, findSurfaceCard } from './SurfaceCard';
import { CardVisits, CardVisitContext } from './CardVisit';
import { Router, Link as RouterLink, useLocation, useNavigate, useNavigationType, useResolvedPath, type LinkProps, type NavigateFunction, type NavigateOptions, type To } from 'react-router-dom';
import { runSurfaceMotion, skipSurfaceMotion, reducedSurfaceMotion } from '@/lib/surfaceMotion';

export const SurfaceOriginContext = createContext<Element | null>(null);
const HistoryEntryContext = createContext<{ readonly current: { key: string } } | null>(null);
export function isSameDocumentFragment(href: string, currentHref: string): boolean {
  const current = new URL(currentHref), target = new URL(href, current);
  return (target.hash !== '' || href.endsWith('#')) && target.origin === current.origin
    && target.pathname === current.pathname && target.search === current.search;
}
export function isConsoleHref(href: string): boolean {
  if (!href.startsWith('/') || href.startsWith('//')) return false;
  const scene = loadingSceneForPath(new URL(href, 'https://console.invalid').pathname);
  return !!scene && scene.scope !== 'standalone';
}
interface ViewPosition { scroll: Array<{ selector: string; top: number; left: number }>; focus?: string; revealFocus?: boolean }
interface Waiter { key: string; mounted(): void; finish(): void }
interface LineageOrigin extends CardOrigin { depth: number }
const positions = new Map<string, ViewPosition>();
const origins = new Map<string, CardOrigin>();
const detailLineage = new Map<string, LineageOrigin>();
const restoring = new Set<string>();
let waiter: Waiter | undefined;
let lastSource: Element | null = null;
let lastReturnedState: { cardId: string; pulseUntil: number } | null = null;
let returnedClearTimer: number | undefined;
const returnedListeners = new Set<() => void>();

function emitReturnedChange(): void {
  for (const listener of returnedListeners) listener();
}

export function setLastReturnedSurfaceCard(cardId: string | null): void {
  if (typeof window !== 'undefined' && returnedClearTimer !== undefined) {
    window.clearTimeout(returnedClearTimer);
    returnedClearTimer = undefined;
  }
  if (!cardId) {
    if (!lastReturnedState) return;
    lastReturnedState = null;
    emitReturnedChange();
    return;
  }
  lastReturnedState = { cardId, pulseUntil: Date.now() + 900 };
  emitReturnedChange();
  if (typeof window !== 'undefined') {
    returnedClearTimer = window.setTimeout(() => {
      if (lastReturnedState?.cardId === cardId) {
        lastReturnedState = { cardId, pulseUntil: 0 };
        emitReturnedChange();
      }
    }, 950);
  }
}

export function useLastReturnedSurfaceCard(): { cardId: string | null; pulsing: boolean } {
  const snapshot = useSyncExternalStore(
    listener => {
      returnedListeners.add(listener);
      return () => returnedListeners.delete(listener);
    },
    () => lastReturnedState,
    () => null,
  );
  if (!snapshot) return { cardId: null, pulsing: false };
  return { cardId: snapshot.cardId, pulsing: Date.now() < snapshot.pulseUntil };
}

export function detailEntityKeyFromLocation(pathname: string, search: string): string | undefined {
  if (pathname !== '/design') return undefined;
  const params = new URLSearchParams(search);
  const view = params.get('view') ?? '';
  if (view === 'library' || view === 'all' || view === 'folders' || view === 'frameworks') return undefined;
  const design = params.get('design')?.trim();
  if (design) return `design:${design}`;
  const board = (params.get('board') || params.get('draft') || '').trim();
  if (board) return `board:${board}`;
  const brief = params.get('brief')?.trim();
  if (brief) return `brief:${brief}`;
  const fw = params.get('framework')?.trim();
  if (fw && !params.has('frameworkFilter')) return `framework:${fw}`;
  return undefined;
}

export function fallbackSurfaceIdFromEntityKey(entityKey: string | undefined): string | undefined {
  if (!entityKey || entityKey.startsWith('framework:')) return undefined;
  return entityKey;
}
// Only detail cards own a transition. A rail icon or a previously focused
// button must never become a miniature version of the next workspace.
export function detailCard(source: Element | null): Element | null {
  if (!source || source.closest('.cds-rail, .cds-mobile-drawer-panel')) return null;
  const card = source.closest('[data-surface-card]');
  return card?.closest('.cds-main') ? card : null;
}
export function rememberRouteFocus(key: string, elementId: string): void {
  const saved = positions.get(key) ?? { scroll: [] };
  positions.set(key, { ...saved, focus: '#' + CSS.escape(elementId), revealFocus: true });
}

function selectorFor(element: HTMLElement): string {
  if (element.classList.contains('cds-main')) return '.cds-main';
  const parts: string[] = []; let node: HTMLElement | null = element;
  while (node && !node.classList.contains('cds-main')) {
    const parent: HTMLElement | null = node.parentElement; if (!parent) return '';
    parts.unshift(`${node.tagName.toLowerCase()}:nth-child(${Array.from(parent.children).indexOf(node) + 1})`); node = parent;
  }
  return node ? `.cds-main > ${parts.join(' > ')}` : '';
}
function anchorFor(source: Element | null): string | undefined {
  const card = source?.closest<HTMLElement>('[data-surface-card]');
  if (card?.dataset.surfaceCard) {
    const root = `.cds-main [data-surface-card="${CSS.escape(card.dataset.surfaceCard)}"]`;
    return card.matches('a[href],button,[tabindex]') ? root : root + ' :is(a[href],button,[tabindex])';
  }
  const link = source?.closest<HTMLAnchorElement>('a[href]');
  return link ? `a[href="${CSS.escape(link.getAttribute('href') || '')}"]` : undefined;
}
function restoreVisit(key: string): () => void {
  const saved = positions.get(key); if (!saved) return () => undefined;
  restoring.add(key); let frame = 0, done = false, stableFrames = 0, previousLayout = '';
  const stop = () => { if (done) return; done = true; restoring.delete(key); observer.disconnect(); clearTimeout(timer); cancelAnimationFrame(frame); window.removeEventListener('wheel', stop, true); window.removeEventListener('pointerdown', stop, true); window.removeEventListener('keydown', stop, true); };
  const restore = () => {
    if (done) return;
    // Wait for actual data instead of clamping a saved position against the skeleton.
    const focus = saved.focus ? document.querySelector<HTMLElement>(saved.focus) : null;
    const tracked = saved.scroll.map(entry => ({ entry, node: document.querySelector<HTMLElement>(entry.selector) }));
    const ready = saved.revealFocus ? Boolean(focus?.getClientRects().length)
      : tracked.every(({ entry, node }) => node && node.scrollHeight - node.clientHeight + 1 >= entry.top);
    if (!ready || saved.focus && !focus) { stableFrames = 0; return; }
    for (const { entry, node } of tracked) {
      if (!node) continue;
      node.scrollTop = entry.top;
      node.scrollLeft = entry.left;
    }
    if (saved.revealFocus) focus?.scrollIntoView({ block: 'center' });
    focus?.focus({ preventScroll: true });
    // content-visibility:auto first exposes intrinsic placeholders. Browser scroll
    // anchoring can move the viewport when the real cards paint on the next frame.
    const rect = focus?.getBoundingClientRect();
    const layout = tracked.flatMap(({ node }) => node ? [[node.scrollHeight, node.clientHeight, node.scrollTop, node.scrollLeft]] : [])
      .concat(rect ? [[rect.top, rect.height, rect.width, rect.left]] : []).flat().join(':');
    stableFrames = layout === previousLayout ? stableFrames + 1 : 0;
    previousLayout = layout;
    if (stableFrames >= 3) stop();
    else frame = requestAnimationFrame(restore);
  };
  const observer = new MutationObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(restore); });
  observer.observe(document.body, { childList: true, subtree: true });
  const timer = window.setTimeout(stop, 15_000);
  window.addEventListener('wheel', stop, true); window.addEventListener('pointerdown', stop, true); window.addEventListener('keydown', stop, true);
  restore(); return stop;
}
/** A card owns an edge between two history entries. Equal URLs (different visits)
 * must not accidentally reuse each other's card or scroll position. */
export interface CardOrigin { key: string; url: string; cardId: string; dialog?: boolean }
export function historyMotion(entries: ReadonlyMap<string, CardOrigin>, from: string, to: string) {
  const back = entries.get(from);
  if (back?.key === to) return { cardId: back.cardId, reverse: true };
  const forward = entries.get(to);
  if (forward?.key === from) return { cardId: forward.cardId, reverse: false };
  return null;
}

// A remounted list can commit its shell just before its cards. Never put a
// network round trip on the critical path for lists with a restored card.
export function waitForReturnCard(root: Node, reveal: () => boolean, skip: () => void) {
  const observer = new MutationObserver(() => { if (reveal()) stop(); });
  const stop = () => { observer.disconnect(); clearTimeout(deadline); };
  const deadline = setTimeout(() => { stop(); skip(); }, 180);
  observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-surface-card', 'hidden', 'class'] });
  return stop;
}

function awaitPage(key: string, returnCard: string | undefined, commit: () => void) {
  return new Promise<void>(resolve => {
    let cancelWait: (() => void) | undefined;
    const finish = () => {
      clearTimeout(timer);
      cancelWait?.();
      if (waiter === own) waiter = undefined;
      resolve();
    };
    const timeout = () => { skipSurfaceMotion(); finish(); };
    const timer = window.setTimeout(timeout, 1500);
    const own = { key, finish, mounted() {
      if (!returnCard) { finish(); return; }
      if (cancelWait) return;
      const reveal = () => {
        const card = findSurfaceCard(returnCard);
        if (!card?.getClientRects().length) return false;
        card.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
        setLastReturnedSurfaceCard(returnCard);
        cardFocus(card)?.focus({ preventScroll: true });
        finish();
        return true;
      };
      if (reveal()) return;
      if (reducedSurfaceMotion() || !('startViewTransition' in document)) {
        setLastReturnedSurfaceCard(returnCard);
        finish();
        return;
      }
      cancelWait = waitForReturnCard(document.body, reveal, timeout);
    } };
    waiter = own;
    commit();
  });
}

/** Same browser history and React transition scheduling as BrowserRouter.
 * Take the old snapshot BEFORE React renders, including browser Back/Forward.
 * Never intercept popstate, replay clicks, or insert synthetic history entries. */
export function SurfaceRouter({ children }: { children: ReactNode }) {
  const [history] = useState(() => createBrowserHistory({ v5Compat: true }));
  const [visits] = useState(() => new CardVisits());
  const [state, setState] = useState(() => ({ action: history.action, location: history.location, visit: visits.enter() }));
  // Browser history advances synchronously, while React can still be showing
  // the previous list during a lazy load or a pending view transition.
  const cursor = useRef(state.location);
  const rendered = useRef(state);
  useLayoutEffect(() => {
    rendered.current = state;
  }, [state]);
  useLayoutEffect(() => history.listen(({ action, location: next }) => {
    const previous = cursor.current;
    cursor.current = next;
    const fromRendered = previous.key === rendered.current.location.key;
    const source = fromRendered && lastSource?.isConnected ? lastSource : null;
    lastSource = null;
    waiter?.finish();
    const entering = action === 'PUSH' && isConsoleHref(next.pathname) &&
      (previous.pathname !== next.pathname || previous.search !== next.search) ? detailCard(source) : null;
    const id = entering?.getAttribute('data-surface-card');
    const href = entering?.getAttribute('data-surface-href');
    const prevEntity = detailEntityKeyFromLocation(previous.pathname, previous.search);
    const nextEntity = detailEntityKeyFromLocation(next.pathname, next.search);
    if (id && (!href || href === createPath(next))) {
      setLastReturnedSurfaceCard(null);
      const originEntry: CardOrigin = { key: previous.key, url: createPath(previous), cardId: id, dialog: entering?.getAttribute('data-surface-target') === 'dialog' };
      origins.set(next.key, originEntry);
      detailLineage.set(next.key, { ...originEntry, depth: 1 });
      const saved = positions.get(previous.key) ?? { scroll: [] };
      saved.focus = anchorFor(source);
      delete saved.revealFocus;
      positions.set(previous.key, saved);
    } else if (action === 'REPLACE' && previous.pathname === next.pathname) {
      // Retain the parent through in-place URL normalization / tab updates.
      const origin = origins.get(previous.key);
      if (origin) origins.set(next.key, origin);
      const lin = detailLineage.get(previous.key);
      if (lin) detailLineage.set(next.key, lin);
    } else if (action === 'PUSH' && prevEntity && prevEntity === nextEntity) {
      const parentLin = detailLineage.get(previous.key) ?? (origins.get(previous.key) ? { ...origins.get(previous.key)!, depth: 1 } : undefined);
      if (parentLin) {
        detailLineage.set(next.key, { ...parentLin, depth: parentLin.depth + 1 });
      }
    }
    if (origins.size > 100) origins.delete(origins.keys().next().value!);
    if (detailLineage.size > 120) detailLineage.delete(detailLineage.keys().next().value!);
    let move = action === 'REPLACE' || !fromRendered ? null : historyMotion(origins, previous.key, next.key);
    let moveDialog = move ? Boolean(origins.get(move.reverse ? previous.key : next.key)?.dialog) : false;
    if (!move && action !== 'REPLACE' && fromRendered) {
      const lin = detailLineage.get(previous.key);
      if (lin?.key === next.key) {
        move = { cardId: lin.cardId, reverse: true };
        moveDialog = Boolean(lin.dialog);
      } else if (prevEntity && !nextEntity && next.pathname === '/design') {
        const fallbackCardId = lin?.cardId ?? fallbackSurfaceIdFromEntityKey(prevEntity);
        if (fallbackCardId) {
          move = { cardId: fallbackCardId, reverse: true };
          moveDialog = Boolean(lin?.dialog);
        }
      }
    }
    if (move && !move.reverse) visits.leave(previous.key, rendered.current.visit);
    const visit = visits.enter(move?.reverse ? next.key : undefined);
    const commit = () => startTransition(() => setState({ action, location: next, visit }));
    if (!move) { skipSurfaceMotion(); commit(); return; }
    const find = () => findSurfaceCard(move.cardId);
    runSurfaceMotion(
      () => awaitPage(next.key, move.reverse ? move.cardId : undefined, commit),
      move.reverse ? find : entering ?? find(), move.reverse,
      moveDialog ? 'dialog' : false,
    );
  }), [history, visits]);
  return (
    <HistoryEntryContext.Provider value={cursor}>
      <CardVisitContext.Provider value={state.visit}>
        <Router navigator={history} location={state.location} navigationType={state.action}>{children}</Router>
      </CardVisitContext.Provider>
    </HistoryEntryContext.Provider>
  );
}

/** Mounted by the actual page shell, inside any owner/lazy Suspense boundary. */
export function RouteMotionCommit(): null {
  const location = useLocation(), type = useNavigationType();
  const previous = useRef(location);
  useLayoutEffect(() => {
    const hashOnly = previous.current.pathname === location.pathname && previous.current.search === location.search && previous.current.hash !== location.hash;
    previous.current = location;
    const stop = type === 'POP' && !hashOnly ? restoreVisit(location.key) : undefined;
    if (waiter?.key === location.key) waiter.mounted();
    return stop;
  }, [location.key, location.pathname, location.search, location.hash, type]);
  return null;
}

function useActiveCard(): (CardOrigin & { depth?: number }) | undefined {
  const location = useLocation();
  const cursor = useContext(HistoryEntryContext);
  return cursor?.current.key === location.key
    ? (origins.get(location.key) ?? detailLineage.get(location.key))
    : undefined;
}

/** A job or a design can appear at several positions on the same page. Retain the precise instance. */
export function useCardGroupOrigin(prefix: string | undefined): string | undefined {
  const origin = useActiveCard();
  return prefix && origin?.cardId.startsWith(prefix) ? origin.url : undefined;
}

/** Return to the exact filtered list. A deep link has no paired card. */
export function useCardOrigin(cardId: string | undefined): string | undefined {
  const origin = useActiveCard();
  return origin && origin.cardId === cardId ? origin.url : undefined;
}

export function useSurfaceNavigate(): NavigateFunction {
  const navigate = useNavigate(), location = useLocation();
  const cursor = useContext(HistoryEntryContext);
  return useCallback(((to: To | number, options?: NavigateOptions) => {
    if (typeof to === 'number') { navigate(to); return; }
    const origin = cursor?.current.key === location.key
      ? (origins.get(location.key) ?? detailLineage.get(location.key))
      : undefined;
    const raw = typeof to === 'string' ? to : createPath({ ...to, pathname: to.pathname ?? location.pathname });
    // Returning via a breadcrumb should behave like Back. Rail links and
    // explicit state/replace navigations always keep their own semantics.
    if (origin?.url === raw && !options?.replace && options?.state === undefined &&
        !lastSource?.closest('.cds-rail, .cds-mobile-drawer-panel')) {
      lastSource = null;
      const stepsBack = 'depth' in origin && typeof origin.depth === 'number' && origin.depth > 0 ? origin.depth : 1;
      navigate(-stepsBack);
    } else navigate(to, options);
  }) as NavigateFunction, [navigate, location, cursor]);
}

/** Preserve React Router Link's real navigation options and caller handlers. */
export const MotionLink = forwardRef<HTMLAnchorElement, LinkProps>(function MotionLink({ onClick, to, replace, state, relative, preventScrollReset, reloadDocument, target, ...props }, ref) {
  const navigate = useSurfaceNavigate(), resolved = useResolvedPath(to, { relative }), origin = useContext(SurfaceOriginContext);
  const nativeFragment = typeof window !== 'undefined' && isSameDocumentFragment(resolved.pathname + resolved.search + resolved.hash, window.location.href);
  return <RouterLink {...props} ref={ref} to={to} replace={replace} state={state} relative={relative} preventScrollReset={preventScrollReset} reloadDocument={reloadDocument || nativeFragment} target={target} onClick={event => {
    onClick?.(event);
    const targetUrl = new URL(event.currentTarget.href, window.location.href);
    if (nativeFragment || targetUrl.origin !== window.location.origin || !['http:', 'https:'].includes(targetUrl.protocol) || event.defaultPrevented || reloadDocument || target && target !== '_self' || props.download || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault(); lastSource = origin || event.currentTarget;
    navigate(resolved, { replace, state, relative, preventScrollReset });
  }} />;
});

export function RouteMotion(): null {
  const location = useLocation(), navigate = useSurfaceNavigate();
  useEffect(() => {
    const preference = () => document.documentElement.classList.toggle('cds-reduced-motion', reducedSurfaceMotion());
    const media = window.matchMedia('(prefers-reduced-motion: reduce)'); preference();
    media.addEventListener('change', preference); window.addEventListener('storage', preference); window.addEventListener('cds-motion-preference', preference);
    return () => { media.removeEventListener('change', preference); window.removeEventListener('storage', preference); window.removeEventListener('cds-motion-preference', preference); };
  }, []);
  // 绘制前就换到新页面的监听：新内容变矮会立刻触发滚动事件，晚一帧会把它记到上一页名下。
  useLayoutEffect(() => {
    const pointer = (event: Event) => {
      lastSource = event.target instanceof Element ? event.target : null;
      if (detailCard(lastSource)) window.setTimeout(() => { lastSource = null; }, 0);
      else lastSource = null;
    };
    const save = (event: Event) => {
      if (restoring.has(location.key) || !(event.target instanceof HTMLElement)) return;
      const selector = selectorFor(event.target); if (!selector) return;
      const saved = positions.get(location.key) ?? { scroll: [] };
      saved.scroll = saved.scroll.filter(entry => entry.selector !== selector).concat({ selector, top: event.target.scrollTop, left: event.target.scrollLeft }); positions.set(location.key, saved);
      if (positions.size > 100) positions.delete(positions.keys().next().value!);
    };
    // Native links are adapted after caller handlers. Router Links already prevent default and preserve their own state.
    const click = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = (event.target as Element)?.closest<HTMLAnchorElement>('a[href]');
      if (!link || link.target && link.target !== '_self' || link.hasAttribute('download')) return;
      const url = new URL(link.href); if (url.origin !== window.location.origin || isSameDocumentFragment(link.href, window.location.href) || !isConsoleHref(url.pathname)) return;
      event.preventDefault(); lastSource = link; navigate(url.pathname + url.search + url.hash);
    };
    document.addEventListener('click', pointer, true); document.addEventListener('scroll', save, true); document.addEventListener('click', click);
    return () => { document.removeEventListener('click', pointer, true); document.removeEventListener('scroll', save, true); document.removeEventListener('click', click); };
  }, [location.key, navigate]);
  return null;
}
