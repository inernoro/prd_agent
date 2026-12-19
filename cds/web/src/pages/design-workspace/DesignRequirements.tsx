import { useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { copyTextToClipboard } from '@/lib/clipboard';
import type { DesignBoardFrame, DesignBoardNote } from '../../../../src/shared/design-board';
import type { DesignRequirement, DesignViewerState, DesignWorkspace } from '../../../../src/shared/design-workspace';
import { adoptedFrameworkVersion } from '../../../../src/shared/design-workspace';
import { usePlanningRead } from '../engineering-planning/planning-ui';
import { ReadableNotes } from './DesignMarkdown';
import { designDate, designPath, isNewDesignRequirement, latestDesign, legacyRequirementGroup, scopePath, type DesignCommand } from './design-ui';

export function DesignRequirementList({ workspace, requirements, viewer }: {
  workspace: DesignWorkspace; requirements: DesignRequirement[]; viewer: DesignViewerState;
}) {
  const drafts = new Map(workspace.designs.filter(row => row.designKey).map(row => [row.designKey, row]));
  const pending = requirements.filter(row => !drafts.has(row.designKey));
  const ready = requirements.filter(row => drafts.has(row.designKey));
  const sections = [[pending, '待出稿'], [ready, '已出稿需求']] as const;
  return <>{sections.map(([selected, section]) => {
    if (!selected.length) return null;
    return <section className="dw-surface dw-brief-list" key={section}>
      <h2>{section as string} <small>{selected.length}</small></h2>
      <ul>{selected.map(row => {
        const draft = drafts.get(row.designKey);
        return <li key={row.designKey}>
          <Link className="ep-link" to={'/design?' + new URLSearchParams({ project: workspace.projectId, brief: row.designKey })}>{row.title}</Link>
          {isNewDesignRequirement(row, viewer) && <small className="dw-new-text">新需求</small>}
          <small>{draft ? 'V' + latestDesign(draft).version : row.assignee?.label ?? '等设计方认领'}</small>
          <small>{draft ? '核对稿件与原需求' : '确认细节并发布首稿'}</small>
        </li>;
      })}</ul>
    </section>;
  })}</>;
}

type BoardSnapshot = {
  boardId: string; revision: number; designKey: string; frame: DesignBoardFrame; notes: DesignBoardNote[];
};

// The original board-promotion protocol stores the immutable revision in one
// machine-readable pull instruction. Never substitute the current winner or planVersion.
function useBoardSnapshot(project: string, brief?: DesignRequirement) {
  const id = brief?.planId;
  const boardId = id?.startsWith('BRD-') && brief?.proposalId.startsWith(`BPR-${id}-`) ? id : undefined;
  const prefix = `cdscli design board pull ${boardId} --handoff `;
  const lines = boardId ? brief?.requirements.split(/\r?\n/).filter(line => line.startsWith(prefix)) : undefined;
  const revision = lines?.length === 1 ? Number(lines[0].slice(prefix.length)) : 0;
  const path = boardId && Number.isSafeInteger(revision) && revision > 0 && lines?.[0] === prefix + revision
    ? `${designPath(project)}/boards/${encodeURIComponent(boardId)}/export?handoff=${revision}` : null;
  const [attempt, retry] = useState(0);
  const { data, loading } = usePlanningRead<{ projectId: string; boardId: string; format: string; content: string }>(path, attempt);
  const snapshot = useMemo(() => {
    if (!path || data?.projectId !== project || data.boardId !== boardId || data.format !== 'handoff') return;
    try {
      const selected = JSON.parse(data.content) as BoardSnapshot;
      if (selected.boardId === boardId && selected.revision === revision && selected.designKey === brief?.designKey
          && selected.frame?.code && Array.isArray(selected.notes)) return selected;
    } catch { /* An incomplete export must not redirect the user to another version. */ }
  }, [path, data, boardId, project, revision, brief?.designKey]);
  return { boardId, snapshot, loading, retry: path ? () => retry(n => n + 1) : undefined };
}

function BoardDraftPrompt({ project, brief, snapshot }: { project: string; brief: DesignRequirement; snapshot: BoardSnapshot }) {
  const [clipboard, setClipboard] = useState<{ copied: boolean; text: string }>();
  const prompt = `请按自由画板 ${snapshot.boardId} 的快照 R${snapshot.revision}，把方案「${snapshot.frame.code}」做成第一版设计稿。先核对需求 V${brief.planVersion}、画框批注和需求沟通。沿用这条需求，写清每一步怎么验收，再把稿件链接发给我确认。`;
  return <div className="dw-brief-reply">
    <p>{prompt}</p>
    <button type="button" className="ep-button ep-button--primary" data-action="copy-board-brief-prompt" onClick={async () => {
      const url = new URL('/design?' + new URLSearchParams({ project, brief: brief.designKey }), window.location.origin);
      const text = prompt + '\n' + url.href;
      try { await copyTextToClipboard(text); setClipboard({ copied: true, text }); }
      catch { setClipboard({ copied: false, text }); }
    }}>{clipboard?.copied ? '已复制，发给智能体' : '复制出稿提示词'}</button>
    {clipboard?.copied === false && <label>浏览器未允许自动复制，请手动复制这段话和需求链接。
      <textarea aria-label="出稿提示词" readOnly rows={5} value={clipboard.text} onFocus={event => event.currentTarget.select()} />
    </label>}
  </div>;
}

function StartDesign({ project, requirement, workspace, command, busy, open, board }: {
  project: string; requirement: DesignRequirement; workspace: DesignWorkspace; command: DesignCommand; busy: boolean; open: boolean;
  board: ReturnType<typeof useBoardSnapshot>;
}) {
  const system = workspace.systems?.find(row => row.id === requirement.scope?.systemId);
  const module = system?.modules.find(row => row.id === requirement.scope?.moduleId);
  const frameId = module?.framework ?? system?.framework;
  const frame = workspace.frameworks.find(row => row.id === frameId);
  const version = adoptedFrameworkVersion(frame);
  const folder = 'design/' + requirement.designKey.split('/').at(-1);
  const title = "'" + requirement.title.replaceAll("'", "'\"'\"'") + "'";
  const draftCommand = frame && version !== undefined
    ? `cdscli design scaffold --framework ${frame.id} --framework-version ${version} --dir ${folder} --title ${title}`
    : undefined;
  const scope = { designKey: requirement.designKey, expectedVersion: requirement.planVersion };
  const assigned = requirement.assignee?.id;
  const instructions = <>
    <p>先确认所属模块、框架和未解决的问题，再沿这个接入标识发布首稿。</p>
    <code>cdscli design intake --project {project}</code>
    {!assigned && <code>cdscli design brief-claim {requirement.designKey} --expected-version {requirement.planVersion}</code>}
    {draftCommand ? <code>{draftCommand}</code>
      : <p>先从接入清单选择已采用框架，再用 cdscli design scaffold 建立稿件目录。</p>}
    <code>cdscli design publish --private --intent create --design-key {requirement.designKey} --dir {folder}</code>
  </>;
  return <details className="ep-new dw-brief-start dw-right" data-design-panel="brief-start" open={open || undefined}>
    <summary className="ep-button ep-button--primary" data-action="start-draft">开始出稿</summary>
    <div className="dw-start-panel space-y-3" aria-label={board.boardId ? '画板出稿' : '出稿命令'}>
      {board.boardId ? <>
        {board.snapshot
          ? <BoardDraftPrompt key={board.snapshot.revision} project={project} brief={requirement} snapshot={board.snapshot} />
          : <p>{board.loading ? '正在读取选定方案…' : '请先在需求页核对选定方案，再交给智能体出稿。'}</p>}
        <details><summary>查看接入命令</summary>{instructions}</details>
      </> : instructions}
      {!assigned
        ? <button className="ep-button" type="button" disabled={busy} onClick={() => void command('brief.claim', scope)}>认领需求</button>
        : (assigned === workspace.permissions.actorId || workspace.permissions.steward)
            && <button className="ep-button" type="button" disabled={busy} onClick={() => void command('brief.release', scope)}>交回待认领</button>}
      {assigned && assigned !== workspace.permissions.actorId && <p>当前由 {requirement.assignee?.label} 出稿。可以在需求沟通中确认交接。</p>}
    </div>
  </details>;
}

export function DesignRequirementView({ project, requirement, workspace, command, busy, startOpen }: {
  project: string; requirement?: DesignRequirement; workspace: DesignWorkspace; command: DesignCommand; busy: boolean; startOpen: boolean;
}) {
  const [body, setBody] = useState('');
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const board = useBoardSnapshot(project, requirement);
  const draft = workspace.designs.find(row => requirement && row.designKey === requirement.designKey);
  const group = requirement ? legacyRequirementGroup(requirement, workspace.designs) : undefined;
  const back = scopePath(project, requirement?.scope, group);
  if (!requirement) return <div className="dw-placeholder">当前项目没有这条已交接的需求。 <Link className="ep-link" to={back}>返回设计库</Link></div>;
  const { title, designKey, planVersion, planId, proposalId, sharedAt, replies } = requirement;
  const ref = { designKey, expectedVersion: planVersion };
  const system = workspace.systems?.find(row => row.id === requirement.scope?.systemId);
  const module = system?.modules.find(row => row.id === requirement.scope?.moduleId);
  const folder = module?.name ?? group;
  const assignee = requirement.assignee?.label ?? (draft ? latestDesign(draft).publisher.label : '等设计方认领');
  const planHref = '/engineering-planning?' + new URLSearchParams({ project, kind: 'plan', item: planId });
  const reply = async (event: FormEvent) => {
    event.preventDefault();
    if (body.trim() && await command('brief.reply', { ...ref, body: body.trim() })) setBody('');
  };
  return <div className="dw-brief">
    <header className="dw-row">
      <h1>{title}</h1>
      <span className="ep-badge">{draft ? '已出稿' : '待出稿'}</span>
      {draft ? <Link className="ep-button ep-button--primary dw-right" to={'/design?' + new URLSearchParams({ project, design: draft.id })}>查看稿件</Link>
        : workspace.permissions.write ? <StartDesign project={project} requirement={requirement} workspace={workspace} command={command} busy={busy} open={startOpen} board={board} />
          : <a className="ep-button dw-right" href="#brief-conversation">查看待确认问题</a>}
    </header>
    <dl className="dw-brief-facts dw-surface">
      <div><dt>所属</dt><dd><Link className="ep-link" to={back}>{system ? system.name + ' · ' : ''}{folder}</Link></dd></div>
      <div><dt>交接时间</dt><dd><time dateTime={sharedAt}>{designDate(sharedAt)}</time></dd></div>
      <div><dt>出稿人</dt><dd>{assignee}</dd></div>
      {board.boardId ? <div><dt>来源画板</dt><dd><Link className="ep-link" to={'/design?' + new URLSearchParams({ project, board: board.boardId })}>
        查看当前画板
      </Link></dd></div> : <div><dt>来源计划</dt><dd><Link className="ep-link" to={planHref}>原计划 · V{planVersion}</Link></dd></div>}
    </dl>
    <section className="dw-surface dw-markdown">
      {board.boardId ? <>
        <header className="dw-row"><h2>已确认需求</h2><span className="ep-badge">V{planVersion}</span></header>
        {board.snapshot ? <>
          <p><strong>选定快照 R{board.snapshot.revision}</strong>　{board.snapshot.frame.code} · {board.snapshot.frame.title}</p>
          {board.snapshot.notes.map(note => <div key={note.id}><strong>{note.title}</strong>
            {[note.definition, note.approach, note.tradeoff, note.text].map((text, i) => text && <p key={i}>{text}</p>)}
          </div>)}
          {board.snapshot.frame.comments?.map(comment => <p key={comment.id}><strong>{comment.label}　</strong>{comment.body}</p>)}
          <p className="dw-muted">{draft ? '打开稿件，对照选定方案和简评逐项检查。' : workspace.permissions.write
            ? '点「开始出稿」，复制提示词和需求链接，发给已接入 CDS 的智能体。' : '请有出稿权限的同事根据选定方案出稿。'}</p>
        </> : board.loading ? <p role="status">正在读取选定方案…</p> : <p role="alert">
          {board.retry ? '未能核实选定快照，请重试或联系画板负责人。' : '这条需求没有快照编号，请与画板负责人核对方案。'}
          {board.retry && <button type="button" className="ep-button" onClick={board.retry}>重新读取</button>}
        </p>}
        <details><summary>查看原始交接信息</summary><code>{designKey}</code><ReadableNotes source={requirement.requirements} /></details>
      </> : <>
        <header className="dw-row"><h2>已确认需求</h2><code>{designKey}</code></header>
        <p className="dw-muted">{draft ? '下一步 · 对照原计划核对稿件与讨论' : '下一步 · 确认细节并发布首稿'}</p>
        <ReadableNotes source={requirement.requirements} />
        <small>提案 {proposalId}</small>
      </>}
    </section>
    <section className="dw-surface dw-markdown">
      <h2 id="brief-conversation">需求沟通</h2>
      {replies?.length ? <ol className="dw-brief-replies">{replies.map(row => <li key={row.id}>
        <div className="dw-row"><strong>{row.author.label}</strong><small>{designDate(row.at)}</small></div>
        <ReadableNotes source={row.body} />
      </li>)}</ol> : <p className="dw-muted">有疑问可以在这里和设计智能体确认。</p>}
      {workspace.permissions.feedback && <form className="dw-brief-reply" onSubmit={reply}>
        <textarea aria-label="回复设计需求" rows={3} placeholder="补充信息或提出问题" maxLength={4000} value={body} onChange={event => setBody(event.target.value)} />
        <button className="ep-button ep-button--primary" disabled={busy || !body.trim()}>回复</button>
      </form>}
    </section>
    {workspace.permissions.steward && <footer className="dw-row dw-brief-revoke">{confirmRevoke ? <>
      <span>撤回后，这条需求会从设计接入清单移除。</span>
      <button className="ep-button" type="button" onClick={() => setConfirmRevoke(false)}>取消</button>
      <button className="ep-button" type="button" disabled={busy} onClick={() => void command('brief.revoke', { ...ref, planId })}>确认撤回</button>
    </> : <button className="ep-text-button" type="button" onClick={() => setConfirmRevoke(true)}>撤回需求交接</button>}</footer>}
  </div>;
}
