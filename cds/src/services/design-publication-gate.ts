import { getDomain } from 'tldts';
import { inspectDesignAcceptance, type DesignAcceptanceIssue } from '../shared/design-acceptance-standard.mjs';
import { inspectDesignPublication, type DesignGateNumber, type DesignPublicationContext, type DesignPublicationInput } from '../shared/design-publication-rules.mjs';
import { PlanningError, rejectPlanning } from './engineering-planning-input.js';

export type DesignPublicationGateContext = Omit<DesignPublicationContext, 'privateHosts'> & { publicBaseUrl?: string };

export function rejectDesignGate(rule: DesignGateNumber, message: string): never {
  return rejectPlanning(400, rule, `${rule} ${message}`);
}

export class DesignAcceptanceGateError extends PlanningError {
  constructor(public readonly issues: DesignAcceptanceIssue[]) {
    super(400, 'G-11', 'G-11 请补齐验收计划和覆盖维度。');
  }
}

export function hostedDomain(publicBaseUrl?: string): string[] {
  if (!publicBaseUrl) return [];
  try {
    const hostname = new URL(publicBaseUrl).hostname;
    const domain = getDomain(hostname) ?? (hostname.includes('.') && !hostname.startsWith('127.') ? hostname : undefined);
    return domain ? [domain] : [];
  } catch { return []; /* A deployment without a public URL still rejects credentials and emails. */ }
}

/**
 * Validates only fresh writes. Previously accepted idempotent requests are replayed by CDS.
 * The rules live in shared/design-publication-rules.mjs, which the skill runs locally before publishing.
 */
export function validateDesignPublicationGate(input: DesignPublicationInput, { publicBaseUrl, ...context }: DesignPublicationGateContext) {
  const [first] = inspectDesignPublication(input, { ...context, privateHosts: hostedDomain(publicBaseUrl) });
  if (!first) return;
  if (first.rule === 'G-11') throw new DesignAcceptanceGateError(inspectDesignAcceptance(input.manifest));
  rejectDesignGate(first.rule, first.message);
}
