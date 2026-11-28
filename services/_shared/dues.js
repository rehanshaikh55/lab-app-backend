// Dues weeks run Monday 00:00 → next Monday 00:00 IST (UTC+05:30). IST has no DST, so a fixed
// offset is exact.
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const WEEK_MS = 7 * DAY_MS;

// The IST week containing `date`: { start: Monday 00:00 IST, end: start + 7 days } as UTC Dates.
export const istWeekBounds = (date = new Date()) => {
  const ist = new Date(new Date(date).getTime() + IST_OFFSET_MS); // UTC fields now read as IST wall clock
  const daysSinceMonday = (ist.getUTCDay() + 6) % 7;
  const mondayIst = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - daysSinceMonday);
  const start = new Date(mondayIst - IST_OFFSET_MS);
  return { start, end: new Date(start.getTime() + WEEK_MS) };
};

// The last IST week that has fully ended at `now`.
export const lastEndedIstWeek = (now = new Date()) => {
  const { start } = istWeekBounds(now);
  return { start: new Date(start.getTime() - WEEK_MS), end: start };
};

// ISO-8601 week-year and week number of the IST calendar date of `date`.
export const istIsoWeek = (date) => {
  const ist = new Date(new Date(date).getTime() + IST_OFFSET_MS);
  const d = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()));
  d.setUTCDate(d.getUTCDate() + 3 - ((d.getUTCDay() + 6) % 7)); // Thursday of this ISO week
  const year = d.getUTCFullYear();
  const week = Math.ceil(((d.getTime() - Date.UTC(year, 0, 1)) / DAY_MS + 1) / 7);
  return { year, week };
};

// Formats a Date as the IST calendar date, e.g. "18 Nov 2026".
export const formatIstDate = (date) => new Date(date).toLocaleDateString('en-IN', {
  timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
});

// FIFO allocation of payments (and credit weeks) over a lab's closed statements, oldest first.
// Pure. `statements`: { id, periodStart, periodNet, dueDate, status }; `paymentsTotal`: Σ of the
// lab's confirmed dues payments (positive rupees). WAIVED statements are skipped entirely.
// Returns the new { id, amountPaid, status } per non-waived statement, and whether to pause
// bookings: some statement still unpaid more than `graceDays` past its dueDate.
export const allocateDues = ({ statements, paymentsTotal, now, graceDays }) => {
  const sorted = [...statements].sort((a, b) => new Date(a.periodStart) - new Date(b.periodStart));
  let pool = paymentsTotal + sorted.reduce((sum, s) => sum + (s.status === 'WAIVED' ? 0 : Math.max(0, -s.periodNet)), 0);
  const updates = [];
  let pause = false;
  for (const s of sorted) {
    if (s.status === 'WAIVED') continue;
    if (s.periodNet <= 0) {
      updates.push({ id: s.id, amountPaid: 0, status: 'PAID' });
      continue;
    }
    const paid = Math.min(s.periodNet, pool);
    pool -= paid;
    const overdue = now > new Date(s.dueDate);
    let status;
    if (paid === s.periodNet) status = 'PAID';
    else if (overdue) status = 'OVERDUE';
    else status = paid > 0 ? 'PART_PAID' : 'OPEN';
    if (status !== 'PAID' && now > new Date(new Date(s.dueDate).getTime() + graceDays * DAY_MS)) pause = true;
    updates.push({ id: s.id, amountPaid: paid, status });
  }
  return { updates, pause };
};
