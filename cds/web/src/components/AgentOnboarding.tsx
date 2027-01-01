import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowLeft, ArrowRight, Bot, Check, ChevronDown, ChevronRight, CircleCheck, CircleHelp,
  Cloud, Copy, FolderCheck, FolderGit2, KeyRound, Laptop, Link2, LockKeyhole, Play, RefreshCw, ShieldCheck,
} from 'lucide-react';
import { AGENT_APPROVAL_POLICY } from '../../../src/shared/agent-approval-policy';
import { apiRequest } from '@/lib/api';
import { copyTextToClipboard } from '@/lib/clipboard';
import { launcherTarget, repositoryPrompt, type AgentPageContext } from '@/lib/agent-onboarding';
import { cloudInstallTemplate } from '@/lib/cloud-install-template';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { useVisualViewport } from '@/hooks/useVisualViewport';
import type { AgentProjectOption } from './SkillDownloadDialog';
import './AgentOnboarding.css';

type Mode = 'local' | 'cloud';
type Page = 'home' | 'policy' | 'help' | 'status' | 'connections';
type Read = { at: string; environment: Mode };
type Row = { id: string; label: string; setupRead?: Read; usable?: boolean; revokedAt?: string; expiresAt?: string };
type IssueResult = { keyId: string } | { uncertain: true };
type Device = { label: string; downstream?: { keyId: string; projectId: string; setupRead?: Read }[] };
type Props = {
  projects: AgentProjectOption[];
  canManage?: boolean;
  context?: AgentPageContext;
  projectsLoading?: boolean;
  projectsError?: string;
  onReloadProjects?: () => void;
  onOpenChange: (open: boolean) => void;
  onTools: () => void;
};

export function AgentOnboarding(props: Props) {
  const [mode, setMode] = useState<Mode>('local');
  const [choice, setChoice] = useState<string>();
  // Retain only the non-secret outcome when the project picker changes, so
  // returning to the same project cannot repeat an uncertain or successful POST.
  const [outcomes, setOutcomes] = useState(new Map<string, IssueResult>());
  const target = launcherTarget(props.projects, props.context?.pagePath || '/');
  const pinned = target.kind === 'project' ? target.projectId : '';
  const project = props.projects.find(p => p.id === (choice ?? pinned));
  const blocked = Boolean(props.projectsLoading || props.projectsError || target.kind === 'conflict'
    || (choice && choice !== project?.id));
  return <Dialog open onOpenChange={props.onOpenChange}>
    <Panel key={project?.id || 'automatic'} {...props} project={project} pinned={pinned}
      outcome={project && outcomes.get(project.id)}
      remember={result => { if (project) setOutcomes(old => new Map(old).set(project.id, result)); }}
      blocked={blocked} choose={setChoice} mode={mode} onMode={setMode} />
  </Dialog>;
}

function Panel({ projects, project, projectsLoading, projectsError, onReloadProjects, pinned, blocked,
  choose, mode, onMode, canManage, onTools, outcome, remember }: Props & {
    outcome?: IssueResult; remember: (result: IssueResult) => void;
    project?: AgentProjectOption; pinned: string; blocked: boolean; choose: (id: string) => void;
    mode: Mode; onMode: (mode: Mode) => void;
  }) {
  const [page, setPage] = useState<Page>('home');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);
  const [refetch, setRefetch] = useState(0);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [allowIssue, setAllowIssue] = useState(false);
  const issuedId = outcome && 'keyId' in outcome ? outcome.keyId : '';
  const [needsCopy, setNeedsCopy] = useState(false);
  const uncertain = Boolean(outcome && 'uncertain' in outcome);
  const secret = useRef('');
  const alive = useRef(false);
  const writing = useRef(false);
  const picker = useRef<HTMLSelectElement>(null);
  const reader = useRef<HTMLDivElement>(null);
  const viewport = useVisualViewport();
  const small = viewport.width < 768;
  const cloud = mode === 'cloud';
  const home = page === 'home';
  const origin = window.location.origin;
  const path = project ? `/api/projects/${encodeURIComponent(project.id)}/agent-keys` : '';
  const prompt = repositoryPrompt(origin, project?.id);
  const title = { home: '接入 Agent', policy: '审批方式', help: cloud ? '云端怎么填' : '本地怎么保存',
    status: '接入状态', connections: '管理连接' }[page];

  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; secret.current = ''; };
  }, []);
  useEffect(() => {
    if (!notice) return;
    const id = window.setTimeout(() => setNotice(''), 3600);
    return () => window.clearTimeout(id);
  }, [notice]);
  useEffect(() => {
    reader.current?.scrollTo(0, 0);
    setNotice('');
  }, [page, mode]);
  useEffect(() => {
    if (!project || blocked || !(cloud || page === 'connections' || page === 'status')) return;
    const controller = new AbortController();
    const signal = controller.signal;
    let timer: number | undefined;
    async function load() {
      setReading(true);
      try {
        if (canManage && cloud) {
          const data = await apiRequest<{ keys: Row[]; canIssueRestrictedPermissions: boolean }>(path, { signal });
          if (signal.aborted) return;
          setRows(data.keys);
          setAllowIssue(data.canIssueRestrictedPermissions === true);
        } else {
          const data = await apiRequest<{ rows: { activeCredentials: Device[] }[] }>('/api/me/devices', { signal });
          if (signal.aborted) return;
          setRows(data.rows.flatMap(row => row.activeCredentials).flatMap(d => (d.downstream ?? []).filter(k => k.projectId === project?.id)
            .map(k => ({ id: k.keyId, label: d.label, setupRead: k.setupRead }))));
          setAllowIssue(false);
        }
        setReadError(false);
      } catch {
        if (signal.aborted) return;
        setRows([]);
        setReadError(true);
        setAllowIssue(false);
      } finally {
        if (!signal.aborted) {
          setReading(false);
          if (page === 'status') timer = window.setTimeout(load, 8000);
        }
      }
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [project?.id, path, canManage, blocked, cloud, page, refetch]);

  async function copy(value: string, message: string) {
    try {
      await copyTextToClipboard(value);
      if (alive.current) setNotice(message);
    } catch {
      if (alive.current) setNotice('浏览器未允许复制，请保持页面在前台后重试。');
    }
  }

  // Signing is an explicit user action. Never retry a POST or read an existing key back.
  async function issue() {
    if (!project || !cloud || !allowIssue || blocked || writing.current || uncertain || (issuedId && !secret.current)) return;
    writing.current = true;
    setLoading(true);
    try {
      if (!secret.current) {
        const result = await apiRequest<{ keyId: string; plaintext: string }>(path, {
          method: 'POST', retryTransient: false, body: { label: `云工作区 · ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`, projectAccess: 'rw' },
        });
        if (!alive.current) return;
        if (!result.keyId || !result.plaintext?.startsWith('cdsp_')) throw new Error();
        remember({ keyId: result.keyId });
        secret.current = result.plaintext;
        setRefetch(v => v + 1);
      }
      try {
        // Do not use the textarea fallback for a credential.
        await navigator.clipboard.writeText(secret.current);
        secret.current = '';
        if (alive.current) {
          setNeedsCopy(false);
          setNotice('已复制一次，立即粘贴到云工作区密钥栏。');
        }
      } catch {
        if (alive.current) {
          setNeedsCopy(true);
          setNotice('已生成，复制失败。请保持页面打开并重试复制，无需再生成。');
        }
      }
    } catch {
      if (alive.current) remember({ uncertain: true });
    } finally {
      writing.current = false;
      if (alive.current) setLoading(false);
    }
  }

  const current = rows.find(row => row.id === issuedId);
  const valid = (row: Row) => !row.revokedAt && row.usable !== false && (!row.expiresAt || Date.parse(row.expiresAt) > Date.now());
  const history = rows.filter(row => row.setupRead?.environment === mode && valid(row))
    .sort((a, b) => Date.parse(b.setupRead!.at) - Date.parse(a.setupRead!.at));
  const confirmed = cloud && current && valid(current) && current.setupRead?.environment === 'cloud';
  const scoped = project && !blocked;
  const tab = (id: Mode) => <button type="button" aria-pressed={mode === id} disabled={loading || needsCopy}
    onClick={() => { if (mode === id) return; onMode(id); setRows([]); setAllowIssue(false); setReadError(false); }}>
    {id === 'local' ? <><Laptop />本地开发</> : <><Cloud />云端开发</>}
  </button>;
  function openPicker() {
    const select = picker.current;
    if (!select) return;
    select.focus();
    try { select.showPicker(); } catch { select.click(); }
  }
  const field = (key: 'CDS_HOST' | 'CDS_PROJECT_KEY') => {
    const sensitive = key === 'CDS_PROJECT_KEY';
    return <div className="on-field">
      <div className="on-grow">
        <div className="on-line">
          <button type="button" className="on-code" aria-label={`复制变量名 ${key}`}
            onClick={() => void copy(key, '变量名已复制')}>{key}<Copy /></button>
          <span className={sensitive ? 'on-chip secure' : 'on-chip'}>{sensitive && <LockKeyhole />}{sensitive ? '密钥' : '普通变量'}</span>
        </div>
        <p className="on-detail">{!sensitive ? origin : issuedId ? needsCopy ? '仅保留至本窗口关闭' : '请先粘贴到密钥栏，关闭后无法找回'
          : !scoped ? '填已有密钥，由 Agent 核对归属' : allowIssue ? '新密钥仅可读写本项目，复制一次' : '填入已有项目密钥，无需管理员 Key'}</p>
      </div>
      {!sensitive ? <button className="on-copy" onClick={() => void copy(origin, '站点地址已复制')}><Copy />复制地址</button>
        : scoped && allowIssue && !uncertain ? <button className="on-copy"
          disabled={loading || Boolean(issuedId && !needsCopy) || !window.isSecureContext}
          onClick={() => void issue()}>{issuedId && !needsCopy ? <Check /> : <KeyRound />}
          {loading ? '处理中' : needsCopy ? '重试复制' : issuedId ? '已复制' : '生成并复制'}</button>
          : !scoped && canManage && projects.length > 0 ? <button className="on-copy" onClick={openPicker}>选择项目</button> : null}
    </div>;
  };
  return <DialogContent frame sheet={small} className="cds-onboard max-w-none" style={{ width: '42rem', maxHeight: small ? '94dvh' : '90dvh' }}>
    <header className="on-head">
      {home ? <span className="on-bot"><Bot /></span> :
        <button aria-label="返回接入" onClick={() => setPage('home')}><ArrowLeft /></button>}
      <DialogTitle className="on-grow">{title}</DialogTitle>
      {page !== 'policy' && <button onClick={() => setPage('policy')}><ShieldCheck />审批方式</button>}
      <DialogDescription className="sr-only">按当前仓库和账号核对项目授权，选择本地或云端开发。</DialogDescription>
    </header>
    {home && <div role="group" aria-label="开发环境" className="on-modes">{tab('local')}{tab('cloud')}</div>}
    <div className="on-scroll" ref={reader}>
      {home && <>
        <div className="on-context">
          <label className="on-target">
            <FolderGit2 /><strong>{projectsLoading ? '正在核对项目' : blocked ? '目标项目不可用' : project?.name || '按当前仓库识别'}</strong>
            {!pinned && !blocked && <>
              <ChevronDown />
              <select ref={picker} aria-label="指定目标项目" disabled={loading || needsCopy} value={project?.id ?? ''} onChange={e => choose(e.target.value)}>
                <option value="">按当前仓库识别</option>
                {projects.map(item => <option key={item.id} value={item.id}>{item.name} · {item.slug}</option>)}
              </select>
            </>}
          </label>
          <button onClick={() => setPage('connections')}>管理连接<ChevronRight /></button>
        </div>
        {blocked ? <div role="status" className="on-box">{projectsLoading ? '正在读取当前账号的项目…' :
          projectsError || '页面项目不在可访问列表或多个项目标识冲突。请从目标项目重新打开，未切换项目。'}
          {!projectsLoading && onReloadProjects && <button onClick={onReloadProjects}><RefreshCw />重新读取</button>}
        </div> : <>
          <p className="on-meta">{project ? <>{pinned ? '当前页面' : '手动指定'} · {project.githubRepoFullName || project.slug} · 仍需仓库一致</> :
            '按 Git 地址和本人权限匹配，多个项目时再选择。'}</p>
          {cloud ? <>
            <div className="on-row"><h3>在云工作区配置两项</h3><button onClick={() => setPage('help')}><CircleHelp />填在哪里</button></div>
            <div className="on-vault">{field('CDS_HOST')}{field('CDS_PROJECT_KEY')}</div>
            {uncertain && <p className="on-warning" role="alert">未能确认签发结果。请先到管理连接核对，不会自动重发。</p>}
            {scoped && allowIssue && !window.isSecureContext && <p className="on-warning">请在 HTTPS 站点生成和复制密钥。</p>}
            {readError && <p className="on-warning">未能读取连接，已保留原密钥。<button onClick={() => setRefetch(v => v + 1)}>重新读取</button></p>}
            <p className="on-note"><Play />已有站点只填密钥。保存后启动新任务，Agent 会核对仓库并读取项目。</p>
            <p className="on-note"><Link2 />{!project ? '已有配置直接用。新建密钥需先明确目标项目。' : '已有配置直接用。密钥只填在云端，勿发到对话中。'}</p>
          </> : <>
            <div className="on-chain" aria-hidden="true">
              <span><Copy />复制指令</span><ArrowRight /><span><Bot />交给 Agent</span><ArrowRight /><span><FolderCheck />本机保存</span>
            </div>
            <div className="on-row"><h3>发给本地 Agent</h3><button onClick={() => setPage('help')}><CircleHelp />保存在哪里</button></div>
            <div className="on-box"><div className="on-line"><ShieldCheck />指令不含密钥</div><p>{prompt}</p></div>
            <p className="on-note"><Laptop />同一用户换 Agent 时复用授权。新电脑首次接入需本人确认。</p>
          </>}
        </>}
      </>}
      {page === 'policy' && <>
        <p>{AGENT_APPROVAL_POLICY.summary}</p>
        {AGENT_APPROVAL_POLICY.rules.map(rule => <section key={rule.id}><h3>{rule.label}</h3><p>{rule.when}{rule.action}</p></section>)}
        <p>{AGENT_APPROVAL_POLICY.grouping}</p>
      </>}
      {page === 'help' && (cloud ? <>
        <section><h3>工作区设置 → 环境变量</h3><p>CDS_HOST 填 {origin}。平台已经预设同一地址时跳过。</p></section>
        <section><h3>密钥 → 运行时可用</h3><p>CDS_PROJECT_KEY 填已有项目密钥。只在安装期间可见的密钥不能用于新任务，切勿改填普通变量。</p></section>
        <section><h3>启动一次新任务</h3><p>已安装公共技能的 Agent 会执行项目自检。无需填写项目 ID。没有预装技能的环境，可在工作区初始化脚本中加入以下模板。</p>
          <button className="on-copy" disabled={!window.isSecureContext} onClick={() => void copy(cloudInstallTemplate(origin), '安装模板已复制，不含密钥')}><Copy />复制云端安装模板</button>
          {!window.isSecureContext && <p>请从 HTTPS 站点复制安装模板。</p>}
        </section>
      </> : <>
        <section><h3>当前系统用户的私有目录</h3><p>新连接存放在用户目录的 .cds 下，不把密钥写入项目或对话。已接入的旧工作区仍可沿用原连接。</p></section>
        <section><h3>按站点、账号、仓库和项目核对</h3><p>只匹配完整 Git 来源。同名仓库或不同站点不能直接复用。仓库匹配不会增加权限。</p></section>
      </>)}
      {page === 'connections' && <>
        <section><h3>{project?.name || '我的设备'}</h3><p>同一账号的新设备可沿用项目授权。不要把原来的密钥复制到另一台电脑。</p></section>
        <a href="/personal-settings"><Laptop />查看我的设备<ChevronRight /></a>
        {canManage && <a href={`/cds-settings${scoped ? '?project=' + encodeURIComponent(project.id) : ''}#access-keys`}><KeyRound />管理 Agent Key<ChevronRight /></a>}
        <button onClick={() => setPage('status')}>查看接入状态<ChevronRight /></button>
      </>}
      {page === 'status' && <>
        <section aria-live="polite"><h3>{readError ? '暂时无法核对连接' : !scoped || !issuedId ? '请在 Agent 中查看本次回执' :
          confirmed ? '已读取目标项目' : current && !valid(current) ? '当前密钥不可用' : '等待项目读取回执'}</h3>
        <p>{confirmed ? `${project?.name} · ${new Date(current.setupRead!.at).toLocaleString()}` :
          '新任务必须读到运行时配置并核对 Git 仓库。站点收不到请求时，请检查变量的生效阶段和 Agent 的自检结果。'}</p></section>
        {scoped && !readError && <section><h3>最近的{cloud ? '云端' : '本地'}读取记录</h3>
          <p>只显示本站最近 24 小时内的读取。服务重启后可重新自检，无需再次授权。</p>
          {history.slice(0, 5).map(item => <p className="on-note" key={item.id}><CircleCheck />{item.label} · {new Date(item.setupRead!.at).toLocaleString()}</p>)}
          {!history.length && <p>{reading ? '查询中…' : '暂无匹配的记录'}</p>}
        </section>}
        {scoped && <button disabled={reading} onClick={() => setRefetch(v => v + 1)}><RefreshCw />刷新状态</button>}
        {cloud && <button onClick={() => setPage('help')}><CircleHelp />排查云端配置</button>}
      </>}
    </div>
    {notice && <p className="on-notice" role="status">{notice}</p>}
    <footer className="on-foot">
      {home && <button disabled={loading || needsCopy} onClick={onTools}>更多工具</button>}
      <button data-mobile-primary-cta className="on-primary" disabled={home && (blocked || loading || needsCopy)}
        onClick={() => !home ? setPage('home') : cloud ? setPage('status') : void copy(prompt, '已复制，请发给当前仓库的 Agent。')}>
        {!home ? <><ArrowLeft />返回接入</> : cloud ? <><RefreshCw />查看接入状态</> : <><Copy />复制接入指令</>}
      </button>
    </footer>
  </DialogContent>;
}
