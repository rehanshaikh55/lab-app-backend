import { runWeeklyStatements } from '../../services/statementService.js';

// Runs ~30 s after boot and then hourly. Finishes any statement left mid-close, then closes the
// last fully-ended IST week (Mon 00:00 -> Mon 00:00) into a Statement of dues per lab with ledger
// entries. A no-op once all are done. Overlapping runs in one process are skipped; across
// processes the unique {lab, periodStart} index and the closedAt compare-and-set keep it safe.
let running = null;

export const runWeeklyStatementJob = async ({ now = new Date(), log } = {}) => {
  if (running) return { closed: 0, recovered: 0, skipped: true };
  running = runWeeklyStatements({ now, log });
  try {
    return await running;
  } finally {
    running = null;
  }
};
