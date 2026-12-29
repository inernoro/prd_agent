import { useMemo, useState } from 'react';
import { Check, ChevronDown, Copy } from 'lucide-react';
import { marked } from 'marked';
import { Link } from 'react-router-dom';
import { designFrameworkRules } from '../../../../src/shared/design-framework-rules';
import {
  adoptedFrameworkVersion, comparableMaterial, designMaterialKeys,
  type DesignFramework, type FrameworkRevision,
} from '../../../../src/shared/design-workspace';

export function adoptionPath(framework: DesignFramework, version: number) {
  return '/design?' + new URLSearchParams({
    project: framework.projectId, framework: framework.id, version: String(version), tab: 'adoption',
  });
}

const labels = { tokens: '设计变量与画板', components: '组件', skeleton: '页面骨架', rules: '规则' };

// 与框架检查、规则总数使用同一份完整目录。Markdown 分块只负责补充标题下的正文。
function ruleContents(markdown = '') {
  const rules = designFrameworkRules(markdown);
  const contents = new Map(Array.from(rules, ([id, row]) =>
    [id, [row.name, row.method].filter(Boolean).join('\n')] as const));
  let section: { id: string; depth: number } | undefined;
  for (const block of marked.lexer(markdown)) {
    if (block.type === 'heading') {
      const [id] = designFrameworkRules(block.raw).keys();
      if (id) {
        const entry = rules.get(id);
        // 同一编号有表格时沿用目录中的表格定义。
        section = entry && !('method' in entry) ? { id, depth: block.depth } : undefined;
        continue;
      }
      if (section && block.depth <= section.depth) section = undefined;
    }
    if (!section) continue;
    // 编号行已在目录中单列。只有真实标题能截断正文，表格或示例后的段落仍属于本节。
    const canContainRows = block.type === 'table' || block.type === 'paragraph' || block.type === 'list';
    if (canContainRows && designFrameworkRules(block.raw).size) continue;
    contents.set(section.id, contents.get(section.id) + '\n' + block.raw);
  }
  for (const [id, content] of contents) contents.set(id, content.trim());
  return contents;
}

function compareRevisions(base: FrameworkRevision | undefined, next: FrameworkRevision) {
  const before = base?.material;
  const after = next.material;
  const changes: string[] = [];
  for (const key of designMaterialKeys) {
    if (comparableMaterial(before?.[key]) === comparableMaterial(after[key])) continue;
    changes.push((before?.[key] === undefined ? '新增' : after[key] === undefined ? '移除' : '更新') + labels[key]);
  }
  // 采用本身会改变 status，不能把这个状态差异当成规范修改。
  const charter = (rev?: FrameworkRevision) => rev?.charter && { ...rev.charter, status: undefined };
  if (comparableMaterial(charter(base)) !== comparableMaterial(charter(next))) {
    changes.push((!next.charter ? '移除' : base?.charter ? '更新' : '新增') + '框架说明');
  }
  if (base && base.title !== next.title) changes.push('更名为「' + next.title + '」');
  const previous = ruleContents(before?.rules);
  const current = ruleContents(after.rules);
  const rows = [...new Set([...current.keys(), ...previous.keys()])].flatMap(id => {
    const from = previous.get(id);
    const to = current.get(id);
    if (from === to) return [];
    return [{ id, from, to, action: !from ? '新增' : !to ? '移除' : '修改' }];
  });
  const summary = ['新增', '修改', '移除'].flatMap(action => {
    const count = rows.filter(row => row.action === action).length;
    return count ? [action + ' ' + count + ' 条规则'] : [];
  }).join(' · ');
  return { changes, rows, summary };
}

export function FrameworkCopyLink({ path }: { path: string }) {
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState('');
  return <>
    <button className="fw-adopt-copy" type="button" onClick={async () => {
      const url = new URL(path, window.location.origin).href;
      try {
        await navigator.clipboard.writeText(url);
        setManual('');
        setCopied(true);
      } catch {
        setCopied(false);
        setManual(url);
      }
    }}>
      {copied ? <Check size={15} /> : <Copy size={15} />}
      <span aria-live="polite">{copied ? '已复制版本链接' : '复制版本链接'}</span>
    </button>
    {manual && <label>请手动复制版本链接
      <input readOnly value={manual} onFocus={event => event.target.select()} />
    </label>}
  </>;
}

export function FrameworkAdoption({
  framework, current, count, busy, onAdopt, suppressAdoptedCard,
}: {
  framework: DesignFramework;
  current: FrameworkRevision;
  count: number;
  busy?: boolean;
  onAdopt?: (version: number) => Promise<boolean>;
  suppressAdoptedCard?: boolean;
}) {
  const latest = framework.versions.at(-1)!;
  const adopted = adoptedFrameworkVersion(framework);
  const baseline = framework.versions.find(row => row.version === adopted);
  const pending = current.adoption === null && current.version === latest.version;
  const comparison = useMemo(() => pending ? compareRevisions(baseline, current) : null, [baseline, current, pending]);
  const link = adoptionPath(framework, current.version);
  const impact = count ? '已绑定的 ' + count + ' 份稿件保留原版本。' : '已有稿件保持原样。';
  if (!comparison) {
    const active = current.version === adopted;
    if (active && suppressAdoptedCard) return null;
    return <section className="fw-adopt fw-adopt-compact" aria-label="项目采用状态">
      <div>
        <h2>{active ? '项目正在采用 v' + adopted : '正在查看历史版本 v' + current.version}</h2>
        <p>{active ? '使用这套默认框架的新稿会选用 v' + adopted + '。' + impact
          : (adopted ? '当前采用 v' + adopted + '。' : '项目尚未采用这套框架。') + '历史版本只能查看。'}</p>
      </div>
      {latest.version !== current.version && <Link className="ep-link" to={adoptionPath(framework, latest.version)}>查看最新 v{latest.version}</Link>}
      {active && <FrameworkCopyLink key={link} path={link} />}
    </section>;
  }
  const { changes, rows, summary } = comparison;
  const note = current.note?.trim();
  return <section className="fw-adopt" aria-labelledby="fw-adopt-title">
    <div className="fw-adopt-overview">
      <div className="fw-adopt-content">
        <p className="fw-adopt-from">{adopted ? '项目正在采用 v' + adopted : '项目尚未采用这套框架'}</p>
        <h2 id="fw-adopt-title">{adopted ? 'v' + current.version + ' 有哪些变化' : '首次采用 v' + current.version}</h2>
        {note && (note.length > 140 || note.split('\n').length > 4
          ? <details key={link} className="fw-adopt-note"><summary>查看完整发布说明</summary>{note}</details>
          : <p className="fw-adopt-note">{note}</p>)}
        {summary && <p className="fw-adopt-stats">{summary}</p>}
        <p>{changes.length ? changes.join('、') : '与项目已采用版本相比，规范材料没有变化。'}</p>
      </div>
      <div className="fw-adopt-action">
        <p>采用后，使用这套默认框架的新稿会选用 <strong>v{current.version}</strong>。{impact}</p>
        {onAdopt
          ? <button type="button" className="ep-button ep-button--primary" disabled={busy}
              onClick={() => void onAdopt(current.version)}>
              <Check aria-hidden="true" />确认采用 v{current.version}
            </button>
          : <p>请将版本链接交给有审批权限的项目成员确认。</p>}
        <FrameworkCopyLink key={link} path={link} />
      </div>
    </div>
    {!!rows.length && <details key={link} className="fw-adopt-details">
      <summary><ChevronDown size={16} />查看规则明细（{rows.length}）</summary>
      <ul>{rows.map(({ id, action, from, to }) => <li key={id}>
        <strong>{action} {id}</strong>
        <div>
          {from && <p className="fw-adopt-before">原有　{from}</p>}
          {to && <p>新版　{to}</p>}
        </div>
      </li>)}</ul>
    </details>}
  </section>;
}
