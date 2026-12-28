import { defectShareTask, mapSkillUrl, mapTaskPrompt } from '@/lib/agentAccessPrompts';

export type ClientKind = 'codex' | 'workbuddy' | 'claude-code' | 'claude-desktop';
export type SkillAction = 'install' | 'check' | 'update';

interface ClientConfig {
  label: string;
  configLocation: string;
  skillLocation: string;
  config: (endpoint: string, key: string) => string;
}

/** 命令参数与 TOML 字符串分别转义，不能把 JSON 转义当作 shell 转义。 */
const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

const httpConfig = (type: string, endpoint: string, key: string) => JSON.stringify({
  mcpServers: { map: { type, url: endpoint, headers: { Authorization: `Bearer ${key}` } } },
}, null, 2);

export const CLIENT_REGISTRY: Record<ClientKind, ClientConfig> = {
  codex: {
    label: 'Codex',
    configLocation: '合并到 Codex 本机私有配置，保留其他服务。请勿把含密钥的配置放进项目。',
    skillLocation: '在当前项目安装到 .agents/skills；已有 .claude 时也会同步安装。',
    config: (endpoint, key) => `[mcp_servers.map]\nurl = ${JSON.stringify(endpoint)}\nhttp_headers = { Authorization = ${JSON.stringify(`Bearer ${key}`)} }`,
  },
  workbuddy: {
    label: 'WorkBuddy',
    configLocation: '打开 WorkBuddy 的 MCP 配置，合并到现有 mcpServers，再启用 MAP。',
    skillLocation: '下载技能 ZIP，在 WorkBuddy「添加技能」中导入；更新也导入新版 ZIP。',
    config: (endpoint, key) => httpConfig('streamableHttp', endpoint, key),
  },
  'claude-code': {
    label: 'Claude Code',
    configLocation: '在当前项目的终端执行；已有 map 连接时先检查原配置。',
    skillLocation: '在当前项目安装到已有的 .claude/skills 或 .agents/skills。',
    config: (endpoint, key) => `claude mcp add --transport http map ${shellQuote(endpoint)} --header ${shellQuote(`Authorization: Bearer ${key}`)}`,
  },
  'claude-desktop': {
    label: 'Claude 桌面',
    configLocation: '粘进支持远程 HTTP MCP 的 Claude 配置，保留其它已有连接。',
    skillLocation: '下载技能 ZIP，通过客户端提供的技能导入入口安装。',
    config: (endpoint, key) => httpConfig('http', endpoint, key),
  },
};

export const CLIENT_KINDS = Object.keys(CLIENT_REGISTRY) as ClientKind[];
export const DEFAULT_CLIENT: ClientKind = 'codex';

export function skillManifestUrl(endpointUrl: string): string {
  return mapSkillUrl(endpointUrl, 'manifest');
}

const SKILL_ACTION_LABELS: Record<SkillAction, string> = {
  install: '安装', check: '检查', update: '更新',
};

export function buildSkillPrompt(client: ClientKind, endpointUrl: string, action: SkillAction): string {
  return mapTaskPrompt(`${SKILL_ACTION_LABELS[action]} ${CLIENT_REGISTRY[client].label} 的 MAP 技能，复用已有 MCP 并自检。`, endpointUrl);
}

export function buildConnectionPrompt(
  client: ClientKind,
  endpointUrl: string,
  pairingCode: string,
  shareUrl?: string,
): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(pairingCode)) throw new Error('配对码无效，请使用手动配置');
  const task = shareUrl ? `\n${defectShareTask(shareUrl)}` : '';
  return mapTaskPrompt(`接入 MAP 到 ${CLIENT_REGISTRY[client].label} 并自检。一次性配对码 ${pairingCode}${task}`, endpointUrl);
}

/** 统一零代码接入指令：通过 SKILL.md?task=connect 下发统一接入指引，一次性配对码放在正文行而非 URL 查询串中，避免泄露到访问日志。 */
export function buildUnifiedConnectionPrompt(
  endpointUrl: string,
  pairingCode: string,
  shareUrl?: string,
): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(pairingCode)) throw new Error('配对码无效，请使用手动配置');
  const guideUrl = `${mapSkillUrl(endpointUrl, 'SKILL.md')}?task=connect`;
  const lines = [`read ${guideUrl}`, `一次性配对码：${pairingCode}`];
  if (shareUrl) lines.push(defectShareTask(shareUrl));
  return lines.join('\n');
}

export type SpeechQuickTask = 'tts' | 'doc' | 'video';

const SAFE_VOICE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

/** 让智能体直接执行语音配音的参数化指令，只传递稳定音色 ID 数据，不嵌入自由文本展示名。 */
export function buildSpeechTaskPrompt(
  endpointUrl: string,
  task: SpeechQuickTask,
  voiceId?: string,
): string {
  const qs = new URLSearchParams({ task });
  if (voiceId && SAFE_VOICE_ID_PATTERN.test(voiceId)) qs.set('voice', voiceId);
  return `read ${mapSkillUrl(endpointUrl, 'SKILL.md')}?${qs.toString()}`;
}
