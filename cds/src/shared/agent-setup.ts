import { AGENT_MISSION_DEFINITIONS, getAgentCapabilitiesForMission, type AgentPageContextId } from './agent-mission-registry.js';

/** Public bootstrap contract shared by the dashboard and server. No credentials or project data. */
export type AgentRoleId = 'pm' | 'owner' | 'domain-expert' | 'dev' | 'qa';
export const AGENT_SETUP_VERSION = 'cds-agent-setup.v1';
export const AGENT_SETUP_MIN_CLI_VERSION = '0.17.5';
export const AGENT_SETUP_PATH = '/api/agent/setup.md';
export const AGENT_SETUP_MANIFEST_PATH = '/api/agent/setup.json';
export const CDS_SKILL_KEYS = ['cds', 'cds-design', 'cds-build', 'cds-project-scan', 'cds-deploy-pipeline', 'cds-release', 'preview-url'] as const;
export type CdsSkillKey = typeof CDS_SKILL_KEYS[number];
export type CdsConnectTarget = { kind: 'repository'; projectId?: string } | { kind: 'existing'; projectId: string } | { kind: 'new' } | { kind: 'system' };

export function isPublicAgentSetupRoute(method: string, path: string): boolean {
  return method === 'GET' && (path === AGENT_SETUP_PATH || path === AGENT_SETUP_MANIFEST_PATH);
}

export function buildAgentSetupUrl(origin: string, target: CdsConnectTarget, skills: readonly string[], mission?: AgentPageContextId): string {
  const url = new URL(AGENT_SETUP_PATH, origin);
  url.searchParams.set('target', target.kind);
  if ((target.kind === 'existing' || target.kind === 'repository') && target.projectId) url.searchParams.set('project', target.projectId);
  url.searchParams.set('skills', [...new Set(skills)].join(','));
  if (mission) url.searchParams.set('mission', mission);
  return url.toString();
}

export interface AgentSetupSelection {
  target: CdsConnectTarget;
  skills: CdsSkillKey[];
  mission?: AgentPageContextId;
  stage: 'connect' | 'task';
}

export function getAgentSetupDesignAccess(selection: AgentSetupSelection): 'publish' | 'read' | undefined {
  if (selection.mission === 'design-publish') return 'publish';
  if (selection.target.kind === 'existing' && selection.skills.includes('cds-build')) return 'read';
  return undefined;
}

export function getAgentSetupMinCliVersion(selection: AgentSetupSelection): string {
  if (selection.target.kind === 'repository') return '0.27.58';
  if (selection.mission === 'maintenance') return '0.27.4'; // Requires a verified log restoration receipt.
  if (selection.mission && ['system-observability', 'service-integration', 'agent-access'].includes(selection.mission)) return '0.27.2';
  // Only onboarding workflows require the local, redacted startup scan.
  if (selection.skills.includes('cds-project-scan') && (!selection.mission ||
      ['projects', 'project-onboarding'].includes(selection.mission))) return '0.26.46';
  if (getAgentSetupDesignAccess(selection) === 'read') return '0.26.30';
  if (selection.skills.includes('cds-build')) return '0.26.28';
  // Publishing checks the receipts of the state and model runs. Older bundles have no tool that writes them.
  return selection.mission === 'design-publish' ? '0.26.40' : AGENT_SETUP_MIN_CLI_VERSION;
}

export function parseAgentSetupSelection(query: Record<string, unknown>): AgentSetupSelection | null {
  const kind = query.target ?? 'system';
  const project = query.project;
  if (kind === 'repository') {
    if (query.mission !== undefined || query.stage !== undefined || (query.skills !== undefined && query.skills !== 'cds')) return null;
    if (project !== undefined && (typeof project !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(project))) return null;
    return { target: { kind, ...(typeof project === 'string' ? { projectId: project } : {}) }, skills: ['cds'], stage: 'connect' };
  }
  if (typeof kind !== 'string' || !['existing', 'new', 'system'].includes(kind)) return null;
  if (kind === 'existing' && (typeof project !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(project))) return null;
  if (kind !== 'existing' && project !== undefined) return null;
  if (query.skills !== undefined && typeof query.skills !== 'string') return null;
  if (query.stage !== undefined && query.stage !== 'connect' && query.stage !== 'task') return null;
  if (query.mission !== undefined && (typeof query.mission !== 'string' || !Object.hasOwn(AGENT_MISSION_DEFINITIONS, query.mission))) return null;
  const skills = [...new Set(String(query.skills ?? 'cds').split(','))];
  if (!skills.length || skills.some((key) => !(CDS_SKILL_KEYS as readonly string[]).includes(key))) return null;
  const target: CdsConnectTarget = kind === 'existing' ? { kind, projectId: project as string } : { kind: kind as 'new' | 'system' };
  if (query.mission) {
    const mission = AGENT_MISSION_DEFINITIONS[query.mission as AgentPageContextId];
    const compatible = mission.connectTargets?.includes(target.kind)
      ?? (mission.scope === 'system' ? target.kind === 'system' : target.kind !== 'system');
    if (!compatible) return null;
  }
  return {
    target,
    skills: query.mission || query.skills === undefined
      ? getAgentSetupSkillKeys(target, query.mission as AgentPageContextId | undefined) : skills as CdsSkillKey[],
    mission: query.mission as AgentPageContextId | undefined,
    stage: query.stage === 'task' ? 'task' : 'connect',
  };
}

export function getAgentSetupSkillKeys(target: CdsConnectTarget, mission?: AgentPageContextId): CdsSkillKey[] {
  const skills = mission ? [...new Set([
    ...getAgentCapabilitiesForMission(mission).map((item) => item.preferredSkill),
    ...(AGENT_MISSION_DEFINITIONS[mission].requiredSkills || []),
  ])] : ['cds' as const];
  if ((target.kind === 'new' || (target.kind === 'existing' && mission === 'projects'))
    && !skills.includes('cds-project-scan')) skills.push('cds-project-scan');
  return skills;
}
