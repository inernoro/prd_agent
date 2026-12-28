import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Link2, Link2Off, Lock, PanelRightClose, PanelRightOpen, RotateCcw, Share2, Trash2, UploadCloud } from 'lucide-react';
import { DOCK_EVENTS, type DockStartDetail } from '@/components/share-dock';
import { MapSpinner } from '@/components/ui/VideoLoader';
import './quick-rail.css';

/** 上传成功后，面板里展示的分享结果 */
export interface QuickUploadResult {
  title?: string;
  shareUrl?: string;
  password?: string;
}

/** 上传完成后交回给面板的东西：带 createShare 时让用户在面板里二选一再建链接 */
export interface QuickUploadOutcome extends QuickUploadResult {
  createShare?: (mode: 'none' | 'password') => Promise<QuickUploadResult>;
}

type UploadState = 'idle' | 'uploading' | 'choosing' | 'sharing' | 'done';

/** 投放槽的落点 key；页面在 DOCK_EVENTS.DROP 里按它分派 */
export const QUICK_RAIL_SLOT = { share: 'quick-rail:share', trash: 'quick-rail:trash' } as const;

const COLLAPSE_KEY = 'web-pages:quick-rail-collapsed';
/** 窄于这个宽度时，面板展开后浮在内容上方，不挤卡片 */
const NARROW_QUERY = '(max-width: 1279px)';

function readCollapsed() {
  try { return localStorage.getItem(COLLAPSE_KEY) === '1'; } catch { return false; }
}

function useNarrow() {
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia?.(NARROW_QUERY).matches === true);
  useEffect(() => {
    const mq = window.matchMedia?.(NARROW_QUERY);
    if (!mq) return;
    const on = () => setNarrow(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return narrow;
}

/**
 * 面板开合状态。页面也要知道：面板收起时，多选的批量操作改到内容区上方显示，不能跟着面板一起看不见。
 * 宽屏记住用户的选择；窄屏默认收起，展开后浮在内容上方，不记住。
 */
export function useQuickRailState() {
  const narrow = useNarrow();
  const [stored, setStored] = useState(readCollapsed);
  const [narrowOpen, setNarrowOpen] = useState(false);
  const collapsed = narrow ? !narrowOpen : stored;
  const toggle = useCallback(() => {
    if (narrow) { setNarrowOpen((o) => !o); return; }
    setStored((c) => {
      const next = !c;
      try { localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0'); } catch { /* 存不下就只在本次生效 */ }
      return next;
    });
  }, [narrow]);
  return { collapsed, narrow, toggle };
}

/**
 * 网页页右侧的快捷面板。
 *
 * 收起时只有一个展开按钮。展开后从上到下：拖文件上传（传完就地二选一生成分享链接）、
 * 「分享」「删除」两个落点（拖卡片过来对那一张，点一下对选中的网页），再往下是 children：
 * 没选中、选中一个、选中多个时各放各的内容。
 * 收起时拖卡片，「分享」「删除」浮在屏幕右侧，照样能投。
 */
export function QuickRail({
  mime,
  accept,
  onFiles,
  isShared,
  onShareClick,
  onTrashClick,
  shareLabel = '分享',
  state: railState,
  children,
}: {
  mime: string;
  accept: readonly string[];
  onFiles: (files: File[], onProgress: (loaded: number, total: number) => void) => Promise<QuickUploadOutcome | void>;
  /** 正在拖的那张已经分享过时，「分享」换成「取消分享」 */
  isShared: (id: string) => boolean;
  onShareClick: (anchor: HTMLElement) => void;
  onTrashClick: () => void;
  /** 选中多个时页面会传「分享合集」 */
  shareLabel?: string;
  state: ReturnType<typeof useQuickRailState>;
  children: React.ReactNode;
}) {
  const { collapsed, narrow, toggle } = railState;
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [fileOver, setFileOver] = useState(false);
  const [state, setState] = useState<UploadState>('idle');
  const [uploadLabel, setUploadLabel] = useState('正在上传');
  const [result, setResult] = useState<QuickUploadResult | null>(null);
  const [pending, setPending] = useState<QuickUploadOutcome['createShare'] | null>(null);
  const [pendingTitle, setPendingTitle] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onStart = (e: Event) => {
      const d = (e as CustomEvent<DockStartDetail>).detail;
      if (d?.mime === mime) setDraggingId(d.id);
    };
    const onEnd = (e: Event) => {
      if ((e as CustomEvent<DockStartDetail>).detail?.mime === mime) setDraggingId(null);
    };
    window.addEventListener(DOCK_EVENTS.START, onStart);
    window.addEventListener(DOCK_EVENTS.END, onEnd);
    return () => {
      window.removeEventListener(DOCK_EVENTS.START, onStart);
      window.removeEventListener(DOCK_EVENTS.END, onEnd);
    };
  }, [mime]);

  const copy = useCallback((text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    }, () => { /* 剪贴板不可用时，链接仍在输入框里可手动复制 */ });
  }, []);

  const take = useCallback((files: File[]) => {
    if (!files.length || state !== 'idle') return;
    setUploadLabel('正在上传');
    setState('uploading');
    setResult(null);
    setError(null);
    onFiles(files, (loaded, total) => {
      if (total > 0) setUploadLabel(loaded >= total ? '正在保存' : `正在上传 ${Math.floor(loaded / total * 100)}%`);
    }).then((outcome) => {
      if (outcome?.createShare) {
        setPending(() => outcome.createShare!);
        setPendingTitle(outcome.title);
        setState('choosing');
      } else if (outcome?.shareUrl || outcome?.title) {
        setResult(outcome);
        setState('done');
        if (outcome.shareUrl) copy(outcome.shareUrl);
      } else {
        setState('idle');
      }
    }, () => setState('idle'));
  }, [state, onFiles, copy]);

  const choose = async (mode: 'none' | 'password') => {
    if (!pending) return;
    setState('sharing');
    setError(null);
    try {
      const r = await pending(mode);
      setResult(r);
      setState('done');
      if (r.shareUrl) copy(r.shareUrl);
    } catch (e) {
      setError(e instanceof Error ? e.message : '没能创建分享，请重试');
      setState('choosing');
    }
  };

  const reset = () => {
    setState('idle');
    setResult(null);
    setPending(null);
    setError(null);
    setCopied(false);
  };

  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes('Files');
  const fileHandlers = {
    onDragOver: (e: React.DragEvent) => {
      if (state !== 'idle' || !hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setFileOver(true);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFileOver(false);
    },
    onDrop: (e: React.DragEvent) => {
      if (state !== 'idle' || !hasFiles(e)) return;
      e.preventDefault();
      setFileOver(false);
      take(Array.from(e.dataTransfer.files));
    },
  };

  const unshare = draggingId !== null && isShared(draggingId);
  const shareText = unshare ? '取消分享' : shareLabel;
  const shareIcon = unshare ? <Link2Off size={18} /> : <Share2 size={18} />;
  const slot = (key: string, danger?: boolean) => ({
    'data-dock-slot': key,
    'data-dock-mime': mime,
    'data-armed': draggingId !== null || undefined,
    'data-danger': danger || undefined,
  });

  const slots = (
    <div className="quick-rail__slots" role="group" aria-label="分享或删除">
      <button type="button" className="quick-rail__slot" {...slot(QUICK_RAIL_SLOT.share)} onClick={(e) => onShareClick(e.currentTarget)}
        title="把网页卡片拖到这里分享，或点一下分享选中的网页">
        {shareIcon}<span>{shareText}</span>
      </button>
      <button type="button" className="quick-rail__slot" {...slot(QUICK_RAIL_SLOT.trash, true)} onClick={onTrashClick}
        title="把网页卡片拖到这里删除，或点一下删除选中的网页">
        <Trash2 size={18} /><span>删除</span>
      </button>
    </div>
  );

  if (collapsed) {
    return (
      <>
        <aside className="quick-rail quick-rail--slim" data-tour-id="share-dock-panel" aria-label="快捷面板">
          <button type="button" className="quick-rail__icon" onClick={toggle} aria-label="展开快捷面板" title="展开快捷面板：上传、分享、删除">
            <PanelRightOpen size={17} />
          </button>
        </aside>
        {/* 收起时拖卡片，落点浮在右侧 */}
        {draggingId !== null && <div className="quick-rail__float">{slots}</div>}
      </>
    );
  }

  return (
    <aside className={`quick-rail${narrow ? ' quick-rail--overlay' : ''}`} data-tour-id="share-dock-panel" aria-label="快捷面板" data-quick-upload>
      <input
        ref={fileRef}
        type="file"
        hidden
        accept={accept.join(',')}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          take(files);
        }}
      />
      <div className="quick-rail__head">
        <span>快捷面板</span>
        <button type="button" className="quick-rail__icon" onClick={toggle} aria-label="收起快捷面板" title="收起">
          <PanelRightClose size={16} />
        </button>
      </div>

      <div
        className="quick-rail__drop"
        data-state={state}
        data-over={fileOver || undefined}
        role={state === 'idle' ? 'button' : undefined}
        tabIndex={state === 'idle' ? 0 : undefined}
        aria-label={state === 'idle' ? '拖文件到这里上传并分享，或点这里选择' : undefined}
        onClick={() => state === 'idle' && fileRef.current?.click()}
        onKeyDown={(e) => {
          if (state === 'idle' && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            fileRef.current?.click();
          }
        }}
        {...fileHandlers}
      >
        {state === 'uploading' || state === 'sharing' ? (
          <>
            <MapSpinner size={24} />
            <b>{state === 'uploading' ? uploadLabel : '正在创建分享'}</b>
          </>
        ) : state === 'choosing' ? (
          <>
            <b className="quick-rail__ok"><Check size={16} />{pendingTitle ?? '上传成功'}</b>
            <div className="quick-rail__choices">
              <button type="button" onClick={(e) => { e.stopPropagation(); void choose('none'); }}><Link2 size={14} />无密码分享</button>
              <button type="button" onClick={(e) => { e.stopPropagation(); void choose('password'); }}><Lock size={14} />有密码分享</button>
            </div>
            {error && <span className="quick-rail__err">{error}</span>}
            <button type="button" className="quick-rail__again" onClick={(e) => { e.stopPropagation(); reset(); }}><RotateCcw size={12} />再传一个</button>
          </>
        ) : state === 'done' && result ? (
          <>
            <b className="quick-rail__ok"><Check size={16} />{result.shareUrl ? '链接已复制' : result.title ?? '上传成功'}</b>
            {result.shareUrl && (
              <div className="quick-rail__link">
                <input readOnly value={result.shareUrl} onClick={(e) => { e.stopPropagation(); (e.target as HTMLInputElement).select(); }} />
                <button type="button" onClick={(e) => { e.stopPropagation(); copy(result.shareUrl!); }} aria-label="复制分享链接" title="复制">
                  {copied ? <Check size={14} /> : <Copy size={14} />}
                </button>
              </div>
            )}
            {result.password && <span className="quick-rail__pwd">密码 <code>{result.password}</code></span>}
            <button type="button" className="quick-rail__again" onClick={(e) => { e.stopPropagation(); reset(); }}><RotateCcw size={12} />再传一个</button>
          </>
        ) : (
          <>
            <span className="quick-rail__drop-icon"><UploadCloud size={20} /></span>
            <b>{fileOver ? '松开上传' : '上传并分享'}</b>
            <span>拖文件到这里，或点这里选择</span>
          </>
        )}
      </div>

      {slots}

      <div className="quick-rail__body">{children}</div>
    </aside>
  );
}
