/* 内置四套权威设计框架全量五画板结构化档案汇总入口
 * - FW-CDS-UI (v4): CDS 自动交付平台
 * - FW-MAP-ADMIN (v4): MAP 产品工作台
 * - FW-LLMGW (v1): LLMGW 统一模型网关
 * - FW-FIELD-MOBILE (v1): 标识助手 · 移动端现场作业框架
 */
import type { DesignFrameworkProfile } from './design-framework-profile.js';
import { FW_CDS_UI_PROFILE, FW_MAP_ADMIN_PROFILE } from './builtin-framework-profiles-core.js';
import { FW_FIELD_MOBILE_PROFILE, FW_LLMGW_PROFILE } from './builtin-framework-profiles-ext.js';

export {
  FW_CDS_UI_PROFILE,
  FW_MAP_ADMIN_PROFILE,
  FW_LLMGW_PROFILE,
  FW_FIELD_MOBILE_PROFILE,
};

export const BUILTIN_FRAMEWORK_PROFILES: Record<string, DesignFrameworkProfile> = {
  'FW-CDS-UI': FW_CDS_UI_PROFILE,
  'FW-MAP-ADMIN': FW_MAP_ADMIN_PROFILE,
  'FW-LLMGW': FW_LLMGW_PROFILE,
  'FW-FIELD-MOBILE': FW_FIELD_MOBILE_PROFILE,
};

export const BUILTIN_FRAMEWORK_ORDER = [
  'FW-CDS-UI',
  'FW-MAP-ADMIN',
  'FW-LLMGW',
  'FW-FIELD-MOBILE',
] as const;
