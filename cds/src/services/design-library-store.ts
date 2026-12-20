import type { DesignRun, DesignVersion } from '../shared/design-workspace.js';
import type { DesignWorkspaceCommit } from './design-workspace.js';

// Card inputs only. Keep every revision, even when its entire change is
// omitted. A card index cannot supply a command receipt or an artifact.
export type DesignLibraryDelta = Omit<DesignWorkspaceCommit, 'request' | 'assets'> & { recordAt?: string };
type DesignChange = NonNullable<DesignWorkspaceCommit['design']>;
const changes = ['id', 'designKey', 'scope', 'scopeCleared', 'groupOverride', 'comment', 'feedback', 'control', 'frozen', 'freeze', 'unfreeze',
  'pullRequest', 'reviewRequested', 'reviewers', 'implementation', 'generatedRender', 'generatedCover',
  'upgrade', 'enabledMethods', 'methodSetting'] as const satisfies readonly (keyof DesignChange)[];
// The queue also needs the source identity and screen selection for missing covers.
const version = ['version', 'title', 'sourceCommit', 'sha256', 'prototypeId', 'prototypeSha256', 'createdAt',
  'sourcePath', 'sourceVerification', 'publisher', 'note', 'screens', 'framework', 'frameworkVersion',
  'group', 'scope', 'tags', 'decisionIds', 'resolves', 'renders', 'cover', 'coverDark', 'demo', 'ways', 'waysOff',
] as const satisfies readonly (keyof DesignVersion)[];
const run = ['id', 'version', 'pullRequest', 'target', 'commit', 'createdAt', 'verdict', 'previewUrl', 'signed',
  'upgradeId'] as const satisfies readonly (keyof DesignRun)[];

const include = (prefix: string, fields: readonly string[]) =>
  Object.fromEntries(fields.map(field => [prefix + field, 1]));
export const libraryProjection = {
  _id: 0, projectId: 1, revision: 1, framework: 1, frameworkRemoved: 1, frameworkGovernance: 1, libraryOrganization: 1,
  designGroupOverrides: 1, system: 1, viewing: 1, brief: 1, 'design.record.at': 1,
  ...include('design.', changes), ...include('design.version.', version), ...include('design.run.', run),
};

export type LibraryRow = Omit<DesignLibraryDelta, 'design' | 'recordAt'> & {
  design?: Pick<DesignChange, typeof changes[number]> & {
    version?: Pick<DesignVersion, typeof version[number]>;
    run?: Pick<DesignRun, typeof run[number]>;
    record?: { at: string };
  };
};

// Supply the same empty detail fields as the existing public library summary.
// Only the explicit library read can consume this shape.
export function libraryDelta({ design, ...revision }: LibraryRow): DesignLibraryDelta {
  if (!design) return revision;
  const { record, run, version, ...fields } = design;
  return { ...revision, recordAt: record?.at, design: { ...fields,
    ...(version && { version: { ...version, rationale: '', spec: {}, acceptance: [] } }),
    ...(run && { run: { ...run, cells: [], issues: {} } }),
  } };
}
