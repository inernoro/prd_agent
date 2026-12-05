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

function readCollapsed() {
  try { return localStorage.getItem(COLLAPSE_KEY) === '1'; } catch { return false; }
}

/**
 * 网页页右侧的快捷面板。
 *
 * 上面一层常驻：拖文件上传，把卡片拖到「分享」「删除」，点一下也能对选中的网页做同样的事。
 * 下面一层是 children：没选中、选中一个、选中多个时各放各的内容。
 * 可以折叠成一列图标，折起来仍能拖能点；窗口窄于 1280 时只显示那一列。
 */
export function QuickRail({
  mime,
  accept,
  onFiles,
  isShared,
  onShareClick,
  onTrashClick,
  shareLabel = '分享',
  children,
}: {
  mime: string;
  accept: readonly string[];
  onFiles: (files: File[]) => Promise<QuickUploadOutcome | void>;
  /** 正在拖的那张已经分享过时，「分享」槽换成「取消分享」 */
  isShared: (id: string) => boolean;
  onShareClick: (anchor: HTMLElement) => void;
  onTrashClick: () => void;
  /** 选中多个时页面会传「分享合集」 */
  shareLabel?: string;
  children: React.ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [fileOver, setFileOver] = useState(false);
  const [state, setState] = useState<UploadState>('idle');
  const [result, setResult] = useState<QuickUploadResult | null>(null);
  const [pending, setPending] = useState<QuickUploadOutcome['createShare'] | null>(null);
  const [pendingTitle, setPendingTitle] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const toggle = () => setCollapsed((c) => {
    const next = !c;
    try { localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0'); } catch { /* 存不下就只在本次生效 */ }
    return next;
  });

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
    setState('uploading');
    setResult(null);
    setError(null);
    onFiles(files).then((outcome) => {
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

  const fileHandlers = {
    onDragOver: (e: React.DragEvent) => {
      if (state !== 'idle' || !Array.from(e.dataTransfer.types).includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setFileOver(true);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFileOver(false);
    },
    onDrop: (e: React.DragEvent) => {
      if (state !== 'idle' || !Array.from(e.dataTransfer.types).includes('Files')) return;
      e.preventDefault();
      setFileOver(false);
      take(Array.from(e.dataTransfer.files));
    },
  };

  const unshare = draggingId !== null && isShared(draggingId);
  const share = {
    icon: unshare ? <Link2Off size={17} /> : <Share2 size={17} />,
    label: unshare ? '取消分享' : shareLabel,
  };
  const armed = draggingId !== null || undefined;
  const slot = (key: string, danger?: boolean) => ({
    'data-dock-slot': key,
    'data-dock-mime': mime,
    'data-armed': armed,
    'data-danger': danger || undefined,
  });

  const input = (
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
  );

  if (collapsed) {
    return (
      <aside className="quick-rail quick-rail--slim" data-tour-id="share-dock-panel" aria-label="快捷面板">
        {input}
        <button type="button" className="quick-rail__icon" onClick={toggle} aria-label="展开快捷面板" title="展开">
          <PanelRightOpen size={17} />
        </button>
        <SlimStack
          state={state}
          fileOver={fileOver}
          fileHandlers={fileHandlers}
          onPick={() => (state === 'idle' ? fileRef.current?.click() : toggle())}
          share={share}
          slot={slot}
          onShareClick={onShareClick}
          onTrashClick={onTrashClick}
        />
      </aside>
    );
  }

  return (
    <aside className="quick-rail" data-tour-id="share-dock-panel" aria-label="快捷面板">
      {input}
      {/* 窗口不够宽时整栏换成一列图标，内容区不被挤 */}
      <div className="quick-rail__slim-only">
        <SlimStack
          state={state}
          fileOver={fileOver}
          fileHandlers={fileHandlers}
          onPick={() => state === 'idle' && fileRef.current?.click()}
          share={share}
          slot={slot}
          onShareClick={onShareClick}
          onTrashClick={onTrashClick}
        />
      </div>
      <div className="quick-rail__full">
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
          data-tour-id="webpages-dropzone"
          role={state === 'idle' ? 'button' : undefined}
          tabIndex={state === 'idle' ? 0 : undefined}
          aria-label={state === 'idle' ? '拖文件到这里上传，或点这里选择' : undefined}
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
              <b>{state === 'uploading' ? '正在上传' : '正在创建分享'}</b>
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
              <UploadCloud size={22} />
              <b>{fileOver ? '松开上传' : '拖文件到这里上传'}</b>
              <span>{accept.slice(0, 4).join(' ')} · 或点这里选择</span>
            </>
          )}
        </div>

        <div className="quick-rail__slots">
          <button type="button" className="quick-rail__slot" {...slot(QUICK_RAIL_SLOT.share)} onClick={(e) => onShareClick(e.currentTarget)}>
            {share.icon}<span>{share.label}</span>
          </button>
          <button type="button" className="quick-rail__slot" {...slot(QUICK_RAIL_SLOT.trash, true)} onClick={onTrashClick}>
            <Trash2 size={17} /><span>删除</span>
          </button>
        </div>

        <div className="quick-rail__body">{children}</div>
      </div>
    </aside>
  );
}

function SlimStack({ state, fileOver, fileHandlers, onPick, share, slot, onShareClick, onTrashClick }: {
  state: UploadState;
  fileOver: boolean;
  fileHandlers: Record<string, (e: React.DragEvent) => void>;
  onPick: () => void;
  share: { icon: React.ReactNode; label: string };
  slot: (key: string, danger?: boolean) => Record<string, unknown>;
  onShareClick: (anchor: HTMLElement) => void;
  onTrashClick: () => void;
}) {
  const busy = state === 'uploading' || state === 'sharing';
  return (
    <div className="quick-rail__stack">
      <button type="button" className="quick-rail__tile" data-over={fileOver || undefined} onClick={onPick} {...fileHandlers}
        title={busy ? '正在处理' : state === 'idle' ? '上传：拖文件到这里，或点一下选择' : '上传完成，展开看链接'}>
        {busy ? <MapSpinner size={17} /> : state === 'idle' ? <UploadCloud size={17} /> : <Check size={17} />}
        <span>上传</span>
      </button>
      <button type="button" className="quick-rail__tile" {...slot(QUICK_RAIL_SLOT.share)} onClick={(e) => onShareClick(e.currentTarget)} title={share.label}>
        {share.icon}<span>{share.label === '取消分享' ? '取消' : '分享'}</span>
      </button>
      <button type="button" className="quick-rail__tile" {...slot(QUICK_RAIL_SLOT.trash, true)} onClick={onTrashClick} title="删除">
        <Trash2 size={17} /><span>删除</span>
      </button>
    </div>
  );
}
