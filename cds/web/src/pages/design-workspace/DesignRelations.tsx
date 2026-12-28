import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import type { DesignEntry, DesignIntake, DesignPeer } from '../../../../src/shared/design-workspace';
import { usePlanningRead } from '../engineering-planning/planning-ui';
import { designPath, latestDesign, type DesignCommand } from './design-ui';
import './design-relations.css';

export function DesignLinks({ entry }: { entry: DesignEntry }) {
  const links = entry.relations;
  if (!links) return null;
  const item = (row: DesignPeer, role: string) => (
    <div key={row.designId}>
      <Link to={'/design?' + new URLSearchParams({ project: entry.projectId, design: row.designId, tab: 'log' })}>
        {role} · {row.title}
      </Link>
      <small>最新 V{row.latestVersion} · {row.targetVersion ? '实施 V' + row.targetVersion : '未定实施版'}
        {' · '}{row.implementedVersion ? '已签收 V' + row.implementedVersion : '未签收'}
        {row.framework && <> · {row.framework} v{row.frameworkVersion}</>}</small>
      {row.handoff && <small>{row.handoff.role} · {row.handoff.received ? '已接收' : '待接收'}</small>}
    </div>
  );
  return <nav className="dw-related" aria-label="关联稿件">
    {links.parent && item(links.parent, '主稿')}
    {links.children.map(child => item(child, '专项'))}
  </nav>;
}

function ParentPicker({ entry, busy, command, close }: {
  entry: DesignEntry; busy: boolean; command: DesignCommand; close: () => void;
}) {
  const [retry, reload] = useState(0);
  const intake = usePlanningRead<DesignIntake>(designPath(entry.projectId) + '/intake', retry);
  const current = entry.parentLink?.parentId ?? '';
  const [selection, select] = useState(current);
  const [failed, setFailed] = useState(false);
  if (intake.loading) return <ContentLoading variant="inline" label="正在读取项目稿件" />;
  if (!intake.data || intake.data.projectId !== entry.projectId) return <div role="alert">未能读取项目稿件。
    <button type="button" className="ep-link" onClick={() => reload(retry + 1)}>重试</button></div>;
  // Don't offer a descendant as the new parent. The server checks again on write.
  const parents = new Map(intake.data.designs.map(row => [row.designId, row.parentLink?.parentId]));
  const choices = intake.data.designs.filter(row => {
    const seen = new Set([entry.id]);
    let id: string | null | undefined = row.designId;
    while (id) {
      if (seen.has(id)) return false;
      seen.add(id);
      id = parents.get(id);
    }
    return true;
  });
  if (!choices.length && !current) return <small>本项目暂无可关联的主稿。</small>;
  const save = async () => {
    const ok = await command('design.parent', { designId: entry.id, parentId: selection || null,
      expectedRevision: entry.parentLink?.revision ?? 0, expectedVersion: latestDesign(entry).version });
    if (ok) close();
    else setFailed(true);
  };
  return <div className="dw-parent-edit">
    <select aria-label="本项目主稿" value={selection} onChange={e => select(e.currentTarget.value)} disabled={busy}>
      <option value="">{current ? '解除关联，保留两份稿件' : '选择主稿'}</option>
      {choices.map(row => <option key={row.designId} value={row.designId}>{row.title} · {row.designId}</option>)}
    </select>
    <small>关联整份稿件。各自保留版本、反馈和验收记录。</small>
    {failed && <small role="alert">关联未保存。请核对当前主稿后重试。</small>}
    <button type="button" className="ep-button" disabled={busy || selection === current} onClick={() => void save()}>
      {selection || !current ? '保存关联' : '解除关联'}
    </button>
  </div>;
}

export function DesignRelations({ entry, write, busy, command }: {
  entry: DesignEntry; write: boolean; busy: boolean; command: DesignCommand;
}) {
  const [editing, toggle] = useState(false);
  if (!entry.relations && !write) return null;
  return <><dt>关联</dt><dd>
    <DesignLinks entry={entry} />
    {write && <button type="button" className="ep-link" aria-expanded={editing} onClick={() => toggle(!editing)}>
      {editing ? '收起选择' : entry.parentLink?.parentId ? '更改主稿' : '关联主稿'}
    </button>}
    {write && editing && <ParentPicker entry={entry} busy={busy} command={command} close={() => toggle(false)} />}
  </dd></>;
}
