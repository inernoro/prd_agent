// Process counters only. Never retain payloads, project identities, refs or individual events.
export const planningPressure = {
  coldReads: 0, coldRevisions: 0, joined: 0,
  batches: 0, pending: 0, peakPending: 0, committed: 0, conflicts: 0, failed: 0,
};
