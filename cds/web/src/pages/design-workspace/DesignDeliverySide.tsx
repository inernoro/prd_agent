import { useState } from 'react';
import { ArrowRight, Check, PanelRightClose, RotateCcw } from 'lucide-react';
import type { DesignEntry, DesignRequirement, DesignTheme, DesignVersion, DesignWorkspace } from '../../../../src/shared/design-workspace';
import { designVisualKey } from '../../../../src/shared/design-visual';
import { isDesignPhoneViewport, type DesignCommand } from './design-ui';
import { DesignThumbnail, useDesignThumbnails } from './DesignGallery';
import { rationaleOrder } from './DesignRationale';
import { changedScreens, HighlightStrip, Highlights, highlightKindNames, isNewScreen } from './DesignHighlights';
import { DesignConversation, designThreads, type CommentDraft, type DesignThread } from './DesignConversation';
export type DesignFullView = 'need' | 'notes' | 'delivery';

/* V25 把右栏合成「这一版 · 对话」两页。V26（用户：两个页签把画面和要点挤在一起，不好看；按三个按钮来：画面、要点、评论，评论就是原来的对话）：
 *   画面 —— 演示流程：当前这一步、下一步、按区域分组的缩略图；
 *   要点 —— 这一版解决什么（放最上面）→ 这一屏要做到什么，和验收、交付说明、源码差异、交接清单的链接；
 *   评论 —— 这份稿件的全部对话（不再只看这一版），时间线、已商定的结论、在画面上评论都在这里。
 * 地址：pane 不写是「画面」，pane=points 是「要点」，pane=comments 是「评论」；旧地址 pane=deliver 打开「要点」。 */
export type SideTab = 'demo' | 'points' | 'comments' | 'deliver';
type Open = (view: DesignFullView, extra?: Record<string, string>) => void;
type Permissions = NonNullable<DesignWorkspace['permissions']>;

const plain = (text: string) => text.replace(/[*_`]/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').trim();
/* 思路里的要点：顶层列表项（缩进的「原因」接在后面，「放弃」不列），或表格的「选了什么」一列；没有列表时取第一段。
 * V26：以前把缩进的「原因：」「放弃：」也当成要点，和「这一版解决什么」混在一起 */
function points(body: string) {
  const raw = body.split(/\r?\n/);
  const items: string[] = [];
  for (const line of raw) {
    const top = /^([-*]|\d+[.、])\s+/.test(line);
    const sub = /^\s+([-*]|\d+[.、])\s+/.test(line);
    if (top) items.push(plain(line.replace(/^([-*]|\d+[.、])\s+/, '')));
    else if (sub && items.length) {
      const text = plain(line.trim().replace(/^([-*]|\d+[.、])\s+/, ''));
      if (/^原因[：:]/.test(text)) items[items.length - 1] += `（${text.replace(/^原因[：:]\s*/, '')}）`;
    }
  }
  const lines = raw.map(line => line.trim());
  const table = lines.filter(line => line.startsWith('|') && !/^\|\s*-/.test(line)).slice(1).map(line => line.split('|').map(cell => plain(cell)).filter(Boolean))
    .filter(cells => cells.length >= 2).map(cells => `${cells[0]}：${cells[1]}`);
  const first = lines.find(line => line && !/^[#>|]/.test(line));
  return items.length ? items : table.length ? table : first ? [plain(first)] : [];
}

export function DesignDeliverySide({ entry, version, screenId, permissions, tab, theme, onTab, open, onCollapse, onScreen, onAccept,
  command, busy, thread, onThread, onPin, draft, onDraftCancel, onDraftSubmit, onVersion, onOriginal, onDiscussion, onWrong,
  order, onOrder, all, onAll }: {
  entry: DesignEntry; version: DesignVersion; screenId?: string; requirement?: DesignRequirement; permissions?: Permissions;
  tab: SideTab; theme: DesignTheme; onTab: (tab: SideTab) => void; open: Open; onCollapse: () => void;
  onScreen: (id: string) => void; onAccept: () => void;
  onVersion: (version: number, screen?: string) => void; onDiscussion: (version: number) => void; onWrong?: (version: number) => void;
  onOriginal: (key: string) => void;
  order: ScreenOrder; onOrder: (order: ScreenOrder) => void; all: boolean; onAll: (all: boolean) => void;
  command?: DesignCommand; busy?: boolean; thread?: string; onThread: (key?: string) => void; onPin?: () => void;
  draft?: CommentDraft; onDraftCancel?: () => void; onDraftSubmit?: (body: string) => Promise<boolean>;
}) {
  const threads = designThreads(entry);
  const waiting = threads.filter(row => row.state !== 'closed').length;
  const pane: SideTab = tab === 'comments' ? 'comments' : tab === 'points' || tab === 'deliver' ? 'points' : 'demo';
  const tabs: [SideTab, string, number?][] = [['demo', '画面'], ['points', '要点'], ['comments', '评论', waiting || undefined]];
  /* 谁能确认商定：反馈是发起人或管理员（和「反馈和资料」页的关闭权限一样），评论是能核对的人 */
  const canAgree = (row: DesignThread) => row.kind === 'feedback'
    ? Boolean(!row.feedback?.stage && permissions?.feedback && (permissions.human ?? permissions.review)
      && (permissions.steward || row.authorId === permissions.actorId))
    : Boolean(permissions?.review && (permissions.steward || row.authorId === permissions.actorId)
      && entry.versions.some(version => Object.hasOwn(version.resolves, row.id)));
  return <aside className="dw-sp dw-sp25 dw-sp26" aria-label="画面、要点和评论" data-pane={pane}>
    <header className="dw-sp-head">
      <nav className="dw-sp-tabs" role="tablist" aria-label="右侧面板">{tabs.map(([key, label, n]) =>
        <button key={key} type="button" role="tab" aria-label={label} aria-selected={pane === key} data-pane={key} onClick={() => onTab(key)}>{label}{n ? <small>{n}</small> : null}</button>)}</nav>
      <button type="button" className="ep-button ep-icon-button" aria-label="收起右栏" data-action="side-collapse" onClick={onCollapse}><PanelRightClose /></button>
    </header>
    <div className="dw-sp-body">
      {pane === 'demo' && <Flow entry={entry} version={version} screenId={screenId} theme={theme} onScreen={onScreen} onAccept={onAccept}
        onPoints={() => onTab('points')} order={order} onOrder={onOrder} all={all} onAll={onAll} />}
      {pane === 'points' && (entry.versions.some(row => row.highlights)
        ? <Highlights entry={entry} version={version} screenId={screenId} onScreen={onVersion} onOriginal={onOriginal}
          onDiscussion={onDiscussion} onWrong={onWrong} links={<PointLinks version={version} open={open} />} />
        : <Points entry={entry} version={version} screenId={screenId} open={open} onAccept={onAccept} />)}
      {pane === 'comments' && <DesignConversation entry={entry} version={version} threads={threads} selected={thread} onSelect={onThread} permissions={permissions}
        screenId={screenId} command={command} busy={busy} canReply={Boolean(permissions?.feedback || permissions?.write)} canAgree={canAgree}
        onLocate={row => row.screenId && onScreen(row.screenId)} onPin={permissions?.review ? onPin : undefined}
        draft={draft} onDraftCancel={onDraftCancel} onDraftSubmit={onDraftSubmit} />}
    </div>
  </aside>;
}

const demoGroups = ['画面', '设计库', '交付', '说明', '验收', '记录', '框架'] as const;
function demoGroup(route: string) {
  if (!route.startsWith('#/design?')) return '画面';
  const query = new URLSearchParams(route.slice('#/design?'.length));
  const tab = query.get('tab');
  if (tab === 'accept') return '验收';
  if (tab === 'log') return '记录';
  if (tab && ['need', 'notes', 'rationale', 'spec'].includes(tab)) return '说明';
  if (query.has('framework') || query.get('view') === 'frameworks') return '框架';
  return query.has('design') ? '交付' : '设计库';
}

export type ScreenOrder = 'changed' | 'flow';
const orderKey = 'cds-design-screen-order';
export const readScreenOrder = (): ScreenOrder => { try { return localStorage.getItem(orderKey) === 'flow' ? 'flow' : 'changed'; } catch { return 'changed'; } };
/* 选过「按流程」就记住，只记在这个浏览器里 */
export const saveScreenOrder = (value: ScreenOrder) => { try { localStorage.setItem(orderKey, value); } catch { /* 隐私模式不记 */ } };

/** V34：画面的唯一顺序。右栏的缩略图、「下一步」和画布的编号、左右箭头都用它，不各排各的。
 *  默认改了的在前（组内按流程），其余按区域；手机上先手机画面 */
export function arrangeScreens(version: DesignVersion, order: ScreenOrder, all: boolean, screenId?: string) {
  const changed = changedScreens(version);
  const every = version.screens.map(screen => ({ screen, title: screen.name, tip: version.acceptance.find(rule => rule.screenId === screen.id)?.rule }));
  const declared = version.demo?.flatMap(row => {
    const screen = version.screens.find(screen => screen.id === row.screen);
    return screen ? [{ screen, title: row.title || screen.name, tip: row.tip }] : [];
  }) ?? [];
  const base = declared.length && !all && (!screenId || changed.has(screenId) || declared.some(step => step.screen.id === screenId)) ? declared : every;
  /* 改了的画面一个不漏：演示流程里没有的也补进来 */
  const listed = base === every ? every : [...base, ...every.filter(step => changed.has(step.screen.id) && !base.some(row => row.screen.id === step.screen.id))];
  const phone = isDesignPhoneViewport();
  const onPhone = (step: { screen: DesignVersion['screens'][number] }) => step.screen.viewport === 'phone';
  const first = order === 'changed' ? listed.filter(step => changed.has(step.screen.id)) : [];
  const rest = first.length ? listed.filter(step => !changed.has(step.screen.id)) : listed;
  const phones = phone ? rest.filter(step => step.screen.viewport === 'phone') : [];
  const others = phone ? rest.filter(step => step.screen.viewport !== 'phone') : rest;
  const areas = demoGroups.map(name => ({ name: name as string, steps: others.filter(step => demoGroup(step.screen.route) === name) })).filter(group => group.steps.length);
  const groups = [
    /* 手机上先把手机画面排完（改了的在前），再排改了的桌面画面：打开时看的就是第 1 步 */
    ...(phone && first.some(onPhone) ? [{ name: '这版改了', steps: first.filter(onPhone) }] : []),
    ...(phones.length ? [{ name: '手机画面', steps: phones }] : []),
    ...(first.some(step => !phone || !onPhone(step)) ? [{ name: phone ? '这版改了 · 桌面' : '这版改了', steps: phone ? first.filter(step => !onPhone(step)) : first }] : []),
    ...(first.length && areas.length === 1 && !phones.length ? [{ name: '没改的', steps: areas[0].steps }] : areas),
  ];
  const steps = groups.flatMap(group => group.steps);
  const shown = new Set(steps.map(step => step.screen.id));
  return { changed, groups, steps, every, declared, listed, ids: [...steps.map(step => step.screen.id), ...version.screens.filter(screen => !shown.has(screen.id)).map(screen => screen.id)] };
}

function Flow({ entry, version, screenId, theme, onScreen, onAccept, onPoints, order, onOrder, all, onAll }: {
  entry: DesignEntry; version: DesignVersion; screenId?: string; theme: DesignTheme; onScreen: (id: string) => void; onAccept: () => void; onPoints: () => void;
  order: ScreenOrder; onOrder: (value: ScreenOrder) => void; all: boolean; onAll: (value: boolean) => void;
}) {
  const { renders, running, status } = useDesignThumbnails(entry.projectId, version, entry.id);
  const { changed, groups, steps, every, declared, listed } = arrangeScreens(version, order, all, screenId);
  const index = steps.findIndex(step => step.screen.id === screenId);
  const current = steps[Math.max(index, 0)], next = steps[Math.max(index, 0) + 1];
  const thumb = (screen: DesignVersion['screens'][number]) => {
    const color = screen.themes.includes(theme) ? theme : screen.themes[0];
    const captured = entry.runs.slice().reverse().find(run => run.version === version.version)
      ?.visual?.[designVisualKey(screen.id, `${screen.viewport}-${color}`)]?.referenceImageId;
    return renders?.[screen.id]?.[color]?.id ?? captured;
  };
  return <>
    {version.highlights && <HighlightStrip version={version} onOpen={onPoints} />}
    <section className="dw-sp-sec" data-sec="flow">
      <h3>演示流程<small>{steps.length ? `${Math.max(index, 0) + 1} / ${steps.length}` : ''}</small></h3>
      {running && status && <p className="dw-muted" role="status">缩略图生成中 {status.completed}/{status.total}</p>}
      {/* V26（用户：这一块要稳定，不要按钮一上一下）。V34：先写这一屏改了什么、要做到什么，高度固定，按钮在下面不跳；点「全部」才展开 */}
      {current && <div className="dw-sp-tip dw-now">
        {version.highlights ? <>
          <p className="dw-now-t" title={current.title}><strong>{current.title}</strong><small>{current.screen.viewport === 'phone' ? '手机' : '桌面'}</small></p>
          <NowScreen key={current.screen.id} version={version} screenId={current.screen.id} changes={changed.get(current.screen.id) ?? []} tip={current.tip} known={changed.size > 0} onAccept={onAccept} />
        </> : <p title={current.title}><strong>{current.title}</strong>{current.tip ? ` · ${current.tip}` : ''}</p>}
        <div className="dw-sp-acts">
          {next ? <button type="button" className="ep-button ep-button--primary" data-action="demo-next" onClick={() => onScreen(next.screen.id)} title={`下一步：${next.title}`}>
            <span className="dw-sp-next-t">下一步：{next.title}</span><ArrowRight /></button>
            : <span className="dw-sp-done"><Check />走完了，也可以直接在画面里点</span>}
          <button type="button" className="ep-button" data-action="demo-restart" disabled={index <= 0} onClick={() => onScreen(steps[0].screen.id)}><RotateCcw />从头开始</button>
        </div>
      </div>}
      {!steps.length && <p className="dw-ds-empty">这一版没有画面清单，只能整页查看原型。</p>}
      {changed.size > 0 && listed.some(step => !changed.has(step.screen.id)) && <div className="dw-order" role="group" aria-label="画面顺序">
        {([['changed', '改了的在前'], ['flow', '按流程']] as const).map(([key, label]) => <button key={key} type="button" data-order={key} aria-pressed={order === key} onClick={() => onOrder(key)}>{label}</button>)}</div>}
      {groups.map(({ name, steps: visible }) => <div className="dw-sp-group" key={name}>
          <h4>{name}<small>{visible.length}</small></h4>
          <ol className="dw-sp-thumbs">{visible.map(step => {
            const image = thumb(step.screen), marks = changed.get(step.screen.id);
            const mark = marks && (isNewScreen(version, step.screen.id) ? 'add' : 'improve');
            return <li key={step.screen.id}><button type="button" data-screen={step.screen.id} aria-current={step.screen.id === screenId ? 'step' : undefined}
              onClick={() => onScreen(step.screen.id)} title={marks ? `${step.title}：${marks.map(item => item.text).join('；')}` : step.title}>
              <span className="dw-sp-thumb"><DesignThumbnail projectId={entry.projectId} artifactId={image} />
                <b aria-hidden>{steps.indexOf(step) + 1}</b>{mark && <i className="dw-sp-mark" data-kind={mark}>{mark === 'add' ? '新' : '改'}</i>}</span>
              <span className="dw-sp-ttitle">{step.title}</span>
            </button></li>;
          })}</ol>
        </div>)}
      {declared.length > 0 && listed.length < every.length && !all && <button type="button" className="ep-link dw-ds-more" data-action="demo-all"
        aria-expanded={false} onClick={() => onAll(true)}>看全部 {every.length} 个画面</button>}
      {all && <button type="button" className="ep-link dw-ds-more" data-action="demo-all" aria-expanded onClick={() => onAll(false)}>只看演示流程（{declared.length} 步）</button>}
    </section>
  </>;
}

/** 这一屏：先写这版改了什么，再写要做到什么（必须做到的在前）。收起时固定高度，换画面时下面的缩略图不跳 */
function NowScreen({ version, screenId, changes, tip, known, onAccept }: {
  version: DesignVersion; screenId: string; changes: { kind: 'add' | 'improve' | 'remove'; text: string }[]; tip?: string; known: boolean; onAccept: () => void;
}) {
  const [open, setOpen] = useState(false);
  const rules = version.acceptance.filter(rule => rule.screenId === screenId).map((rule, at) => ({ rule, at }))
    .sort((a, b) => Number(b.rule.priority === 'high') - Number(a.rule.priority === 'high') || a.at - b.at).map(({ rule }) => rule);
  return <div className="dw-now-body" data-open={open || undefined}>
    {changes.length ? <p className="dw-now-change" title={changes.map(item => item.text).join('；')}><b>这版改了</b>{changes.map(item => `${highlightKindNames[item.kind]}：${item.text}`).join('；')}</p>
      : <p className="dw-now-change" data-same title={tip}>{tip ? <><b>看什么</b>{tip}</> : known ? '这版没改这一屏。' : '这一版没有写改了哪些画面。'}</p>}
    <div className="dw-now-rules"><h4>这一屏要做到{rules.length > 0 && <button type="button" className="ep-link" data-action="screen-rules" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? '收起' : `全部 ${rules.length} 项`}</button>}</h4>
      {rules.length ? <ul>{(open ? rules : rules.slice(0, 3)).map(rule => <li key={rule.id} title={open ? undefined : rule.expected ? `${rule.rule}：${rule.expected}` : rule.rule}>
        <span>{rule.rule}</span>{open && <small>{rule.expected && `${rule.expected} `}<code>{rule.id}</code></small>}</li>)}</ul>
        : <p className="dw-ds-empty">没有单独的要求，照画面做就行。</p>}
      {open && <button type="button" className="ep-link dw-ds-more" data-action="side-accept" onClick={onAccept}>去验收看结果（全部 {version.acceptance.length} 项）</button>}</div>
  </div>;
}

/** 正在看的那一版下面：完整思路和交付文件，给要动手的人 */
function PointLinks({ version, open }: { version: DesignVersion; open: Open }) {
  const files = version.delivery?.files ?? [];
  const inputs = [...files.filter(file => file.kind === 'guide'), ...files.filter(file => /\.diff$/.test(file.path)), ...files.filter(file => /交接清单\.md$/.test(file.path))].slice(0, 3);
  return <p className="dw-sp25-links"><button type="button" className="ep-link" data-action="side-notes" onClick={() => open('notes')}>完整思路</button>
    {inputs.map(file => <button key={file.id} type="button" className="ep-link" data-file={file.kind === 'guide' ? 'guide' : undefined} onClick={() => open('delivery', { part: 'files', file: file.id })}>
      {file.kind === 'guide' ? '交付说明' : /\.diff$/.test(file.path) ? '源码差异' : '交接清单'}</button>)}</p>;
}

function Points({ entry, version, screenId, open, onAccept }: {
  entry: DesignEntry; version: DesignVersion; screenId?: string; open: Open; onAccept: () => void;
}) {
  const { ordered, authorVersion } = rationaleOrder(entry, version);
  const why = ordered.filter(item => item.key === 'goal' || item.key === 'choices')
    .flatMap(item => item.parts.flatMap(part => points(part.body))).slice(0, 8);
  const screen = version.screens.find(row => row.id === screenId);
  const rules = version.acceptance.filter(rule => rule.screenId === screenId);
  const files = version.delivery?.files ?? [];
  const inputs = [files.find(file => file.kind === 'guide'),
    files.find(file => file.path.endsWith('/源码差异.diff')) ?? files.find(file => file.path.endsWith('.diff')),
    files.find(file => file.path.endsWith('交接清单.md'))].filter(file => file !== undefined);
  return <>
    <section className="dw-sp-sec dw-sp25-why" data-sec="why">
      <h3>这一版解决什么{authorVersion && authorVersion.version !== version.version && <small>沿用 V{authorVersion.version}</small>}</h3>
      {why.length ? <ul className="dw-sp-why">{why.map((text, i) => <li key={i}>{text}</li>)}</ul> : <p className="dw-ds-empty">这一版没有写目标和取舍。</p>}
      {authorVersion && <button type="button" className="ep-link dw-ds-more" data-action="side-notes" onClick={() => open('notes')}>完整思路：取舍、依据和待定</button>}
    </section>
    {screen && <section className="dw-sp-sec dw-sp25-screen" data-sec="screen">
      <h3>这一屏要做到<small>{screen.viewport === 'phone' ? '手机 375' : '桌面 1280'} · 浅色{screen.themes.includes('dark') ? '和深色' : ''}</small></h3>
      <p className="dw-sp25-name"><strong>{screen.name}</strong><code>{screen.route.replace(/^#/, '')}</code></p>
      {rules.length ? <ul>{rules.map(rule => <li key={rule.id} className="dw-ds-rule"><code>{rule.id}</code><span>{rule.rule}{rule.expected && <small>{rule.expected}</small>}</span></li>)}</ul>
        : <p className="dw-ds-empty">这一屏没有单独的验收项，按画面实现即可。</p>}
      <p className="dw-sp25-links">
        <button type="button" className="ep-link" data-action="side-accept" onClick={onAccept}>全部 {version.acceptance.length} 项验收</button>
        {inputs.map(file => <button key={file.id} type="button" className="ep-link" onClick={() => open('delivery', { part: 'files', file: file.id })}>
          {file.kind === 'guide' ? '交付说明' : /\.diff$/.test(file.path) ? '源码差异' : '交接清单'}</button>)}
      </p>
    </section>}
  </>;
}
