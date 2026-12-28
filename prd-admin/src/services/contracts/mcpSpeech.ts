/** Public speech capabilities are resolved by the server for the current deployment. */
export interface SpeechVoice {
  id: string;
  name: string;
  languages: string[];
  previewUrl?: string;
  description?: string;
  tags?: string[];
  styles?: Array<{ id: string; name: string; once?: boolean; lowLatency?: boolean }>;
}

export interface SpeechQuotaStatus {
  base: number;
  daily: number;
  used: number;
  remaining: number;
  resetsAt: string;
  expandedUntil?: string | null;
  includeQuickCreation: boolean;
  quickCreationCharacters: number;
  previewCharacters: number;
}

export interface SpeechQuotaExpansion {
  scope: 'all' | 'users';
  userIds: string[];
  multiplier: number;
  duration: 'today' | '7d' | '30d' | 'permanent';
  expiresAt?: string | null;
  renew?: boolean;
}

export interface SpeechQuotaRule {
  profileId: string;
  includeQuickCreation: boolean;
  expansion?: SpeechQuotaExpansion | null;
}

export interface SpeechQuotaChange {
  operatorId: string;
  changedAt: string;
  profileId: string;
  profileName: string;
  previousBase?: number;
  currentBase?: number;
  previousRule?: SpeechQuotaRule;
  currentRule?: SpeechQuotaRule;
}

export interface SpeechProfile {
  id: string;
  name: string;
  protocol: string;
  model: string;
  modelPoolId: string;
  revision: number;
  enabled: boolean;
  available: boolean;
  unavailableReason?: string;
  isDefault: boolean;
  maxTextChars: number;
  maxRequestChars?: number;
  quota?: SpeechQuotaStatus;
  voices: SpeechVoice[];
  formats: string[];
  supportsInstructions: boolean;
  supportsEmotion: boolean;
  emotions: string[];
  minSpeed: number;
  maxSpeed: number;
  defaultVoiceId: string;
  defaultFormat: string;
  dailyCharacterQuota: number;
  maxConcurrentRuns: number;
}

export interface SpeechCapabilities {
  environment: string;
  profiles: SpeechProfile[];
}

export interface SpeechPresetInput {
  id?: string;
  name: string;
  profileId: string;
  profileRevision: number;
  revision?: number;
  voiceId: string;
  format: string;
  speed: number;
  instructions?: string;
  emotion?: string;
}

export interface SpeechPreset extends SpeechPresetInput {
  id: string;
  updatedAt: string;
}

export interface SpeechRunInput {
  text: string;
  waitForProviderWindow?: boolean;
  title?: string;
  profileId?: string;
  profileRevision?: number;
  voiceId?: string;
  presetId?: string;
  format?: string;
  speed?: number;
  instructions?: string;
  emotion?: string;
  clientRequestId: string;
}

export interface SpeechRun {
  id: string;
  title: string;
  status: string;
  stage: string;
  text: string;
  profileId: string;
  profileName: string;
  profileRevision?: number;
  voiceId: string;
  format: string;
  speed: number;
  instructions?: string;
  emotion?: string;
  createdAt: string;
  updatedAt: string;
  errorCode?: string;
  errorMessage?: string;
  assetId?: string;
  audioUrl?: string;
  logId?: string;
  userId?: string;
  usageSource?: string;
  usageSourceName?: string;
  billingMode?: 'per_call' | 'per_million_tokens' | null;
  actualModel?: string;
  actualPlatformName?: string;
  environment?: string;
  characterCount?: number;
  providerUsage?: Record<string, number>;
  segments?: Array<{ characters: number; logId?: string; billingMode?: string }>;
}

export interface SpeechSettings extends SpeechCapabilities {
  starter?: SpeechProfile | null;
  additionalStarters?: SpeechProfile[];
  quotaRules?: SpeechQuotaRule[];
  quotaHistory?: SpeechQuotaChange[];
  quickUsage?: Array<{ profileId: string; users: number; narration: number; preview: number }>;
  canManage: boolean;
  revision: number;
  directoryError?: string;
  modelPools?: Array<{ id: string; name: string; protocol?: string; model?: string }>;
}
