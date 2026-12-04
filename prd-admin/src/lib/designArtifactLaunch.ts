/** 「用这份内容做成网页」的深链：来源放进地址，网页托管据此直接打开生成。唯一定义处，构造和解析都在这里。 */
export const DESIGN_ARTIFACT_LAUNCH_PATH = '/web-pages';

export interface DesignArtifactLaunchContext {
  sourceStoreId: string;
  sourceEntryId: string;
  sourceTitle: string;
  sourceStoreName?: string;
}

export const TEAM_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function buildDesignArtifactLaunchPath(context: DesignArtifactLaunchContext): string {
  const params = new URLSearchParams({
    designTarget: 'web-page',
    sourceStore: context.sourceStoreId,
    sourceEntry: context.sourceEntryId,
    sourceTitle: context.sourceTitle,
  });
  if (context.sourceStoreName) params.set('sourceStoreName', context.sourceStoreName);
  return `${DESIGN_ARTIFACT_LAUNCH_PATH}?${params.toString()}`;
}

export function parseDesignArtifactLaunch(search: string): DesignArtifactLaunchContext | null {
  const params = new URLSearchParams(search);
  const sourceStoreId = params.get('sourceStore')?.trim();
  const sourceEntryId = params.get('sourceEntry')?.trim();
  const sourceTitle = params.get('sourceTitle')?.trim();
  if (params.get('designTarget') !== 'web-page' || !sourceStoreId || !sourceEntryId || !sourceTitle) return null;
  return { sourceStoreId, sourceEntryId, sourceTitle, sourceStoreName: params.get('sourceStoreName')?.trim() || undefined };
}
