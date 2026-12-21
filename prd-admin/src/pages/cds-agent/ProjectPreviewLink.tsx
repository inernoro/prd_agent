import { useEffect, useState } from 'react';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { checkProjectPreview, type InfraAgentSessionView } from '@/services/real/infraAgentSessions';
import { listCodeProjects } from '@/services/real/infraConnections';
import { ProjectLessonLinks } from './ProjectLessonLinks';
import { projectLinks } from './cloudProject';

const linkStyle = 'inline-flex min-h-11 items-center whitespace-nowrap text-sm underline md:min-h-0';

function DeploymentLink({ session }: { session: InfraAgentSessionView }) {
  const [url, setUrl] = useState('');
  const { connectionId, cdsProjectId, gitRef } = session;
  useEffect(() => {
    let current = true;
    void listCodeProjects().then(response => {
      if (!current || !response.success) return;
      setUrl(projectLinks(response.data.items, { connectionId, cdsProjectId, gitRef })?.preview ?? '');
    }).catch(() => { /* 原对话仍可继续核对 */ });
    return () => { current = false; };
  }, [connectionId, cdsProjectId, gitRef]);
  return url ? <a className={linkStyle} href={url} target="_blank" rel="noopener noreferrer">查看部署</a> : null;
}

const notices = {
  checking: '正在核对预览',
  waiting: '预览准备中，通常需要几分钟',
  version: '正在等待新版本部署，完成后自动核对',
  entry: '新版本已部署，正在核对应用首页',
  assets: '首页已就绪，正在核对应用资源',
  unavailable: '暂时无法连接预览，稍后自动重试',
  paused: '还没核对到新页面，无需再次提交。',
};
type Check = keyof typeof notices | 'stale' | 'denied' | { url: string };

export function ProjectPreviewLink({ session, commit, refresh }: {
  session: InfraAgentSessionView;
  commit: string;
  refresh: () => void;
}) {
  const [state, setState] = useState<Check>('checking');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let checks = 0;
    async function check() {
      const result = await checkProjectPreview(session.id, commit, signal).catch(() => null);
      if (signal.aborted) return;
      if (result && !result.success && result.error?.code === 'project_draft_forbidden') {
        setState('denied');
        return;
      }
      if (result?.success && result.data.commit !== commit
        || result && !result.success && result.error?.code === 'project_draft_conflict') {
        setState('stale');
        return;
      }
      if (result?.success && result.data.previewUrl) {
        setState({ url: result.data.previewUrl });
        return;
      }
      if (++checks >= 29) {
        setState('paused');
        return;
      }
      const stage = result?.success ? result.data.stage : null;
      setState(!result?.success || result.data.unavailable ? 'unavailable'
        : stage === 'version' || stage === 'entry' || stage === 'assets' ? stage : 'waiting');
      // 首分钟更快反馈，之后降频。仅在本次核对结束后安排下一次，避免请求堆积。
      timer = window.setTimeout(check, checks <= 6 ? 10000 : 30000);
    }
    void check();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [session.id, commit, attempt]);

  if (typeof state === 'object') return <>
    <ProjectLessonLinks preview={state.url} />
    <a className={linkStyle} href={state.url} target="_blank" rel="noopener noreferrer">打开在线预览</a>
  </>;
  if (state === 'denied' || state === 'stale') return <>
    <span role="status" className="text-xs">{state === 'denied' ? '项目授权已变更，请核对原连接。' : '提交已变化，请刷新查看最新版本。'}</span>
    <Button size="sm" onClick={refresh}>刷新草稿</Button>
  </>;
  return <>
    <span role="status" className="inline-flex items-center gap-1 text-xs text-token-secondary">
      {state !== 'paused' && <MapSpinner size={14} />}
      {notices[state]}
    </span>
    {state !== 'checking' && <DeploymentLink session={session} />}
    {state === 'paused' && <Button size="sm" onClick={() => { setState('checking'); setAttempt(n => n + 1); }}>重新核对</Button>}
  </>;
}
