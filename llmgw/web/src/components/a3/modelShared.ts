/*
  上游模型页（控制台 A3）与它的抽屉共用的常量与纯函数。
  从旧版 ModelsPage 原样迁来：用途清单、生图尺寸选项、能力文本解析——行为不变，只是换了住处，
  让页面、详情抽屉、添加模型抽屉、批量抽屉读同一份。
*/
import type { ImageSizeControlMode, ImageSizeFieldFormat, ModelCapability, ModelItem, PlatformItem } from '@/lib/types';
import type { KeyStatus, ModelKeyUsage } from '@/lib/keyLoopTypes';

export const MODEL_PURPOSES = [
  { code: 'chat', label: '对话', description: '聊天、推理与工具调用' },
  { code: 'intent', label: '意图识别', description: '分类、提取与判断' },
  { code: 'vision', label: '图片理解', description: '看图和视觉问答' },
  { code: 'generation', label: '图片生成', description: '文生图与图片编辑' },
  { code: 'code', label: '代码', description: '生成、补全与审查' },
  { code: 'long-context', label: '长文本', description: '长文阅读与总结' },
  { code: 'embedding', label: '向量嵌入', description: '知识库向量化' },
  { code: 'rerank', label: '重排序', description: '搜索结果重排' },
  { code: 'asr', label: '语音识别', description: '语音转文字' },
  { code: 'tts', label: '语音合成', description: '文字转语音' },
  { code: 'video-gen', label: '视频生成', description: '文字或图片生成视频' },
  { code: 'audio-gen', label: '音频生成', description: '音乐与通用音频' },
  { code: 'moderation', label: '内容审核', description: '安全与内容过滤' },
] as const;

export const IMAGE_SIZE_CONTROL_OPTIONS: Array<{ value: ImageSizeControlMode; label: string }> = [
  { value: 'inherit', label: '兼容旧配置' },
  { value: 'field', label: '上游字段' },
  { value: 'prompt', label: '提示词注入' },
  { value: 'field_and_prompt', label: '字段 + 提示词' },
  { value: 'none', label: '不支持尺寸' },
];

export const IMAGE_SIZE_FIELD_OPTIONS: Array<{ value: ImageSizeFieldFormat; label: string }> = [
  { value: 'size', label: 'size: WxH' },
  { value: 'width_height', label: 'width + height' },
  { value: 'aspect_ratio', label: 'aspect_ratio' },
  { value: 'image_config.aspect_ratio', label: 'image_config.aspect_ratio' },
];

const IMAGE_GENERATION_CAPABILITY_TYPES = new Set(['image_generation', 'text_to_image', 'image']);

export function usesImageSizeField(mode: ImageSizeControlMode) {
  return mode === 'field' || mode === 'field_and_prompt';
}

export function imageSizeControlLabel(mode: ImageSizeControlMode, fieldFormat?: ImageSizeFieldFormat | null) {
  const modeLabel = IMAGE_SIZE_CONTROL_OPTIONS.find((option) => option.value === mode)?.label ?? '兼容旧配置';
  return usesImageSizeField(mode) && fieldFormat ? `${modeLabel} · ${fieldFormat}` : modeLabel;
}

export function isImageGenerationModel(model: ModelItem) {
  return model.isImageGen
    || model.capabilities.find((capability) => IMAGE_GENERATION_CAPABILITY_TYPES.has(capability.type.toLowerCase()))?.value === true;
}

export function optionalNumber(value: string): number | undefined {
  if (!value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function parseCapabilities(text: string): ModelCapability[] {
  return text
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [rawType, rawValue] = part.split('=');
      const type = rawType.trim();
      if (!/^[a-zA-Z0-9_.:-]+$/.test(type)) return null;
      return { type, source: 'user', value: rawValue === undefined ? true : parseCapabilityBool(rawValue) };
    })
    .filter((x): x is ModelCapability => x !== null);
}

function parseCapabilityBool(value: string) {
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 && normalized !== 'false' && normalized !== '0' && normalized !== 'no' && normalized !== 'off';
}

export function mergeCapabilityText(current: string, incoming: string) {
  const parts = [...current.split(','), ...incoming.split(',')].map((part) => part.trim()).filter(Boolean);
  const byName = new Map<string, string>();
  for (const part of parts) {
    const [rawName] = part.split('=');
    const name = rawName.trim().replace(/^parameter:/, '').toLowerCase();
    if (name) byName.set(name, part);
  }
  return Array.from(byName.values()).sort((a, b) => a.localeCompare(b)).join(', ');
}

export function hasAnyPrice(model: Pick<ModelItem, 'inputPricePerMillion' | 'outputPricePerMillion' | 'pricePerCall'>) {
  return model.inputPricePerMillion != null || model.outputPricePerMillion != null || model.pricePerCall != null;
}

export function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try { return new URL(url).host; } catch { return url; }
}

/** 列表一行需要的全部事实：模型本身、所属供应方、密钥与用量（用量接口读不到时按模型与供应方字段退化）。 */
export type ModelRow = {
  model: ModelItem;
  platform?: PlatformItem;
  usage?: ModelKeyUsage;
  keyMode: 'inherit' | 'own';
  keyFingerprint: string | null;
  keyState: KeyStatus;
  unpriced: boolean;
  pending: boolean;
  caps: string[];
  imageGen: boolean;
};

export function buildModelRow(model: ModelItem, platform: PlatformItem | undefined, usage: ModelKeyUsage | undefined): ModelRow {
  const keyMode = usage?.keyMode ?? (model.hasKey ? 'own' : 'inherit');
  const keyFingerprint = usage ? usage.keyFingerprint : keyMode === 'inherit' ? platform?.keyFingerprint ?? null : null;
  const keyState: KeyStatus = usage?.keyStatus ?? (keyMode === 'own' ? 'ok' : platform?.keyStatus ?? 'missing');
  return {
    model,
    platform,
    usage,
    keyMode,
    keyFingerprint,
    keyState,
    unpriced: !hasAnyPrice(model),
    pending: model.authority !== 'llm_gateway',
    caps: model.capabilities.filter((c) => c.value).map((c) => c.type),
    imageGen: isImageGenerationModel(model),
  };
}

export const PROVIDER_CALL_STATUS_LABELS: Record<string, string> = {
  quota_exhausted: '额度用尽',
  rate_limited: '被限流',
  rejected: '上游拒绝',
  service_error: '上游故障',
  failed: '最近调用失败',
};
