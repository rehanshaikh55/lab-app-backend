import { runWeeklyStatements } from '../../services/statementService.js';

// Runs hourly. Closes the last fully-ended IST week (Mon 00:00 → Mon 00:00) into a Statement of
// dues per lab with ledger entries. A no-op once every such lab has its statement, so the first
// run after Monday 00:00 IST does the work and restarts / repeated runs are harmless (unique
// {lab, periodStart} index).
export const runWeeklyStatementJob = ({ now = new Date(), log } = {}) => runWeeklyStatements({ now, log });
