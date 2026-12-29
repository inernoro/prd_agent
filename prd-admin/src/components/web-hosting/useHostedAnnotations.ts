import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { ChoiceHit } from '../context-ask/rewriteSelection';
import { flushSync } from 'react-dom';
import { buildApiUrl } from '@/services/real/webPages';
import type { HostedSiteCommentAnchor, HostedSiteCommentDto } from '@/services/real/webPages';

/** srcDoc remains an opaque origin. Only the public runtime enters the frame, never authentication. */
export function withAnnotationRuntime(html: string, readingTop = 0): string {
  if (!html || /data-map-artifact-mode\s*=\s*["']declarative-only["']/i.test(html)
    || /http-equiv\s*=\s*["']content-security-policy["']/i.test(html)) return html;
  html = html.replace(/<script\b[^>]*\bdata-map-annotations\s*=\s*(["'])[^"']*\1[^>]*>[\s\S]*?<\/script\s*>/gi, '');
  const url = new URL(buildApiUrl('/api/web-pages/annotation-runtime.js?v=26'), window.location.href);
  const safeUrl = url.href.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const position = Number.isFinite(readingTop) && readingTop > 0 ? ` data-reading-top="${Math.round(readingTop)}"` : '';
  return `${html}<script data-map-annotations="v1"${position} src="${safeUrl}"></script>`;
}

export function isAnnotationAnchor(value: unknown): value is HostedSiteCommentAnchor {
  if (!value || typeof value !== 'object') return false;
  const a = value as Record<string, unknown>;
  return (a.kind === 'element' || a.kind === 'text')
    && ['pagePath', 'selector', 'tagName', 'text', 'elementText', 'prefix', 'suffix', 'contentVersion']
      .every(key => typeof a[key] === 'string')
    && (a.selector as string).length > 0 && (a.selector as string).length <= 2000
    && (a.pagePath as string).length <= 2000 && /^[a-z][a-z0-9-]*$/.test(a.tagName as string)
    && (a.text as string).length <= 1000 && (a.elementText as string).length <= 1000
    && (a.prefix as string).length <= 100 && (a.suffix as string).length <= 100;
}

type Occurrence = { index: number; total: number };
function readOccurrence(value: unknown): Occurrence | undefined {
  if (!value || typeof value !== 'object') return;
  const { index, total } = value as Occurrence;
  if (Number.isSafeInteger(index) && Number.isSafeInteger(total) && index >= 0 && index < total && total <= 100000)
    return { index, total };
}

function readChoice(value: unknown): ChoiceHit | undefined {
  if (value == null) return;
  const { first, total, type, labels } = value as Record<string, unknown>;
  if (typeof first === 'number' && Number.isSafeInteger(first) && first >= 0
    && typeof total === 'number' && Number.isSafeInteger(total) && total <= 2000
    && (type === 'checkbox' || type === 'radio') && Array.isArray(labels)
    && labels.length >= 2 && labels.length <= 80 && first + labels.length <= total
    && labels.every(label => typeof label === 'string' && label.length > 0 && label.length <= 500))
    return { first, total, type, labels };
  return { unsupported: true };
}

type EditPicker = (anchor: HostedSiteCommentAnchor | null, locate?: () => DOMRect | null, occurrence?: Occurrence, choice?: ChoiceHit) => void;
export type AnnotationDisplayMode = 'hidden' | 'standard' | 'bubble';
export type AnnotationRect = { left: number; top: number; width: number; height: number };
export type AnnotationPreview = { id: string; rect: AnnotationRect; obstacles: AnnotationRect[]; markers?: AnnotationRect[]; viewportPositioned?: boolean };
export type HostedAnnotationOptions = { dualColumn?: boolean; pinOpensDiscussion?: boolean };
export type HostedAnnotationLocation = { group: string; paragraph: number };
export type HostedDiscussionActions = {
  canReply: boolean;
  canResolve: (id: string) => boolean;
  getReplies: (id: string) => readonly HostedSiteCommentDto[];
  reply: (id: string, content: string, clientId: string) => Promise<string | null>;
  resolve: (id: string) => Promise<string | null>;
};
const isRect = (value: unknown): value is AnnotationRect => {
  if (!value || typeof value !== 'object') return false;
  const rect = value as Record<string, unknown>;
  return ['left', 'top', 'width', 'height'].every(key => typeof rect[key] === 'number' && Number.isFinite(rect[key]) && Math.abs(rect[key] as number) < 1e7)
    && (rect.width as number) > 0 && (rect.height as number) > 0;
};
const asRgb = (value: unknown) => Array.isArray(value) && value.length === 3
  && value.every(component => Number.isInteger(component) && component >= 0 && component <= 255)
  ? `rgb(${value.join(', ')})` : null;
const penPalette = [undefined, 218, 171, 276, 330, 103] as const;

export function useHostedAnnotations(frameRef: RefObject<HTMLIFrameElement>, site: { id: string; siteUrl: string } | null,
  onOpen: () => void, contentVersionKey?: string, options?: HostedAnnotationOptions) {
  const siteId = site?.id ?? '', siteUrl = site?.siteUrl ?? '';
  const [enabled, setEnabled] = useState(false);
  const editPicker = useRef<EditPicker | null>(null);
  const finishEditPick = useCallback((anchor: HostedSiteCommentAnchor | null, locate?: () => DOMRect | null, occurrence?: Occurrence, choice?: ChoiceHit) => {
    const fn = editPicker.current;
    if (!fn) return false;
    editPicker.current = null;
    setEnabled(false);
    fn(anchor, locate, occurrence, choice);
    return true;
  }, []);
  const [displayMode, setDisplayMode] = useState<AnnotationDisplayMode>('bubble');
  const [preview, setPreview] = useState<AnnotationPreview | null>(null);
  const [previews, setPreviews] = useState<AnnotationPreview[] | null>(null);
  const [ready, setReady] = useState(false);
  const [draftAnchor, setDraftAnchor] = useState<HostedSiteCommentAnchor | null>(null);
  const [dismissedPreviewIds, setDismissedPreviewIds] = useState(new Set<string>());
  const [allPreviewsHidden, setAllPreviewsHidden] = useState(false);
  const legacyPreview = useRef<AnnotationPreview | null>(null);
  const dismissedPreviews = useRef(new Set<string>());
  const previewsHiddenRef = useRef(false), revealedPreviews = useRef(new Set<string>());
  const [threads, setThreads] = useState<HostedSiteCommentDto[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [missingIds, setMissingIds] = useState<string[]>([]);
  const [connectionChecked, setConnectionChecked] = useState(false);
  const connectionTimeout = useRef<number>();
  const [anchorLocations, setAnchorLocations] = useState<Record<string, HostedAnnotationLocation>>({});
  const [readingId, setReadingId] = useState<string | null>(null);
  const [column, setColumn] = useState<{ right: number; paper?: string } | null>(null);
  const [headerTints, setHeaderTints] = useState<[string, string] | null>(null);
  const [discussionActions, setDiscussionActions] = useState<HostedDiscussionActions | null>(null);
  const [canRewrite, setCanRewrite] = useState(false);
  const [selectionCandidate, setSelectionCandidate] = useState<{
    anchor: HostedSiteCommentAnchor; rect: AnnotationRect; occurrence?: Occurrence; editId?: number; editText?: string;
  } | null>(null);
  const [documentScrollTop, setDocumentScrollTop] = useState<number | null>(null);
  const [documentTopInset, setDocumentTopInset] = useState(0);
  const documentScroll = useRef<{ top: number; max: number; predict: boolean } | null>(null);
  const lastDocumentScrollTop = useRef<number | null>(null);
  const wheelSequence = useRef(0);
  const scrollListeners = useRef(new Set<(top: number) => void>());
  const subscribeDocumentScroll = useCallback((listener: (top: number) => void) => {
    scrollListeners.current.add(listener);
    return () => { scrollListeners.current.delete(listener); };
  }, []);
  const dualColumn = options?.dualColumn === true;
  const penHues = useMemo(() => {
    const byAuthor = new Map<string, number | undefined>();
    const byThread: Record<string, number | undefined> = Object.create(null);
    if (dualColumn) threads.filter(thread => thread.anchor && !thread.parentId)
      .sort((left, right) => left.createdAt?.localeCompare(right.createdAt ?? '') || left.id.localeCompare(right.id))
      .forEach(thread => {
        const author = thread.authorUserId || thread.authorName || '';
        if (!byAuthor.has(author)) byAuthor.set(author, penPalette[byAuthor.size % penPalette.length]);
        byThread[thread.id] = byAuthor.get(author);
      });
    return byThread;
  }, [dualColumn, threads]);
  const suggestSelection = dualColumn && (canRewrite || discussionActions?.canReply === true);
  const pinOpensDiscussion = useRef(false); pinOpensDiscussion.current = options?.pinOpensDiscussion === true;
  const nonce = useMemo(() => siteId && siteUrl ? `${crypto.randomUUID()}:${contentVersionKey ?? 'live'}` : '', [siteId, siteUrl, contentVersionKey]);
  const revealPreview = useCallback((id: string) => {
    revealedPreviews.current.add(id);
    if (legacyPreview.current?.id === id) setPreview(legacyPreview.current);
    if (dismissedPreviews.current.has(id)) {
      const next = new Set(dismissedPreviews.current); next.delete(id); dismissedPreviews.current = next; setDismissedPreviewIds(next);
    }
  }, []);
  const connected = useRef(false);
  const openRef = useRef(onOpen); openRef.current = onOpen;
  const editTarget = useRef<{ id?: number; rect: AnnotationRect | null; width: number; height: number }>();
  const locateEdit = useCallback((frame: HTMLIFrameElement, rect: AnnotationRect, editId?: number) => {
    const scroll = documentScroll.current?.top;
    const target = { id: Number.isSafeInteger(editId) ? editId : undefined, rect, width: frame.clientWidth, height: frame.clientHeight };
    editTarget.current = target;
    return () => {
      const current = editTarget.current, now = frame.getBoundingClientRect();
      if (!frame.isConnected || current !== target || frame.clientWidth !== current.width || frame.clientHeight !== current.height
        || (!current.id && scroll !== documentScroll.current?.top)) return null;
      const r = current.rect;
      if (!r || r.left < 0 || r.top < 0 || r.left + r.width > now.width || r.top + r.height > now.height) return null;
      return new DOMRect(now.left + r.left, now.top + r.top, r.width, r.height);
    };
  }, []);
  const initRef = useRef<() => void>(() => {});
  initRef.current = () => {
    if (!siteId || !siteUrl) return;
    frameRef.current?.contentWindow?.postMessage({ type: 'map-annotation-init', nonce, siteId, siteUrl: new URL(siteUrl, window.location.href).href,
      previewsHidden: previewsHiddenRef.current, revealedPreviewIds: [...revealedPreviews.current], dismissedPreviewIds: [...dismissedPreviews.current],
      contentVersion: contentVersionKey ?? new URL(siteUrl, window.location.href).searchParams.get('v') ?? '', enabled, displayMode,
      threads: threads.filter(t => !t.parentId && t.anchor).map(t => ({ id: t.id, anchor: t.anchor, isResolved: t.isResolved, penHue: penHues[t.id] })),
      activeId, pending: !!draftAnchor, dualColumn, suggestSelection, canRewrite, pickingText: !!editPicker.current, editId: editTarget.current?.id,
    }, '*');
  };
  useEffect(() => {
    editPicker.current = null;
    editTarget.current = undefined;
    connected.current = false;
    setReady(false); setEnabled(false); setDraftAnchor(null); setActiveId(null); setPreview(null); setPreviews(null);
    setMissingIds([]);
    setAnchorLocations({}); setReadingId(null); setColumn(null); setHeaderTints(null); setSelectionCandidate(null);
    documentScroll.current = null; lastDocumentScrollTop.current = null; wheelSequence.current = 0; setDocumentScrollTop(null); setDocumentTopInset(0);
    previewsHiddenRef.current = false; revealedPreviews.current.clear(); legacyPreview.current = null; setAllPreviewsHidden(false); dismissedPreviews.current = new Set(); setDismissedPreviewIds(dismissedPreviews.current);
  }, [siteId, siteUrl, contentVersionKey]);
  useEffect(() => { setThreads([]); }, [siteId]);
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const data = event.data;
      if (event.source !== frameRef.current?.contentWindow || !data || typeof data !== 'object'
        || data.nonce !== nonce || data.siteId !== siteId) return;
      if (data.type === 'map-annotation-edit-position') {
        // 只接收当前 iframe、版本和选择序号的几何信息。改写内容及写入范围不受位置消息影响。
        const current = editTarget.current, frame = frameRef.current;
        if (frame && current?.id && data.editId === current.id && data.width === frame.clientWidth && data.height === frame.clientHeight) {
          current.width = data.width; current.height = data.height;
          current.rect = isRect(data.rect) ? data.rect : null;
          frame.dispatchEvent(new Event('map-edit-position', { bubbles: true }));
        }
        return;
      }
      if (data.type === 'map-annotation-ready') { connected.current = true; setReady(true); }
      if (data.type === 'map-annotation-pointerdown' && dualColumn && frameRef.current) {
        window.dispatchEvent(new CustomEvent('map-iframe-pointerdown', { detail: frameRef.current }));
      }
      if (data.type === 'map-annotation-preview' && typeof data.id === 'string' && isRect(data.rect)) {
        const next = { id: data.id, rect: data.rect, obstacles: Array.isArray(data.obstacles) ? data.obstacles.slice(0, 100).filter(isRect) : [] };
        legacyPreview.current = next;
        if (!dismissedPreviews.current.has(data.id) && (!previewsHiddenRef.current || revealedPreviews.current.has(data.id))) setPreview(next);
      }
      if (data.type === 'map-annotation-preview-hide') setPreview(null);
      if (data.type === 'map-annotation-scroll' && dualColumn && documentScroll.current?.predict
        && Number.isSafeInteger(data.ack) && data.ack >= wheelSequence.current
        && Number.isFinite(data.top) && data.top >= 0 && data.top < 1e7) {
        const top = Math.min(data.top, documentScroll.current.max);
        documentScroll.current.top = top;
        scrollListeners.current.forEach(listener => listener(top));
      }
      if (data.type === 'map-annotation-previews' && Array.isArray(data.items)) {
        const scroll = data.documentScroll;
        const validScroll = dualColumn && scroll && Number.isFinite(scroll.top) && Number.isFinite(scroll.max)
          && scroll.top >= 0 && scroll.max >= 0 && scroll.max < 1e7;
        const nextScroll = validScroll ? { top: Math.min(scroll.top, scroll.max), max: Number(scroll.max), predict: scroll.predict === true } : null;
        if (nextScroll && Number.isSafeInteger(scroll.ack) && scroll.ack < wheelSequence.current) return;
        if (nextScroll) documentScroll.current = nextScroll;
        const items: AnnotationPreview[] = data.items.slice(0, 500).filter((item: AnnotationPreview) => item && typeof item.id === 'string' && isRect(item.rect) && !dismissedPreviews.current.has(item.id) && (!previewsHiddenRef.current || revealedPreviews.current.has(item.id)));
        const obstacles = Array.isArray(data.obstacles) ? data.obstacles.slice(0, 100).filter(isRect) : [];
        const markers = Array.isArray(data.markers) ? data.markers.slice(0, 100).filter(isRect) : [];
        const previews = [...new Map(items.map(item => [item.id, { id: item.id, rect: item.rect, obstacles, markers,
          viewportPositioned: item.viewportPositioned === true }])).values()];
        const topInset = dualColumn && Number.isFinite(data.topInset)
          ? Math.max(0, Math.min(data.topInset, (frameRef.current?.clientHeight ?? 0) / 2)) : 0;
        const render = () => {
          if (nextScroll) setDocumentScrollTop(nextScroll.top);
          setDocumentTopInset(topInset);
          setPreviews(previews);
        };
        // The iframe has already moved in this frame. Commit the matching rail
        // and connector together before React can defer them to a later frame.
        const previousTop = lastDocumentScrollTop.current;
        if (nextScroll) lastDocumentScrollTop.current = nextScroll.top;
        if (previews.length && nextScroll && previousTop !== null && nextScroll.top !== previousTop
          && frameRef.current?.parentElement?.querySelector('[data-review-margin]')) flushSync(render);
        else render();
      }
      if (data.type === 'map-annotation-preview-select' && typeof data.id === 'string') {
        revealPreview(data.id); setActiveId(data.id);
        if (pinOpensDiscussion.current) { setEnabled(false); openRef.current(); }
      }
      if (data.type === 'map-annotation-selected' && isAnnotationAnchor(data.anchor)) {
        const frame = frameRef.current, rect = data.rect;
        const picked = typeof data.editText === 'string'
          ? { ...data.anchor, text: data.editText.length <= 8000 ? data.editText : '', elementText: '' } : data.anchor;
        if (editPicker.current && finishEditPick(picked, frame && isRect(rect) ? locateEdit(frame, rect, data.editId) : undefined,
          readOccurrence(data.occurrence), readChoice(data.choice))) return;
        setDraftAnchor(data.anchor); setActiveId(null); setEnabled(false); openRef.current();
      }
      if (data.type === 'map-annotation-activate' && typeof data.id === 'string') {
        revealPreview(data.id); setActiveId(data.id); setEnabled(false); openRef.current();
      }
      if (data.type === 'map-annotation-locations' && Array.isArray(data.missingIds)) {
        setMissingIds(data.missingIds.filter((id: unknown): id is string => typeof id === 'string'));
      }
      if (data.type === 'map-annotation-paragraphs' && Array.isArray(data.items)) {
        const items = data.items.slice(0, 500).filter((item: { id?: unknown; group?: unknown; paragraph?: unknown }) =>
          item && typeof item.id === 'string' && item.id.length <= 100 && typeof item.group === 'string'
          && item.group.length <= 100 && typeof item.paragraph === 'number' && Number.isSafeInteger(item.paragraph) && item.paragraph > 0);
        setAnchorLocations(Object.fromEntries(items.map(({ id, group, paragraph }: { id: string } & HostedAnnotationLocation) => [id, { group, paragraph }])));
        const paper = asRgb(data.paper) ?? undefined;
        setColumn(typeof data.contentRight === 'number' && Number.isFinite(data.contentRight) && data.contentRight > 0 && data.contentRight < 1e7
          ? { right: data.contentRight, paper } : null);
      }
      if (data.type === 'map-annotation-header-tints') {
        const colors: unknown = data.colors;
        const [left, right] = Array.isArray(colors) && colors.length === 2 ? colors.map(asRgb) : [];
        setHeaderTints(left && right ? [left, right] : null);
      }
      if (data.type === 'map-annotation-reading') setReadingId(typeof data.id === 'string' && data.id.length <= 100 ? data.id : null);
      if (data.type === 'map-annotation-selection') {
        setSelectionCandidate(isAnnotationAnchor(data.anchor) && data.anchor.kind === 'text' && isRect(data.rect)
          ? { anchor: data.anchor, rect: data.rect, occurrence: readOccurrence(data.occurrence), editId: data.editId,
            editText: typeof data.editText === 'string' && data.editText.length <= 8000 ? data.editText : undefined } : null);
      }
      if (data.type === 'map-annotation-cancel' && !finishEditPick(null)) { setEnabled(false); openRef.current(); }
    };
    window.addEventListener('message', receive);
    initRef.current();
    const retry = window.setInterval(() => { if (!connected.current) initRef.current(); }, 800);
    return () => {
      window.removeEventListener('message', receive);
      window.clearInterval(retry);
    };
  }, [frameRef, nonce, siteId, revealPreview, dualColumn, finishEditPick, locateEdit]);
  useEffect(() => { if (canRewrite) editTarget.current = undefined; }, [canRewrite]);
  useEffect(() => { initRef.current(); }, [enabled, displayMode, threads, activeId, draftAnchor, contentVersionKey, dualColumn, suggestSelection, canRewrite, penHues]);
  useEffect(() => () => window.clearTimeout(connectionTimeout.current), []);
  const notifyFrame = useCallback(() => {
    connected.current = false; documentScroll.current = null; lastDocumentScrollTop.current = null; wheelSequence.current = 0;
    setDocumentScrollTop(null); setDocumentTopInset(0); setReady(false); setConnectionChecked(false);
    window.clearTimeout(connectionTimeout.current);
    connectionTimeout.current = window.setTimeout(() => setConnectionChecked(true), 5000);
    initRef.current();
  }, []);
  const getDocumentScroll = useCallback(() => documentScroll.current, []);
  const scrollDocument = useCallback((delta: number) => {
    const scroll = documentScroll.current, frame = frameRef.current;
    if (!frame?.contentWindow || !scroll || !Number.isFinite(delta) || !delta) return false;
    const next = Math.max(0, Math.min(scroll.max, scroll.top + delta));
    if (next === scroll.top) return false;
    const step = Math.sign(delta) * Math.min(Math.abs(next - scroll.top), frame.clientHeight);
    if (!step) return false;
    const geometryTop = lastDocumentScrollTop.current ?? scroll.top;
    scroll.top += step;
    const sequence = scroll.predict ? ++wheelSequence.current : undefined;
    frame.contentWindow.postMessage({ type: 'map-annotation-scroll-document', siteId, nonce, delta: step, sequence }, '*');
    if (sequence) {
      // The rail owns this wheel input and already knows the bounded delta. Let
      // it move with the gesture, then reconcile with the iframe's acknowledgement.
      const top = scroll.top;
      const displacement = top - geometryTop;
      lastDocumentScrollTop.current = top;
      flushSync(() => {
        setDocumentScrollTop(top);
        setPreviews(items => items?.map(item => ({ ...item, rect: { ...item.rect, top: item.rect.top - displacement } })) ?? null);
      });
    }
    return true;
  }, [frameRef, siteId, nonce]);
  const select = useCallback(() => { setDraftAnchor(null); setEnabled(true); setPreview(null); setDisplayMode(mode => mode === 'hidden' ? 'standard' : mode); }, []);
  const clearDraft = useCallback(() => setDraftAnchor(null), []);
  const revealText = useCallback((text: string) => {
    frameRef.current?.contentWindow?.postMessage({ type: 'map-annotation-reveal-text', siteId, nonce, text }, '*');
  }, [frameRef, siteId, nonce]);
  const focus = useCallback((id: string) => {
    revealPreview(id); setActiveId(id);
    frameRef.current?.contentWindow?.postMessage({ type: 'map-annotation-focus', siteId, nonce, id }, '*');
  }, [frameRef, siteId, nonce, revealPreview]);
  const dismissPreview = useCallback((id?: string) => {
    const targetId = id ?? legacyPreview.current?.id;
    if (targetId) {
      const next = new Set(dismissedPreviews.current).add(targetId); dismissedPreviews.current = next; setDismissedPreviewIds(next); revealedPreviews.current.delete(targetId);
    }
    setPreview(null);
    setPreviews(items => items?.filter(item => item.id !== targetId) ?? null);
    frameRef.current?.contentWindow?.postMessage({ type: 'map-annotation-preview-dismiss', siteId, nonce, id: targetId }, '*');
  }, [frameRef, siteId, nonce]);
  const hideAllPreviews = useCallback(() => {
    previewsHiddenRef.current = true; revealedPreviews.current.clear(); setAllPreviewsHidden(true); setPreviews(items => items === null ? null : []); setPreview(null);
    frameRef.current?.contentWindow?.postMessage({ type: 'map-annotation-previews-hide', siteId, nonce }, '*');
  }, [frameRef, siteId, nonce]);
  const showAllPreviews = useCallback(() => {
    previewsHiddenRef.current = false; revealedPreviews.current.clear(); setAllPreviewsHidden(false); dismissedPreviews.current = new Set(); setDismissedPreviewIds(dismissedPreviews.current);
    setDisplayMode('bubble'); setPreview(legacyPreview.current);
    frameRef.current?.contentWindow?.postMessage({ type: 'map-annotation-previews-show', siteId, nonce }, '*');
  }, [frameRef, siteId, nonce]);
  const openThread = useCallback((id: string) => { setActiveId(id); setEnabled(false); openRef.current(); }, []);
  const bindDiscussionActions = useCallback((actions: HostedDiscussionActions) => {
    setDiscussionActions(actions);
    return () => setDiscussionActions(current => current === actions ? null : current);
  }, []);
  const acceptSelection = useCallback(() => {
    if (!suggestSelection || !selectionCandidate) return;
    const { anchor } = selectionCandidate;
    frameRef.current?.contentWindow?.postMessage({ type: 'map-annotation-accept-selection', siteId, nonce, anchor }, '*');
    setSelectionCandidate(null); setDraftAnchor(anchor); setActiveId(null); setEnabled(false); openRef.current();
  }, [frameRef, siteId, nonce, selectionCandidate, suggestSelection]);
  const dismissSelection = useCallback(() => {
    setSelectionCandidate(null);
    frameRef.current?.contentWindow?.postMessage({ type: 'map-annotation-dismiss-selection', siteId, nonce }, '*');
  }, [frameRef, siteId, nonce]);
  const selectedForEdit = useCallback(() => {
    const frame = frameRef.current, candidate = selectionCandidate;
    if (!frame || !candidate || !canRewrite) return;
    const { rect, anchor, occurrence } = candidate;
    dismissSelection();
    // 缺少精确的节点位置时保留原文并让作者重选，不能用别处唯一出现的同一句来替代。
    return { text: occurrence ? (candidate.editText ?? anchor.text).trim() : '', occurrence, locate: locateEdit(frame, rect, candidate.editId) };
  }, [canRewrite, dismissSelection, frameRef, selectionCandidate, locateEdit]);
  const selectForEdit = useCallback((picked: EditPicker) => {
    editPicker.current = picked;
    select();
    // 同一事件内拒绝模糊选区再进入时，React 会合并两次 enabled 更新。
    // iframe 已在点击时自行退出，需重新告知它仍处于选取模式。
    if (enabled) queueMicrotask(() => { if (editPicker.current === picked) initRef.current(); });
    return () => {
      if (editPicker.current === picked) { editPicker.current = null; setEnabled(false); }
    };
  }, [select, enabled]);
  return { revealText, selectForEdit, selectedForEdit, setCanRewrite, pickingText: !!editPicker.current, cancelEditPick: () => finishEditPick(null), enabled, ready, connectionChecked, displayMode, setDisplayMode, preview, previews, allPreviewsHidden, hasHiddenPreviews: allPreviewsHidden || dismissedPreviewIds.size > 0, hideAllPreviews, showAllPreviews, dismissPreview, openThread, draftAnchor, activeId, missingIds, threads,
    select, clearDraft, focus, notifyFrame, setThreads, setEnabled, setActiveId, dualColumn, anchorLocations, readingId, column, headerTints, penHues,
    bindDiscussionActions, discussionActions, selectionCandidate, acceptSelection, dismissSelection, documentScrollTop, documentTopInset, getDocumentScroll, scrollDocument, subscribeDocumentScroll };
}

type Annotations = ReturnType<typeof useHostedAnnotations>;
type ReaderExtras = 'selectedForEdit' | 'setCanRewrite' | 'revealText' | 'selectForEdit' | 'pickingText' | 'cancelEditPick' | 'dualColumn' | 'anchorLocations' | 'readingId' | 'column' | 'headerTints' | 'penHues' | 'bindDiscussionActions' | 'discussionActions'
  | 'selectionCandidate' | 'acceptSelection' | 'dismissSelection' | 'documentScrollTop' | 'documentTopInset' | 'getDocumentScroll' | 'scrollDocument' | 'subscribeDocumentScroll';
export type HostedAnnotations = Omit<Annotations, ReaderExtras> & Partial<Pick<Annotations, ReaderExtras>>;
