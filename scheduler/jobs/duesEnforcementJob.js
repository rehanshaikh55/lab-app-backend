import { runDuesEnforcement } from '../../services/statementService.js';

// Daily (and ~30 s after boot): recomputes dues allocation and the bookings pause for every lab
// with an unpaid statement. Overlapping runs in one process are skipped; the recompute itself is
// idempotent so a second instance is harmless.
let running = null;

export const runDuesEnforcementJob = async ({ now = new Date(), log } = {}) => {
  if (running) return { processed: 0, failed: 0, skipped: true };
  running = runDuesEnforcement({ now, log });
  try {
    return await running;
  } finally {
    running = null;
  }
};
