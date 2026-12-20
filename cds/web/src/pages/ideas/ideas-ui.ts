import { useEffect, useState } from 'react';
import { apiRequest, ApiError } from '@/lib/api';
import { ideaGateLabels, ideaGateOfPhase, type IdeaBoard, type IdeaCommand, type IdeaReceipt, type IdeaSummary } from '../../../../src/shared/idea-flow';

type WithoutRequest<C> = C extends IdeaCommand ? Omit<C, 'requestId'> : never;
export type IdeaInput = WithoutRequest<IdeaCommand>;
export type IdeaProject = { id: string; name: string; aliasName?: string; mirror?: unknown };
export type IdeaProjectList = { projects: IdeaProject[]; workspaceDemoProjectId?: string | null };

export const ideasPath = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/ideas`;
export const projectLabel = (project: IdeaProject) => project.aliasName || project.name || project.id;
export const ideaProjects = (data?: IdeaProjectList) => (data?.projects ?? []).filter(project => !project.mirror);

export const dateLabel = (at?: string) => at ? new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
}).format(new Date(at)) : '';


/**
 * 服务端的错误文字是写给 Codex 的（会提到 cdscli），页面上换成人能照做的话。
 * 认得的错误码按页面语境改写，其余原样显示服务端的中文说明。
 */
const friendlyErrors: Record<string, string> = {
  not_sponsor: '',
  no_board: '这个想法还没有设计画板，Codex 下次开工会建好。',
  board_unavailable: '设计画板暂时写不进去，请稍后再点一次。',
  check_unavailable: 'CDS 暂时读不到这个想法的仓库，请稍后再试。',
  directive_pending: '还有纠偏指令没执行完，Codex 执行并回报后才能申请。',
  gate_open: '已经在审查中了，刷新看看最新进度。',
  version_conflict: '刚刚有人改过这个想法，已为你刷新，请再点一次。',
  duplicate_name: '',
  write_forbidden: '你的账号在这个项目里没有这项权限，请找流程负责人。',
};
export function ideaError(error: unknown): string {
  if (error instanceof ApiError && error.status === 404) return '无法读取这个项目或想法，请确认已获授权。';
  if (error instanceof ApiError) {
    const body = (error.body && typeof error.body === 'object' ? error.body : {}) as { error?: string; items?: Array<{ title: string; detail?: string }> };
    if (body.error === 'gate_check_failed' && body.items?.length) {
      return `CDS 复查发现还有 ${body.items.length} 项没过：${body.items.map(row => row.detail ? `${row.title}（${row.detail}）` : row.title).join('；')}。Codex 下次推送会补。`;
    }
    const friendly = body.error ? friendlyErrors[body.error] : undefined;
    if (friendly) return friendly;
    return error.message || `请求失败（HTTP ${error.status}）`;
  }
  return '暂时无法连接 CDS，请检查连接后重试';
}

/** 宽进：多余空白收成一个，中文之间的空格去掉。 */
export function tidy(value: string): string {
  return value.replace(/\s+/g, ' ').trim().replace(/([\u4e00-\u9fa5\uff0c\u3002]) (?=[\u4e00-\u9fa5\uff0c\u3002])/g, '$1');
}

/** 从一句话里起个短名字：取第一个分句，去掉「给、帮、做一个」这类开头，最多 12 个字。 */
export function deriveName(line: string): string {
  const first = tidy(line).split(/[，,。.；;：:！!？?]/)[0] ?? '';
  return first.replace(/^(我想|我要|想|给|帮|让|做一个|做个|一个)+/, '').trim().slice(0, 12);
}

export type IdeaViewer = IdeaBoard['viewer'];
/** 发起人本人；还没定发起人时，登录的人都按发起人看待（登记时默认就是自己）。 */
export const isSponsorOf = (summary: Pick<IdeaSummary, 'sponsor'>, viewer: IdeaViewer) =>
  viewer.kind === 'human' && (!summary.sponsor || summary.sponsor.id === viewer.id);
/** 能审查、能纠偏的人：有审批权且不是发起人本人。 */
export const isGovernorOf = (summary: Pick<IdeaSummary, 'sponsor'>, viewer: IdeaViewer) =>
  viewer.kind === 'human' && viewer.canGovern && summary.sponsor?.id !== viewer.id;

export type BlockerKey = 'live' | 'resume' | 'directive' | 'confirm' | 'review' | 'decide' | 'pick' | 'apply' | 'codex';
export type Blocker = { key: BlockerKey; who: 'me' | 'other' | 'codex' | null; text: string; act?: string; tone: 'ok' | 'warn' | 'info' | 'primary' | 'muted' };

/**
 * 这个想法此刻卡在谁身上。列表只显示这一句并按它分组，想法页的「现在要做的事」也按它挑卡片。
 * 顺序就是优先级：暂停、待执行的纠偏、过门审查、收口、选方向、申请过门，剩下都是 Codex 在做。
 */
export function ideaBlocker(summary: IdeaSummary, viewer: IdeaViewer): Blocker {
  const sponsor = isSponsorOf(summary, viewer);
  const governor = isGovernorOf(summary, viewer);
  const sponsorName = summary.sponsor?.label || '发起人';
  const gate = ideaGateOfPhase[summary.phase];
  const gateName = gate ? ideaGateLabels[gate] : '';
  if (summary.phase === 'live') return { key: 'live', who: null, text: '已上线', tone: 'ok' };
  if (summary.phase === 'paused') {
    return governor ? { key: 'resume', who: 'me', text: '已暂停，等你决定是否恢复', act: '去恢复', tone: 'muted' }
      : { key: 'resume', who: 'other', text: '已暂停，等流程负责人决定是否恢复', tone: 'muted' };
  }
  if (summary.pendingDirectives.length) {
    return { key: 'directive', who: 'codex', text: `Codex 下次开工先执行 ${summary.pendingDirectives.length} 条纠偏`, tone: 'warn' };
  }
  const open = summary.openGate;
  if (open && !open.confirmation) {
    const name = ideaGateLabels[open.gate];
    return sponsor ? { key: 'confirm', who: 'me', text: `CDS 复查通过，等你确认${name}`, act: '去确认', tone: 'info' }
      : { key: 'confirm', who: 'other', text: `等${sponsorName}确认${name}`, tone: 'info' };
  }
  if (open) {
    const name = ideaGateLabels[open.gate];
    return governor ? { key: 'review', who: 'me', text: `${sponsorName}已确认，等你审查${name}`, act: '去审查', tone: 'info' }
      : { key: 'review', who: 'other', text: `等${open.gate === 'iterate' ? '研发' : '流程负责人'}审查${name}`, tone: 'info' };
  }
  if (summary.closingRequired) {
    const why = summary.budget?.exhausted ? '预算用完了' : '几轮没涨分';
    return sponsor ? { key: 'decide', who: 'me', text: `${why}，等你定怎么收`, act: '去决定', tone: 'warn' }
      : { key: 'decide', who: 'other', text: `${why}，等${sponsorName}定怎么收`, tone: 'warn' };
  }
  if (summary.phase === 'start' && summary.drafts >= 2 && !summary.direction) {
    return sponsor ? { key: 'pick', who: 'me', text: `${summary.drafts} 个方向等你选`, act: '去选方向', tone: 'primary' }
      : { key: 'pick', who: 'other', text: `${summary.drafts} 个方向等${sponsorName}选`, tone: 'primary' };
  }
  const ready = summary.phase === 'launch' || (summary.score && !summary.missing.length);
  if (ready && gateName) {
    const head = summary.phase === 'launch' ? '研发验收完' : '检查全过';
    return sponsor ? { key: 'apply', who: 'me', text: `${head}，可以申请${gateName}`, act: '去申请', tone: 'ok' }
      : { key: 'apply', who: 'other', text: `${head}，等${sponsorName}申请${gateName}`, tone: 'ok' };
  }
  return { key: 'codex', who: 'codex', tone: 'muted',
    text: summary.missing.length ? `Codex 在补 ${summary.missing.length} 项` : summary.score ? 'Codex 在做' : 'Codex 在做第一轮' };
}

export const connectCommand = (origin: string, projectId: string, ideaId: string) =>
  `curl -fsSL ${origin}/api/bootstrap/idea-project | CDS_IDEA=${projectId}/${ideaId} sh`;

export function newRequestId(): string {
  const random = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `web-${random}`;
}

export async function sendIdeaCommand(projectId: string, input: IdeaInput, requestId: string): Promise<IdeaReceipt> {
  return apiRequest<IdeaReceipt>(`${ideasPath(projectId)}/commands`, {
    method: 'POST', body: { ...input, requestId }, retryTransient: false,
  });
}

type Read<T> = { key: string; data?: T; error?: string };
export function useIdeaRead<T>(path: string | null, reload: number): { data?: T; error?: string; loading: boolean } {
  const [state, setState] = useState<Read<T>>({ key: '' });
  const key = `${path ?? ''}\n${reload}`;
  useEffect(() => {
    if (path === null) return;
    const controller = new AbortController();
    void apiRequest<T>(path, { signal: controller.signal, headers: { 'X-CDS-Poll': 'true' } })
      .then(data => { if (!controller.signal.aborted) setState({ key, data }); })
      .catch(error => { if (!controller.signal.aborted) setState({ key, error: ideaError(error) }); });
    return () => controller.abort();
  }, [path, key]);
  if (path === null) return { loading: false };
  if (state.key === key) return { data: state.data, error: state.error, loading: false };
  return { data: state.key.startsWith(`${path}\n`) ? state.data : undefined, loading: true };
}
