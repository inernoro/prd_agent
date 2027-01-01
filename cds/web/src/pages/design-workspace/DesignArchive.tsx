import { useMemo, useState } from 'react';
import { ChevronRight, Monitor, Smartphone } from 'lucide-react';
import { designArchive } from '../../../../src/shared/design-archive';
import type { DesignEntry, DesignVersion } from '../../../../src/shared/design-workspace';
import { colorsOf, typeOf } from './DesignFrameworkCards';
import { designArtifact } from './design-ui';
import { slotNames } from './record-model';
import { DesignLinks } from './DesignRelations';
import './design-archive.css';

const viewLabels = { passed: '通过', missing: '缺检查', unverified: '待核对', failed: '未通过', no_image: '缺实拍', no_reference: '缺对照' };
const methods = { measure: '测量', screenshot: '截图', human: '人工' };

export function DesignArchive({ entry, version, onOriginal, onScreen, evidence, coedits, materials }: {
  entry: DesignEntry; version: DesignVersion; onOriginal?: (key: string, version: number) => void;
  onScreen?: (id: string) => void; evidence?: () => void; coedits: () => void; materials?: () => void;
}) {
  const [missing, setMissing] = useState<string[]>([]);
  function picture(id: string, label: string) {
    if (missing.includes(id)) return <span>{label}未能载入</span>;
    const url = designArtifact(entry.projectId, id);
    return <a href={url} target="_blank" rel="noreferrer"><img src={url} loading="lazy" alt={label}
      onError={() => setMissing(old => [...old, id])} />{label}</a>;
  }
  const archive = useMemo(() => designArchive(entry, version), [entry, version]);
  const [id, setId] = useState('');
  const screen = archive.screens.find(s => s.id === id)
    ?? archive.screens.find(s => s.pending || s.failed.length || s.views.some(v => v.status === 'failed'))
    ?? archive.screens[0];
  const colors = colorsOf(version.spec ?? {});
  const type = typeOf(version.spec ?? {});
  const original = (thread: { id: string; from: number }, text: string) => onOriginal
    ? <button className="da-link" onClick={() => onOriginal('f:' + thread.id, thread.from)}><span title={text.length > 24 ? text : undefined}>{text}</span><ChevronRight /></button> : text;
  return <div className="da">
    <div className="da-meta">V{archive.version} · {archive.screens.length} 个画面
      {archive.framework && <span>{archive.framework}{archive.frameworkVersion && ' v' + archive.frameworkVersion}</span>}
      <code title={archive.sourceCommit}>{archive.sourceCommit?.slice(0, 9)}</code></div>
    <DesignLinks entry={entry} />
    {archive.latestVersion !== archive.version && <div className="da-warning">正在查历史版本。续稿前先对照 V{archive.latestVersion} 的同页更新。</div>}
    {archive.reason && <div className="da-reason">{archive.reason}</div>}
    {!!archive.intent.length && <details><summary><ChevronRight aria-hidden />目标与完成条件 {archive.intent.length}</summary>
      {archive.intent.map((g, i) => <div key={i}><b>{g.goal}</b>　{g.done}</div>)}</details>}
    <details className="da-material">
      <summary><ChevronRight aria-hidden />设计依据 · {archive.rules.length ? archive.rules.length + ' 条规范' : '未附规则'}{colors.length > 0 && ' · ' + colors.length + ' 组配色'}</summary>
      {colors.length > 0 && <div className="da-colors">{colors.map((c, i) =>
        <span key={i} title={c.light + ' / ' + c.dark}><i style={{ backgroundColor: c.light }} /><i style={{ backgroundColor: c.dark }} />{c.name}</span>)}</div>}
      {type.map((row, i) => <div key={i}>{row.use} · {row.size}px · {row.weight}</div>)}
      {archive.rules.map((r, i) => <div key={i}><b>{r.title}</b> {r.text}</div>)}
      {archive.components.length > 0 && <div>组件资料 · {archive.components.join(' / ')}</div>}
      {!archive.rules.length && <div>本版未附规范。先核对原稿、框架和实页，缺少的约定留在原讨论。</div>}
      {materials && <button className="da-link" onClick={materials}>查看反馈和资料<ChevronRight /></button>}
    </details>
    <div className="da-title"><label htmlFor="da-screen">按画面接手</label>
      {archive.pending > 0 && <button className="da-link" onClick={coedits}>{archive.pending} 处同页改动待核对<ChevronRight /></button>}</div>
    {screen ? <>
      <div className="da-picker">{screen.viewport === 'phone' ? <Smartphone /> : <Monitor />}
        <select id="da-screen" value={screen.id} onChange={event => setId(event.target.value)}>
          {archive.screens.map(s => <option key={s.id} value={s.id}>{s.id} · {s.name} · {s.status}</option>)}
        </select>
      </div>
      <div className="da-scope" key={screen.id}>
        <div><b>{screen.name}</b>　{screen.status}</div>
        {screen.views.every(v => v.status === 'unverified') ?
          <div className="da-meta">{screen.views.map(v => slotNames[v.slot]).join('、')} · 尚缺同版取证</div>
          : <div className="da-meta">{screen.views.map(v => <span key={v.slot}>{slotNames[v.slot]} · {viewLabels[v.status]}</span>)}</div>}
        {screen.views.some(v => v.reference || v.image) && <details>
          <summary><ChevronRight aria-hidden />查看设计图与实拍</summary>
          {screen.views.map(v => <div key={v.slot} className="da-images">
            {v.reference ? picture(v.reference, slotNames[v.slot] + ' · 设计图') : <span>{slotNames[v.slot]}缺设计图</span>}
            {v.image ? picture(v.image, slotNames[v.slot] + ' · 实拍') : <span>未取得本轮实拍</span>}
          </div>)}
        </details>}
        {screen.pending > 0 && <div className="da-warning">有未合并的同页意见，请先核对来源和修改范围。</div>}
        {screen.regions.map(r => <div key={r.region}><b>{r.region} · {r.decision}</b>　{r.lead}
          {r.reason !== r.lead && <div>{r.reason}</div>}{original(r, '查看原讨论 · V' + r.from)}</div>)}
        {screen.regions.length > 0 && <button className="da-link" onClick={coedits}>查看同页取舍和历史<ChevronRight /></button>}
        {screen.changes.map((c, i) => <div key={i}>本版改动 · {c.text}</div>)}
        {screen.issues.map(i => <div key={i.id}><b>回归检查 · {viewLabels[i.status]}</b> {i.problem}　{i.check}</div>)}
        {screen.feedback.map(t => <div key={t.id}>{original(t, 'V' + t.from + ' · ' + t.title)}</div>)}
        {!!screen.comments && <div>{screen.comments} 条画面评论未解决</div>}
        {!screen.bound && <div>尚未绑定实现地址</div>}
        {!!screen.failed.length && <div className="da-warning">未通过 · {screen.failed.join('、')}</div>}
        {!!screen.checks.length && <details><summary><ChevronRight aria-hidden />本画面检查项 {screen.checks.length}{!!screen.missing && ' · ' + screen.missing + ' 个检查位缺证'}</summary>
          {screen.checks.map(c => <div key={c.id}><b>{c.id} · {methods[c.how]}</b>　{c.text}</div>)}</details>}
        {!screen.checks.length && <div>本画面没有单独列出的检查项。</div>}
        <div className="rt-links">
          {onScreen && <button className="da-link" onClick={() => onScreen(screen.id)}>打开画面<ChevronRight /></button>}
          {archive.runId && evidence && <button className="da-link" onClick={evidence}>本轮图证<ChevronRight /></button>}
        </div>
      </div>
    </> : <div>本版尚未声明画面，请先核对交付清单。</div>}
    {archive.runId ? <div className="da-meta">运行 {archive.runId} · {archive.commit?.slice(0, 9)}</div>
      : <div className="da-meta">{archive.invalidEvidence ? '本轮证据的提交、演示数据或复验结果不一致。' : archive.deployment === 'changed' ? '部署已变化，历史图证只供追溯。' : '暂无与本版和当前部署匹配的验收运行。'}</div>}
    {!!archive.sharedChecks.length && <details><summary><ChevronRight aria-hidden />跨画面检查项 {archive.sharedChecks.length}</summary>{archive.sharedChecks.join('、')}</details>}
    {!!archive.general.length && <details><summary><ChevronRight aria-hidden />其他未结反馈 {archive.general.length}</summary>
      {archive.general.map(t => <div key={t.id}>{original(t, 'V' + t.from + ' · ' + t.title)}</div>)}</details>}
  </div>;
}
