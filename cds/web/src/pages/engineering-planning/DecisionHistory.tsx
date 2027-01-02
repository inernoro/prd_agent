import type { DecisionRecap, PlanningDecisionHistory } from '../../../../src/shared/engineering-planning';
import type { PlanningInput } from './planning-ui';
import { DecisionTimelineWorkspace } from './DecisionTimelineWorkspace';
import './decision-history.css';

const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase().trim();

export function matchingDecisions(rows: DecisionRecap[], query: string) {
  const terms = normalize(query).split(/\s+/u).filter(Boolean);
  return rows.filter(row => {
    if (row.status === 'proposed') return false;
    if (!terms.length) return true;
    const text = normalize([row.title, row.summary, row.rationale, row.chosenOption, row.id, row.day,
      ...(row.aliases ?? []), ...(row.appliesTo ?? []).map(item => item.ref)].join(' '));
    return terms.every(term => text.includes(term));
  });
}

export interface DecisionHistoryProps {
  decisions: DecisionRecap[];
  history?: PlanningDecisionHistory;
  projectId?: string;
  demo?: boolean;
  busy?: boolean;
  submitError?: string;
  onSubmit?: (input: PlanningInput) => Promise<boolean | void> | boolean | void;
  onCurateDesign?: (designId: string) => Promise<void> | void;
  onOpen: (id: string) => void;
}

export function DecisionHistory({
  decisions,
  history,
  projectId,
  demo,
  busy,
  submitError,
  onSubmit,
  onCurateDesign,
  onOpen,
}: DecisionHistoryProps) {
  const data: PlanningDecisionHistory = history ?? {
    projectId: projectId ?? '',
    decisions,
  };
  return (
    <DecisionTimelineWorkspace
      history={data}
      projectId={projectId ?? data.projectId}
      demo={demo}
      busy={busy}
      submitError={submitError}
      onSubmit={onSubmit}
      onCurateDesign={onCurateDesign}
      onOpenDetail={onOpen}
    />
  );
}
