import { useLayoutEffect, type MouseEvent, useEffect, useMemo, useRef, useState, useCallback } from 'react';
import JSZip from 'jszip';
import { resolveZipPath } from '@/lib/resolveZipPath';
import { toast } from '@/lib/toast';
import { ChevronDown, ChevronRight, Folder, FolderOpen, ExternalLink } from 'lucide-react';
import { getFileTypeConfig } from '@/lib/fileTypeRegistry';
import { MapSectionLoader } from '@/components/ui/VideoLoader';
import { FilePreview, type DocBrowserEntry, type EntryPreview } from '@/components/file-preview';
import { useAuthStore } from '@/stores/authStore';

type TreeFile = { kind: 'file'; name: string; path: string };
type TreeDir = { kind: 'dir'; name: string; path: string; children: TreeNode[] };
type TreeNode = TreeFile | TreeDir;

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
};

function basename(path: string): string {
  const p = path.replace(/\/+$/, '');
  const i = p.lastIndexOf('/');
  return i === -1 ? p : p.slice(i + 1);
}

function extOf(name: string): string {
  const i = name.lastIndexOf('.');
  return i === -1 ? '' : name.slice(i).toLowerCase();
}

/** Build a nested folder tree from flat zip file paths (folders first, alpha). */
function buildTree(paths: string[]): TreeNode[] {
  const root: TreeDir = { kind: 'dir', name: '', path: '', children: [] };
  const dirMap = new Map<string, TreeDir>([['', root]]);

  const ensureDir = (dirPath: string): TreeDir => {
    if (dirMap.has(dirPath)) return dirMap.get(dirPath)!;
    const parentPath = dirPath.includes('/') ? dirPath.slice(0, dirPath.lastIndexOf('/')) : '';
    const parent = ensureDir(parentPath);
    const dir: TreeDir = { kind: 'dir', name: basename(dirPath), path: dirPath, children: [] };
    parent.children.push(dir);
    dirMap.set(dirPath, dir);
    return dir;
  };

  for (const full of paths) {
    const parts = full.split('/').filter(Boolean);
    if (parts.length === 0) continue;
    const fileName = parts[parts.length - 1];
    const dirPath = parts.slice(0, -1).join('/');
    const dir = ensureDir(dirPath);
    dir.children.push({ kind: 'file', name: fileName, path: full });
  }

  const sortNodes = (nodes: TreeNode[]): TreeNode[] => {
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const n of nodes) if (n.kind === 'dir') sortNodes(n.children);
    return nodes;
  };
  return sortNodes(root.children);
}

/** Pick the default file: root SKILL.md → any SKILL.md → first *.md → first file. */
function pickDefault(paths: string[], preferred: string): string | null {
  if (paths.length === 0) return null;
  const lower = preferred.toLowerCase();
  const rootExact = paths.find((p) => p.toLowerCase() === lower);
  if (rootExact) return rootExact;
  const anyExact = paths.find((p) => basename(p).toLowerCase() === lower);
  if (anyExact) return anyExact;
  // 兜底（无 SKILL.md）按字母序选，与左侧排序后的文件树一致，
  // 避免"高亮的文件"和"树里第一个文件"对不上（zip 内部顺序不可控）
  const sorted = [...paths].sort((a, b) => a.localeCompare(b));
  const firstMd = sorted.find((p) => extOf(p) === '.md' || extOf(p) === '.markdown');
  if (firstMd) return firstMd;
  return sorted[0];
}

function FileRow({
  node,
  depth,
  selectedPath,
  expanded,
  onToggle,
  onSelect,
}: {
  node: TreeNode;
  depth: number;
  selectedPath: string | null;
  expanded: Set<string>;
  onToggle: (path: string) => void;
  onSelect: (path: string) => void;
}) {
  if (node.kind === 'dir') {
    const isOpen = expanded.has(node.path);
    return (
      <div>
        <button
          type="button"
          onClick={() => onToggle(node.path)}
          className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-[12px] transition-colors hover-bg-soft"
          style={{ paddingLeft: 8 + depth * 14, color: 'var(--text-secondary)' }}
        >
          {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          {isOpen ? <FolderOpen size={13} /> : <Folder size={13} />}
          <span className="truncate">{node.name}</span>
        </button>
        {isOpen &&
          node.children.map((c) => (
            <FileRow
              key={c.path}
              node={c}
              depth={depth + 1}
              selectedPath={selectedPath}
              expanded={expanded}
              onToggle={onToggle}
              onSelect={onSelect}
            />
          ))}
      </div>
    );
  }
  const cfg = getFileTypeConfig(node.name, '');
  const active = selectedPath === node.path;
  const Icon = cfg.icon;
  return (
    <button
      type="button"
      onClick={() => onSelect(node.path)}
      className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-[12px] transition-colors"
      style={{
        paddingLeft: 8 + depth * 14 + 13,
        // 选中行是实心 accent 面：配 --text-primary 只有 2.92:1（浅色 3.13:1）。
        // 走按钮那对已被对比度守卫钉住的 token，别在这儿另立一套前景色。
        background: active ? 'var(--button-primary-bg)' : 'transparent',
        color: active ? 'var(--button-primary-fg)' : 'var(--text-secondary)',
      }}
    >
      <Icon size={13} style={{ color: active ? undefined : cfg.color, flexShrink: 0 }} />
      <span className="truncate">{node.name}</span>
    </button>
  );
}

function scrollToSection(pane: HTMLElement, anchor: string) {
  pane.scrollTop = 0;
  if (!anchor) return;
  let id: string;
  try {
    id = decodeURIComponent(anchor);
  } catch {
    return;
  }
  // 标题使用原始 slug，HTML 锚点经过 rehype-sanitize 后带 user-content- 前缀。
  const target = pane.querySelector('#' + CSS.escape(id))
    ?? pane.querySelector('#' + CSS.escape('user-content-' + id))
    ?? pane.querySelector('a[name="' + CSS.escape('user-content-' + id) + '"]');
  if (!target) return;
  const align = () => target.scrollIntoView({ block: 'start' });
  align();

  // 短文中的图片或图表加载后才撑开正文。读者开始操作后，滚动位置交还给读者。
  const content = pane.firstElementChild;
  if (!content || typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(align);
  const inputs = new AbortController();
  const stop = () => {
    observer.disconnect();
    inputs.abort();
  };
  for (const type of ['wheel', 'touchstart', 'pointerdown']) {
    pane.addEventListener(type, stop, { passive: true, signal: inputs.signal });
  }
  pane.ownerDocument.addEventListener('keydown', stop, { signal: inputs.signal });
  observer.observe(content);
  return stop;
}

export function SkillContentBrowser({
  zipUrl,
  defaultFileName = 'SKILL.md',
  sizeBytes,
}: {
  zipUrl: string;
  defaultFileName?: string;
  sizeBytes?: number;
}) {
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [preview, setPreview] = useState<EntryPreview | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const previewPane = useRef<HTMLDivElement>(null);
  const pendingAnchor = useRef('');
  const stopFollowingAnchor = useRef<(() => void) | undefined>(undefined);
  const filesRef = useRef<Map<string, JSZip.JSZipObject>>(new Map());
  // 仅保留"当前预览"的 blob URL —— 切文件即回收上一个，避免内存堆积
  const currentUrlRef = useRef<string | null>(null);
  // 单调递增序号：解决"快速点 A 再点 B，A 的慢解压后覆盖 B"的竞态
  const loadSeqRef = useRef(0);

  const sizeHint = useMemo(() => {
    if (!sizeBytes) return '';
    const mb = sizeBytes / (1024 * 1024);
    return mb >= 1 ? `（约 ${mb.toFixed(1)} MB）` : `（约 ${Math.max(1, Math.round(sizeBytes / 1024))} KB）`;
  }, [sizeBytes]);

  const revokeUrls = useCallback(() => {
    if (currentUrlRef.current) {
      URL.revokeObjectURL(currentUrlRef.current);
      currentUrlRef.current = null;
    }
  }, []);

  const loadFile = useCallback(async (path: string, anchor = '') => {
    const obj = filesRef.current.get(path);
    if (!obj) return;
    const seq = ++loadSeqRef.current;
    pendingAnchor.current = anchor;
    setSelectedPath(path);
    setExpanded(previous => {
      const next = new Set(previous);
      for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
        next.add(path.slice(0, i));
      }
      return next;
    });
    // 立刻清空旧预览：selectedPath 已同步切到新文件，若保留旧 preview，
    // syntheticEntry 会用新文件名 + 旧 contentType/blob 渲染出错误内容（闪一下）
    setPreview(null);
    const name = basename(path);
    const cfg = getFileTypeConfig(name, '');
    try {
      if (cfg.preview === 'text') {
        const text = await obj.async('string');
        if (loadSeqRef.current !== seq) return; // 已被更晚的选择取代，丢弃
        revokeUrls(); // 切到文本视图：回收上一个 blob URL
        setPreview({ text, fileUrl: null, contentType: '' });
        return;
      }
      const blobRaw = await obj.async('blob');
      if (loadSeqRef.current !== seq) return;
      const mime = MIME_BY_EXT[extOf(name)] || '';
      const blob = mime ? new Blob([blobRaw], { type: mime }) : blobRaw;
      const url = URL.createObjectURL(blob);
      if (loadSeqRef.current !== seq) {
        URL.revokeObjectURL(url); // 创建后才发现已过期，立即回收
        return;
      }
      revokeUrls(); // 回收上一个文件的 blob URL，再挂当前
      currentUrlRef.current = url;
      setPreview({ text: null, fileUrl: url, contentType: mime });
    } catch {
      if (loadSeqRef.current !== seq) return;
      setPreview({ text: '> 该文件读取失败', fileUrl: null, contentType: '' });
    }
  }, [revokeUrls]);

  useEffect(() => {
    let cancelled = false;
    loadSeqRef.current++; // 让上一个 zipUrl 仍在飞的 loadFile 立即作废
    setStatus('loading');
    setError(null);
    setPreview(null);
    setSelectedPath(null);
    revokeUrls();
    filesRef.current = new Map();

    (async () => {
      try {
        // 同源代理端点带 Authorization；外链回退时无 token 也安全 (公开 zip)。
        const token = useAuthStore.getState().token;
        const isProxy = zipUrl.startsWith('/api/');
        const res = await fetch(zipUrl, {
          headers: isProxy && token ? { Authorization: `Bearer ${token}` } : undefined,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        const zip = await JSZip.loadAsync(blob);
        if (cancelled) return;

        const paths: string[] = [];
        zip.forEach((relPath, file) => {
          if (file.dir) return;
          if (relPath.split('/').some((seg) => seg === '__MACOSX' || seg === '.DS_Store')) return;
          paths.push(relPath);
          filesRef.current.set(relPath, file);
        });

        if (paths.length === 0) {
          setTree([]);
          setStatus('ready');
          return;
        }

        setTree(buildTree(paths));
        const def = pickDefault(paths, defaultFileName);

        setExpanded(new Set());
        setStatus('ready');
        if (def) await loadFile(def);
      } catch (e) {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : '解压失败');
        setStatus('error');
      }
    })();

    return () => {
      cancelled = true;
      // 卸载/zipUrl 变更时也作废在飞的 loadFile，否则它过了 staleness 检查
      // 仍会 createObjectURL 写进 currentUrlRef，而 revokeUrls 已先执行，泄漏。
      // loadSeqRef 是普通自增计数器（非 DOM 节点 ref），cleanup 里自增即其用途。
      // eslint-disable-next-line react-hooks/exhaustive-deps
      loadSeqRef.current++;
      revokeUrls();
    };
  }, [zipUrl, defaultFileName, loadFile, revokeUrls]);

  useLayoutEffect(() => {
    if (!preview || !previewPane.current) return;
    stopFollowingAnchor.current = scrollToSection(previewPane.current, pendingAnchor.current);
    return () => stopFollowingAnchor.current?.();
  }, [preview]);

  function followLink(event: MouseEvent<HTMLDivElement>) {
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    const href = link?.getAttribute('href')?.trim();
    if (!selectedPath || !href || href.startsWith('#wikilink/') || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) return;

    // 浏览器会把包内链接当成 MAP 路由，即使文件缺失也不能让它跳走。
    event.preventDefault();
    event.stopPropagation();
    const path = href.startsWith('#') ? selectedPath : resolveZipPath(selectedPath, href);
    if (!path || !filesRef.current.has(path)) {
      toast.error('技能包里找不到这个文件', '请从文件列表中选择其他文件');
      return;
    }
    const hash = href.indexOf('#');
    const fragment = hash < 0 ? '' : href.slice(hash + 1);
    stopFollowingAnchor.current?.();
    if (path === selectedPath) {
      stopFollowingAnchor.current = scrollToSection(event.currentTarget, fragment);
    } else {
      void loadFile(path, fragment);
    }
  }

  const toggleDir = useCallback((path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const syntheticEntry: DocBrowserEntry | undefined = useMemo(() => {
    if (!selectedPath) return undefined;
    return {
      id: selectedPath,
      title: basename(selectedPath),
      isFolder: false,
      sourceType: 'zip',
      contentType: preview?.contentType || '',
      fileSize: 0,
    };
  }, [selectedPath, preview]);

  return (
    // 手机端上下堆叠（文件树限高在上、内容在下），lg 起恢复左右双栏——固定 260px 树曾把手机端预览挤成竖条
    <div className="flex flex-col lg:flex-row h-full min-h-0">
      {/* 左：文件树 */}
      <div
        className="w-full lg:w-[260px] shrink-0 border-b lg:border-b-0 lg:border-r py-2 max-h-[200px] lg:max-h-none"
        style={{
          borderColor: 'var(--border-subtle)',
          minHeight: 0,
          overflowY: 'auto',
          overscrollBehavior: 'contain',
        }}
      >
        {status === 'loading' && <MapSectionLoader text={`正在解压技能包${sizeHint}…`} />}
        {status === 'error' && (
          <div className="px-3 py-4 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            无法读取文件列表
          </div>
        )}
        {status === 'ready' && tree.length === 0 && (
          <div className="px-3 py-4 text-[12px]" style={{ color: 'var(--text-muted)' }}>
            该技能包为空
          </div>
        )}
        {status === 'ready' &&
          tree.map((n) => (
            <FileRow
              key={n.path}
              node={n}
              depth={0}
              selectedPath={selectedPath}
              expanded={expanded}
              onToggle={toggleDir}
              onSelect={loadFile}
            />
          ))}
      </div>

      {/* 右：内容 */}
      <div
        ref={previewPane}
        onClickCapture={followLink}
        onAuxClickCapture={event => { if (event.button === 1) followLink(event); }}
        className="flex-1 min-w-0 px-3 py-3 sm:px-6 sm:py-5"
        style={{ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}
      >
        {status === 'loading' && <MapSectionLoader text={`正在解压技能包${sizeHint}…`} />}
        {status === 'error' && (
          <div className="flex flex-col items-center justify-center gap-4 py-20 text-center">
            <p className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
              无法在线预览该技能包
            </p>
            <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
              {/* 解压库的原始报错对人没用，留在悬停里给排查的人看 */}
              <span title={error ?? undefined}>下载或解压没成功，可以先下载到本地打开。</span>
            </p>
            <a
              href={zipUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="toolbar-fill inline-flex h-8 items-center gap-1.5 px-4 text-[12px] font-semibold text-token-primary"
            >
              <ExternalLink size={13} />
              下载技能包
            </a>
          </div>
        )}
        {status === 'ready' && tree.length === 0 && (
          <div className="py-20 text-center text-[12px]" style={{ color: 'var(--text-muted)' }}>
            该技能包没有可预览的文件
          </div>
        )}
        {status === 'ready' && tree.length > 0 && (
          <FilePreview entry={syntheticEntry} preview={preview} />
        )}
      </div>
    </div>
  );
}

export default SkillContentBrowser;
