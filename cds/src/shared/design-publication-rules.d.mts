import type { DesignRule, DesignScreen, DesignVersion } from './design-workspace.js';

export type DesignGateNumber = 'G-01' | 'G-02' | 'G-03' | 'G-04' | 'G-05' | 'G-06' | 'G-07' | 'G-08' | 'G-09' | 'G-11' | 'G-13' | 'G-14' | 'G-15';
export type DesignPublicationInput = {
  manifest: Record<string, unknown>;
  archiveBytes: number;
  files: ReadonlyMap<string, Buffer>;
  indexedFiles: ReadonlyArray<{ path: string; sha256: string }>;
  screens: readonly DesignScreen[];
  acceptance: readonly DesignRule[];
};
export type DesignPublicationContext = {
  history: ReadonlyArray<Pick<DesignVersion, 'version' | 'sourceCommit' | 'acceptance' | 'screens' | 'delivery'>>;
  designId?: string;
  sourceCommit?: string;
  privateHosts?: readonly string[];
  sourceAnchor?: { boardId: string; frameCode?: string; htmlSha256?: string };
};
export const designPublicationGateLimit: number;
export const designStates: {
  readonly policy: 'states-v1'; readonly file: string; readonly widths: readonly number[]; readonly machines: readonly string[];
  readonly slowdown: number; readonly keyboard: number; readonly openMs: number; readonly idleCpu: number;
};
export const designModel: { readonly policy: 'model-v1'; readonly kinds: readonly string[]; readonly runs: number };
export const designFidelity: { readonly policy: 'fidelity-v1'; readonly file: string; readonly minScore: number };
export const designDemoDataFiles: readonly string[];
export const designAttachmentExtensions: readonly string[];
export function isDesignAttachmentName(name: unknown): name is string;
export function designContentDigest(bytes: Buffer): string;
export function inspectDesignModel(manifest: Record<string, unknown>, files: ReadonlyMap<string, Buffer>): { issues: string[]; gaps: string[] };
export function inspectDesignPublication(input: DesignPublicationInput, context: DesignPublicationContext): Array<{ rule: DesignGateNumber; message: string }>;
