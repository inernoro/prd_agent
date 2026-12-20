import { useCallback, useEffect, useRef, useState } from 'react';
import { Github } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/design/Button';
import { SegmentPills } from '@/components/design/SegmentPills';
import { Dialog } from '@/components/ui/Dialog';
import { useAuthStore } from '@/stores/authStore';
import { addGitHubDocument } from '@/services/real/quickCreation';
import { createCloudProject } from '../cds-agent/CloudProjectActions';
import { isGitHubConnectionBroken } from '../document-store/githubConnectionState';
import { GitHubDocuments } from './GitHubDocuments';
import { GitHubProjects, type ProjectChoice } from './GitHubProjects';
import { sameGitHubFile } from './githubSource';
import { handlePickerEscape, restorePickerFocus } from './dialogFocus';
import type { GitHubDocument, QcAttachment } from './types';

type Props = {
  trigger?: HTMLButtonElement;
  userId: string;
  allowCode: boolean;
  startCode: boolean;
  ask: string;
  onClose: () => void;
  onPick: (item: QcAttachment) => void;
};

export default function GitHubPicker({ trigger, userId, allowCode, startCode, ask, onClose, onPick }: Props) {
  const navigate = useNavigate();
  const [intent, setIntent] = useState<'document' | 'code'>(startCode && allowCode ? 'code' : 'document');
  const [file, setFile] = useState<GitHubDocument>();
  const [project, setProject] = useState<ProjectChoice>();
  const [revision, setRevision] = useState(0);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const mounted = useRef(true);
  const code = intent === 'code' && allowCode;
  const canConfirm = code ? !!project && (!!project.session || project.canCreate) : !!file;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const current = () => mounted.current && useAuthStore.getState().user?.userId === userId;
  const choose = useCallback((file?: GitHubDocument) => { setFile(file); setMessage(''); }, []);
  const assign = useCallback((value?: ProjectChoice) => { setProject(value); setMessage(''); }, []);
  const close = () => { if (!saving.current) onClose(); };

  async function confirm() {
    if (!current() || saving.current || !canConfirm) return;
    saving.current = true;
    setBusy(true);
    setMessage('');
    try {
      if (code && project) {
        const { connection, profile, source } = project;
        const session = project.session ?? await createCloudProject(connection, profile, source);
        if (!current()) return;
        if (session.userId !== userId || session.runtimeProfileId !== profile.id || session.toolPolicy !== 'code-writable-confirm') throw new Error();
        navigate('/cds-agent?sessionId=' + encodeURIComponent(session.id), {
          state: { githubStart: { id: session.id, user: userId, ask } },
        });
      } else if (!code && file) {
        const result = await addGitHubDocument(file);
        if (!current()) return;
        if (!result.success) {
          if (isGitHubConnectionBroken(result.error.code) || ['GITHUB_DOCUMENT_CHANGED', 'GITHUB_DOCUMENT_MISSING'].includes(result.error.code)) {
            setRevision(n => n + 1);
            setFile(undefined);
          }
          setMessage(result.error.message || '没能读取这份文档，请重新选择。');
          return;
        }
        if (!result.data.id || !sameGitHubFile(file, result.data.github) || result.data.github?.sha !== file.sha) throw new Error();
        onPick(result.data);
      }
    } catch {
      if (current()) setMessage(code ? '暂时无法确认项目对话，请重新打开查看对话列表。' : '文档未放入，请核对仓库和分支后重试。');
    } finally {
      saving.current = false;
      if (current()) setBusy(false);
    }
  }
  const summary = code ? project?.source.gitRef ?? '选择开发项目' : file?.path ?? '选择一份文档';
  return <Dialog open maxWidth={900} onOpenChange={open => { if (!open) close(); }}
    onKeyDown={event => handlePickerEscape(event, close)}
    onCloseAutoFocus={event => restorePickerFocus(event, trigger)}
    title={<><Github size={18} aria-hidden />从 GitHub 开始</>}
    contentClassName="qc-knowledge-dialog qc-github-dialog"
    content={<div data-qc="github-picker" className="flex h-full min-h-0 flex-col" ref={node => { if (node) node.inert = busy; }}>
      {allowCode && <div className="mb-2 shrink-0 px-5 max-md:px-3">
        <SegmentPills<'document' | 'code'> ariaLabel="选择用途" value={intent}
          onChange={next => { if (next !== intent && !saving.current) { choose(); assign(); setIntent(next); } }}
          options={[{ value: 'document', label: '用文档创作' }, { value: 'code', label: '修改代码' }]} />
      </div>}
      {code ? <GitHubProjects userId={userId} choice={project} pick={assign} />
        : <GitHubDocuments key={revision} picked={file} pick={choose} />}
    </div>}
    actions={<>
      <span className="qc-knowledge-status" data-error={!!message} role="status">{message || summary}</span>
      <Button variant="secondary" disabled={busy} onClick={close}>取消</Button>
      <Button variant="primary" data-qc="github-confirm" disabled={busy || !canConfirm} onClick={() => void confirm()}>
        {code ? busy ? '正在打开…' : project?.session ? '继续对话' : project && !project.canCreate ? '选择原对话' : '新建对话' : busy ? '正在放入…' : '放入稿件'}
      </Button>
    </>} />;
}
