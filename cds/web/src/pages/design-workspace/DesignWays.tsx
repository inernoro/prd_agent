import { useState } from 'react';
import { ChevronDown, Plus } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import type { DesignEntry, DesignWorkspace } from '../../../../src/shared/design-workspace';
import { designActiveQuestionWays, designQuestionWays, type DesignQuestionWay } from '../../../../src/shared/design-questions';
import { copyTextToClipboard } from '@/lib/clipboard';
import './design-ways.css';
import { designDate } from './design-ui';

const onNames: Record<DesignQuestionWay['on'], string> = { default: '每份稿件都带', needed: '稿件写了就自动带', add: '想要再加' };
const current = (entry: DesignEntry) => entry.versions.at(-1)!;

const baseJudgeTypes = [
  { id: 'equal', name: '相等', hand: '看到的字，或者返回的内容', judge: 'CDS 自动：和预期一样就通过', example: '点「移除」，应该看到「7 天内可以恢复」' },
  { id: 'number', name: '数值', hand: '一个数', judge: 'CDS 自动：在范围里就通过，也能和上一版比', example: '打开要 1.2 秒，不超过 3 秒' },
  { id: 'image', name: '两图对比', hand: '真实页面的截图', judge: 'CDS 先查布局。通过布局检查后，1% 以内自动通过，超过 1% 由独立评审判定', example: '按钮被裁切，即使只差 0.1% 也没通过' },
  { id: 'review', name: '评判', hand: '圈好位置的截图', judge: '另一个人或智能体：写一句看到了什么，再判。查的人不能判定自己', example: '圈出确认框，判「写清了项目转给谁」' },
];
function Say({ text, label }: { text: string; label: string }) {
  const [status, setStatus] = useState('idle');
  return <button type="button" className="ep-button" onClick={async () => {
    try { await copyTextToClipboard(text); setStatus('copied'); } catch { setStatus('error'); }
  }}>{status === 'copied' ? '已复制' : status === 'error' ? '重试复制' : label}</button>;
}
export function DesignWays({ workspace, way: opened, types: showTypes, canWrite, onChange }: {
  workspace: DesignWorkspace; way?: string; types: boolean; canWrite: boolean; onChange: (values: Record<string, string>) => void;
}) {
  const [creating, setCreating] = useState(false);
  const catalogue = [...designQuestionWays, ...(workspace.ways ?? [])];
  const ways = [...new Map(catalogue.slice().sort((left, right) => left.version - right.version).map(way => [way.id, way])).values()];
  const types: Array<{ id: string; name: string; hand: string; judge: string; example: string; skill?: string; owner?: string }> = [
    ...baseJudgeTypes, ...(workspace.judgeTypes ?? []).map(type => ({
      id: type.id, name: type.name, hand: type.description ?? '', skill: type.skill, owner: type.owner,
      judge: baseJudgeTypes.find(row => row.id === type.evidence)?.judge ?? '', example: baseJudgeTypes.find(row => row.id === type.evidence)?.example ?? '',
    })),
  ];
  const uses = (id: string) => workspace.designs.filter(entry => entry.versions.length && designActiveQuestionWays(entry, current(entry), undefined, catalogue).some(way => way.id === id));
  const typeName = (id: string) => types.find(type => type.id === id)?.name ?? id;
  return <div className="dw-library-page dy">
    <div className="dw-library-head dy-head"><h1>验收方式</h1>
      <div className="dc-by" role="group" aria-label="看什么"><button type="button" aria-pressed={!showTypes} data-tab="ways" onClick={() => onChange({ types: '' })}>验收方式 {ways.length}</button><button type="button" aria-pressed={showTypes} data-tab="types" onClick={() => onChange({ types: '1', way: '' })}>判法 {types.length}</button></div>
      {canWrite && <button type="button" className="ep-button ep-button--primary" data-action="way-new" onClick={() => setCreating(true)}><Plus />{showTypes ? '新判法' : '新验收方式'}</button>}</div>
    {showTypes ? <><p className="dy-lead">判法定一项检查怎么判定、要交什么。CDS 自带四种；不够用时，技能也能提供一种。</p>
      <ul className="dy-types">{types.map(type => <li key={type.id} data-type={type.id}><header><strong>{type.name}</strong><small>{type.skill ? <>技能提供 <code>{type.skill}</code></> : 'CDS 自带'}</small></header>
        <dl>{type.hand.trim() && <><dt>交什么</dt><dd>{type.hand}</dd></>}
          {type.judge.trim() && <><dt>谁判</dt><dd>{type.judge}</dd></>}
          {type.example.trim() && <><dt>例子</dt><dd>{type.example}</dd></>}
          <dt>用在</dt><dd>{ways.filter(way => way.types.includes(type.id)).map(way => way.name).join('、') || '还没有用上'}</dd>
          {type.owner && <><dt>谁维护</dt><dd>{type.owner}</dd></>}</dl></li>)}</ul></>
      : <><p className="dy-lead">一种验收方式写清：查什么、检查项从哪来、怎么判定、用哪些技能。设计师不用管这里，常用的已经带在每份稿件上。</p>
      <ul className="dy-list">{ways.map(way => { const open = way.id === opened, used = uses(way.id); return <li key={way.id} data-way={way.id} data-open={open || undefined}>
        <button type="button" className="dy-row" aria-expanded={open} onClick={() => onChange({ way: open ? '' : way.id })}><span className="dy-name"><strong>{way.name}</strong><small>{way.ask}</small></span><span>{way.types.map(typeName).join('、')}</span><span data-on={way.on}>{onNames[way.on]}</span><span>{way.owner} · v{way.version}</span><span>{used.length} 份稿件在用</span><ChevronDown aria-hidden className="dc-flip" /></button>
        {open && <div className="dy-detail"><dl><dt>查什么</dt><dd>{way.what}</dd><dt>检查项从哪来</dt><dd>{way.make}</dd><dt>怎么做</dt><dd><ol>{way.how.map(step => <li key={step}>{step}</li>)}</ol></dd><dt>怎么算通过</dt><dd>{way.pass}</dd>
            {way.standard && <><dt>标准</dt><dd><b>{way.standard}</b><Say text={`/cds 把验收方式「${way.name}」的标准改成：`} label="改标准" /></dd></>}</dl>
          <dl><dt>判法</dt><dd>{way.types.map(id => <button key={id} type="button" className="ep-link" onClick={() => onChange({ types: '1', way: '' })}>{typeName(id)}</button>)}</dd>
            <dt>列检查项用</dt><dd>{way.skills.ask.length ? way.skills.ask.map(skill => <code key={skill}>{skill}</code>) : 'CDS 自动生成，不用技能'}</dd><dt>查用</dt><dd>{way.skills.answer.length ? way.skills.answer.map(skill => <code key={skill}>{skill}</code>) : 'CDS 自动核对，不用技能'}</dd>
            <dt>谁维护</dt><dd>{way.owner}{way.project ? '（这个项目自己的）' : '（所有项目都有）'}</dd>
            <dt>版本</dt><dd>{way.history?.length ? <ul>{way.history.map(row => <li key={row.version}>v{row.version} · {designDate(row.at)} · {row.by}{row.note && ' · ' + row.note}</li>)}</ul> : `v${way.version}，第一版`}<small>下一轮才使用新版标准。</small></dd>
            <dt>在用的稿件</dt><dd>{used.length ? used.map(entry => <Link key={entry.id} className="ep-link" to={`/design?${new URLSearchParams({ project: entry.projectId, design: entry.id, tab: 'accept' })}`}>{current(entry).title}</Link>) : '还没有'}</dd></dl></div>}
      </li>; })}</ul></>}
    {creating && <Dialog open onOpenChange={open => { if (!open) setCreating(false); }}><DialogContent className="dw-modal dw-surface" data-design-panel="new-way">
      <DialogTitle>{showTypes ? '新判法' : '新验收方式'}</DialogTitle><DialogDescription>复制提示词，让智能体先在稿件中试查，再登记结构化的方式或判法。</DialogDescription>
      {showTypes ? <ol className="dy-need"><li>查的人交什么</li><li>谁来判：技能自己判，还是另一个人判</li><li>技能要给回「通过」或「没通过」，和一句原因</li></ol>
        : <ol className="dy-need"><li>查什么，用一句话说</li><li>检查项从哪来：每一屏一项、把路径列全、从旧问题来，还是自己写</li><li>用哪种判法，标准是多少</li><li>列检查项和查各用哪些技能</li></ol>}
      <p className="dt-read"><small>说这句</small>{showTypes ? '/cds 用技能 <技能名> 加一种判法：<交什么，怎么判定>' : '/cds 新建验收方式：<查什么>，<检查项从哪来>，<怎么判定>，用技能 <技能名>'}</p>
      <footer className="dw-row"><Say text={showTypes ? '/cds 用技能 <技能名> 加一种判法：<交什么，怎么判定>' : '/cds 新建验收方式：<查什么>，<检查项从哪来>，<怎么判定>，用技能 <技能名>'} label="复制这句话" /><button type="button" className="ep-button" onClick={() => setCreating(false)}>知道了</button></footer></DialogContent></Dialog>}
  </div>;
}
