import { dayKey } from './slotTime.js';

// Labs are in India; IST has no DST, so a fixed offset is exact.
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_MS = 60 * 1000;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DEFAULT_SLA_MINUTES = 120;
const MAX_DAYS = 14;

const minutesOf = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

// When the lab must have accepted or rejected a booking: `policy.responseSlaMinutes` of the lab's
// OPEN time after it was made (a booking made at 11 pm starts counting at opening), but never later
// than the slot itself. A lab with no usable opening hours gets plain clock time.
export const labResponseDeadline = ({ booking, lab }) => {
  const created = new Date(booking.createdAt).getTime();
  const sla = (lab?.policy?.responseSlaMinutes ?? DEFAULT_SLA_MINUTES) * MIN_MS;
  const slot = Date.parse(`${dayKey(booking.scheduledDate)}T${booking.slot?.start}:00+05:30`);

  let left = sla;
  let deadline = null;
  let everOpen = false;
  const firstMidnight = Math.floor((created + IST_OFFSET_MS) / DAY_MS) * DAY_MS - IST_OFFSET_MS;
  for (let i = 0; i < MAX_DAYS && deadline === null; i += 1) {
    const midnight = firstMidnight + i * DAY_MS;
    const hours = lab?.openingHours?.[WEEKDAYS[new Date(midnight + IST_OFFSET_MS).getUTCDay()]];
    const open = minutesOf(hours?.open);
    const close = minutesOf(hours?.close);
    if (!hours || hours.isClosed || open === null || close === null || close <= open) continue;
    everOpen = true;
    const from = Math.max(created, midnight + open * MIN_MS);
    const openFor = midnight + close * MIN_MS - from;
    if (openFor <= 0) continue;
    if (left <= openFor) deadline = from + left;
    else left -= openFor;
  }
  if (deadline === null) deadline = everOpen ? firstMidnight + MAX_DAYS * DAY_MS : created + sla;
  return new Date(Number.isNaN(slot) ? deadline : Math.min(deadline, slot));
};
