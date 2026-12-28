import { parseInlinePrompt } from '@/lib/visualAgentPromptUtils';

export type VisualAgentHandoffImage = {
  src: string;
  name?: string;
};

export type VisualAgentHandoffPayload = {
  messageText: string;
  hasLocalImage?: boolean;
  assetId: string | null;
  imageSize: { w: number; h: number } | null;
  modelId: string;
  inlineImage: VisualAgentHandoffImage | null;
  timestamp: number;
};

type CreateVisualAgentHandoffInput = {
  prompt: string;
  hasLocalImage?: boolean;
  size: string;
  assetId?: string | null;
  imageSize?: { w: number; h: number } | null;
  modelId?: string | null;
  inlineImage?: VisualAgentHandoffImage | null;
  timestamp?: number;
};

/**
 * 首页到画板的交接包。
 *
 * 参考图必须是独立字段，不能再塞进 messageText：消息标记函数会刻意拒绝 data:/blob:
 * URL，避免把整张图片写进聊天文本。此前首页误用了那个函数，导致缩略图仍在、交接包却
 * 只剩文字，后端最终按文生图执行。
 */
export function createVisualAgentHandoffPayload(input: CreateVisualAgentHandoffInput): VisualAgentHandoffPayload {
  const prompt = String(input.prompt ?? '').trim();
  const size = String(input.size ?? '').trim();
  const sizeToken = size ? `(@size:${size}) ` : '';
  const inlineSrc = String(input.inlineImage?.src ?? '').trim();
  const inlineName = String(input.inlineImage?.name ?? '').trim();

  return {
    ...(input.hasLocalImage ? { hasLocalImage: true } : {}),
    messageText: `${sizeToken}${prompt}`,
    assetId: String(input.assetId ?? '').trim() || null,
    imageSize: input.imageSize ?? null,
    modelId: String(input.modelId ?? '').trim(),
    inlineImage: inlineSrc ? { src: inlineSrc, ...(inlineName ? { name: inlineName } : {}) } : null,
    timestamp: input.timestamp ?? Date.now(),
  };
}

export type ParsedVisualAgentHandoff = {
  prompt: ReturnType<typeof parseInlinePrompt>;
  hasLocalImage: boolean;
  assetId: string | null;
  imageSize: { w: number; h: number } | null;
  modelId: string;
};

/** 同时兼容旧交接包里的 [IMAGE ...] 远程 URL 标记。 */
export function parseVisualAgentHandoff(raw: string): ParsedVisualAgentHandoff | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;

  const data = JSON.parse(text) as Partial<VisualAgentHandoffPayload>;
  const parsed = parseInlinePrompt(String(data.messageText ?? ''));
  const explicitSrc = String(data.inlineImage?.src ?? '').trim();
  const explicitName = String(data.inlineImage?.name ?? '').trim();
  const imageSize = data.imageSize;

  return {
    hasLocalImage: data.hasLocalImage === true,
    prompt: {
      ...parsed,
      inlineImage: explicitSrc
        ? { src: explicitSrc, ...(explicitName ? { name: explicitName } : {}) }
        : parsed.inlineImage,
    },
    assetId: String(data.assetId ?? '').trim() || null,
    imageSize: imageSize && Number(imageSize.w) > 0 && Number(imageSize.h) > 0
      ? { w: Number(imageSize.w), h: Number(imageSize.h) }
      : null,
    modelId: String(data.modelId ?? '').trim(),
  };
}

// 同一标签页只会从首页跳进一个新项目。最多暂存一份 File，编辑器取走后立即释放引用。
// 跳转中断时也不能无限保留文件。刷新后只剩 hasLocalImage，必须停止自动发送。
let staged: { workspaceId: string; file: File; timer: ReturnType<typeof setTimeout> } | undefined;

export function stageVisualReference(workspaceId: string, file: File) {
  if (staged) clearTimeout(staged.timer);
  const timer = setTimeout(() => { staged = undefined; }, 60_000);
  staged = { workspaceId, file, timer };
}

export function takeVisualReference(workspaceId: string): File | null {
  if (!staged || staged.workspaceId !== workspaceId) return null;
  const { file, timer } = staged;
  staged = undefined;
  clearTimeout(timer);
  return file;
}
