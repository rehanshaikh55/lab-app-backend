import { runSubscriptionsJob } from './jobs/subscriptionsJob.js';
import { runSlotHoldSweep } from './jobs/slotHoldSweepJob.js';
import { runRetestReminders } from './jobs/retestReminderJob.js';
import { runAccountDeletion } from './jobs/accountDeletionJob.js';
import { runLabResponseSlaSweep } from './jobs/labResponseSlaJob.js';
import { runWeeklyStatementJob } from './jobs/weeklyStatementJob.js';
import { runDuesEnforcementJob } from './jobs/duesEnforcementJob.js';

const HOUR     = 60 * 60 * 1000;
const FIVE_MIN = 5 * 60 * 1000;
const TEN_MIN  = 10 * 60 * 1000;
const DAY      = 24 * HOUR;

// Swap to BullMQ + Redis when you outgrow a single instance; the atomic
// claim in runDueSubscriptions already makes a second instance safe.
export const initScheduler = (app, { bootDelayMs = 30_000 } = {}) => {
  const timers = [];
  timers.push(setInterval(
    () => runSubscriptionsJob({ now: new Date(), log: app.log })
      .catch((e) => app.log.error({ err: e }, 'subscriptionsJob failed')),
    HOUR,
  ));
  timers.push(setInterval(
    () => runSlotHoldSweep({ now: new Date(), log: app.log })
      .catch((e) => app.log.error({ err: e }, 'slotHoldSweep failed')),
    FIVE_MIN,
  ));
  timers.push(setInterval(
    () => runRetestReminders({ now: new Date(), log: app.log })
      .catch((e) => app.log.error({ err: e }, 'retestReminders failed')),
    HOUR,
  ));
  timers.push(setInterval(
    () => runAccountDeletion({ now: new Date(), log: app.log })
      .catch((e) => app.log.error({ err: e }, 'accountDeletion failed')),
    DAY,
  ));
  timers.push(setInterval(
    () => runLabResponseSlaSweep({ now: new Date(), log: app.log })
      .catch((e) => app.log.error({ err: e }, 'labResponseSlaSweep failed')),
    TEN_MIN,
  ));
  const weeklyStatements = () => runWeeklyStatementJob({ now: new Date(), log: app.log })
    .catch((e) => app.log.error({ err: e }, 'weeklyStatementJob failed'));
  timers.push(setInterval(weeklyStatements, HOUR));
  // Render restarts often (free tier): also run shortly after boot instead of waiting an hour.
  const boot = setTimeout(weeklyStatements, bootDelayMs);
  boot.unref?.();
  timers.push(boot);
  const duesEnforcement = () => runDuesEnforcementJob({ now: new Date(), log: app.log })
    .catch((e) => app.log.error({ err: e }, 'duesEnforcementJob failed'));
  timers.push(setInterval(duesEnforcement, DAY));
  const duesBoot = setTimeout(duesEnforcement, bootDelayMs);
  duesBoot.unref?.();
  timers.push(duesBoot);
  app.log.info('Scheduler initialised (subscriptions hourly, hold-sweep every 5 min, retest reminders hourly, account deletion daily, lab-response SLA sweep every 10 min, weekly statements and dues enforcement ~30 s after boot, then hourly / daily)');
  return timers;
};
