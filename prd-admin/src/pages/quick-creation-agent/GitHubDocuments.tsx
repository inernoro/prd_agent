import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, FileText, Folder, GitBranch, LockKeyhole } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { ListRow, SearchField } from '@/components/design/ListPage';
import { MapSpinner } from '@/components/ui/VideoLoader';
import {
  getGitHubAuthStatus, listGitHubBranches, listGitHubDocuments, listGitHubRepositories,
  type GitHubAuthStatus, type GitHubDocumentNode, type GitHubRepository,
} from '@/services/real/githubConnect';
import { ConnectStep } from '../document-store/GitHubSyncWizard';
import { isGitHubConnectionBroken, revokedConnectionHint } from '../document-store/githubConnectionState';
import type { GitHubDocument } from './types';

type Props = {
  picked?: GitHubDocument;
  pick: (file?: GitHubDocument) => void;
};

export function GitHubDocuments({ picked, pick }: Props) {
  const [auth, setAuth] = useState<GitHubAuthStatus>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const [repository, setRepository] = useState<GitHubRepository>();
  const [branch, setBranch] = useState('');
  const [path, setPath] = useState('');
  const [choosingBranch, setChoosingBranch] = useState(false);
  useEffect(() => {
    let current = true;
    void getGitHubAuthStatus().then(result => {
      if (!current) return;
      if (!result.success) throw new Error();
      setAuth(result.data);
    }).catch(() => { if (current) setError('暂时无法核对 GitHub 连接，请重试。'); });
    return () => { current = false; };
  }, [attempt]);

  const browse = useCallback((next?: GitHubRepository, ref = next?.defaultBranch ?? '', folder = '', choose = false) => {
    pick();
    setRepository(next);
    setPath(folder);
    setBranch(ref);
    setChoosingBranch(choose);
  }, [pick]);
  const lostConnection = useCallback(() => {
    browse();
    setAuth(current => current && { ...current, usable: 'revoked' });
  }, [browse]);
  const reconnect = useCallback(() => {
    browse();
    setError('');
    setAuth(undefined);
    setAttempt(n => n + 1);
  }, [browse]);
  if (!auth) return error ? <Retry text={error} retry={reconnect} /> : <Loading label="正在核对 GitHub 连接" />;
  if (!auth.connected || auth.usable === 'revoked') return <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto px-5 py-3">
    {(error || revokedConnectionHint(auth)) && <p role="alert">{error || revokedConnectionHint(auth)}</p>}
    <ConnectStep oauthConfigured={auth.oauthConfigured} description="连接自己的 GitHub 账号，选择一份有权使用的仓库文档。只导入你确认的文件。"
      onConnected={reconnect} onError={setError} />
  </div>;
  return <div className="flex min-h-0 flex-1 gap-4 px-5 py-2 max-md:px-3">
    <div className={'flex min-h-0 min-w-0 flex-col gap-2 md:w-[36%]' + (repository ? ' max-md:hidden' : ' max-md:flex-1')}>
      <Repositories active={repository?.id} choose={browse} reconnect={lostConnection} />
    </div>
    {!repository ? <div className="hidden flex-1 items-center justify-center px-6 text-center text-sm leading-6 text-token-secondary md:flex">
      先选仓库，再选 README 或一份 Markdown、纯文本文档。只复制所选文件，仓库不变。
    </div> : <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
      <div className="flex min-w-0 items-center gap-1">
        <Button size="sm" variant="ghost" title="返回仓库列表" aria-label="返回仓库列表" className="md:hidden"
          onClick={() => browse()}><ArrowLeft size={16} /></Button>
        <span className="min-w-0 flex-1 truncate font-medium" title={repository.fullName}>{repository.fullName}</span>
        <Button size="sm" variant="secondary" className="toolbar-fill max-w-[52%]" title={branch}
          aria-label={'选择分支，当前为' + (branch || '未选')} onClick={() => browse(repository, branch, path, !choosingBranch)}>
          <GitBranch className="shrink-0" size={15} /><span className="truncate">{branch || '选择分支'}</span>
        </Button>
      </div>
      {choosingBranch || !branch
        ? <Branches key={repository.id} repository={repository} current={branch} choose={name => browse(repository, name)} reconnect={lostConnection} />
        : <Files key={JSON.stringify([repository.id, branch, path])} repository={repository} branch={branch} path={path}
            picked={picked} pick={pick} open={folder => browse(repository, branch, folder)} reconnect={lostConnection} />}
    </div>}
  </div>;
}

function Loading({ label }: { label: string }) {
  return <div className="flex items-center gap-2 p-3 text-sm text-token-secondary" role="status"><MapSpinner size={15} />{label}</div>;
}

function Retry({ text, retry }: { text: string; retry: () => void }) {
  return <div className="flex flex-wrap items-center gap-2 p-2 text-sm text-token-secondary" role="alert">
    {text}<Button size="sm" onClick={retry}>重试</Button>
  </div>;
}

const list = 'min-h-0 flex-1 overflow-y-auto overscroll-contain p-1 scroll-py-1';
const empty = 'px-2 py-4 text-sm leading-6 text-token-secondary';
type RepoProps = { repository: GitHubRepository; reconnect: () => void };

function Repositories({ active, choose, reconnect }: {
  active?: number; choose: (item: GitHubRepository) => void; reconnect: () => void;
}) {
  const [query, setQuery] = useState('');
  const [repos, setRepos] = useState<GitHubRepository[]>([]);
  const [more, setMore] = useState(false);
  const [page, setPage] = useState(1);
  const [pending, setPending] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setPending(true);
    setFailed(false);
    void listGitHubRepositories(undefined, page, 50).then(result => {
      if (!current) return;
      if (!result.success) {
        if (isGitHubConnectionBroken(result.error.code)) return reconnect();
        throw new Error();
      }
      setRepos(previous => Array.from(new Map([...previous, ...result.data.items].map(r => [r.id, r])).values()));
      setMore(result.data.hasMore);
    }).catch(() => { if (current) setFailed(true); }).finally(() => { if (current) setPending(false); });
    return () => { current = false; };
  }, [page, attempt, reconnect]);
  const keyword = query.trim().toLowerCase().replace(/^https:\/\/github\.com\//, '').replace(/\/$/, '').replace(/\.git$/, '');
  const visible = repos.filter(r => r.fullName.toLowerCase().includes(keyword));
  return <>
    <SearchField className="shrink-0 sm:w-full" value={query} onChange={setQuery} placeholder="查找仓库或粘贴仓库地址" />
    <div className={list} aria-label="GitHub 仓库">
      {visible.map(r => <ListRow key={r.id} selected={r.id === active} title={<span title={r.fullName}>{r.fullName}</span>}
        meta={[r.defaultBranch && `默认分支 ${r.defaultBranch}`, r.isPrivate && <span key="private" className="inline-flex items-center gap-1"><LockKeyhole size={12} />私有</span>]}
        onClick={() => choose(r)} />)}
      {failed ? <Retry text="没能读取仓库列表。" retry={() => setAttempt(n => n + 1)} />
        : pending ? <Loading label="正在读取仓库" /> : <>
          {!visible.length && <p className={empty}>{more ? '已加载的仓库里没有匹配项。' : keyword ? '没找到这个仓库，请核对仓库名或访问权限。' : '当前账号还没有可读取的仓库。'}</p>}
          {more && <Button className="w-full" variant="ghost" onClick={() => setPage(n => n + 1)}>加载更多仓库</Button>}
        </>}
    </div>
  </>;
}

function Branches({ repository, current, choose, reconnect }: RepoProps & { current: string; choose: (branch: string) => void }) {
  const [query, setQuery] = useState('');
  const [branches, setBranches] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    void listGitHubBranches(repository.owner, repository.repo).then(result => {
      if (!live) return;
      if (!result.success) {
        if (isGitHubConnectionBroken(result.error.code)) return reconnect();
        throw new Error();
      }
      setBranches(result.data.items.map(item => item.name));
    }).catch(() => { if (live) setFailed(true); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [repository, reconnect]);
  const filter = query.trim();
  // 大型仓库返回的前几页可能不含默认分支。按完整名称指定时也必须让服务端实际读取目录。
  const names = [...new Set([repository.defaultBranch ?? '', current, ...branches])].filter(name =>
    name && name.toLowerCase().includes(filter.toLowerCase()));
  return <>
    <SearchField value={query} className="shrink-0 sm:w-full" onChange={setQuery} placeholder="搜索或输入完整分支名" />
    <div className={list} aria-label="分支列表">
      {loading && <Loading label="正在读取分支" />}
      {failed && <p role="status" className={empty}>暂时无法列出分支，可选择默认分支或输入完整名称。</p>}
      {filter && !names.includes(filter) && <ListRow title={'读取分支 ' + filter} onClick={() => choose(filter)} />}
      {names.map(name => <ListRow key={name} title={name} selected={name === current}
        trailing={name === repository.defaultBranch ? '默认' : null} onClick={() => choose(name)} />)}
    </div>
  </>;
}

function Files({ repository, branch, path, open, picked, pick, reconnect }: Props & RepoProps & {
  branch: string; path: string; open: (path: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [nodes, setNodes] = useState<GitHubDocumentNode[]>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const input = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void listGitHubDocuments(repository.owner, repository.repo, branch, path, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (!result.success) {
        if (isGitHubConnectionBroken(result.error.code)) return reconnect();
        setError(result.error.code === 'GITHUB_RATE_LIMITED' ? result.error.message : '没能读取目录，请核对分支名和仓库权限。');
        return;
      }
      setNodes(result.data.items);
    }).catch(() => { if (!controller.signal.aborted) setError('暂时无法读取文件列表。'); });
    return () => controller.abort();
  }, [repository, branch, path, attempt, reconnect]);
  const files = (nodes ?? []).filter(n => n.name.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => rank(a) - rank(b));
  return <>
    {path && <Button variant="ghost" className="justify-start" aria-label="返回上级目录" onClick={() => open(path.split('/').slice(0, -1).join('/'))}>
      <ArrowLeft size={15} /><span className="truncate" title={path}>{path}</span>
    </Button>}
    {nodes && nodes.length > 6 && <SearchField value={query} className="shrink-0 sm:w-full" onChange={value => {
      setQuery(value);
      if (input.current) input.current.scrollTop = 0;
    }} placeholder="在此目录查找文档或文件夹" />}
    {error ? <Retry text={error} retry={() => setAttempt(n => n + 1)} /> : !nodes ? <Loading label="正在读取目录" /> :
      <div ref={input} className={list} aria-label="仓库文档">
        {!files.length && <p className={empty}>{query ? '此目录下没有匹配项。' : '这里没有 Markdown 或纯文本文档，请换一个目录或分支。'}</p>}
        {files.map(n => {
          const folder = n.type === 'dir';
          const selected = !folder && picked?.path === n.path;
          const unavailable = !folder && (!n.sha || !n.size || n.size > 1024 * 1024);
          const Icon = folder ? Folder : FileText;
          return <ListRow key={n.path} selected={selected}
            title={<span className="flex min-w-0 items-center gap-2"><Icon size={16} className="shrink-0" />
              <span className="truncate" title={n.name}>{n.name}</span></span>}
            meta={unavailable ? [!n.sha ? '请刷新后重试' : !n.size ? '空文件' : '文件较大，请下载后上传'] : undefined}
            trailing={selected ? <Check size={17} aria-label="已选择" /> : !folder && !!n.size ? (n.size / 1024).toFixed(1) + ' KB' : undefined}
            onClick={unavailable ? undefined : () => {
              if (folder) open(n.path);
              else pick(selected ? undefined : { owner: repository.owner, repo: repository.repo, branch, path: n.path, sha: n.sha! });
            }} />;
        })}
      </div>}
  </>;
}

function rank(item: GitHubDocumentNode) {
  if (/^readme\.(md|markdown|txt)$/i.test(item.name)) return 0;
  return item.type === 'dir' ? 2 : 1;
}
